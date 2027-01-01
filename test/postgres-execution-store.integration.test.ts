import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PostgresExecutionStore } from "../src/db/postgres-execution-store.js";
import { PostgresEvidenceStore } from "../src/db/postgres-evidence-store.js";
import { PostgresCapabilityConcurrencyStore } from "../src/db/postgres-capability-concurrency-store.js";
import { PostgresExecutionOutboxStore } from "../src/db/postgres-execution-outbox-store.js";
import { PostgresRecoveryProjectionStore } from "../src/db/postgres-recovery-projection-store.js";
import { PostgresOperatorActionLedger } from "../src/db/postgres-operator-action-ledger.js";
import { createOperatorContext, OperatorRecoveryService } from "../src/core/operator-recovery.js";
import { OperatorSagaResumeWorker } from "../src/core/operator-saga-resume-worker.js";
import { createReferenceHost } from "../src/examples/reference-host.js";
import { ProductionExecutionMonitor } from "../src/host/production-execution-monitor.js";
import type { CapabilityRegistration } from "../src/core/capability-registry.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { WorkerRuntime } from "../src/core/worker-runtime.js";
import { CapabilityRegistry } from "../src/core/capability-registry.js";
import { capabilityPolicyRequest, StaticPolicyEngine } from "../src/core/policy.js";
import { recoverInterruptedSagas, recoverInterruptedRuns } from "../src/core/recovery.js";
import { hashCapabilityPayload } from "../src/core/idempotency.js";
import type { CapabilityReceiptReconciliation } from "../src/core/execution-store.js";
import type { Evaluator, ExecutionEvent, Planner, RunRecord } from "../src/core/types.js";

const connectionString = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connectionString);

integration("PostgresExecutionStore integration", () => {
  const pool = new Pool({ connectionString });
  let appPool: Pool;
  let store: PostgresExecutionStore;
  const runId = `pg-integration-${crypto.randomUUID()}`;
  const legacyRunId = `legacy-event-backfill-${crypto.randomUUID()}`;
  const run: RunRecord = {
    schemaVersion: 1,
    id: runId,
    objective: { id: `obj-${runId}`, description: "Exercise durable storage", successCriteria: ["Persist safely"], tenantId: "tenant-a", requestedBy: "integration-test" },
    plan: { objectiveId: `obj-${runId}`, rationale: "Postgres integration", steps: [] },
    status: "running", steps: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };

  beforeAll(async () => {
    const migration1 = await readFile("src/db/migrations/001_execution_store.sql", "utf8");
    const migration2 = await readFile("src/db/migrations/002_approval_decisions.sql", "utf8");
    const migration3 = await readFile("src/db/migrations/003_worker_leases.sql", "utf8");
    const migration4 = await readFile("src/db/migrations/004_capability_receipts.sql", "utf8");
    const migration5 = await readFile("src/db/migrations/005_tenant_row_level_security.sql", "utf8");
    const migration6 = await readFile("src/db/migrations/006_run_snapshot_versioning.sql", "utf8");
    const migration7 = await readFile("src/db/migrations/007_reconciliation_receipts.sql", "utf8");
    const migration10 = await readFile("src/db/migrations/010_evidence_verification.sql", "utf8");
    const migration12 = await readFile("src/db/migrations/012_capability_concurrency.sql", "utf8");
    const migration13 = await readFile("src/db/migrations/013_durable_execution_event_journal.sql", "utf8");
    const migration14 = await readFile("src/db/migrations/014_durable_execution_outbox.sql", "utf8");
    const migration15 = await readFile("src/db/migrations/015_recovery_projections.sql", "utf8");
    const migration16 = await readFile("src/db/migrations/016_operator_action_idempotency.sql", "utf8");
    const migration22 = await readFile("src/db/migrations/022_core_objective_submission_identity.sql", "utf8");
    await pool.query(migration1);
    await pool.query(migration2);
    await pool.query(migration3);
    await pool.query(migration4);
    await pool.query(migration5);
    await pool.query(migration6);
    await pool.query(migration7);
    await pool.query(migration10);
    // Provision the runtime role before migration 012 so its conditional grants are exercised.
    const role = await pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'ordinatio_app'");
    if (role.rows.length === 0) await pool.query("CREATE ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    else await pool.query("ALTER ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    await pool.query("GRANT USAGE ON SCHEMA public TO ordinatio_app");
    await pool.query(migration12);
    const legacyRun: RunRecord = {
      ...run, id: legacyRunId,
      objective: { ...run.objective, id: `obj-${legacyRunId}` },
    };
    await pool.query(
      `INSERT INTO ordinatio_runs (id, tenant_id, status, objective_id, snapshot, snapshot_version, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
      [legacyRun.id, "tenant-a", legacyRun.status, legacyRun.objective.id, JSON.stringify(legacyRun),
        legacyRun.schemaVersion, legacyRun.createdAt, legacyRun.updatedAt],
    );
    await pool.query(
      `INSERT INTO ordinatio_execution_events (id, tenant_id, run_id, sequence, event_type, occurred_at, step_id, payload)
       VALUES ($1, $2, $3, 1, 'step.started', NOW(), 'legacy-step', NULL)`,
      [`legacy-event-${legacyRunId}`, "tenant-a", legacyRunId],
    );
    await pool.query(migration13);
    await pool.query(migration14);
    await pool.query(migration15);
    await pool.query(migration16);
    await pool.query(migration22);
    const migration12Grants = await pool.query<{
      policies_select: boolean; policies_insert: boolean; policies_update: boolean; policies_delete: boolean;
      slots_select: boolean; slots_insert: boolean; slots_update: boolean; slots_delete: boolean;
    }>(
      `SELECT
        has_table_privilege('ordinatio_app', 'ordinatio_capability_concurrency_policies', 'SELECT') AS policies_select,
        has_table_privilege('ordinatio_app', 'ordinatio_capability_concurrency_policies', 'INSERT') AS policies_insert,
        has_table_privilege('ordinatio_app', 'ordinatio_capability_concurrency_policies', 'UPDATE') AS policies_update,
        has_table_privilege('ordinatio_app', 'ordinatio_capability_concurrency_policies', 'DELETE') AS policies_delete,
        has_table_privilege('ordinatio_app', 'ordinatio_execution_slots', 'SELECT') AS slots_select,
        has_table_privilege('ordinatio_app', 'ordinatio_execution_slots', 'INSERT') AS slots_insert,
        has_table_privilege('ordinatio_app', 'ordinatio_execution_slots', 'UPDATE') AS slots_update,
        has_table_privilege('ordinatio_app', 'ordinatio_execution_slots', 'DELETE') AS slots_delete`,
    );
    if (!migration12Grants.rows[0] || Object.values(migration12Grants.rows[0]).some(granted => !granted)) {
      throw new Error("Migration 012 did not grant runtime-role privileges; provision ordinatio_app before applying the migration.");
    }
    await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ordinatio_app");
    // Test fixture-wide grants must not accidentally undo the journal's append-only boundary.
    await pool.query("REVOKE UPDATE, DELETE ON ordinatio_execution_events FROM ordinatio_app");
    await pool.query("GRANT SELECT, INSERT ON ordinatio_execution_events TO ordinatio_app");
    await pool.query("REVOKE DELETE ON ordinatio_runs FROM ordinatio_app");
    await pool.query("REVOKE DELETE ON ordinatio_execution_outbox FROM ordinatio_app");
    await pool.query("REVOKE DELETE ON ordinatio_recovery_escalation_policies, ordinatio_recovery_run_projections, ordinatio_recovery_items, ordinatio_recovery_escalations FROM ordinatio_app");
    await pool.query("REVOKE INSERT, UPDATE, DELETE ON ordinatio_operator_action_idempotency FROM ordinatio_app");
    await pool.query(`GRANT INSERT (tenant_id,idempotency_key,action_type,principal_id,target_run_id,target_subject_id,
      request_schema_version,request_hash)
      ON ordinatio_operator_action_idempotency TO ordinatio_app`);
    await pool.query(`GRANT UPDATE (state,operation_id,response_status,response_payload,operation_result_status,
      operation_result_payload,result_event_ids,claim_generation,lease_owner,lease_expires_at,available_at,blocked_after_event_sequence,updated_at)
      ON ordinatio_operator_action_idempotency TO ordinatio_app`);
    await pool.query("REVOKE UPDATE (event_id,tenant_id,run_id,event_sequence,created_at) ON ordinatio_execution_outbox FROM ordinatio_app");
    const appUrl = new URL(connectionString!);
    appUrl.username = "ordinatio_app";
    appUrl.password = "ordinatio_app";
    appPool = new Pool({ connectionString: appUrl.toString() });
    store = new PostgresExecutionStore(appPool, "tenant-a");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [runId]);
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [legacyRunId]);
    if (appPool) await appPool.end();
    await pool.end();
  });

  const event = (sequence: number, type: ExecutionEvent["type"], id: string): ExecutionEvent => ({
    id, runId, sequence, type, occurredAt: new Date().toISOString(),
  });


  it("performs authoritative tenant/objective lookup and enforces unique objective identity", async () => {
    const isolatedRunId = `objective-identity-${crypto.randomUUID()}`;
    const isolatedRun: RunRecord = {
      ...run, id: isolatedRunId,
      objective: { ...run.objective, id: `objective-${isolatedRunId}`, requestedBy: "founder-a" },
    };
    try {
      await store.saveRun(isolatedRun, {
        id: `${isolatedRunId}-created`, runId: isolatedRunId, sequence: 1,
        type: "run.created", occurredAt: isolatedRun.createdAt,
      });
      await expect(store.getRunByObjectiveIdentity({
        tenantId: "tenant-a", principalId: "founder-a", objectiveId: isolatedRun.objective.id,
      })).resolves.toMatchObject({ outcome: "found", run: { id: isolatedRunId } });
      await expect(store.getRunByObjectiveIdentity({
        tenantId: "tenant-a", principalId: "another-founder", objectiveId: isolatedRun.objective.id,
      })).resolves.toEqual({ outcome: "conflict", reason: "principal_mismatch" });
      await expect(store.getRunByObjectiveIdentity({
        tenantId: "tenant-b", principalId: "founder-a", objectiveId: isolatedRun.objective.id,
      })).rejects.toThrow(/tenant does not match/);
      await expect(pool.query(
        `INSERT INTO ordinatio_runs (id, tenant_id, status, objective_id, snapshot, snapshot_version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
        [`${isolatedRunId}-duplicate`, "tenant-a", isolatedRun.status, isolatedRun.objective.id,
          JSON.stringify({ ...isolatedRun, id: `${isolatedRunId}-duplicate` }), isolatedRun.schemaVersion,
          isolatedRun.createdAt, isolatedRun.updatedAt],
      )).rejects.toMatchObject({ code: "23505" });
      await expect(store.getRunByObjectiveIdentity({
        tenantId: "tenant-a", principalId: "founder-a", objectiveId: `absent-${isolatedRun.objective.id}`,
      })).resolves.toEqual({ outcome: "absent" });
    } finally {
      await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
    }
  });

  it("enforces idempotency replay, redaction precedence, tenant-scoped keys, and fenced operation reclaim", async () => {
    const isolatedRunId=`operator-ledger-${crypto.randomUUID()}`;
    const isolatedRun:RunRecord={...run,id:isolatedRunId,objective:{...run.objective,id:`obj-${isolatedRunId}`}};
    await store.saveRun(isolatedRun,{id:`${isolatedRunId}-created`,runId:isolatedRunId,sequence:1,type:"run.created",occurredAt:isolatedRun.createdAt});
    await store.appendRunEvent(isolatedRun,{id:`${isolatedRunId}-event-2`,runId:isolatedRunId,type:"run.started",occurredAt:isolatedRun.updatedAt});
    await store.appendRunEvent(isolatedRun,{id:`${isolatedRunId}-event-3`,runId:isolatedRunId,type:"run.interrupted",occurredAt:isolatedRun.updatedAt});
    const auditPage1=await store.listEventsPage(isolatedRunId,0,2);
    expect(auditPage1.events.map(event=>event.sequence)).toEqual([1,2]);
    expect(auditPage1).toMatchObject({hasMore:true,nextAfterSequence:2});
    const auditPage2=await store.listEventsPage(isolatedRunId,auditPage1.nextAfterSequence!,2);
    expect(auditPage2.events.map(event=>event.sequence)).toEqual([3]);
    expect(auditPage2).toMatchObject({hasMore:false,nextAfterSequence:null});
    const ledger=new PostgresOperatorActionLedger("tenant-a");
    const key=crypto.randomUUID();
    const identity={idempotencyKey:key,actionType:"reconcile_forward_step" as const,principalId:"operator-a",
      targetRunId:isolatedRunId,targetSubjectId:"step-a",requestSchemaVersion:1,requestHash:"a".repeat(64)};
    try {
      const first=await store.withTransaction(client=>ledger.claim(client,identity));
      expect(first).toEqual({kind:"claimed"});
      await store.withTransaction(client=>ledger.complete(client,key,{status:200,payload:{ok:true,runId:isolatedRunId}},[]));
      const replay=await store.withTransaction(client=>ledger.claim(client,identity));
      expect(replay).toEqual({kind:"replay",response:{status:200,payload:{ok:true,runId:isolatedRunId}}});
      const mismatch=await store.withTransaction(client=>ledger.claim(client,{...identity,requestHash:"b".repeat(64)}));
      expect(mismatch).toEqual({kind:"conflict"});
      await pool.query("UPDATE ordinatio_operator_action_idempotency SET response_payload=NULL,response_redacted_at=NOW() WHERE tenant_id=$1 AND idempotency_key=$2",["tenant-a",key]);
      const expired=await store.withTransaction(client=>ledger.claim(client,{...identity,requestHash:"b".repeat(64)}));
      expect(expired).toEqual({kind:"response_expired"});

      const concurrentIdentity={...identity,idempotencyKey:crypto.randomUUID(),requestHash:"f".repeat(64)};
      const concurrentClaims=await Promise.all([0,1].map(()=>store.withTransaction(async client=>{
        const result=await ledger.claim(client,concurrentIdentity);
        if(result.kind==="claimed")await ledger.complete(client,concurrentIdentity.idempotencyKey,
          {status:200,payload:{winner:true}},[]);
        return result.kind;
      })));
      expect(concurrentClaims.sort()).toEqual(["claimed","replay"]);
      const reconciliationClosure=await pool.query<{terminal_at:Date|null}>(
        "SELECT terminal_at FROM ordinatio_operator_action_idempotency WHERE tenant_id=$1 AND idempotency_key=$2",
        ["tenant-a",concurrentIdentity.idempotencyKey]);
      expect(reconciliationClosure.rows[0]?.terminal_at).toBeNull();

      const operationKey=crypto.randomUUID(),operationId=crypto.randomUUID();
      const operationIdentity={idempotencyKey:operationKey,actionType:"resume_saga" as const,principalId:identity.principalId,targetRunId:identity.targetRunId,requestSchemaVersion:1,requestHash:"c".repeat(64)};
      expect(await store.withTransaction(client=>ledger.claim(client,operationIdentity))).toEqual({kind:"claimed"});
      await store.withTransaction(client=>ledger.acceptOperation(client,operationKey,operationId,
        {status:202,payload:{action:"resume_saga",operationId,runId:isolatedRunId,state:"accepted"}}));
      const firstGeneration=await store.withTransaction(client=>ledger.claimOperation(client,operationKey,"worker-a",5000));
      expect(firstGeneration).not.toBeNull();
      await pool.query("UPDATE ordinatio_operator_action_idempotency SET lease_expires_at=NOW()-INTERVAL '1 second' WHERE tenant_id=$1 AND idempotency_key=$2",["tenant-a",operationKey]);
      const reclaimedGeneration=await store.withTransaction(client=>ledger.claimOperation(client,operationKey,"worker-b",5000));
      expect(reclaimedGeneration).toBeGreaterThan(firstGeneration!);
      const staleCompletion=await store.withTransaction(client=>ledger.completeOperation(client,operationKey,"worker-a",firstGeneration!,
        {status:200,payload:{state:"completed"}},[]));
      expect(staleCompletion).toBe(false);
      const completed=await store.withTransaction(client=>ledger.completeOperation(client,operationKey,"worker-b",reclaimedGeneration!,
        {status:200,payload:{state:"completed",operationId}},[]));
      expect(completed).toBe(true);
      const operation=await store.withTransaction(client=>ledger.getOperation(client,operationId));
      expect(operation).toMatchObject({state:"completed",responseStatus:202,responsePayload:{state:"accepted"},
        operationResultStatus:200,operationResultPayload:{state:"completed",operationId}});
      const sagaClosure=await pool.query<{terminal_at:Date|null}>(
        "SELECT terminal_at FROM ordinatio_operator_action_idempotency WHERE tenant_id=$1 AND idempotency_key=$2",
        ["tenant-a",operationKey]);
      expect(sagaClosure.rows[0]?.terminal_at).toBeInstanceOf(Date);
      const replayAfterCompletion=await store.withTransaction(client=>ledger.claim(client,operationIdentity));
      expect(replayAfterCompletion).toMatchObject({kind:"replay",response:{status:202,payload:{state:"accepted",operationId}}});

      const parkedKey=crypto.randomUUID(),parkedOperationId=crypto.randomUUID();
      const parkedIdentity={...operationIdentity,idempotencyKey:parkedKey,requestHash:"e".repeat(64)};
      await store.withTransaction(client=>ledger.claim(client,parkedIdentity));
      await store.withTransaction(client=>ledger.acceptOperation(client,parkedKey,parkedOperationId,
        {status:202,payload:{action:"resume_saga",operationId:parkedOperationId,runId:isolatedRunId,state:"accepted"}}));
      const parkedGeneration=await store.withTransaction(client=>ledger.claimOperation(client,parkedKey,"worker-park",5000));
      expect(parkedGeneration).not.toBeNull();
      const beforeParkCheckpoint=await store.getJournalCheckpoint(isolatedRunId);
      expect(await store.withTransaction(client=>ledger.blockOperation(client,parkedKey,"worker-park",parkedGeneration!,beforeParkCheckpoint.sequence))).toBe(true);
      expect(await store.withTransaction(client=>ledger.listRunnableOperations(client))).not.toContain(parkedOperationId);
      await store.appendRunEvent(isolatedRun,{
        id:`${isolatedRunId}-compensation-reconciled`,runId:isolatedRunId,type:"saga.compensation.retry_authorized",
        occurredAt:new Date().toISOString(),subject:{type:"saga",id:isolatedRunId},payload:{operatorId:"operator-a",attempt:1},
      });
      expect(await store.withTransaction(client=>ledger.wakeOperationsForRun(client,isolatedRunId))).toBe(1);
      expect(await store.withTransaction(client=>ledger.listRunnableOperations(client))).toContain(parkedOperationId);

      const lateCompletionKey=crypto.randomUUID(),lateCompletionOperationId=crypto.randomUUID();
      const lateCompletionIdentity={...operationIdentity,idempotencyKey:lateCompletionKey,requestHash:"9".repeat(64)};
      await store.withTransaction(client=>ledger.claim(client,lateCompletionIdentity));
      await store.withTransaction(client=>ledger.acceptOperation(client,lateCompletionKey,lateCompletionOperationId,
        {status:202,payload:{action:"resume_saga",operationId:lateCompletionOperationId,runId:isolatedRunId,state:"accepted"}}));
      const lateGeneration=await store.withTransaction(client=>ledger.claimOperation(client,lateCompletionKey,"worker-late",5000));
      expect(lateGeneration).not.toBeNull();
      const lateCheckpoint=await store.getJournalCheckpoint(isolatedRunId);
      expect(await store.withTransaction(client=>ledger.blockOperation(client,lateCompletionKey,"worker-late",lateGeneration!,lateCheckpoint.sequence))).toBe(true);
      expect(await store.withTransaction(client=>ledger.listRunnableOperations(client))).not.toContain(lateCompletionOperationId);
      await store.appendRunEvent(isolatedRun,{
        id:`${isolatedRunId}-late-saga-completed`,runId:isolatedRunId,type:"saga.completed",
        occurredAt:new Date().toISOString(),subject:{type:"saga",id:isolatedRunId},
        payload:{operationId:lateCompletionOperationId,status:"compensated"},
      });
      expect(await store.withTransaction(client=>ledger.wakeCompletedOperations(client))).toBe(1);
      expect(await store.withTransaction(client=>ledger.listRunnableOperations(client))).toContain(lateCompletionOperationId);

      const runBId=`operator-ledger-tenant-b-${crypto.randomUUID()}`;
      const runB:RunRecord={...isolatedRun,id:runBId,objective:{...isolatedRun.objective,id:`obj-${runBId}`,tenantId:"tenant-b"}};
      await pool.query(
        `INSERT INTO ordinatio_runs(id,tenant_id,status,objective_id,snapshot,snapshot_version,created_at,updated_at)
         VALUES($1,'tenant-b',$2,$3,$4::jsonb,$5,$6,$7)`,
        [runB.id,runB.status,runB.objective.id,JSON.stringify(runB),runB.schemaVersion,runB.createdAt,runB.updatedAt],
      );
      const ledgerB=new PostgresOperatorActionLedger("tenant-b");
      const storeB=new PostgresExecutionStore(appPool,"tenant-b");
      const sameTenantScopedKey={...identity,targetRunId:runBId,requestHash:"d".repeat(64)};
      expect(await storeB.withTransaction(client=>ledgerB.claim(client,sameTenantScopedKey))).toEqual({kind:"claimed"});
      const sameKeyCount=await pool.query<{count:string}>(
        "SELECT COUNT(*)::text AS count FROM ordinatio_operator_action_idempotency WHERE idempotency_key=$1",[key]);
      expect(sameKeyCount.rows[0]?.count).toBe("2");
      await pool.query("DELETE FROM ordinatio_operator_action_idempotency WHERE target_run_id=$1",[runBId]);
      await pool.query("DELETE FROM ordinatio_runs WHERE id=$1",[runBId]);
    } finally {
      await pool.query("DELETE FROM ordinatio_operator_action_idempotency WHERE target_run_id=$1",[isolatedRunId]);
      await pool.query("DELETE FROM ordinatio_runs WHERE id=$1",[isolatedRunId]);
    }
  });

  it("rolls back the idempotency claim and operator audit event when outbox append fails", async () => {
    const runId=`operator-rollback-${crypto.randomUUID()}`;
    const rollbackRun:RunRecord={...run,id:runId,status:"interrupted",objective:{...run.objective,id:`obj-${runId}`}};
    await store.saveRun(rollbackRun,{id:`${runId}-created`,runId,sequence:1,type:"run.created",occurredAt:rollbackRun.createdAt});
    const key=crypto.randomUUID();
    const ledger=new PostgresOperatorActionLedger("tenant-a");
    const context=createOperatorContext({subject:"operator-a",tenantIds:["tenant-a"]},"tenant-a");
    const service=new OperatorRecoveryService(store,ledger,{authorize:async()=>true},"tenant-a");
    await pool.query("DROP TRIGGER IF EXISTS gap011d_fail_operator_resume_outbox ON ordinatio_execution_outbox");
    await pool.query("DROP FUNCTION IF EXISTS gap011d_fail_operator_resume_outbox_fn()");
    try {
      await pool.query(`CREATE FUNCTION gap011d_fail_operator_resume_outbox_fn()
        RETURNS trigger LANGUAGE plpgsql AS $gap$
        BEGIN
          IF EXISTS(SELECT 1 FROM ordinatio_execution_events WHERE id=NEW.event_id AND event_type='operator.saga_resume_requested') THEN
            RAISE EXCEPTION 'injected operator saga resume outbox failure';
          END IF;
          RETURN NEW;
        END $gap$`);
      await pool.query(`CREATE TRIGGER gap011d_fail_operator_resume_outbox
        BEFORE INSERT ON ordinatio_execution_outbox FOR EACH ROW
        EXECUTE FUNCTION gap011d_fail_operator_resume_outbox_fn()`);
      await expect(service.resumeSaga(context,{idempotencyKey:key,runId,reason:"atomicity test"}))
        .rejects.toThrow(/injected operator saga resume outbox failure/i);
      const ledgerRows=await pool.query("SELECT COUNT(*)::text AS count FROM ordinatio_operator_action_idempotency WHERE tenant_id=$1 AND idempotency_key=$2",["tenant-a",key]);
      const auditRows=await pool.query("SELECT COUNT(*)::text AS count FROM ordinatio_execution_events WHERE tenant_id=$1 AND run_id=$2 AND event_type='operator.saga_resume_requested'",["tenant-a",runId]);
      expect(ledgerRows.rows[0]?.count).toBe("0");
      expect(auditRows.rows[0]?.count).toBe("0");
      await pool.query("DROP TRIGGER IF EXISTS gap011d_fail_operator_resume_outbox ON ordinatio_execution_outbox");
      await pool.query("DROP FUNCTION IF EXISTS gap011d_fail_operator_resume_outbox_fn()");
      const accepted=await service.resumeSaga(context,{idempotencyKey:key,runId,reason:"atomicity test"});
      expect(accepted.status).toBe(202);
      expect(accepted.payload.state).toBe("accepted");
    } finally {
      await pool.query("DROP TRIGGER IF EXISTS gap011d_fail_operator_resume_outbox ON ordinatio_execution_outbox");
      await pool.query("DROP FUNCTION IF EXISTS gap011d_fail_operator_resume_outbox_fn()");
      await pool.query("DELETE FROM ordinatio_operator_action_idempotency WHERE target_run_id=$1",[runId]);
      await pool.query("DELETE FROM ordinatio_runs WHERE id=$1",[runId]);
    }
  });

  it("forces tenant RLS and prevents runtime deletion or identity mutation of operator idempotency rows", async () => {
    const metadata=await pool.query<{rls:boolean;forced:boolean;canDelete:boolean;canUpdateHash:boolean;canUpdateAvailableAt:boolean;canUpdateTerminalAt:boolean;canInsertState:boolean;canInsertTerminalAt:boolean;canInsertOperationId:boolean;canInsertResponsePayload:boolean}>(
      `SELECT c.relrowsecurity AS rls,c.relforcerowsecurity AS forced,
        has_table_privilege('ordinatio_app',c.oid,'DELETE') AS "canDelete",
        has_column_privilege('ordinatio_app','ordinatio_operator_action_idempotency','request_hash','UPDATE') AS "canUpdateHash",
        has_column_privilege('ordinatio_app','ordinatio_operator_action_idempotency','available_at','UPDATE') AS "canUpdateAvailableAt",
        has_column_privilege('ordinatio_app','ordinatio_operator_action_idempotency','terminal_at','UPDATE') AS "canUpdateTerminalAt",
        has_column_privilege('ordinatio_app','ordinatio_operator_action_idempotency','state','INSERT') AS "canInsertState",
        has_column_privilege('ordinatio_app','ordinatio_operator_action_idempotency','terminal_at','INSERT') AS "canInsertTerminalAt",
        has_column_privilege('ordinatio_app','ordinatio_operator_action_idempotency','operation_id','INSERT') AS "canInsertOperationId",
        has_column_privilege('ordinatio_app','ordinatio_operator_action_idempotency','response_payload','INSERT') AS "canInsertResponsePayload"
       FROM pg_class c WHERE c.relname='ordinatio_operator_action_idempotency'`);
    expect(metadata.rows[0]).toEqual({rls:true,forced:true,canDelete:false,canUpdateHash:false,canUpdateAvailableAt:true,
      canUpdateTerminalAt:false,canInsertState:false,canInsertTerminalAt:false,canInsertOperationId:false,canInsertResponsePayload:false});
  });

  it("enforces tenant isolation in PostgreSQL for a non-superuser application role", async () => {
    const isolatedRunId = `tenant-isolation-${crypto.randomUUID()}`;
    const isolatedRun: RunRecord = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    await store.saveRun(isolatedRun, { id: "tenant-isolation-event", runId: isolatedRunId, sequence: 1, type: "run.created", occurredAt: new Date().toISOString() });
    const otherTenantStore = new PostgresExecutionStore(appPool, "tenant-b");
    expect(await otherTenantStore.getRun(isolatedRunId)).toBeNull();
    expect(await otherTenantStore.listRecoverableRuns()).not.toContainEqual(expect.objectContaining({ id: isolatedRunId }));
    expect(await otherTenantStore.listEvents(isolatedRunId)).toHaveLength(0);
    expect(await otherTenantStore.listEventsPage(isolatedRunId,0,10)).toMatchObject({events:[],hasMore:false,nextAfterSequence:null});
    expect(await otherTenantStore.getJournalCheckpoint(isolatedRunId)).toEqual({sequence:0,eventId:null});
    await store.beginCapability(`${isolatedRunId}:tenant-receipt`,isolatedRunId,"tenant-receipt","tenant-hash",1);
    expect(await otherTenantStore.getCapabilityReceipt(`${isolatedRunId}:tenant-receipt`)).toBeNull();
    await expect(otherTenantStore.beginCapability(`${isolatedRunId}:foreign`, isolatedRunId, "foreign", "hash", 1)).rejects.toThrow();
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });

  it("delivers transactional outbox events in per-run order and fences stale claims", async () => {
    const outbox=new PostgresExecutionOutboxStore(appPool,"tenant-a");
    const isolatedRunId=`outbox-order-${crypto.randomUUID()}`;
    const isolatedRun:RunRecord={...run,id:isolatedRunId,objective:{...run.objective,id:`obj-${isolatedRunId}`}};
    await store.appendRunEvent(isolatedRun,{id:`${isolatedRunId}-one`,runId:isolatedRunId,type:"run.created",occurredAt:new Date().toISOString()});
    await store.appendRunEvent({...isolatedRun,updatedAt:new Date(Date.now()+1).toISOString()},
      {id:`${isolatedRunId}-two`,runId:isolatedRunId,type:"run.started",occurredAt:new Date().toISOString()});
    await store.appendRunEvent({...isolatedRun,updatedAt:new Date(Date.now()+2).toISOString(),status:"succeeded"},
      {id:`${isolatedRunId}-three`,runId:isolatedRunId,type:"run.succeeded",occurredAt:new Date().toISOString()});
    const first=await outbox.claimOutboxBatch("outbox-worker-a",10,30_000);
    expect(first).toHaveLength(1);
    expect(first[0]?.event.sequence).toBe(1);
    expect(await outbox.claimOutboxBatch("outbox-worker-b",10,30_000)).toHaveLength(0);
    expect(await outbox.acknowledgeOutbox(first[0]!)).toBe(true);
    const second=await outbox.claimOutboxBatch("outbox-worker-b",10,30_000);
    expect(second).toHaveLength(1);
    expect(second[0]?.event.sequence).toBe(2);
    expect(await outbox.retryOutbox(second[0]!,0,"temporary publisher failure")).toBe(true);
    const reclaimed=await outbox.claimOutboxBatch("outbox-worker-c",10,30_000);
    expect(reclaimed).toHaveLength(1);
    expect(BigInt(reclaimed[0]!.claimGeneration)).toBeGreaterThan(BigInt(second[0]!.claimGeneration));
    expect(await outbox.acknowledgeOutbox(second[0]!)).toBe(false);
    expect(await outbox.acknowledgeOutbox(reclaimed[0]!)).toBe(true);
    const third=await outbox.claimOutboxBatch("outbox-worker-d",10,30_000);
    expect(third).toHaveLength(1);
    expect(third[0]?.event.sequence).toBe(3);
    await pool.query("UPDATE ordinatio_execution_outbox SET lease_expires_at=NOW()-INTERVAL '1 second' WHERE event_id=$1",[third[0]!.event.id]);
    const expiredReclaim=await outbox.claimOutboxBatch("outbox-worker-e",10,30_000);
    expect(expiredReclaim).toHaveLength(1);
    expect(BigInt(expiredReclaim[0]!.claimGeneration)).toBeGreaterThan(BigInt(third[0]!.claimGeneration));
    expect(await outbox.acknowledgeOutbox(third[0]!)).toBe(false);
    expect(await outbox.acknowledgeOutbox(expiredReclaim[0]!)).toBe(true);
    const rows=await pool.query<{published:number;total:number}>(
      `SELECT COUNT(*) FILTER(WHERE published_at IS NOT NULL)::integer AS published,
              COUNT(*)::integer AS total FROM ordinatio_execution_outbox WHERE run_id=$1`,[isolatedRunId]);
    expect(rows.rows[0]).toEqual({published:3,total:3});
    await pool.query("DELETE FROM ordinatio_runs WHERE id=$1",[isolatedRunId]);
  });

  it("rolls back execution snapshot and journal when the outbox insert fails", async () => {
    const isolatedRunId=`outbox-atomicity-${crypto.randomUUID()}`;
    const isolatedRun:RunRecord={...run,id:isolatedRunId,objective:{...run.objective,id:`obj-${isolatedRunId}`}};
    await store.appendRunEvent(isolatedRun,{id:`${isolatedRunId}-created`,runId:isolatedRunId,type:"run.created",occurredAt:isolatedRun.createdAt});
    const trigger="gap011b_fail_outbox_insert";
    const fn="gap011b_fail_outbox_insert_fn";
    await pool.query(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $gap011b$ BEGIN RAISE EXCEPTION 'injected outbox insert failure'; END $gap011b$`);
    await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON ordinatio_execution_outbox FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    const nextRun={...isolatedRun,updatedAt:new Date(Date.now()+1000).toISOString(),status:"succeeded" as const};
    try {
      await expect(store.appendRunEvent(nextRun,{
        id:`${isolatedRunId}-succeeded`,runId:isolatedRunId,type:"run.succeeded",occurredAt:nextRun.updatedAt,
      })).rejects.toThrow(/injected outbox insert failure/i);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON ordinatio_execution_outbox`);
      await pool.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
    const persisted=await store.getRun(isolatedRunId);
    expect(persisted?.status).toBe("running");
    expect((await store.listEvents(isolatedRunId)).map(item=>item.type)).toEqual(["run.created"]);
    const counts=await pool.query<{journal:number;outbox:number}>(
      `SELECT
        (SELECT COUNT(*)::integer FROM ordinatio_execution_events WHERE run_id=$1) AS journal,
        (SELECT COUNT(*)::integer FROM ordinatio_execution_outbox WHERE run_id=$1) AS outbox`,[isolatedRunId]);
    expect(counts.rows[0]).toEqual({journal:1,outbox:1});
    await pool.query("DELETE FROM ordinatio_runs WHERE id=$1",[isolatedRunId]);
  });

  it("enforces tenant RLS and immutable outbox identity for the runtime role", async () => {
    const isolatedRunId=`outbox-rls-${crypto.randomUUID()}`;
    const isolatedRun:RunRecord={...run,id:isolatedRunId,objective:{...run.objective,id:`obj-${isolatedRunId}`}};
    await store.appendRunEvent(isolatedRun,{id:`${isolatedRunId}-event`,runId:isolatedRunId,type:"run.created",occurredAt:new Date().toISOString()});
    const metadata=await pool.query<{rls:boolean;forced:boolean;canDelete:boolean}>(
      `SELECT c.relrowsecurity AS rls,c.relforcerowsecurity AS forced,
        has_table_privilege('ordinatio_app',c.oid,'DELETE') AS "canDelete"
       FROM pg_class c WHERE c.relname='ordinatio_execution_outbox'`);
    expect(metadata.rows[0]).toEqual({rls:true,forced:true,canDelete:false});
    const runtimeClient=await appPool.connect();
    try {
      await runtimeClient.query("SELECT set_config('ordinatio.tenant_id',$1,false)",["tenant-a"]);
      await expect(runtimeClient.query(
        "UPDATE ordinatio_execution_outbox SET event_sequence=999 WHERE event_id=$1",[`${isolatedRunId}-event`],
      )).rejects.toThrow(/immutable/i);
      await expect(runtimeClient.query(
        "DELETE FROM ordinatio_execution_outbox WHERE event_id=$1",[`${isolatedRunId}-event`],
      )).rejects.toThrow();
    } finally {
      await runtimeClient.query("SELECT set_config('ordinatio.tenant_id','',false)");
      runtimeClient.release();
    }
    const otherTenant=new PostgresExecutionOutboxStore(appPool,"tenant-b");
    expect(await otherTenant.claimOutboxBatch("tenant-b-worker",10,30_000)).toHaveLength(0);
    await pool.query("DELETE FROM ordinatio_runs WHERE id=$1",[isolatedRunId]);
  });

  it("fences PostgreSQL snapshot and journal writes with the active lease token", async () => {
    const fencedRunId = `lease-fence-${crypto.randomUUID()}`;
    const fencedRun: RunRecord = { ...run, id: fencedRunId, objective: { ...run.objective, id: `obj-${fencedRunId}` } };
    await store.appendRunEvent(fencedRun, { id: "lease-created", runId: fencedRunId, type: "run.created", occurredAt: new Date().toISOString() });
    const lease = await store.acquireLease(fencedRunId, "worker-fence", 10_000);
    expect(lease).not.toBeNull();
    const nextRun = { ...fencedRun, updatedAt: new Date(Date.now() + 1).toISOString() };
    await store.appendRunEvent(nextRun, { id: "lease-started", runId: fencedRunId, type: "run.started", occurredAt: nextRun.updatedAt }, lease!);
    expect((await store.listEvents(fencedRunId)).map((item) => item.type)).toEqual(["run.created", "run.started"]);
    expect(await store.releaseLease(lease!)).toBe(true);
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [fencedRunId]);
  });

  it("persists matching snapshot version metadata in the row and JSON payload", async () => {
    await store.appendRunEvent(run, { id: "snapshot-version-event", runId, type: "run.created", occurredAt: new Date().toISOString() });
    const result = await pool.query<{ snapshot_version: number; embedded_version: number }>(
      "SELECT snapshot_version, (snapshot ->> 'schemaVersion')::integer AS embedded_version FROM ordinatio_runs WHERE id = $1", [runId],
    );
    expect(result.rows[0]).toEqual({ snapshot_version: 1, embedded_version: 1 });
    expect((await store.getRun(runId))?.schemaVersion).toBe(1);
  });

  it("backfills legacy journal rows without changing event identity or sequence", async () => {
    const result = await pool.query<{
      id: string; sequence: string; schema_version: number; actor_type: string;
      subject_type: string; subject_id: string; recorded_at: Date;
    }>(
      `SELECT id, sequence, schema_version, actor_type, subject_type, subject_id, recorded_at
       FROM ordinatio_execution_events WHERE id = $1`,
      [`legacy-event-${legacyRunId}`],
    );
    expect(result.rows[0]).toMatchObject({
      id: `legacy-event-${legacyRunId}`, sequence: "1", schema_version: 1,
      actor_type: "runtime", subject_type: "step", subject_id: "legacy-step",
    });
    expect(result.rows[0]?.recorded_at).toBeInstanceOf(Date);
  });

  it("makes event identity idempotent and rejects content collisions", async () => {
    const isolatedRunId = `event-idempotency-${crypto.randomUUID()}`;
    const isolatedRun: RunRecord = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    const event = {
      id: `${isolatedRunId}-event`, runId: isolatedRunId, type: "run.created" as const,
      occurredAt: new Date().toISOString(), correlationId: "correlation-a",
      actor: { type: "application" as const, id: "integration-test" },
      subject: { type: "run" as const, id: isolatedRunId },
    };
    const first = await store.appendRunEvent(isolatedRun, event);
    const duplicate = await store.appendRunEvent(isolatedRun, event);
    expect(duplicate).toEqual(first);
    expect((await store.listEvents(isolatedRunId)).map((item) => item.sequence)).toEqual([1]);
    await expect(store.appendRunEvent(isolatedRun, { ...event, payload: { changed: true } })).rejects.toThrow(/event id collision/i);
    expect((await store.listEvents(isolatedRunId)).map((item) => item.sequence)).toEqual([1]);
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });

  it("enforces append-only journal permissions for the runtime role", async () => {
    const isolatedRunId = `append-only-${crypto.randomUUID()}`;
    const isolatedRun: RunRecord = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    const eventId = `${isolatedRunId}-event`;
    await store.appendRunEvent(isolatedRun, { id: eventId, runId: isolatedRunId, type: "run.created", occurredAt: new Date().toISOString() });
    const grants = await pool.query<{ event_update: boolean; event_delete: boolean; run_delete: boolean }>(
      `SELECT
        has_table_privilege('ordinatio_app', 'ordinatio_execution_events', 'UPDATE') AS event_update,
        has_table_privilege('ordinatio_app', 'ordinatio_execution_events', 'DELETE') AS event_delete,
        has_table_privilege('ordinatio_app', 'ordinatio_runs', 'DELETE') AS run_delete`,
    );
    expect(grants.rows[0]).toEqual({ event_update: false, event_delete: false, run_delete: false });
    await expect(appPool.query("UPDATE ordinatio_execution_events SET event_type='run.failed' WHERE id=$1", [eventId])).rejects.toThrow();
    await expect(appPool.query("DELETE FROM ordinatio_execution_events WHERE id=$1", [eventId])).rejects.toThrow();
    await expect(appPool.query("DELETE FROM ordinatio_runs WHERE id=$1", [isolatedRunId])).rejects.toThrow();
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });

  it("serializes concurrent writes and rejects stale event sequence numbers", async () => {
    const isolatedRunId = `concurrent-save-${crypto.randomUUID()}`;
    const isolatedRun: RunRecord = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    const isolatedEvent = (sequence: number, id: string): ExecutionEvent => ({
      id, runId: isolatedRunId, sequence, type: "run.started", occurredAt: new Date().toISOString(),
    });
    await store.saveRun(isolatedRun, { ...isolatedEvent(1, "event-1"), type: "run.created" });
    const attempts = await Promise.allSettled([
      store.saveRun({ ...isolatedRun, updatedAt: new Date().toISOString() }, isolatedEvent(2, "event-2a")),
      store.saveRun({ ...isolatedRun, updatedAt: new Date().toISOString() }, isolatedEvent(2, "event-2b")),
    ]);
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((item) => item.status === "rejected")).toHaveLength(1);
    const history = await store.listEvents(isolatedRunId);
    expect(history.map((item) => item.sequence)).toEqual([1, 2]);
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });

  it("atomically allocates event sequences for concurrent appends", async () => {
    const isolatedRunId = `concurrent-append-${crypto.randomUUID()}`;
    const isolatedRun: RunRecord = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    const appended = await Promise.all([
      store.appendRunEvent(isolatedRun, { id: `${isolatedRunId}-a`, runId: isolatedRunId, type: "run.created", occurredAt: new Date().toISOString() }),
      store.appendRunEvent(isolatedRun, { id: `${isolatedRunId}-b`, runId: isolatedRunId, type: "run.started", occurredAt: new Date().toISOString() }),
    ]);
    expect(appended.map((item) => item.sequence).sort((a, b) => a - b)).toEqual([1, 2]);
    const history = await store.listEvents(isolatedRunId);
    expect(history.map((item) => item.sequence)).toEqual([1, 2]);
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });

  it("allows one concurrent worker lease and supports heartbeat and safe release", async () => {
    const claims = await Promise.all([store.acquireLease(runId, "worker-a", 30000), store.acquireLease(runId, "worker-b", 30000)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const lease = claims.find(Boolean)!;
    expect(await store.renewLease(lease, 60000)).not.toBeNull();
    expect(await store.releaseLease(lease)).toBe(true);
    expect(await store.renewLease(lease, 60000)).toBeNull();
  });

  it("persists capability receipts and enforces payload integrity", async () => {
    const key = `${runId}:integration-step`;
    const first = await store.beginCapability(key, runId, "integration-step", "hash-a", 1);
    expect(first.created).toBe(true);
    const duplicate = await store.beginCapability(key, runId, "integration-step", "hash-a", 1);
    expect(duplicate.created).toBe(false);
    expect(duplicate.receipt.status).toBe("started");
    await expect(store.beginCapability(key, runId, "integration-step", "hash-b", 1)).rejects.toThrow(/integrity mismatch/i);
    const result = { output: { externalId: "receipt-1" }, summary: "Persisted" };
    await store.completeCapability(key, 1, result);
    expect(await store.getCapabilityReceipt(key)).toMatchObject({ status: "completed", result });
    const receiptEvents=(await store.listEvents(runId)).filter(item=>
      item.subject?.type==="receipt" && item.subject.id===key);
    expect(receiptEvents.map(item=>item.type)).toEqual(["receipt.started","receipt.completed"]);
    const receiptOutbox=await pool.query<{count:number}>(
      "SELECT COUNT(*)::integer AS count FROM ordinatio_execution_outbox WHERE run_id=$1 AND event_id=ANY($2::text[])",
      [runId,receiptEvents.map(item=>item.id)]);
    expect(receiptOutbox.rows[0]?.count).toBe(2);
  });

  it("recovers a completed receipt after a crash before step success is journaled", async () => {
    const isolatedRunId = `receipt-crash-${crypto.randomUUID()}`;
    const step = {
      id: "send", description: "Send external message", capability: "message.send",
      input: { recipient: "customer-1" }, dependsOn: [], risk: "low" as const, requiresApproval: false,
    };
    const timestamp = new Date().toISOString();
    const inFlight: RunRecord = {
      ...run,
      id: isolatedRunId,
      objective: { ...run.objective, id: `obj-${isolatedRunId}` },
      plan: { objectiveId: `obj-${isolatedRunId}`, rationale: "Receipt crash recovery", steps: [step] },
      status: "running",
      steps: [{ step, status: "running", attempt: 1 }],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await store.appendRunEvent(inFlight, {
      id: `started-${isolatedRunId}`, runId: isolatedRunId, type: "step.started",
      occurredAt: timestamp, stepId: "send",
    });
    const key = `${isolatedRunId}:send`;
    const result = { output: { providerId: "pg-provider-123" }, summary: "Accepted" };
    await store.beginCapability(key, isolatedRunId, "send", hashCapabilityPayload(step.input), 1);
    await store.completeCapability(key, 1, result);
    let eventNumber = 0;
    const recoveryWorker = new WorkerRuntime({ store, workerId: "receipt-recovery-worker", leaseDurationMs: 30_000 });
    const recovered = await recoveryWorker.recoverRunsOnStartup({
      now: () => new Date(Date.parse(timestamp) + 5000),
      createId: () => `recovered-${isolatedRunId}-${++eventNumber}`,
    });
    const target = recovered.find((item) => item.id === isolatedRunId);
    expect(target).toBeDefined();
    expect(target?.steps[0]).toMatchObject({ status: "succeeded", attempt: 1, result });
    expect((await store.getRun(isolatedRunId))?.steps[0]).toMatchObject({ status: "succeeded", result });
    expect(await store.getCapabilityReceipt(key, 1)).toMatchObject({ status: "completed", result });
    const recoveryHistory = await store.listEvents(isolatedRunId);
    expect(recoveryHistory.find(event => event.type === "run.recovered")).toMatchObject({
      type: "run.recovered",
      payload: { recoveredCompletedStepIds: ["send"], interruptedStepIds: [], automaticRetry: false },
    });
    expect(recoveryHistory.at(-1)?.type).toBe("recovery.completed");
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });


  it("reconstructs PostgreSQL evidence after a crash between receipt completion and evidence append", async () => {
    const isolatedRunId = `evidence-crash-${crypto.randomUUID()}`;
    const objective = {
      id: `obj-${isolatedRunId}`, tenantId: "tenant-a",
      description: "Send a customer notification",
      successCriteria: ["The customer notification was accepted"],
      requestedBy: "integration-test",
    };
    const step = {
      id: "send", description: "Send customer notification", capability: "message.send",
      input: { recipient: "customer-42", message: "Your order is ready" },
      dependsOn: [], risk: "low" as const, requiresApproval: false,
    };
    const plan = {
      objectiveId: objective.id, rationale: "Send one notification and verify its receipt.",
      steps: [step],
    };
    let capabilityExecutions = 0;
    const timestamp = new Date().toISOString();
    const crashedSnapshot: RunRecord = {
      schemaVersion: 1, id: isolatedRunId, objective, plan, status: "running",
      steps: [{ step, status: "running", attempt: 1 }],
      createdAt: timestamp, updatedAt: timestamp,
    };
    await store.appendRunEvent(crashedSnapshot, {
      id: `created-${isolatedRunId}`, runId: isolatedRunId,
      type: "run.created", occurredAt: timestamp,
    });
    const capability = {
      id: "message.send", description: "Send customer notification", risk: "low" as const,
      async execute() {
        capabilityExecutions += 1;
        return { output: { providerMessageId: "unexpected-replay" }, summary: "Must not execute again." };
      },
    };
    const policyContext = capabilityPolicyRequest(objective.requestedBy, capability);
    const planHash = hashCapabilityPayload(plan as unknown as Record<string, unknown>);
    const approvedSteps = [{
      stepId: step.id, capability: capability.id, effectiveRisk: "low",
      requiredPermissions: [], policyId: "message-send-grant", policyContext,
    }];
    const bindingHash = hashCapabilityPayload({
      tenantId: objective.tenantId, principal: objective.requestedBy, planHash, approvedSteps,
    } as unknown as Record<string, unknown>);
    await store.appendRunEvent(crashedSnapshot, {
      id: `awaiting-${isolatedRunId}`, runId: isolatedRunId,
      type: "run.awaiting_approval", occurredAt: timestamp, payload: { stepIds: [step.id] },
    });
    await store.appendRunEvent(crashedSnapshot, {
      id: `approved-${isolatedRunId}`, runId: isolatedRunId,
      type: "run.approved", occurredAt: timestamp,
      payload: { planHash, stepIds: [step.id], bindingHash, approverId: "integration-operator", policyBound: true },
    });
    await store.appendRunEvent(crashedSnapshot, {
      id: `started-${isolatedRunId}`, runId: isolatedRunId,
      type: "step.started", occurredAt: timestamp, stepId: step.id,
    });

    const receiptKey = `${isolatedRunId}:${step.id}`;
    const capabilityResult = {
      output: { providerMessageId: "provider-message-987", accepted: true },
      summary: "Provider accepted the customer notification.",
    };
    await store.beginCapability(
      receiptKey, isolatedRunId, step.id, hashCapabilityPayload(step.input), 1,
    );
    await store.completeCapability(receiptKey, 1, capabilityResult);

    // Simulate process death at the exact boundary: durable receipt exists,
    // but the separate evidence ledger has not yet received its artifact.
    const evidenceStore = new PostgresEvidenceStore(appPool, "tenant-a");
    expect(await evidenceStore.listArtifacts(isolatedRunId)).toEqual([]);

    const recoveryWorker = new WorkerRuntime({
      store, workerId: `evidence-recovery-${isolatedRunId}`, leaseDurationMs: 30_000,
    });
    const recovered = await recoveryWorker.recoverRunsOnStartup({
      now: () => new Date(Date.parse(timestamp) + 5_000),
      createId: (() => { let n=0; return () => `recovered-${isolatedRunId}-${++n}`; })(),
    });
    expect(recovered.some((item) => item.id === isolatedRunId)).toBe(true);
    expect((await store.getRun(isolatedRunId))?.steps[0]).toMatchObject({
      status: "succeeded", attempt: 1, result: capabilityResult,
    });

    const resumed = await new Orchestrator({
      planner: { async createPlan() { return plan; } },
      evaluator: {
        async evaluate(_objective, _plan, _results, evidence) {
          const artifact = evidence?.find((item) => item.runId === isolatedRunId && item.stepId === step.id);
          return {
            passed: Boolean(artifact),
            satisfiedCriteria: artifact ? ["The customer notification was accepted"] : [],
            unmetCriteria: artifact ? [] : ["The customer notification was accepted"],
            explanation: artifact
              ? "The recovered capability receipt was persisted as evidence."
              : "No evidence artifact was available after recovery.",
            ...(artifact ? { evidenceByCriterion: { "The customer notification was accepted": [artifact.id] } } : {}),
          };
        },
      },
      capabilities: [capability],
      approvalGate: { async requestApproval() { return true; } },
      policyEngine: new StaticPolicyEngine([{
        id: "message-send-grant", principal: objective.requestedBy, capability: "message.send",
        permissions: [], maxRisk: "low", allowedSideEffects: ["irreversible"],
      }]),
      store, evidenceStore,
      createId: (() => { let n = 0; return () => `resume-${isolatedRunId}-${++n}`; })(),
    }).resume(isolatedRunId);

    expect(resumed.status).toBe("succeeded");
    expect(resumed.evaluation?.evidenceByCriterion?.["The customer notification was accepted"])
      .toEqual(["send::attempt-1::capability-output"]);
    expect(capabilityExecutions).toBe(0);
    const artifacts = await evidenceStore.listArtifacts(isolatedRunId, step.id);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      id: "send::attempt-1::capability-output",
      tenantId: "tenant-a", runId: isolatedRunId, stepId: step.id, attempt: 1,
      source: { type: "capability_output", identity: "message.send" },
      payload: {
        output: { providerMessageId: "provider-message-987", accepted: true },
        summary: "Provider accepted the customer notification.",
      },
    });
    expect(await store.getCapabilityReceipt(receiptKey, 1)).toMatchObject({
      status: "completed", result: capabilityResult,
    });
    expect((await store.listEvents(isolatedRunId)).filter((event) => event.type === "evidence.recorded"))
      .toHaveLength(1);

    // A newly constructed adapter reads the same durable database state after recovery.
    const restartedEvidenceStore = new PostgresEvidenceStore(appPool, "tenant-a");
    expect(await restartedEvidenceStore.listArtifacts(isolatedRunId, step.id)).toEqual(artifacts);
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });

  it("recovers and resumes a dependent objective across a PostgreSQL worker restart", async () => {
    const isolatedRunId = `e2e-restart-${crypto.randomUUID()}`;
    const objective = {
      id: `obj-${isolatedRunId}`,
      tenantId: "tenant-a",
      description: "Prepare and validate a launch brief",
      successCriteria: ["The launch brief contains verified research"],
      requestedBy: "integration-test",
    };
    let firstExecutions = 0;
    let secondExecutions = 0;
    const registry = new CapabilityRegistry([
      {
        id: "research.fetch", version: "1.0.0", description: "Fetch market research",
        inputSchema: { type: "object", additionalProperties: true },
        outputSchema: { type: "object", additionalProperties: true },
        sideEffect: "read_only", idempotencySupport: "native", timeoutMs: 2_000, risk: "low",
        async execute() {
          firstExecutions += 1;
          return { output: { evidence: ["source-a", "source-b"] }, summary: "Research completed" };
        },
      },
      {
        id: "launch.compose", version: "1.0.0", description: "Compose launch brief",
        inputSchema: { type: "object", additionalProperties: true },
        outputSchema: { type: "object", additionalProperties: true },
        sideEffect: "reversible", idempotencySupport: "native", timeoutMs: 2_000, risk: "high",
        async execute(_input, context) {
          secondExecutions += 1;
          const research = context.completedSteps.get("research");
          return {
            output: { brief: "Launch brief", researchEvidence: research?.output.evidence ?? [] },
            summary: "Launch brief composed",
          };
        },
      },
    ]);
    const researchStep = {
      id: "research", description: "Fetch market research", capability: "research.fetch",
      capabilityVersion: "1.0.0", input: { market: "home services" }, dependsOn: [],
      risk: "low" as const, requiresApproval: false,
    };
    const composeStep = {
      id: "compose", description: "Compose launch brief", capability: "launch.compose",
      capabilityVersion: "1.0.0", input: { format: "concise" }, dependsOn: ["research"],
      risk: "high" as const, requiresApproval: true,
    };
    const plan = {
      objectiveId: objective.id,
      rationale: "Research must complete before the launch brief is composed.",
      steps: [researchStep, composeStep],
    };
    const grants = [
      {
        id: "research-grant", principal: objective.requestedBy, capability: "research.fetch",
        permissions: [], maxRisk: "low" as const, allowedSideEffects: ["read_only" as const],
      },
      {
        id: "compose-grant", principal: objective.requestedBy, capability: "launch.compose",
        permissions: [], maxRisk: "high" as const, requiresApproval: true,
        allowedSideEffects: ["reversible" as const],
      },
    ];
    const policyEngine = new StaticPolicyEngine(grants);
    const composeRegistration = registry.resolve("launch.compose", "1.0.0");
    const composePolicyContext = capabilityPolicyRequest(objective.requestedBy, composeRegistration);
    const planHash = hashCapabilityPayload(plan as unknown as Record<string, unknown>);
    const approvedSteps = [{
      stepId: "compose",
      capability: "launch.compose",
      effectiveRisk: "high",
      requiredPermissions: [],
      policyId: "compose-grant",
      policyContext: composePolicyContext,
    }];
    const bindingHash = hashCapabilityPayload({
      tenantId: objective.tenantId, principal: objective.requestedBy, planHash, approvedSteps,
    } as unknown as Record<string, unknown>);

    const timestamp = new Date().toISOString();
    const inFlight: RunRecord = {
      schemaVersion: 1,
      id: isolatedRunId,
      objective,
      plan,
      status: "running",
      steps: [
        { step: researchStep, status: "running", attempt: 1 },
        { step: composeStep, status: "pending" },
      ],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await store.appendRunEvent(inFlight, {
      id: `created-${isolatedRunId}`, runId: isolatedRunId,
      type: "run.created", occurredAt: timestamp,
    });
    await store.appendRunEvent(inFlight, {
      id: `awaiting-${isolatedRunId}`, runId: isolatedRunId,
      type: "run.awaiting_approval", occurredAt: timestamp,
      payload: { stepIds: ["compose"] },
    });
    await store.appendRunEvent(inFlight, {
      id: `approved-${isolatedRunId}`, runId: isolatedRunId,
      type: "run.approved", occurredAt: timestamp,
      payload: {
        planHash, stepIds: ["compose"], bindingHash,
        approverId: "operator-verified", policyBound: true,
      },
    });
    await store.appendRunEvent(inFlight, {
      id: `started-${isolatedRunId}`, runId: isolatedRunId,
      type: "step.started", occurredAt: timestamp, stepId: "research",
    });
    const receiptKey = `${isolatedRunId}:research`;
    const researchResult = {
      output: { evidence: ["source-a", "source-b"] },
      summary: "Research completed",
    };
    await store.beginCapability(
      receiptKey, isolatedRunId, "research", hashCapabilityPayload(researchStep.input), 1,
    );
    await store.completeCapability(receiptKey, 1, researchResult);

    // A crashed process may still own an unexpired lease when this process starts.
    const abandonedLease = await store.acquireLease(isolatedRunId, `crashed-worker-${isolatedRunId}`, 30_000);
    expect(abandonedLease).not.toBeNull();
    const recoveryWorkers = [
      new WorkerRuntime({ store, workerId: `recovery-worker-a-${isolatedRunId}`, leaseDurationMs: 30_000 }),
      new WorkerRuntime({ store, workerId: `recovery-worker-b-${isolatedRunId}`, leaseDurationMs: 30_000 }),
    ];
    const startupRecoveries = await Promise.all(recoveryWorkers.map((recoveryWorker) =>
      recoveryWorker.recoverRunsOnStartup(),
    ));
    expect(startupRecoveries.flat().some((item) => item.id === isolatedRunId)).toBe(false);

    // Expire the crashed worker's lease explicitly. Wall-clock sleeps made this
    // integration assertion flaky under concurrent CI load.
    await pool.query(
      "UPDATE ordinatio_worker_leases SET expires_at=NOW()-INTERVAL '1 second' WHERE run_id=$1 AND lease_token=$2",
      [isolatedRunId, abandonedLease!.token],
    );
    const worker = new WorkerRuntime({ store, workerId: `restart-worker-${isolatedRunId}`, leaseDurationMs: 30_000 });
    const claim = await worker.claimNext();
    const recoveredRun = await store.getRun(isolatedRunId);
    expect(recoveredRun?.steps[0]).toMatchObject({
      status: "succeeded", attempt: 1, result: researchResult,
    });
    expect(recoveredRun?.steps[1]?.status).toBe("pending");
    expect((await store.listEvents(isolatedRunId)).filter((event) => event.type === "run.recovered")).toHaveLength(1);
    expect(claim?.run.id).toBe(isolatedRunId);
    const competingLease = await store.acquireLease(isolatedRunId, "competing-worker", 30_000);
    expect(competingLease).toBeNull();

    const planner: Planner = { async createPlan() { return plan; } };
    const evaluator: Evaluator = {
      async evaluate(_objective, _plan, results) {
        const evidence = results.get("research")?.output.evidence;
        const brief = results.get("compose")?.output.brief;
        const passed = Array.isArray(evidence) && evidence.length === 2 &&
          brief === "Launch brief";
        return {
          passed,
          satisfiedCriteria: passed ? ["The launch brief contains verified research"] : [],
          unmetCriteria: passed ? [] : ["The launch brief contains verified research"],
          explanation: passed ? "Research evidence was carried into the launch brief." : "Required evidence is missing.",
        };
      },
    };
    const orchestrator = new Orchestrator({
      planner, evaluator, capabilityRegistry: registry, policyEngine,
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-verified" }; } },
      store,
    });
    const completed = await worker.executeClaim(claim!, orchestrator);
    expect(completed.status).toBe("succeeded");
    expect(completed.evaluation?.passed).toBe(true);
    expect(completed.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
    expect(firstExecutions).toBe(0);
    expect(secondExecutions).toBe(1);
    expect(await store.getCapabilityReceipt(receiptKey, 1)).toMatchObject({
      status: "completed", result: researchResult,
    });
    expect(await store.getCapabilityReceipt(`${isolatedRunId}:compose`, 1)).toMatchObject({
      status: "completed",
    });
    expect((await store.getRun(isolatedRunId))?.status).toBe("succeeded");
    const history = await store.listEvents(isolatedRunId);
    expect(history.at(-1)?.type).toBe("run.succeeded");
    expect(history.map((event) => event.sequence)).toEqual(
      Array.from({ length: history.length }, (_, index) => index + 1),
    );
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });

  it("boots a fresh reference host, recovers persisted work, and submits a new objective", async () => {
    const recoveredRunId = `reference-host-recovery-${crypto.randomUUID()}`;
    const researchStep = {
      id: "research", description: "Fetch market evidence", capability: "research.fetch",
      capabilityVersion: "1.0.0", input: { query: "home services" }, dependsOn: [],
      risk: "low" as const, requiresApproval: false,
    };
    const composeStep = {
      id: "compose", description: "Compose research brief", capability: "brief.compose",
      capabilityVersion: "1.0.0", input: { title: "Market brief" }, dependsOn: ["research"],
      risk: "low" as const, requiresApproval: false,
    };
    const objective = {
      id: `objective-${recoveredRunId}`, tenantId: "tenant-a",
      description: "Prepare a verified market brief",
      successCriteria: ["The brief includes both research sources"],
      requestedBy: "reference-host-user",
    };
    const plan = {
      objectiveId: objective.id,
      rationale: "Research is required before the brief can be composed.",
      steps: [researchStep, composeStep],
    };
    const timestamp = new Date().toISOString();
    const interrupted: RunRecord = {
      schemaVersion: 1, id: recoveredRunId, objective, plan, status: "running",
      steps: [
        { step: researchStep, status: "running", attempt: 1 },
        { step: composeStep, status: "pending" },
      ],
      createdAt: timestamp, updatedAt: timestamp,
    };
    await store.appendRunEvent(interrupted, {
      id: `created-${recoveredRunId}`, runId: recoveredRunId,
      type: "run.created", occurredAt: timestamp,
    });
    await store.appendRunEvent(interrupted, {
      id: `started-${recoveredRunId}`, runId: recoveredRunId,
      type: "step.started", occurredAt: timestamp, stepId: "research",
    });
    const researchResult = {
      output: { evidence: ["source-one", "source-two"] },
      summary: "Research completed",
    };
    const receiptKey = `${recoveredRunId}:research`;
    await store.beginCapability(
      receiptKey, recoveredRunId, "research",
      hashCapabilityPayload(researchStep.input), 1,
    );
    await store.completeCapability(receiptKey, 1, researchResult);

    let researchExecutions = 0;
    let composeExecutions = 0;
    const capabilities: CapabilityRegistration[] = [
      {
        id: "research.fetch", version: "1.0.0", description: "Fetch market evidence",
        risk: "low", requiredPermissions: [], sideEffect: "read_only",
        idempotencySupport: "native", timeoutMs: 2_000,
        inputSchema: {
          type: "object", properties: { query: { type: "string" } },
          required: ["query"], additionalProperties: false,
        },
        outputSchema: {
          type: "object", properties: { evidence: { type: "array", items: { type: "string" } } },
          required: ["evidence"], additionalProperties: false,
        },
        async execute() {
          researchExecutions += 1;
          return { output: { evidence: ["new-source-one", "new-source-two"] }, summary: "Research fetched" };
        },
      },
      {
        id: "brief.compose", version: "1.0.0", description: "Compose market brief",
        risk: "low", requiredPermissions: [], sideEffect: "reversible",
        idempotencySupport: "native", timeoutMs: 2_000,
        inputSchema: {
          type: "object", properties: { title: { type: "string" } },
          required: ["title"], additionalProperties: false,
        },
        outputSchema: {
          type: "object",
          properties: { brief: { type: "string" }, evidence: { type: "array", items: { type: "string" } } },
          required: ["brief", "evidence"], additionalProperties: false,
        },
        async execute(_input, context) {
          composeExecutions += 1;
          const evidence = context.completedSteps.get("research")?.output.evidence;
          return {
            output: { brief: "Market brief", evidence: Array.isArray(evidence) ? evidence : [] },
            summary: "Brief composed",
          };
        },
      },
    ];
    const planner: Planner = {
      async createPlan(input) {
        const planForObjective = {
          objectiveId: input.id,
          rationale: "Research is required before the brief can be composed.",
          steps: [
            { ...researchStep, input: { query: "home services" } },
            { ...composeStep, input: { title: "Market brief" } },
          ],
        };
        // Keep the planner's contract explicit for both recovered and fresh runs.
        expect(planForObjective.steps[0]?.input).toEqual({ query: "home services" });
        return planForObjective;
      },
    };
    const evaluator: Evaluator = {
      async evaluate(_objective, _plan, results) {
        const evidence = results.get("compose")?.output.evidence;
        const passed = Array.isArray(evidence) && evidence.length === 2;
        return {
          passed,
          satisfiedCriteria: passed ? ["The brief includes both research sources"] : [],
          unmetCriteria: passed ? [] : ["The brief includes both research sources"],
          explanation: passed ? "The brief includes verified research." : "Research evidence is missing.",
        };
      },
    };
    const policyEngine = new StaticPolicyEngine([
      {
        id: "research-read-v1", principal: "reference-host-user", capability: "research.fetch",
        permissions: [], maxRisk: "low", allowedSideEffects: ["read_only"],
      },
      {
        id: "brief-compose-v1", principal: "reference-host-user", capability: "brief.compose",
        permissions: [], maxRisk: "low", allowedSideEffects: ["reversible"],
      },
    ]);
    const host = createReferenceHost({
      identity: { subject: "reference-host-user", tenantIds: ["tenant-a"] },
      tenantId: "tenant-a",
      workerId: `reference-host-worker-${crypto.randomUUID()}`,
      createStore: (tenantId) => new PostgresExecutionStore(appPool, tenantId),
      capabilities,
      planner,
      evaluator,
      policyEngine,
      approvalGate: { async requestApproval() { return { approved: false, approverId: "unused" }; } },
      authorizeOperator: async () => true,
    });

    const startup = await host.start();
    expect(startup.recoveredRuns.map((item) => item.id)).toContain(recoveredRunId);
    const resumed = await host.executeNext();
    expect(resumed?.id).toBe(recoveredRunId);
    expect(resumed?.status).toBe("succeeded");
    expect(resumed?.evaluation?.passed).toBe(true);
    expect(researchExecutions).toBe(0);
    expect(composeExecutions).toBe(1);
    const recoveredHistory = await host.inspect(recoveredRunId);
    expect(recoveredHistory?.events.map((item) => item.type)).toContain("run.recovered");
    expect(recoveredHistory?.events.at(-1)?.type).toBe("run.succeeded");

    const freshObjective = await host.submit({
      id: `fresh-objective-${crypto.randomUUID()}`,
      description: "Prepare another market brief",
      successCriteria: ["The brief includes both research sources"],
    });
    expect(freshObjective.status).toBe("succeeded");
    expect(freshObjective.objective.tenantId).toBe("tenant-a");
    expect(freshObjective.objective.requestedBy).toBe("reference-host-user");
    expect(researchExecutions).toBe(1);
    expect(composeExecutions).toBe(2);

    await pool.query("DELETE FROM ordinatio_runs WHERE id = ANY($1::text[])", [
      [recoveredRunId, freshObjective.id],
    ]);
  });

  it("atomically reconciles the run snapshot, event journal, and capability receipt", async () => {
    const isolatedRunId = "reconcile-" + crypto.randomUUID();
    const step = {
      id: "send", description: "Send external action", capability: "provider.send", capabilityVersion: "1.0.0",
      input: { destination: "customer" }, dependsOn: [], risk: "low" as const, requiresApproval: false,
    };
    const interrupted: RunRecord = {
      ...run, id: isolatedRunId,
      objective: { ...run.objective, id: "obj-" + isolatedRunId },
      plan: { objectiveId: "obj-" + isolatedRunId, rationale: "Reconciliation integration", steps: [step] },
      status: "interrupted", steps: [{ step, status: "interrupted", attempt: 1 }],
    };
    await store.appendRunEvent(interrupted, {
      id: "created-" + isolatedRunId, runId: isolatedRunId, type: "run.created", occurredAt: interrupted.createdAt,
    });
    const key = isolatedRunId + ":send";
    const concurrency = new PostgresCapabilityConcurrencyStore(appPool, "tenant-a");
    await concurrency.setPolicy({
      tenantId: "tenant-a", capabilityId: "provider.send", capabilityVersion: "1.0.0",
      policy: { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 },
    });
    const reservation = await concurrency.reserve({
      tenantId: "tenant-a", capabilityId: "provider.send", capabilityVersion: "1.0.0",
      runId: isolatedRunId, stepId: "send", attempt: 1, kind: "forward",
      receiptKey: key, payloadHash: "payload-hash",
    });
    if (reservation.status !== "reserved") throw new Error("Expected concurrency reservation.");
    const activeSlot = await concurrency.activate(reservation.reservation);
    await concurrency.quarantine(activeSlot, "provider timeout");
    const result = { output: { providerId: "pg-123" }, summary: "Confirmed by operator" };
    const expectedRunUpdatedAt = interrupted.updatedAt;
    interrupted.steps[0] = { step, status: "succeeded", attempt: 1, result };
    interrupted.updatedAt = new Date().toISOString();
    await store.reconcileInterruptedStep(interrupted, {
      id: "reconciled-" + isolatedRunId, runId: isolatedRunId, type: "step.reconciled",
      occurredAt: interrupted.updatedAt, stepId: "send",
      payload: { outcome: "completed", operatorId: "operator-1", reason: "Provider record verified" },
    }, {
      key, runId: isolatedRunId, stepId: "send", attempt: 1, expectedRunUpdatedAt, outcome: "completed", result,
    });
    expect((await store.getRun(isolatedRunId))?.steps[0]).toMatchObject({ status: "succeeded", result });
    expect(await store.getCapabilityReceipt(key, 1)).toMatchObject({ status: "completed", result });
    const releasedSlot = await pool.query<{state:string;reconciled_by:string}>(
      "SELECT state,reconciled_by FROM ordinatio_execution_slots WHERE slot_id=$1",
      [activeSlot.slotId],
    );
    expect(releasedSlot.rows[0]).toEqual({ state: "released", reconciled_by: "operator-1" });
    expect((await store.listEvents(isolatedRunId)).at(-1)).toMatchObject({ type: "step.reconciled" });
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });

  it("atomically reconciles an uncertain compensation receipt and refuses active-worker races", async () => {
    const isolatedRunId = `saga-reconcile-${crypto.randomUUID()}`;
    const step = {
      id: "create", description: "Create external record", capability: "provider.create",
      input: { externalId: "x-1" }, dependsOn: [], risk: "low" as const, requiresApproval: false,
    };
    const sagaRun: RunRecord = {
      ...run, id: isolatedRunId,
      objective: { ...run.objective, id: `obj-${isolatedRunId}` },
      plan: { objectiveId: `obj-${isolatedRunId}`, rationale: "Saga reconciliation", steps: [step] },
      status: "failed",
      steps: [{ step, status: "succeeded", result: { output: { id: "x-1" }, summary: "Created" } }],
    };
    await store.appendRunEvent(sagaRun, {
      id: `created-${isolatedRunId}`, runId: isolatedRunId, type: "run.created", occurredAt: sagaRun.createdAt,
    });
    const key = `${isolatedRunId}:create:compensation`;
    const concurrency = new PostgresCapabilityConcurrencyStore(appPool, "tenant-a");
    await concurrency.setPolicy({
      tenantId: "tenant-a", capabilityId: "provider.cancel", capabilityVersion: "1.0.0",
      policy: { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 },
    });
    const reservation = await concurrency.reserve({
      tenantId: "tenant-a", capabilityId: "provider.cancel", capabilityVersion: "1.0.0",
      runId: isolatedRunId, stepId: "create::compensation", attempt: 1, kind: "compensation",
      receiptKey: key, payloadHash: "compensation-hash",
    });
    if (reservation.status !== "reserved") throw new Error("Expected compensation reservation.");
    const activeSlot = await concurrency.activate(reservation.reservation);
    await concurrency.quarantine(activeSlot, "provider timeout");

    const activeLease = await store.acquireLease(isolatedRunId, "saga-worker", 30_000);
    expect(activeLease).not.toBeNull();
    const expectedRunUpdatedAt = sagaRun.updatedAt;
    const result = { output: { cancelled: true }, summary: "Cancellation verified" };
    const update: CapabilityReceiptReconciliation = {
      key, runId: isolatedRunId, stepId: "create::compensation", attempt: 1,
      expectedRunUpdatedAt, outcome: "completed", result,
    };
    await expect(store.reconcileCompensationReceipt({
      id: `blocked-${isolatedRunId}`, runId: isolatedRunId,
      type: "saga.compensation.reconciled", occurredAt: new Date().toISOString(),
      stepId: "create", payload: { outcome: "completed", operatorId: "operator-1", reason: "Verified" },
    }, update)).rejects.toThrow(/worker lease is active/i);
    await store.releaseLease(activeLease!);

    await store.reconcileCompensationReceipt({
      id: `reconciled-${isolatedRunId}`, runId: isolatedRunId,
      type: "saga.compensation.reconciled", occurredAt: new Date().toISOString(),
      stepId: "create", payload: { outcome: "completed", operatorId: "operator-1", reason: "Verified" },
    }, update);
    expect(await store.getCapabilityReceipt(key, 1)).toMatchObject({ status: "completed", result });
    const releasedSlot = await pool.query<{state:string;reconciled_by:string}>(
      "SELECT state,reconciled_by FROM ordinatio_execution_slots WHERE slot_id=$1",
      [activeSlot.slotId],
    );
    expect(releasedSlot.rows[0]).toEqual({ state: "released", reconciled_by: "operator-1" });
    expect((await store.listEvents(isolatedRunId)).at(-1)).toMatchObject({
      type: "saga.compensation.reconciled", stepId: "create",
    });
    await expect(store.reconcileCompensationReceipt({
      id: `duplicate-${isolatedRunId}`, runId: isolatedRunId,
      type: "saga.compensation.reconciled", occurredAt: new Date().toISOString(),
      stepId: "create", payload: { outcome: "completed", operatorId: "operator-1", reason: "Duplicate" },
    }, update)).rejects.toThrow(/quarantined before operator reconciliation/i);
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });

  it("recovers a saga through PostgreSQL with exclusive leases and durable compensation receipts", async () => {
    const isolatedRunId = `pg-saga-recovery-${crypto.randomUUID()}`;
    const step = {
      id: "create", description: "Create external record", capability: "provider.create",
      capabilityVersion: "1.0.0", input: { externalId: "pg-record" }, dependsOn: [],
      risk: "low" as const, requiresApproval: false,
    };
    const sagaRun: RunRecord = {
      ...run, id: isolatedRunId,
      objective: { ...run.objective, id: `obj-${isolatedRunId}` },
      plan: { objectiveId: `obj-${isolatedRunId}`, rationale: "Postgres saga recovery", steps: [step] },
      status: "failed",
      steps: [{ step, status: "succeeded", result: { output: { id: "pg-record" }, summary: "Created" } }],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    await store.appendRunEvent(sagaRun, {
      id: `created-${isolatedRunId}`, runId: isolatedRunId,
      type: "run.created", occurredAt: sagaRun.createdAt,
    });
    sagaRun.updatedAt = new Date(Date.now() + 1).toISOString();
    await store.appendRunEvent(sagaRun, {
      id: `saga-started-${isolatedRunId}`, runId: isolatedRunId,
      type: "saga.started", occurredAt: sagaRun.updatedAt,
      payload: { trigger: "forward_failure", sagaAttempt: 1 },
    });

    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let executions = 0;
    const registry = new CapabilityRegistry([
      {
        id: "provider.create", version: "1.0.0", description: "Create provider record",
        inputSchema: { type: "object", additionalProperties: true },
        outputSchema: { type: "object", additionalProperties: true },
        sideEffect: "reversible", idempotencySupport: "native", timeoutMs: 2_000, risk: "low",
        compensationCapability: "provider.cancel",
        async execute() { return { output: { id: "unused" }, summary: "unused" }; },
      },
      {
        id: "provider.cancel", version: "1.0.0", description: "Cancel provider record",
        inputSchema: { type: "object", additionalProperties: true },
        outputSchema: { type: "object", additionalProperties: true },
        sideEffect: "reversible", idempotencySupport: "native", timeoutMs: 2_000, risk: "low",
        async execute() {
          executions += 1;
          enter();
          await gate;
          return { output: { cancelled: true }, summary: "Cancelled" };
        },
      },
    ]);
    const policyEngine = new StaticPolicyEngine([{
      id: "pg-recovery-policy", principal: "integration-test", capability: "provider.cancel",
      permissions: [], maxRisk: "low", allowedSideEffects: ["reversible"],
    }]);
    const dependencies = (workerId: string) => ({
      registry, policyEngine,
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-pg" }; } },
      workerId, leaseMs: 5_000,
    });
    const first = recoverInterruptedSagas(store, dependencies("pg-recovery-a"));
    await entered;
    const second = await recoverInterruptedSagas(store, dependencies("pg-recovery-b"));
    expect(second).toMatchObject([{ runId: isolatedRunId, status: "busy" }]);
    release();
    const firstResult = await first;
    expect(firstResult).toMatchObject([{ runId: isolatedRunId, status: "compensated" }]);
    expect(executions).toBe(1);
    expect(await store.getCapabilityReceipt(`${isolatedRunId}:create:compensation`, 1)).toMatchObject({ status: "completed" });
    expect((await store.listEvents(isolatedRunId)).at(-1)?.type).toBe("recovery.completed");
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [isolatedRunId]);
  });

  it("persists approval decisions in the dedicated decision table", async () => {
    const current = await store.getRun(runId);
    if (!current) throw new Error("Expected seeded run.");
    const history = await store.listEvents(runId);
    await store.saveRun(current, event(history.length + 1, "run.approved", "approval-event"));
    const result = await pool.query<{ decision: string }>(
      "SELECT decision FROM ordinatio_approval_decisions WHERE run_id = $1", [runId],
    );
    expect(result.rows[0]?.decision).toBe("approved");
  });

  it("atomically reserves one capability slot across concurrent PostgreSQL workers", async () => {
    const concurrency = new PostgresCapabilityConcurrencyStore(appPool, "tenant-a");
    const isolatedRunId = `concurrency-${crypto.randomUUID()}`;
    const secondRunId = `${isolatedRunId}-other`;
    const isolatedRun: RunRecord = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    await store.appendRunEvent(isolatedRun, { id: `created-${isolatedRunId}`, runId: isolatedRunId, type: "run.created", occurredAt: new Date().toISOString() });
    await store.appendRunEvent({ ...isolatedRun, id: secondRunId, objective: { ...isolatedRun.objective, id: `obj-${secondRunId}` } }, { id: `created-${secondRunId}`, runId: secondRunId, type: "run.created", occurredAt: new Date().toISOString() });
    const policy = { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 };
    await concurrency.setPolicy({ tenantId: "tenant-a", capabilityId: "payments.charge", capabilityVersion: "1.0.0", policy });
    const base = {
      tenantId: "tenant-a", capabilityId: "payments.charge", capabilityVersion: "1.0.0",
      runId: isolatedRunId, stepId: "charge", attempt: 1, kind: "forward" as const,
      receiptKey: `${isolatedRunId}:charge`, payloadHash: "hash",
    };
    const attempts = await Promise.all([
      concurrency.reserve(base),
      concurrency.reserve({ ...base, runId: secondRunId, receiptKey: `${secondRunId}:charge` }),
    ]);
    expect(attempts.filter(item => item.status === "reserved")).toHaveLength(1);
    expect(attempts.filter(item => item.status === "limited")).toHaveLength(1);
    const winner = attempts.find(item => item.status === "reserved");
    if (winner?.status !== "reserved") throw new Error("Expected one reservation.");
    const active = await concurrency.activate(winner.reservation);
    expect(active.state).toBe("active");
    await concurrency.complete(active, { output: { id: "external" }, summary: "complete" });
    const released = await pool.query("SELECT state FROM ordinatio_execution_slots WHERE slot_id=$1", [active.slotId]);
    expect(released.rows[0]?.state).toBe("released");
    const lifecycleRunId=winner.reservation.runId;
    const journal=await store.listEvents(lifecycleRunId);
    expect(journal.map(item=>item.type)).toEqual(expect.arrayContaining([
      "slot.reserved","receipt.started","slot.activated","receipt.completed","slot.released",
    ]));
    const outboxCount=await pool.query<{count:number}>(
      "SELECT COUNT(*)::integer AS count FROM ordinatio_execution_outbox WHERE run_id=$1",[lifecycleRunId]);
    expect(outboxCount.rows[0]?.count).toBe(journal.length);
    await pool.query("DELETE FROM ordinatio_runs WHERE id = ANY($1::text[])", [[isolatedRunId, secondRunId]]);
  });

  it("releases only expired unactivated reservations and quarantines expired active invocations", async () => {
    const concurrency = new PostgresCapabilityConcurrencyStore(appPool, "tenant-a");
    const baseRunId = `reaper-${crypto.randomUUID()}`;
    const runIds = [baseRunId, `${baseRunId}-reserved-next`, `${baseRunId}-active-next`];
    for (const id of runIds) {
      const record: RunRecord = { ...run, id, objective: { ...run.objective, id: `obj-${id}` } };
      await store.appendRunEvent(record, { id: `created-${id}`, runId: id, type: "run.created", occurredAt: new Date().toISOString() });
    }
    const policy = { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 };
    await concurrency.setPolicy({ tenantId: "tenant-a", capabilityId: "provider.reserve", capabilityVersion: "1.0.0", policy });
    await concurrency.setPolicy({ tenantId: "tenant-a", capabilityId: "provider.active", capabilityVersion: "1.0.0", policy });
    const reserved = await concurrency.reserve({
      tenantId: "tenant-a", capabilityId: "provider.reserve", capabilityVersion: "1.0.0",
      runId: baseRunId, stepId: "reserve", attempt: 1, kind: "forward",
      receiptKey: `${baseRunId}:reserve`, payloadHash: "reserve-hash",
    });
    if (reserved.status !== "reserved") throw new Error("Expected unactivated reservation.");
    const activeReservation = await concurrency.reserve({
      tenantId: "tenant-a", capabilityId: "provider.active", capabilityVersion: "1.0.0",
      runId: baseRunId, stepId: "active", attempt: 1, kind: "forward",
      receiptKey: `${baseRunId}:active`, payloadHash: "active-hash",
    });
    if (activeReservation.status !== "reserved") throw new Error("Expected active reservation.");
    const active = await concurrency.activate(activeReservation.reservation);
    await pool.query("UPDATE ordinatio_execution_slots SET lease_expires_at=NOW()-INTERVAL '1 second' WHERE slot_id = ANY($1::text[])", [[reserved.reservation.slotId, active.slotId]]);
    const recovered = await concurrency.recoverExpiredSlots();
    expect(recovered).toEqual({ releasedReservations: 1, quarantined: 1 });
    const states = await pool.query<{slot_id:string;state:string}>(
      "SELECT slot_id,state FROM ordinatio_execution_slots WHERE slot_id = ANY($1::text[])",
      [[reserved.reservation.slotId, active.slotId]],
    );
    expect(states.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ slot_id: reserved.reservation.slotId, state: "released" }),
      expect.objectContaining({ slot_id: active.slotId, state: "quarantined" }),
    ]));
    expect(await concurrency.getReceipt({ tenantId: "tenant-a", receiptKey: active.receiptKey, attempt: 1 })).toMatchObject({ status: "uncertain" });
    expect((await concurrency.reserve({
      tenantId: "tenant-a", capabilityId: "provider.reserve", capabilityVersion: "1.0.0",
      runId: runIds[1]!, stepId: "reserve", attempt: 1, kind: "forward",
      receiptKey: `${runIds[1]}:reserve`, payloadHash: "reserve-next",
    })).status).toBe("reserved");
    expect((await concurrency.reserve({
      tenantId: "tenant-a", capabilityId: "provider.active", capabilityVersion: "1.0.0",
      runId: runIds[2]!, stepId: "active", attempt: 1, kind: "forward",
      receiptKey: `${runIds[2]}:active`, payloadHash: "active-next",
    })).status).toBe("limited");
    await pool.query("DELETE FROM ordinatio_runs WHERE id = ANY($1::text[])", [runIds]);
  });

  it("keeps quarantined PostgreSQL slots capacity-consuming until explicit reconciliation", async () => {
    const concurrency = new PostgresCapabilityConcurrencyStore(appPool, "tenant-a");
    const isolatedRunId = `quarantine-${crypto.randomUUID()}`;
    const nextRunId = `${isolatedRunId}-next`;
    const isolatedRun: RunRecord = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    await store.appendRunEvent(isolatedRun, { id: `created-${isolatedRunId}`, runId: isolatedRunId, type: "run.created", occurredAt: new Date().toISOString() });
    await store.appendRunEvent({ ...isolatedRun, id: nextRunId, objective: { ...isolatedRun.objective, id: `obj-${nextRunId}` } }, { id: `created-${nextRunId}`, runId: nextRunId, type: "run.created", occurredAt: new Date().toISOString() });
    await concurrency.setPolicy({ tenantId: "tenant-a", capabilityId: "payments.refund", capabilityVersion: "1.0.0", policy: { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 } });
    const base = {
      tenantId: "tenant-a", capabilityId: "payments.refund", capabilityVersion: "1.0.0",
      runId: isolatedRunId, stepId: "refund", attempt: 1, kind: "compensation" as const,
      receiptKey: `${isolatedRunId}:refund:compensation`, payloadHash: "refund-hash",
    };
    const reserved = await concurrency.reserve(base);
    if (reserved.status !== "reserved") throw new Error("Expected reservation.");
    const active = await concurrency.activate(reserved.reservation);
    await concurrency.quarantine(active, "provider response lost");
    expect((await concurrency.reserve({ ...base, runId: nextRunId, receiptKey: `${nextRunId}:refund:compensation` })).status).toBe("limited");
    await concurrency.reconcile({
      reservation: { ...active, state: "quarantined" },
      operatorId: "integration-operator",
      reason: "Provider status confirms operation did not take effect",
      outcome: { status: "failed", error: "provider confirms no effect" },
    });
    expect((await concurrency.reserve({ ...base, runId: nextRunId, receiptKey: `${nextRunId}:refund:compensation` })).status).toBe("reserved");
    await pool.query("DELETE FROM ordinatio_runs WHERE id = ANY($1::text[])", [[isolatedRunId, nextRunId]]);
  });


  it("enforces tenant and capability-version isolation for PostgreSQL concurrency policies", async () => {
    const tenantB = "tenant-b";
    const tenantBExecution = new PostgresExecutionStore(appPool, tenantB);
    const tenantBConcurrency = new PostgresCapabilityConcurrencyStore(appPool, tenantB);
    const tenantAConcurrency = new PostgresCapabilityConcurrencyStore(appPool, "tenant-a");
    const ids = [`tenant-a-slot-${crypto.randomUUID()}`, `tenant-b-slot-${crypto.randomUUID()}`,
      `version-a1-${crypto.randomUUID()}`, `version-a2-${crypto.randomUUID()}`];
    const makeRun = (id: string, tenantId: string): RunRecord => ({
      ...run, id, objective: { ...run.objective, id: `obj-${id}`, tenantId },
    });
    try {
      await store.appendRunEvent(makeRun(ids[0]!, "tenant-a"), { id: `created-${ids[0]}`, runId: ids[0]!, type: "run.created", occurredAt: new Date().toISOString() });
      await tenantBExecution.appendRunEvent(makeRun(ids[1]!, tenantB), { id: `created-${ids[1]}`, runId: ids[1]!, type: "run.created", occurredAt: new Date().toISOString() });
      const policy = { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 };
      await tenantAConcurrency.setPolicy({ tenantId: "tenant-a", capabilityId: "provider.shared", capabilityVersion: "1.0.0", policy });
      await tenantBConcurrency.setPolicy({ tenantId: tenantB, capabilityId: "provider.shared", capabilityVersion: "1.0.0", policy });
      const identity = (tenantId: string, runId: string, version = "1.0.0") => ({
        tenantId, capabilityId: "provider.shared", capabilityVersion: version, runId, stepId: "invoke",
        attempt: 1, kind: "forward" as const, receiptKey: `${runId}:invoke`, payloadHash: "same-payload",
      });
      const [a, b] = await Promise.all([
        tenantAConcurrency.reserve(identity("tenant-a", ids[0]!)),
        tenantBConcurrency.reserve(identity(tenantB, ids[1]!)),
      ]);
      expect(a.status).toBe("reserved");
      expect(b.status).toBe("reserved");
      await expect(tenantBConcurrency.reserve(identity("tenant-a", ids[1]!))).rejects.toThrow(/tenant mismatch/i);
      await expect(tenantBConcurrency.getReceipt({ tenantId: "tenant-a", receiptKey: `${ids[0]}:invoke` })).rejects.toThrow(/tenant mismatch/i);

      await tenantAConcurrency.setPolicy({ tenantId: "tenant-a", capabilityId: "provider.versioned", capabilityVersion: "1.0.0", policy });
      await tenantAConcurrency.setPolicy({ tenantId: "tenant-a", capabilityId: "provider.versioned", capabilityVersion: "2.0.0", policy });
      await store.appendRunEvent(makeRun(ids[2]!, "tenant-a"), { id: `created-${ids[2]}`, runId: ids[2]!, type: "run.created", occurredAt: new Date().toISOString() });
      await store.appendRunEvent(makeRun(ids[3]!, "tenant-a"), { id: `created-${ids[3]}`, runId: ids[3]!, type: "run.created", occurredAt: new Date().toISOString() });
      const v1 = await tenantAConcurrency.reserve({ ...identity("tenant-a", ids[2]!), capabilityId: "provider.versioned" });
      const v2 = await tenantAConcurrency.reserve({ ...identity("tenant-a", ids[3]!, "2.0.0"), capabilityId: "provider.versioned" });
      expect(v1.status).toBe("reserved");
      expect(v2.status).toBe("reserved");
      const v1Limited = await tenantAConcurrency.reserve({
        ...identity("tenant-a", ids[3]!), capabilityId: "provider.versioned", stepId: "second",
        receiptKey: `${ids[3]}:second`,
      });
      expect(v1Limited.status).toBe("limited");
    } finally {
      await pool.query("DELETE FROM ordinatio_runs WHERE id = ANY($1::text[])", [ids]);
    }
  });

  it("validates migration 012 RLS and runtime-role table privileges", async () => {
    const result = await pool.query<{
      table_name: string; rowsecurity: boolean; forced: boolean; can_select: boolean;
      can_insert: boolean; can_update: boolean; can_delete: boolean;
    }>(`SELECT c.relname AS table_name, c.relrowsecurity AS rowsecurity,
        c.relforcerowsecurity AS forced,
        has_table_privilege('ordinatio_app', c.oid, 'SELECT') AS can_select,
        has_table_privilege('ordinatio_app', c.oid, 'INSERT') AS can_insert,
        has_table_privilege('ordinatio_app', c.oid, 'UPDATE') AS can_update,
        has_table_privilege('ordinatio_app', c.oid, 'DELETE') AS can_delete
      FROM pg_class c WHERE c.relname IN ('ordinatio_capability_concurrency_policies','ordinatio_execution_slots')
      ORDER BY c.relname`);
    expect(result.rows).toHaveLength(2);
    for (const row of result.rows) {
      expect(row).toMatchObject({
        rowsecurity: true, forced: true, can_select: true, can_insert: true, can_update: true, can_delete: true,
      });
    }
  });

  it("rolls back receipt and slot state together when activation, completion, or quarantine fails mid-transaction", async () => {
    const concurrency = new PostgresCapabilityConcurrencyStore(appPool, "tenant-a");
    const isolatedRunId = `atomic-fault-${crypto.randomUUID()}`;
    const isolatedRun = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    await store.appendRunEvent(isolatedRun, { id: `created-${isolatedRunId}`, runId: isolatedRunId, type: "run.created", occurredAt: new Date().toISOString() });
    await concurrency.setPolicy({
      tenantId: "tenant-a", capabilityId: "provider.atomic-fault", capabilityVersion: "1.0.0",
      policy: { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 },
    });
    const reserved = await concurrency.reserve({
      tenantId: "tenant-a", capabilityId: "provider.atomic-fault", capabilityVersion: "1.0.0",
      runId: isolatedRunId, stepId: "invoke", attempt: 1, kind: "forward",
      receiptKey: `${isolatedRunId}:invoke`, payloadHash: "fault-payload",
    });
    if (reserved.status !== "reserved") throw new Error("Expected reserved slot.");
    const trigger = "gap010_fail_slot_transition";
    const fn = "gap010_fail_slot_transition_fn";
    const installFailure = async () => {
      await pool.query(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected slot transition failure'; END $$`);
      await pool.query(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON ordinatio_execution_slots FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    };
    const removeFailure = async () => {
      await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON ordinatio_execution_slots`);
      await pool.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    };
    try {
      await installFailure();
      await expect(concurrency.activate(reserved.reservation)).rejects.toThrow(/injected slot transition failure/);
      await removeFailure();
      expect(await concurrency.getReceipt({ tenantId: "tenant-a", receiptKey: `${isolatedRunId}:invoke`, attempt: 1 })).toBeNull();
      let state = await pool.query("SELECT state FROM ordinatio_execution_slots WHERE slot_id=$1", [reserved.reservation.slotId]);
      expect(state.rows[0]?.state).toBe("reserved");

      const active = await concurrency.activate(reserved.reservation);
      await installFailure();
      await expect(concurrency.complete(active, { output: { ok: true }, summary: "done" })).rejects.toThrow(/injected slot transition failure/);
      await removeFailure();
      expect(await concurrency.getReceipt({ tenantId: "tenant-a", receiptKey: `${isolatedRunId}:invoke`, attempt: 1 })).toMatchObject({ status: "started" });
      state = await pool.query("SELECT state FROM ordinatio_execution_slots WHERE slot_id=$1", [active.slotId]);
      expect(state.rows[0]?.state).toBe("active");

      await installFailure();
      await expect(concurrency.quarantine(active, "injected quarantine failure")).rejects.toThrow(/injected slot transition failure/);
      await removeFailure();
      expect(await concurrency.getReceipt({ tenantId: "tenant-a", receiptKey: `${isolatedRunId}:invoke`, attempt: 1 })).toMatchObject({ status: "started" });
      state = await pool.query("SELECT state FROM ordinatio_execution_slots WHERE slot_id=$1", [active.slotId]);
      expect(state.rows[0]?.state).toBe("active");
      await concurrency.quarantine(active, "test cleanup");
    } finally {
      await removeFailure();
      await pool.query("DELETE FROM ordinatio_runs WHERE id=$1", [isolatedRunId]);
    }
  });

  it("serializes completion against the expiry reaper without producing a released uncertain receipt", async () => {
    const concurrency = new PostgresCapabilityConcurrencyStore(appPool, "tenant-a");
    const isolatedRunId = `completion-reaper-${crypto.randomUUID()}`;
    const nextRunId = `${isolatedRunId}-next`;
    const isolatedRun = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    const nextRun = { ...run, id: nextRunId, objective: { ...run.objective, id: `obj-${nextRunId}` } };
    await store.appendRunEvent(isolatedRun, { id: `created-${isolatedRunId}`, runId: isolatedRunId, type: "run.created", occurredAt: new Date().toISOString() });
    await store.appendRunEvent(nextRun, { id: `created-${nextRunId}`, runId: nextRunId, type: "run.created", occurredAt: new Date().toISOString() });
    await concurrency.setPolicy({
      tenantId: "tenant-a", capabilityId: "provider.reaper-race", capabilityVersion: "1.0.0",
      policy: { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 },
    });
    const reserved = await concurrency.reserve({
      tenantId: "tenant-a", capabilityId: "provider.reaper-race", capabilityVersion: "1.0.0",
      runId: isolatedRunId, stepId: "invoke", attempt: 1, kind: "forward",
      receiptKey: `${isolatedRunId}:invoke`, payloadHash: "race-payload",
    });
    if (reserved.status !== "reserved") throw new Error("Expected reserved slot.");
    const active = await concurrency.activate(reserved.reservation);
    await pool.query("UPDATE ordinatio_execution_slots SET lease_expires_at=NOW()-INTERVAL '1 second' WHERE slot_id=$1", [active.slotId]);
    const outcomes = await Promise.allSettled([
      concurrency.complete(active, { output: { ok: true }, summary: "done" }),
      concurrency.recoverExpiredSlots(),
    ]);
    expect(outcomes.some(item => item.status === "fulfilled")).toBe(true);
    const slot = await pool.query<{state:string}>("SELECT state FROM ordinatio_execution_slots WHERE slot_id=$1", [active.slotId]);
    const receipt = await concurrency.getReceipt({ tenantId: "tenant-a", receiptKey: active.receiptKey, attempt: 1 });
    expect(slot.rows[0]?.state).toBe("quarantined");
    expect(receipt).toMatchObject({ status: "uncertain" });
    expect((await concurrency.reserve({
      tenantId: "tenant-a", capabilityId: "provider.reaper-race", capabilityVersion: "1.0.0",
      runId: nextRunId, stepId: "invoke", attempt: 1, kind: "forward",
      receiptKey: `${nextRunId}:invoke`, payloadHash: "next-payload",
    })).status).toBe("limited");
    await pool.query("DELETE FROM ordinatio_runs WHERE id = ANY($1::text[])", [[isolatedRunId, nextRunId]]);
  });

  it("bootstraps projection from pre-outbox journal history and safely replays after acknowledgement loss", async () => {
    const projection = new PostgresRecoveryProjectionStore(appPool, "tenant-a");
    const projectionPrivileges = await pool.query(`SELECT
      has_table_privilege('ordinatio_app','ordinatio_recovery_items','SELECT') AS can_select,
      has_table_privilege('ordinatio_app','ordinatio_recovery_items','INSERT') AS can_insert,
      has_table_privilege('ordinatio_app','ordinatio_recovery_items','UPDATE') AS can_update,
      has_table_privilege('ordinatio_app','ordinatio_recovery_items','DELETE') AS can_delete`);
    expect(projectionPrivileges.rows[0]).toEqual({can_select:true,can_insert:true,can_update:true,can_delete:false});
    const projectionRls = await pool.query(`SELECT relrowsecurity,relforcerowsecurity FROM pg_class
      WHERE relname=ANY($1::text[])`,[[
        "ordinatio_recovery_escalation_policies","ordinatio_recovery_run_projections",
        "ordinatio_recovery_items","ordinatio_recovery_escalations",
      ]]);
    expect(projectionRls.rows).toHaveLength(4);
    expect(projectionRls.rows.every(row=>row.relrowsecurity&&row.relforcerowsecurity)).toBe(true);
    const outbox = new PostgresExecutionOutboxStore(appPool, "tenant-a");
    const isolatedRunId = `projection-bootstrap-${crypto.randomUUID()}`;
    const isolatedRun: RunRecord = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    await pool.query(
      `INSERT INTO ordinatio_runs (id,tenant_id,status,objective_id,snapshot,snapshot_version,created_at,updated_at)
       VALUES($1,'tenant-a','running',$2,$3::jsonb,1,$4,$5)`,
      [isolatedRunId,isolatedRun.objective.id,JSON.stringify(isolatedRun),isolatedRun.createdAt,isolatedRun.updatedAt],
    );
    await pool.query(
      `INSERT INTO ordinatio_execution_events (id,tenant_id,run_id,sequence,event_type,occurred_at,step_id,payload)
       VALUES($1,'tenant-a',$2,1,'step.started',NOW(),'bootstrap-step',NULL)`,
      [`legacy-${isolatedRunId}`,isolatedRunId],
    );
    await store.appendRunEvent(isolatedRun,{
      id:`current-${isolatedRunId}`,runId:isolatedRunId,type:"step.interrupted",stepId:"bootstrap-step",
      occurredAt:new Date().toISOString(),payload:{automaticRetry:false},
    });
    const claims=await outbox.claimOutboxBatch("projection-worker",500,30_000);
    const claim=claims.find(item=>item.event.runId===isolatedRunId);
    if(!claim)throw new Error("Expected the new outbox event for the bootstrap fixture.");
    expect(claim.event.sequence).toBe(2);
    for(const item of claims){
      await projection.applyOutboxClaim(item);
      await outbox.acknowledgeOutbox(item);
    }
    await projection.rebuildRunProjection(isolatedRunId);
    expect(await projection.applyOutboxClaim(claim)).toBe("duplicate");
    const state=await projection.getRunProjection(isolatedRunId);
    expect(state?.summary).toMatchObject({lastEventSequence:2,unresolvedSteps:1});
    expect(state?.items).toContainEqual(expect.objectContaining({kind:"step",key:"bootstrap-step",state:"interrupted"}));
    await pool.query("DELETE FROM ordinatio_runs WHERE id=$1",[isolatedRunId]);
  });


  it("evaluates tenant escalation thresholds without changing execution authority", async () => {
    const projection = new PostgresRecoveryProjectionStore(appPool, "tenant-a");
    const outbox = new PostgresExecutionOutboxStore(appPool, "tenant-a");
    const isolatedRunId = `projection-escalation-${crypto.randomUUID()}`;
    const isolatedRun: RunRecord = { ...run, id: isolatedRunId, objective: { ...run.objective, id: `obj-${isolatedRunId}` } };
    await store.appendRunEvent(isolatedRun,{id:`created-${isolatedRunId}`,runId:isolatedRunId,type:"run.created",occurredAt:new Date().toISOString()});
    await store.appendRunEvent(isolatedRun,{
      id:`receipt-started-${isolatedRunId}`,runId:isolatedRunId,type:"receipt.started",occurredAt:new Date().toISOString(),
      subject:{type:"receipt",id:"notify-receipt"},stepId:"notify",payload:{attempt:1},
    });
    await projection.setPolicy({startedReceiptAfterMs:1000});
    const drainUntil = async (sequence:number) => {
      for(let pass=0;pass<10;pass++){
        const claims=await outbox.claimOutboxBatch(`projection-escalation-worker-${pass}`,500,30_000);
        if(!claims.length)break;
        for(const claim of claims){await projection.applyOutboxClaim(claim);await outbox.acknowledgeOutbox(claim);}
        const current=await projection.getRunProjection(isolatedRunId);
        if((current?.summary.lastEventSequence??0)>=sequence)return;
      }
      throw new Error(`Projection did not reach event sequence ${sequence}.`);
    };
    await drainUntil(2);
    await store.appendRunEvent(isolatedRun,{
      id:`receipt-started-second-${isolatedRunId}`,runId:isolatedRunId,type:"receipt.started",occurredAt:new Date().toISOString(),
      subject:{type:"receipt",id:"notify-receipt-second"},stepId:"notify-second",payload:{attempt:1},
    });
    await drainUntil(3);
    await projection.evaluateEscalations(new Date(Date.now()+2_000),1000);
    expect((await projection.listOpenEscalations()).filter(item=>item.runId===isolatedRunId&&item.signalKind==="started_receipt")).toHaveLength(2);
    const queuePage1=await projection.listOpenEscalationsPage(null,1);
    expect(queuePage1.items).toHaveLength(1);
    expect(queuePage1.hasMore).toBe(true);
    const queuePage2=await projection.listOpenEscalationsPage(queuePage1.nextCursor,1);
    expect(queuePage2.items).toHaveLength(1);
    expect(queuePage2.hasMore).toBe(false);
    const otherTenant = new PostgresRecoveryProjectionStore(appPool,"tenant-b");
    expect(await otherTenant.getRunProjection(isolatedRunId)).toBeNull();

    const client=await appPool.connect();
    try{
      await client.query("BEGIN");
      await client.query("SELECT set_config('ordinatio.tenant_id',$1,true)",["tenant-a"]);
      await expect(client.query(
        "UPDATE ordinatio_recovery_items SET item_key='mutated' WHERE tenant_id=$1 AND run_id=$2",
        ["tenant-a",isolatedRunId],
      )).rejects.toThrow(/identity is immutable/i);
      await client.query("ROLLBACK");
    } finally { client.release(); }

    await store.appendRunEvent(isolatedRun,{
      id:`receipt-completed-${isolatedRunId}`,runId:isolatedRunId,type:"receipt.completed",occurredAt:new Date().toISOString(),
      subject:{type:"receipt",id:"notify-receipt"},stepId:"notify",payload:{attempt:1},
    });
    await store.appendRunEvent(isolatedRun,{
      id:`receipt-completed-second-${isolatedRunId}`,runId:isolatedRunId,type:"receipt.completed",occurredAt:new Date().toISOString(),
      subject:{type:"receipt",id:"notify-receipt-second"},stepId:"notify-second",payload:{attempt:1},
    });
    await drainUntil(5);
    await projection.evaluateEscalations(new Date(Date.now()+3_000),1000);
    expect((await projection.listOpenEscalations()).some(item=>item.runId===isolatedRunId)).toBe(false);
    const slotState=await pool.query("SELECT state FROM ordinatio_execution_slots WHERE run_id=$1",[isolatedRunId]);
    expect(slotState.rows).toHaveLength(0);
    await pool.query("DELETE FROM ordinatio_runs WHERE id=$1",[isolatedRunId]);
  });


  it("rolls back projection checkpoints and escalation updates atomically on injected failures", async () => {
    const projection = new PostgresRecoveryProjectionStore(appPool,"tenant-a");
    const outbox = new PostgresExecutionOutboxStore(appPool,"tenant-a");
    const isolatedRunId = `projection-rollback-${crypto.randomUUID()}`;
    const isolatedRun:RunRecord={...run,id:isolatedRunId,objective:{...run.objective,id:`obj-${isolatedRunId}`}};
    await pool.query(
      `INSERT INTO ordinatio_runs (id,tenant_id,status,objective_id,snapshot,snapshot_version,created_at,updated_at)
       VALUES($1,'tenant-a','running',$2,$3::jsonb,1,$4,$5)`,
      [isolatedRunId,isolatedRun.objective.id,JSON.stringify(isolatedRun),isolatedRun.createdAt,isolatedRun.updatedAt],
    );
    await store.appendRunEvent(isolatedRun,{
      id:`receipt-started-${isolatedRunId}`,runId:isolatedRunId,type:"receipt.started",occurredAt:new Date().toISOString(),
      subject:{type:"receipt",id:"rollback-receipt"},stepId:"notify",payload:{attempt:1},
    });
    const claims=await outbox.claimOutboxBatch("projection-rollback-worker",500,30_000);
    const claim=claims.find(item=>item.event.runId===isolatedRunId);
    if(!claim)throw new Error("Expected a claimed receipt event for projection rollback.");
    const suffix=crypto.randomUUID().replaceAll("-","");
    const itemTrigger=`gap011c_fail_item_${suffix}`,itemFunction=`gap011c_fail_item_fn_${suffix}`;
    const escalationTrigger=`gap011c_fail_escalation_${suffix}`,escalationFunction=`gap011c_fail_escalation_fn_${suffix}`;
    const removeItemFailure=async()=>{
      await pool.query(`DROP TRIGGER IF EXISTS ${itemTrigger} ON ordinatio_recovery_items`);
      await pool.query(`DROP FUNCTION IF EXISTS ${itemFunction}()`);
    };
    const removeEscalationFailure=async()=>{
      await pool.query(`DROP TRIGGER IF EXISTS ${escalationTrigger} ON ordinatio_recovery_escalations`);
      await pool.query(`DROP FUNCTION IF EXISTS ${escalationFunction}()`);
    };
    try{
      await pool.query(`CREATE FUNCTION ${itemFunction}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected projection item failure'; END $$`);
      await pool.query(`CREATE TRIGGER ${itemTrigger} BEFORE INSERT ON ordinatio_recovery_items FOR EACH ROW EXECUTE FUNCTION ${itemFunction}()`);
      await expect(projection.applyOutboxClaim(claim)).rejects.toThrow(/injected projection item failure/i);
      expect(await projection.getRunProjection(isolatedRunId)).toBeNull();
      await removeItemFailure();
      expect(await projection.applyOutboxClaim(claim)).toBe("applied");
      await outbox.acknowledgeOutbox(claim);
      for(const other of claims.filter(item=>item.event.id!==claim.event.id)){
        await projection.applyOutboxClaim(other);
        await outbox.acknowledgeOutbox(other);
      }

      await projection.setPolicy({startedReceiptAfterMs:1000});
      await pool.query(`CREATE FUNCTION ${escalationFunction}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected escalation failure'; END $$`);
      await pool.query(`CREATE TRIGGER ${escalationTrigger} BEFORE INSERT ON ordinatio_recovery_escalations FOR EACH ROW EXECUTE FUNCTION ${escalationFunction}()`);
      await expect(projection.evaluateEscalations(new Date(Date.now()+2_000),1000)).rejects.toThrow(/injected escalation failure/i);
      const rolledBack=await pool.query<{count:string}>(
        "SELECT COUNT(*)::text AS count FROM ordinatio_recovery_escalations WHERE tenant_id='tenant-a' AND run_id=$1",[isolatedRunId]);
      expect(rolledBack.rows[0]?.count).toBe("0");
      const checkpoint=await pool.query<{last_escalation_evaluated_at:Date|null}>(
        "SELECT last_escalation_evaluated_at FROM ordinatio_recovery_items WHERE tenant_id='tenant-a' AND run_id=$1",[isolatedRunId]);
      expect(checkpoint.rows[0]?.last_escalation_evaluated_at).toBeNull();
      await removeEscalationFailure();
      await projection.evaluateEscalations(new Date(Date.now()+2_000),1000);
      expect((await projection.listOpenEscalations()).some(item=>item.runId===isolatedRunId)).toBe(true);
    } finally {
      await removeItemFailure();
      await removeEscalationFailure();
      await pool.query("DELETE FROM ordinatio_runs WHERE id=$1",[isolatedRunId]);
    }
  });


  it("proves PostgreSQL outbox claim fencing, competing workers, projection reconstruction, sequence-gap rejection and duplicate delivery", async () => {
    const isolatedRunId = `gap020-projection-${crypto.randomUUID()}`;
    const isolatedRun: RunRecord = {
      ...run, id: isolatedRunId,
      objective: { ...run.objective, id: `obj-${isolatedRunId}` },
    };
    const outboxA = new PostgresExecutionOutboxStore(appPool, "tenant-a");
    const outboxB = new PostgresExecutionOutboxStore(appPool, "tenant-a");
    const projections = new PostgresRecoveryProjectionStore(appPool, "tenant-a");
    try {
      await store.saveRun(isolatedRun, {
        id: `${isolatedRunId}-created`, runId: isolatedRunId, sequence: 1,
        type: "run.created", occurredAt: isolatedRun.createdAt,
      });
      const [workerA, workerB] = await Promise.all([
        outboxA.claimOutboxBatch("gap020-worker-a", 10, 10_000),
        outboxB.claimOutboxBatch("gap020-worker-b", 10, 10_000),
      ]);
      expect(workerA.length + workerB.length).toBe(1);
      const claim = workerA[0] ?? workerB[0]!;
      expect(await projections.applyOutboxClaim(claim)).toBe("applied");
      expect(await projections.applyOutboxClaim(claim)).toBe("duplicate");
      const owningOutbox = claim.workerId === "gap020-worker-a" ? outboxA : outboxB;
      expect(await owningOutbox.acknowledgeOutbox(claim)).toBe(true);
      expect(await owningOutbox.acknowledgeOutbox(claim)).toBe(false);

      const rebuilt = new PostgresRecoveryProjectionStore(appPool, "tenant-a");
      const projection = await rebuilt.rebuildRunProjection(isolatedRunId);
      expect(projection.lastEventSequence).toBe(1);
      expect(projection.lastEventId).toBe(`${isolatedRunId}-created`);

      const sequenceGap = {
        ...claim,
        event: { ...claim.event, id: `${isolatedRunId}-gap-event`, sequence: 3 },
      };
      await expect(rebuilt.applyOutboxClaim(sequenceGap)).rejects.toThrow(/journal bootstrap did not reach/i);

      await store.appendRunEvent(isolatedRun, {
        id: `${isolatedRunId}-started`, runId: isolatedRunId,
        type: "run.started", occurredAt: new Date().toISOString(),
      });
      const staleClaim = (await outboxA.claimOutboxBatch("gap020-reclaim-a", 1, 10_000))[0];
      expect(staleClaim).toBeDefined();
      await pool.query(
        "UPDATE ordinatio_execution_outbox SET lease_expires_at=NOW()-INTERVAL '1 second' WHERE tenant_id=$1 AND event_id=$2",
        ["tenant-a", staleClaim!.event.id],
      );
      const reclaimed = (await outboxB.claimOutboxBatch("gap020-reclaim-b", 1, 10_000))[0];
      expect(reclaimed).toMatchObject({ event: { id: staleClaim!.event.id }, workerId: "gap020-reclaim-b" });
      expect(BigInt(reclaimed!.claimGeneration)).toBeGreaterThan(BigInt(staleClaim!.claimGeneration));
      expect(await outboxA.acknowledgeOutbox(staleClaim!)).toBe(false);
      expect(await projections.applyOutboxClaim(reclaimed!)).toBe("applied");
      expect(await outboxB.acknowledgeOutbox(reclaimed!)).toBe(true);
    } finally {
      await pool.query("DELETE FROM ordinatio_runs WHERE id=$1", [isolatedRunId]);
    }
  });


  it("processes an accepted PostgreSQL operator saga-resume operation and persists a correlated completion", async () => {
    const isolatedRunId = `gap020-saga-worker-${crypto.randomUUID()}`;
    const operationId = crypto.randomUUID();
    const idempotencyKey = crypto.randomUUID();
    const isolatedRun: RunRecord = {
      ...run, id: isolatedRunId, status: "interrupted",
      objective: { ...run.objective, id: `obj-${isolatedRunId}` },
    };
    const ledger = new PostgresOperatorActionLedger("tenant-a");
    try {
      await store.saveRun(isolatedRun, {
        id: `${isolatedRunId}-created`, runId: isolatedRunId, sequence: 1,
        type: "run.created", occurredAt: isolatedRun.createdAt,
      });
      await store.appendRunEvent(isolatedRun, {
        id: `${isolatedRunId}-saga-started`, runId: isolatedRunId,
        type: "saga.started", occurredAt: new Date().toISOString(),
        subject: { type: "saga", id: isolatedRunId },
        payload: { operationId, trigger: "operator_reconciliation" },
      });
      const identity = {
        idempotencyKey, actionType: "resume_saga" as const, principalId: "operator-a",
        targetRunId: isolatedRunId, requestSchemaVersion: 1, requestHash: "d".repeat(64),
      };
      await store.withTransaction(async (client) => {
        expect(await ledger.claim(client, identity)).toEqual({ kind: "claimed" });
        await ledger.acceptOperation(client, idempotencyKey, operationId, {
          status: 202, payload: { action: "resume_saga", operationId, runId: isolatedRunId, state: "accepted" },
        });
        await ledger.wakeOperationsForRun(client, isolatedRunId);
      });
      const resume = vi.fn(async () => {
        await store.appendRunEvent(isolatedRun, {
          id: `${isolatedRunId}-saga-completed`, runId: isolatedRunId,
          type: "saga.completed", occurredAt: new Date().toISOString(),
          subject: { type: "saga", id: isolatedRunId },
          payload: { operationId, status: "compensated", compensatedStepIds: [], skippedReadOnlyStepIds: [] },
        });
        return { status: "compensated" as const, compensatedStepIds: [], skippedReadOnlyStepIds: [] };
      });
      const worker = new OperatorSagaResumeWorker(
        store, ledger,
        {} as ConstructorParameters<typeof OperatorSagaResumeWorker>[2],
        "tenant-a", 5_000, resume as unknown as ConstructorParameters<typeof OperatorSagaResumeWorker>[5],
      );
      await expect(worker.processNext("gap020-operator-worker", 5)).resolves.toMatchObject([
        { state: "completed", operationId, result: { status: "compensated" } },
      ]);
      const persisted = await store.withTransaction((client) => ledger.getOperation(client, operationId));
      expect(persisted).toMatchObject({
        state: "completed", operationResultStatus: 200,
        operationResultPayload: { action: "resume_saga", operationId, sagaStatus: "compensated" },
      });
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      await pool.query("DELETE FROM ordinatio_operator_action_idempotency WHERE tenant_id=$1 AND target_run_id=$2", ["tenant-a", isolatedRunId]);
      await pool.query("DELETE FROM ordinatio_runs WHERE id=$1", [isolatedRunId]);
    }
  });

  it("runs a governed host objective against PostgreSQL and reads it after host reconstruction with tenant isolation", async () => {
    const isolatedRunId = `gap015f-postgres-${crypto.randomUUID()}`;
    const isolatedObjectiveId = `gap015f-objective-${crypto.randomUUID()}`;
    const capability: CapabilityRegistration = {
      id: "gap015f.acceptance.publish", version: "1.0.0", description: "Publish a test artifact",
      risk: "low", requiredPermissions: ["artifact:publish"], sideEffect: "reversible",
      idempotencySupport: "native", timeoutMs: 2_000,
      inputSchema: { type: "object", properties: { artifact: { type: "string" } }, required: ["artifact"], additionalProperties: false },
      outputSchema: { type: "object", properties: { published: { type: "boolean" } }, required: ["published"], additionalProperties: false },
      async execute() { return { summary: "Artifact published", output: { published: true } }; },
    };
    const createHost = (executionStore: PostgresExecutionStore, workerId: string) => createReferenceHost({
      identity: { subject: "gap015f-founder", tenantIds: ["tenant-a"] },
      tenantId: "tenant-a", workerId, createStore: () => executionStore,
      capabilities: [capability],
      planner: {
        async createPlan(objective) {
          return { objectiveId: objective.id, rationale: "PostgreSQL acceptance plan.",
            steps: [{ id: "publish", description: "Publish artifact", capability: capability.id,
              capabilityVersion: capability.version, input: { artifact: "secret-artifact-payload" },
              dependsOn: [], risk: "low", requiresApproval: false }] };
        },
      },
      evaluator: {
        async evaluate(_objective, _plan, results) {
          const passed = results.get("publish")?.output.published === true;
          return { passed, satisfiedCriteria: passed ? ["Artifact published"] : [],
            unmetCriteria: passed ? [] : ["Artifact published"], explanation: passed ? "Verified." : "Not published." };
        },
      },
      policyEngine: new StaticPolicyEngine([{
        id: "gap015f-grant", principal: "gap015f-founder", capability: capability.id,
        permissions: ["artifact:publish"], maxRisk: "low", allowedSideEffects: ["reversible"],
      }]),
      approvalGate: { async requestApproval() { return { approved: true, approverId: "gap015f-operator" }; } },
      authorizeOperator: async () => true,
    });
    try {
      const firstStore = new PostgresExecutionStore(appPool, "tenant-a");
      const firstHost = createHost(firstStore, "gap015f-worker-one");
      await firstHost.start();
      const completed = await firstHost.submit({
        id: isolatedObjectiveId, description: "Publish a test artifact",
        successCriteria: ["Artifact published"],
      });
      expect(completed.id).toBeTruthy();
      expect(completed.status).toBe("succeeded");
      expect(completed.objective.tenantId).toBe("tenant-a");
      expect(completed.objective.requestedBy).toBe("gap015f-founder");

      const persisted = await firstStore.getRun(completed.id);
      expect(persisted).toMatchObject({ id: completed.id, status: "succeeded" });
      const checkpoint = await firstStore.getJournalCheckpoint(completed.id);
      expect(checkpoint.sequence).toBeGreaterThan(0);

      // Reconstruct the host and adapter over PostgreSQL state, not a shared in-memory store.
      const restartedStore = new PostgresExecutionStore(appPool, "tenant-a");
      const restartedHost = createHost(restartedStore, "gap015f-worker-two");
      const startup = await restartedHost.start();
      expect(startup.recoveredRuns).toEqual([]);
      const monitor = new ProductionExecutionMonitor(restartedStore, "tenant-a");
      await expect(monitor.getRunProgress(completed.id)).resolves.toMatchObject({
        status: "succeeded", progressPercent: 100,
        steps: { total: 1, succeeded: 1 },
        journal: { lastEventSequence: checkpoint.sequence },
        recovery: { state: "not_required", automaticRetry: false },
      });
      const page = await monitor.getRunEvents(completed.id, 0, 100);
      expect(page?.events.map((item) => item.type)).toContain("run.succeeded");
      expect(JSON.stringify(page)).not.toContain("secret-artifact-payload");

      // A separate tenant-scoped adapter must not observe the persisted run or journal.
      const otherTenantMonitor = new ProductionExecutionMonitor(
        new PostgresExecutionStore(appPool, "tenant-b"), "tenant-b",
      );
      await expect(otherTenantMonitor.getRunProgress(completed.id)).resolves.toBeNull();
      await expect(otherTenantMonitor.getRunEvents(completed.id)).resolves.toBeNull();
    } finally {
      await pool.query("DELETE FROM ordinatio_runs WHERE id=$1", [isolatedRunId]);
      await pool.query("DELETE FROM ordinatio_runs WHERE objective_id=$1", [isolatedObjectiveId]);
    }
  });


  it("survives a real worker-process kill after provider acceptance without replaying the external effect", async () => {
    const isolatedRunId = `gap021-process-crash-${crypto.randomUUID()}`;
    const timestamp = new Date().toISOString();
    const step = {
      id: "send", description: "Send one customer message", capability: "message.send",
      input: { recipient: "customer-21", message: "one durable provider effect" },
      dependsOn: [], risk: "low" as const, requiresApproval: false,
    };
    const crashedRun: RunRecord = {
      schemaVersion: 1, id: isolatedRunId,
      objective: {
        id: `obj-${isolatedRunId}`, description: "Prove process crash safety",
        successCriteria: ["No duplicate provider effect"], tenantId: "tenant-a", requestedBy: "gap021-test",
      },
      plan: { objectiveId: `obj-${isolatedRunId}`, rationale: "Independent process crash acceptance", steps: [step] },
      status: "running", steps: [{ step, status: "running", attempt: 1 }],
      createdAt: timestamp, updatedAt: timestamp,
    };
    await pool.query("CREATE TABLE IF NOT EXISTS gap021_provider_effects (run_id text NOT NULL, effect_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW(), PRIMARY KEY(run_id,effect_key))");
    try {
      await store.appendRunEvent(crashedRun, {
        id: `gap021-created-${isolatedRunId}`, runId: isolatedRunId,
        type: "run.created", occurredAt: timestamp,
      });

      const child = spawn(process.execPath, [
        "--import", "tsx",
        fileURLToPath(new URL("./fixtures/gap021-crash-worker.ts", import.meta.url)),
        isolatedRunId,
      ], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      let stdout = "";
      child.stdout.setEncoding("utf8");
      const ready = await new Promise<{ lease: import("../src/core/execution-store.js").WorkerLease }>((resolve, reject) => {
        const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Crash worker did not become ready. ${stderr}`)); }, 10_000);
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          const newline = stdout.indexOf("\\n");
          if (newline < 0) return;
          clearTimeout(timeout);
          try {
            resolve(JSON.parse(stdout.slice(0, newline)) as { lease: import("../src/core/execution-store.js").WorkerLease });
          } catch (error) { reject(error); }
        });
        child.once("error", (error) => { clearTimeout(timeout); reject(error); });
        child.once("exit", (code, signal) => {
          if (code !== null || signal !== "SIGKILL") reject(new Error(`Crash worker exited before kill (code=${code}, signal=${signal}): ${stderr}`));
        });
      });

      const childExit = new Promise<void>((resolve, reject) => {
        child.once("exit", (code, signal) => {
          if (signal === "SIGKILL") resolve();
          else reject(new Error(`Expected SIGKILL, received code=${code}, signal=${signal}. ${stderr}`));
        });
      });
      child.kill("SIGKILL");
      await childExit;

      // Let the killed process's lease expire, then recover from a distinct runtime instance.
      await new Promise((resolve) => setTimeout(resolve, 1_150));
      const restartedStore = new PostgresExecutionStore(appPool, "tenant-a");
      const restartedWorker = new WorkerRuntime({
        store: restartedStore, workerId: "gap021-restarted-worker", leaseDurationMs: 1_000,
      });
      const recovered = await restartedWorker.recoverRunsOnStartup();
      expect(recovered.map((item) => item.id)).toContain(isolatedRunId);
      const persisted = await restartedStore.getRun(isolatedRunId);
      expect(persisted).toMatchObject({ status: "interrupted", steps: [{ status: "interrupted", attempt: 1 }] });
      expect(await restartedStore.getCapabilityReceipt(`${isolatedRunId}:send`, 1)).toMatchObject({ status: "started" });

      // A new owner takes the run after recovery; the old process token is now fenced.
      const newLease = await restartedStore.acquireLease(isolatedRunId, "gap021-new-owner", 5_000);
      expect(newLease).not.toBeNull();
      expect(newLease?.token).not.toBe(ready.lease.token);

      // The old process's lease token cannot write or complete the receipt after recovery.
      await expect(restartedStore.appendRunEvent(persisted!, {
        id: `gap021-stale-write-${isolatedRunId}`, runId: isolatedRunId,
        type: "step.succeeded", occurredAt: new Date().toISOString(), stepId: "send",
      }, ready.lease)).rejects.toThrow(/stale worker write rejected/i);
      await expect(restartedStore.completeCapability(`${isolatedRunId}:send`, 1, {
        output: { providerMessageId: "must-not-complete" }, summary: "Stale completion",
      }, ready.lease)).rejects.toThrow(/stale capability completion rejected/i);

      // Recovery is deliberately blocked at the uncertain external-effect boundary.
      expect(await restartedWorker.claimNext()).toBeNull();
      const effects = await pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM gap021_provider_effects WHERE run_id=$1",
        [isolatedRunId],
      );
      expect(effects.rows[0]?.count).toBe("1");
      if (newLease) expect(await restartedStore.releaseLease(newLease)).toBe(true);
      const journal = await restartedStore.listEvents(isolatedRunId);
      expect(journal.some((item) => item.type === "recovery.blocked")).toBe(true);
      expect(journal.some((item) => item.type === "run.recovered" && item.payload?.automaticRetry === false)).toBe(true);
    } finally {
      await pool.query("DELETE FROM gap021_provider_effects WHERE run_id=$1", [isolatedRunId]);
      await pool.query("DELETE FROM ordinatio_runs WHERE id=$1", [isolatedRunId]);
    }
  }, 20_000);



});
