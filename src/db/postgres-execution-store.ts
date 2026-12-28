import type { BeginCapabilityResult, CapabilityReceipt, CapabilityReceiptReconciliation, ExecutionStore } from "../core/execution-store.js";
import type { CapabilityResult, ExecutionEvent, RunRecord } from "../core/types.js";
import type { WorkerLease } from "../core/execution-store.js";
import type { ObjectiveSubmissionIdentity, ObjectiveSubmissionLookup } from "../core/objective-submission-identity.js";
import { matchObjectiveSubmissionIdentity, validateObjectiveSubmissionIdentity } from "../core/objective-submission-identity.js";
import { assertCurrentRunSnapshot, upgradeRunSnapshot } from "../core/snapshot.js";
import { PostgresExecutionEventWriter } from "./postgres-execution-event-writer.js";
import { PostgresTenantTransactionRunner, type TenantSqlClient, type TenantSqlPool } from "./postgres-tenant-transaction.js";

function requestOperatorId(event: Omit<ExecutionEvent, "sequence">): string {
  const operatorId = event.payload?.operatorId;
  if (typeof operatorId !== "string" || !operatorId.trim()) throw new Error("Authenticated operator identity is required to release a quarantined capability slot.");
  return operatorId;
}

interface QueryResult<Row> { rows: Row[]; }
interface SqlClient {
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>;
  release(error?: Error): void;
}
interface SqlPool { connect(): Promise<SqlClient>; }

/**
 * PostgreSQL adapter compatible with pg.Pool.
 * A per-run row lock serializes snapshot/event writes and allocates event sequence numbers safely.
 */
export class PostgresExecutionStore implements ExecutionStore {
  private readonly eventWriter = new PostgresExecutionEventWriter();
  private readonly transactions: PostgresTenantTransactionRunner;

  constructor(private readonly pool: SqlPool, readonly tenantId: string) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for PostgreSQL execution storage.");
    this.transactions = new PostgresTenantTransactionRunner(pool as TenantSqlPool, tenantId);
  }

  /** Run operator work on the same transaction/tenant context used by the execution store. */
  withTransaction<T>(operation: (client: TenantSqlClient) => Promise<T>): Promise<T> {
    return this.transactions.run(operation);
  }

  /** Bind tenant context to one checked-out connection and clear it before returning it to the pool. */
  private async connect(): Promise<SqlClient> {
    const client = await this.pool.connect();
    try {
      await client.query("SELECT set_config('ordinatio.tenant_id', $1, false)", [this.tenantId]);
    } catch (error) {
      client.release(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    return {
      query: (sql, values) => client.query(sql, values),
      release: (error) => {
        void client.query("SELECT set_config('ordinatio.tenant_id', '', false)")
          .then(() => client.release(error))
          .catch((resetError) => client.release(resetError instanceof Error ? resetError : new Error(String(resetError))));
      },
    };
  }

  async appendRunEvent(run: RunRecord, event: Omit<ExecutionEvent, "sequence">, lease?: WorkerLease): Promise<ExecutionEvent> {
    assertCurrentRunSnapshot(run);
    if (event.runId !== run.id) throw new Error("Event runId must match the run snapshot.");
    if (run.objective.tenantId !== this.tenantId) throw new Error("Run tenantId does not match the PostgreSQL store tenant.");
    const client = await this.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO ordinatio_runs (id, tenant_id, status, objective_id, snapshot, snapshot_version, created_at, updated_at)
         VALUES ($1, $7, $2, $3, $4::jsonb, $8, $5, $6) ON CONFLICT DO NOTHING`,
        [run.id, run.status, run.objective.id, JSON.stringify(run), run.createdAt, run.updatedAt, this.tenantId, run.schemaVersion],
      );
      const locked = await client.query<{ id: string }>(
        "SELECT id FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE", [run.id,this.tenantId],
      );
      if (!locked.rows[0]) throw new Error("Run does not exist in the current tenant context.");
      if (lease) {
        const fenced = await client.query<{ run_id: string }>(
          "SELECT run_id FROM ordinatio_worker_leases WHERE run_id=$1 AND tenant_id=$2 AND worker_id=$3 AND lease_token=$4 AND expires_at>NOW() FOR UPDATE",
          [run.id,this.tenantId,lease.workerId,lease.token],
        );
        if (!fenced.rows[0]) throw new Error("Worker lease lost; stale worker write rejected.");
      }
      const appended = await this.eventWriter.append(client,this.tenantId,event);
      if (appended.inserted) {
        await client.query(
          `UPDATE ordinatio_runs SET status=$2,objective_id=$3,snapshot=$4::jsonb,snapshot_version=$6,updated_at=$5
           WHERE id=$1 AND tenant_id=$7`,
          [run.id,run.status,run.objective.id,JSON.stringify(run),run.updatedAt,run.schemaVersion,this.tenantId],
        );
        if (appended.event.type === "run.approved" || appended.event.type === "run.rejected") {
          await client.query(
            `INSERT INTO ordinatio_approval_decisions (run_id,tenant_id,decision,decided_at,payload)
             VALUES ($1,$5,$2,$3,$4::jsonb)
             ON CONFLICT (run_id) DO UPDATE SET decision=EXCLUDED.decision,decided_at=EXCLUDED.decided_at,payload=EXCLUDED.payload`,
            [run.id,appended.event.type === "run.approved" ? "approved" : "rejected",
              appended.event.occurredAt,JSON.stringify(appended.event.payload ?? {}),this.tenantId],
          );
        }
      }
      await client.query("COMMIT");
      return appended.event;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async reconcileInterruptedStep(run: RunRecord, event: Omit<ExecutionEvent, "sequence">, receiptUpdate: CapabilityReceiptReconciliation): Promise<void> {
    await this.transactions.run((client) => this.reconcileInterruptedStepInTransaction(client, run, event, receiptUpdate));
  }

  /** Execute inside a caller-owned tenant transaction; does not commit or release the connection. */
  async reconcileInterruptedStepInTransaction(client: TenantSqlClient, run: RunRecord, event: Omit<ExecutionEvent, "sequence">, receiptUpdate: CapabilityReceiptReconciliation): Promise<string[]> {
    assertCurrentRunSnapshot(run);
    if (event.runId !== run.id || event.stepId !== receiptUpdate.stepId || receiptUpdate.runId !== run.id ||
        (receiptUpdate.outcome === "retry" ? event.type !== "step.retry_authorized" : event.type !== "step.reconciled")) {
      throw new Error("Reconciliation run and step identities must match the event and receipt.");
    }
    if (run.objective.tenantId !== this.tenantId) throw new Error("Run tenantId does not match the PostgreSQL store tenant.");
    if (run.status !== "interrupted" || receiptUpdate.key !== `${run.id}:${receiptUpdate.stepId}`) {
      throw new Error("Reconciliation must preserve an interrupted run and use its canonical receipt key.");
    }
    const lockedRun = await client.query<{ snapshot: unknown; snapshot_version: number }>(
      "SELECT snapshot, snapshot_version FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE", [run.id,this.tenantId],
    );
    const slotCandidate = await client.query<{ capability_id: string; capability_version: string }>(
      `SELECT capability_id,capability_version FROM ordinatio_execution_slots
       WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 AND invocation_kind='forward'`,
      [this.tenantId,run.id,receiptUpdate.stepId,receiptUpdate.attempt],
    );
    if (slotCandidate.rows[0]) {
      await client.query(
        `SELECT 1 FROM ordinatio_capability_concurrency_policies
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3 FOR UPDATE`,
        [this.tenantId,slotCandidate.rows[0].capability_id,slotCandidate.rows[0].capability_version],
      );
    }
    const stored = lockedRun.rows[0];
    if (!stored) throw new Error("Persisted run not found for reconciliation.");
    const activeLease = await client.query<{ run_id: string }>(
      "SELECT run_id FROM ordinatio_worker_leases WHERE run_id=$1 AND tenant_id=$2 AND expires_at>NOW() FOR UPDATE",
      [run.id,this.tenantId],
    );
    if (activeLease.rows[0]) throw new Error("Cannot reconcile a forward invocation while a worker lease is active.");
    const current = upgradeRunSnapshot(stored.snapshot, Number(stored.snapshot_version));
    const currentStep = current.steps.find((item) => item.step.id === receiptUpdate.stepId);
    if (current.status !== "interrupted" || current.updatedAt !== receiptUpdate.expectedRunUpdatedAt ||
        !currentStep || currentStep.status !== "interrupted" || (currentStep.attempt ?? 1) !== receiptUpdate.attempt) {
      throw new Error("Persisted step is no longer interrupted at the requested attempt.");
    }
    const slotResult = await client.query<{ slot_id: string; state: string }>(
      `SELECT slot_id,state FROM ordinatio_execution_slots
       WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 AND invocation_kind='forward'
       FOR UPDATE`,
      [this.tenantId,run.id,receiptUpdate.stepId,receiptUpdate.attempt],
    );
    if (slotResult.rows[0] && slotResult.rows[0].state !== "quarantined") {
      throw new Error("A concurrency-governed invocation must be quarantined before operator reconciliation.");
    }
    const receiptResult = await client.query<{
      logical_key: string; attempt: number; run_id: string; step_id: string; payload_hash: string;
      status: CapabilityReceipt["status"];
    }>(
      "SELECT logical_key, attempt, run_id, step_id, payload_hash, status FROM ordinatio_capability_receipts WHERE logical_key = $1 AND attempt = $2 FOR UPDATE",
      [receiptUpdate.key, receiptUpdate.attempt],
    );
    const receipt = receiptResult.rows[0];
    if (!receipt || receipt.run_id !== run.id || receipt.step_id !== receiptUpdate.stepId ||
        !["started", "uncertain"].includes(receipt.status)) {
      throw new Error("A matching started or uncertain capability receipt is required for reconciliation.");
    }

    const status = receiptUpdate.outcome === "completed" ? "completed"
      : receiptUpdate.outcome === "failed" ? "failed" : "reconciled";
    const result = receiptUpdate.outcome === "completed" ? JSON.stringify(receiptUpdate.result) : null;
    await client.query(
      "UPDATE ordinatio_capability_receipts SET status = $3, result = $4::jsonb, error = $5, updated_at = NOW() WHERE logical_key = $1 AND attempt = $2",
      [receiptUpdate.key, receiptUpdate.attempt, status, result,
        receiptUpdate.outcome === "completed" ? null : receiptUpdate.error],
    );
    if (slotResult.rows[0]) {
      await client.query(
        `UPDATE ordinatio_execution_slots SET state='released',released_at=NOW(),terminal_reason=$3,
           reconciled_by=$4,reconciled_at=NOW()
         WHERE slot_id=$1 AND tenant_id=$2 AND state='quarantined'`,
        [slotResult.rows[0].slot_id,this.tenantId,(receiptUpdate.outcome === "completed" ? "operator confirmed completion" : receiptUpdate.error),requestOperatorId(event)],
      );
    }
    const operatorId=requestOperatorId(event);
    const eventIds: string[] = [];
    await client.query(
      "UPDATE ordinatio_runs SET status=$2,objective_id=$3,snapshot=$4::jsonb,snapshot_version=$6,updated_at=$5 WHERE id=$1 AND tenant_id=$7",
      [run.id,run.status,run.objective.id,JSON.stringify(run),run.updatedAt,run.schemaVersion,this.tenantId],
    );
    const receiptEventId=crypto.randomUUID(); eventIds.push(receiptEventId);
    await this.eventWriter.append(client,this.tenantId,{
      id:receiptEventId,runId:run.id,type:"receipt.reconciled",occurredAt:new Date().toISOString(),
      actor:{type:"operator",id:operatorId},subject:{type:"receipt",id:receiptUpdate.key},stepId:receiptUpdate.stepId,
      payload:{attempt:receiptUpdate.attempt,outcome:receiptUpdate.outcome},
    });
    if(slotResult.rows[0]) { const slotEventId=crypto.randomUUID(); eventIds.push(slotEventId); await this.eventWriter.append(client,this.tenantId,{
      id:slotEventId,runId:run.id,type:"slot.released",occurredAt:new Date().toISOString(),
      actor:{type:"operator",id:operatorId},subject:{type:"slot",id:slotResult.rows[0].slot_id},stepId:receiptUpdate.stepId,
      payload:{attempt:receiptUpdate.attempt,reason:"operator reconciliation"},
    }); }
    const auditEventId=crypto.randomUUID(); eventIds.push(auditEventId);
    await this.eventWriter.append(client,this.tenantId,{
      id:auditEventId,runId:run.id,type:"operator.reconciliation_recorded",occurredAt:new Date().toISOString(),
      actor:{type:"operator",id:operatorId},subject:{type:"receipt",id:receiptUpdate.key},stepId:receiptUpdate.stepId,
      payload:{attempt:receiptUpdate.attempt,outcome:receiptUpdate.outcome},
    });
    eventIds.push(event.id);
    await this.eventWriter.append(client,this.tenantId,{...event,actor:{type:"operator",id:operatorId}});
    return eventIds;
  }

  async reconcileCompensationReceipt(event: Omit<ExecutionEvent, "sequence">, receiptUpdate: CapabilityReceiptReconciliation): Promise<void> {
    await this.transactions.run((client) => this.reconcileCompensationReceiptInTransaction(client, event, receiptUpdate));
  }

  /** Execute inside a caller-owned tenant transaction; does not commit or release the connection. */
  async reconcileCompensationReceiptInTransaction(client: TenantSqlClient, event: Omit<ExecutionEvent, "sequence">, receiptUpdate: CapabilityReceiptReconciliation): Promise<string[]> {
    if (!event.runId || receiptUpdate.runId !== event.runId || !event.stepId ||
        !receiptUpdate.stepId.endsWith("::compensation") ||
        (receiptUpdate.outcome === "retry" ? event.type !== "saga.compensation.retry_authorized" : event.type !== "saga.compensation.reconciled") ||
        event.stepId !== receiptUpdate.stepId.replace(/::compensation$/, "") ||
        receiptUpdate.key !== `${event.runId}:${event.stepId}:compensation`) {
      throw new Error("Compensation reconciliation identities and event type are invalid.");
    }
    const locked = await client.query<{ updated_at: Date | string; status: RunRecord["status"] }>(
      "SELECT updated_at,status FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE", [event.runId,this.tenantId],
    );
    const slotCandidate = await client.query<{ capability_id: string; capability_version: string }>(
      `SELECT capability_id,capability_version FROM ordinatio_execution_slots
       WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 AND invocation_kind='compensation'`,
      [this.tenantId,event.runId,receiptUpdate.stepId,receiptUpdate.attempt],
    );
    if (slotCandidate.rows[0]) {
      await client.query(
        `SELECT 1 FROM ordinatio_capability_concurrency_policies
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3 FOR UPDATE`,
        [this.tenantId,slotCandidate.rows[0].capability_id,slotCandidate.rows[0].capability_version],
      );
    }
    const run = locked.rows[0];
    if (!run || !["failed", "interrupted"].includes(run.status) ||
        new Date(run.updated_at).toISOString() !== receiptUpdate.expectedRunUpdatedAt) {
      throw new Error("Run changed or is not eligible for compensation reconciliation.");
    }
    const activeLease = await client.query<{ run_id: string }>(
      "SELECT run_id FROM ordinatio_worker_leases WHERE run_id=$1 AND tenant_id=$2 AND expires_at>NOW() FOR UPDATE",
      [event.runId,this.tenantId],
    );
    if (activeLease.rows[0]) throw new Error("Cannot reconcile compensation while a worker lease is active.");
    const slotResult = await client.query<{ slot_id: string; state: string }>(
      `SELECT slot_id,state FROM ordinatio_execution_slots
       WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 AND invocation_kind='compensation'
       FOR UPDATE`,
      [this.tenantId,event.runId,receiptUpdate.stepId,receiptUpdate.attempt],
    );
    if (slotResult.rows[0] && slotResult.rows[0].state !== "quarantined") {
      throw new Error("A concurrency-governed compensation must be quarantined before operator reconciliation.");
    }
    const receiptResult = await client.query<{
      run_id: string; step_id: string; status: CapabilityReceipt["status"];
    }>(
      "SELECT run_id, step_id, status FROM ordinatio_capability_receipts WHERE logical_key = $1 AND attempt = $2 FOR UPDATE",
      [receiptUpdate.key, receiptUpdate.attempt],
    );
    const receipt = receiptResult.rows[0];
    if (!receipt || receipt.run_id !== event.runId || receipt.step_id !== receiptUpdate.stepId ||
        (!["started", "uncertain"].includes(receipt.status) &&
          !(receiptUpdate.outcome === "retry" && receipt.status === "failed"))) {
      throw new Error("A matching reconcilable compensation receipt is required.");
    }
    const status = receiptUpdate.outcome === "completed" ? "completed"
      : receiptUpdate.outcome === "failed" ? "failed" : "reconciled";
    await client.query(
      "UPDATE ordinatio_capability_receipts SET status = $3, result = $4::jsonb, error = $5, updated_at = NOW() WHERE logical_key = $1 AND attempt = $2",
      [receiptUpdate.key, receiptUpdate.attempt, status,
        receiptUpdate.outcome === "completed" ? JSON.stringify(receiptUpdate.result) : null,
        receiptUpdate.outcome === "completed" ? null : receiptUpdate.error],
    );
    if (slotResult.rows[0]) {
      await client.query(
        `UPDATE ordinatio_execution_slots SET state='released',released_at=NOW(),terminal_reason=$3,
           reconciled_by=$4,reconciled_at=NOW()
         WHERE slot_id=$1 AND tenant_id=$2 AND state='quarantined'`,
        [slotResult.rows[0].slot_id,this.tenantId,(receiptUpdate.outcome === "completed" ? "operator confirmed completion" : receiptUpdate.error),requestOperatorId(event)],
      );
    }
    const operatorId=requestOperatorId(event);
    const eventIds: string[] = [];
    const receiptEventId=crypto.randomUUID(); eventIds.push(receiptEventId);
    await this.eventWriter.append(client,this.tenantId,{
      id:receiptEventId,runId:event.runId,type:"receipt.reconciled",occurredAt:new Date().toISOString(),
      actor:{type:"operator",id:operatorId},subject:{type:"receipt",id:receiptUpdate.key},stepId:receiptUpdate.stepId,
      payload:{attempt:receiptUpdate.attempt,outcome:receiptUpdate.outcome},
    });
    if(slotResult.rows[0]) { const slotEventId=crypto.randomUUID(); eventIds.push(slotEventId); await this.eventWriter.append(client,this.tenantId,{
      id:slotEventId,runId:event.runId,type:"slot.released",occurredAt:new Date().toISOString(),
      actor:{type:"operator",id:operatorId},subject:{type:"slot",id:slotResult.rows[0].slot_id},stepId:receiptUpdate.stepId,
      payload:{attempt:receiptUpdate.attempt,reason:"operator compensation reconciliation"},
    }); }
    const auditEventId=crypto.randomUUID(); eventIds.push(auditEventId);
    await this.eventWriter.append(client,this.tenantId,{
      id:auditEventId,runId:event.runId,type:"operator.reconciliation_recorded",occurredAt:new Date().toISOString(),
      actor:{type:"operator",id:operatorId},subject:{type:"receipt",id:receiptUpdate.key},stepId:receiptUpdate.stepId,
      payload:{attempt:receiptUpdate.attempt,outcome:receiptUpdate.outcome},
    });
    eventIds.push(event.id);
    await this.eventWriter.append(client,this.tenantId,{...event,actor:{type:"operator",id:operatorId}});
    return eventIds;
  }

  async saveRun(run: RunRecord, event: ExecutionEvent): Promise<void> {
    assertCurrentRunSnapshot(run);
    if (event.runId !== run.id) throw new Error("Event runId must match the run snapshot.");
    if (run.objective.tenantId !== this.tenantId) throw new Error("Run tenantId does not match the PostgreSQL store tenant.");
    const client = await this.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO ordinatio_runs (id,tenant_id,status,objective_id,snapshot,snapshot_version,created_at,updated_at)
         VALUES ($1,$7,$2,$3,$4::jsonb,$8,$5,$6) ON CONFLICT DO NOTHING`,
        [run.id,run.status,run.objective.id,JSON.stringify(run),run.createdAt,run.updatedAt,this.tenantId,run.schemaVersion],
      );
      await client.query("SELECT id FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[run.id,this.tenantId]);
      const appended=await this.eventWriter.append(client,this.tenantId,event);
      if (appended.event.sequence !== event.sequence) {
        throw new Error(`Invalid event sequence for run ${run.id}; expected ${appended.event.sequence}, received ${event.sequence}.`);
      }
      if (appended.inserted) {
        await client.query(
          `UPDATE ordinatio_runs SET status=$2,objective_id=$3,snapshot=$4::jsonb,snapshot_version=$6,updated_at=$5
           WHERE id=$1 AND tenant_id=$7`,
          [run.id,run.status,run.objective.id,JSON.stringify(run),run.updatedAt,run.schemaVersion,this.tenantId],
        );
        if (event.type === "run.approved" || event.type === "run.rejected") {
          await client.query(
            `INSERT INTO ordinatio_approval_decisions (run_id,tenant_id,decision,decided_at,payload)
             VALUES ($1,$5,$2,$3,$4::jsonb)
             ON CONFLICT (run_id) DO UPDATE SET decision=EXCLUDED.decision,decided_at=EXCLUDED.decided_at,payload=EXCLUDED.payload`,
            [run.id,event.type === "run.approved" ? "approved" : "rejected",event.occurredAt,JSON.stringify(event.payload ?? {}),this.tenantId],
          );
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async beginCapability(key: string, runId: string, stepId: string, payloadHash: string, attempt: number): Promise<BeginCapabilityResult> {
    if (!key.trim() || !runId.trim() || !stepId.trim() || !payloadHash.trim() || !Number.isSafeInteger(attempt) || attempt < 1) {
      throw new Error("Valid capability identity, payload hash, and positive attempt are required.");
    }
    const client=await this.connect();
    try {
      await client.query("BEGIN");
      const run=await client.query<{id:string}>(
        "SELECT id FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[runId,this.tenantId],
      );
      if(!run.rows[0])throw new Error("Capability receipt run is not visible in the current tenant.");
      const inserted=await client.query(
        `INSERT INTO ordinatio_capability_receipts (tenant_id,logical_key,attempt,run_id,step_id,payload_hash,status)
         VALUES ($6,$1,$2,$3,$4,$5,'started')
         ON CONFLICT (tenant_id,logical_key,attempt) DO NOTHING RETURNING logical_key`,
        [key,attempt,runId,stepId,payloadHash,this.tenantId],
      );
      const result=await client.query<{
        logical_key:string;attempt:number;run_id:string;step_id:string;payload_hash:string;
        status:CapabilityReceipt["status"];result:CapabilityResult|null;error:string|null;
        created_at:Date;updated_at:Date;
      }>("SELECT * FROM ordinatio_capability_receipts WHERE tenant_id=$3 AND logical_key=$1 AND attempt=$2",[key,attempt,this.tenantId]);
      const row=result.rows[0];
      if(!row)throw new Error("Capability receipt could not be read after insertion.");
      if(row.payload_hash!==payloadHash||row.run_id!==runId||row.step_id!==stepId) {
        throw new Error("Capability payload integrity mismatch for the same logical step and attempt.");
      }
      if(inserted.rows.length===1) {
        await this.eventWriter.append(client,this.tenantId,{
          id:crypto.randomUUID(),runId,type:"receipt.started",occurredAt:new Date().toISOString(),
          actor:{type:"runtime"},subject:{type:"receipt",id:key},stepId,
          payload:{attempt},
        });
      }
      await client.query("COMMIT");
      return {receipt:this.mapReceipt(row),created:inserted.rows.length===1};
    } catch(error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {client.release();}
  }

  async completeCapability(key: string, attempt: number, result: CapabilityResult, lease?: WorkerLease): Promise<CapabilityReceipt> {
    const client=await this.connect();
    try {
      await client.query("BEGIN");
      const identity=await client.query<{run_id:string;step_id:string}>(
        "SELECT run_id,step_id FROM ordinatio_capability_receipts WHERE logical_key=$1 AND attempt=$2",[key,attempt],
      );
      const receiptIdentity=identity.rows[0];
      if(!receiptIdentity)throw new Error("Capability receipt not found.");
      const run=await client.query<{id:string}>(
        "SELECT id FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[receiptIdentity.run_id,this.tenantId],
      );
      if(!run.rows[0])throw new Error("Capability receipt run is not visible in the current tenant.");
      if(lease) {
        const fenced=await client.query<{run_id:string}>(
          "SELECT run_id FROM ordinatio_worker_leases WHERE run_id=$1 AND tenant_id=$2 AND worker_id=$3 AND lease_token=$4 AND expires_at>NOW() FOR UPDATE",
          [receiptIdentity.run_id,this.tenantId,lease.workerId,lease.token],
        );
        if(!fenced.rows[0])throw new Error("Worker lease lost; stale capability completion rejected.");
      }
      const updated=await client.query<{
        logical_key:string;attempt:number;run_id:string;step_id:string;payload_hash:string;
        status:CapabilityReceipt["status"];result:CapabilityResult|null;error:string|null;
        created_at:Date;updated_at:Date;
      }>(
        `UPDATE ordinatio_capability_receipts SET status='completed',result=$3::jsonb,error=NULL,updated_at=NOW()
         WHERE logical_key=$1 AND attempt=$2 AND status='started' RETURNING *`,
        [key,attempt,JSON.stringify(result)],
      );
      let row=updated.rows[0];
      if(!row) {
        const existing=await client.query<{
          logical_key:string;attempt:number;run_id:string;step_id:string;payload_hash:string;
          status:CapabilityReceipt["status"];result:CapabilityResult|null;error:string|null;
          created_at:Date;updated_at:Date;
        }>("SELECT * FROM ordinatio_capability_receipts WHERE logical_key=$1 AND attempt=$2 FOR UPDATE",[key,attempt]);
        row=existing.rows[0];
        if(!row)throw new Error("Capability receipt not found.");
        if(row.status!=="completed")throw new Error(`Cannot complete a capability receipt in ${row.status} state.`);
      } else {
        await this.eventWriter.append(client,this.tenantId,{
          id:crypto.randomUUID(),runId:row.run_id,type:"receipt.completed",occurredAt:new Date().toISOString(),
          actor:lease?{type:"worker",id:lease.workerId}:{type:"runtime"},
          subject:{type:"receipt",id:row.logical_key},stepId:row.step_id,
          payload:{attempt:row.attempt},
        });
      }
      await client.query("COMMIT");
      return this.mapReceipt(row);
    } catch(error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {client.release();}
  }

  async markCapabilityUncertain(key: string, attempt: number, error: string): Promise<CapabilityReceipt> {
    const client=await this.connect();
    try {
      await client.query("BEGIN");
      const identity=await client.query<{run_id:string;step_id:string}>(
        "SELECT run_id,step_id FROM ordinatio_capability_receipts WHERE logical_key=$1 AND attempt=$2",[key,attempt],
      );
      const receiptIdentity=identity.rows[0];
      if(!receiptIdentity)throw new Error("Capability receipt not found.");
      const run=await client.query<{id:string}>(
        "SELECT id FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[receiptIdentity.run_id,this.tenantId],
      );
      if(!run.rows[0])throw new Error("Capability receipt run is not visible in the current tenant.");
      const updated=await client.query<{
        logical_key:string;attempt:number;run_id:string;step_id:string;payload_hash:string;
        status:CapabilityReceipt["status"];result:CapabilityResult|null;error:string|null;
        created_at:Date;updated_at:Date;
      }>(
        `UPDATE ordinatio_capability_receipts SET status='uncertain',error=$3,updated_at=NOW()
         WHERE logical_key=$1 AND attempt=$2 AND status='started' RETURNING *`,
        [key,attempt,error],
      );
      let row=updated.rows[0];
      if(!row) {
        const existing=await client.query<{
          logical_key:string;attempt:number;run_id:string;step_id:string;payload_hash:string;
          status:CapabilityReceipt["status"];result:CapabilityResult|null;error:string|null;
          created_at:Date;updated_at:Date;
        }>("SELECT * FROM ordinatio_capability_receipts WHERE logical_key=$1 AND attempt=$2 FOR UPDATE",[key,attempt]);
        row=existing.rows[0];
        if(!row)throw new Error("Capability receipt not found.");
        if(row.status==="completed")throw new Error("A completed capability receipt cannot become uncertain.");
        if(row.status!=="uncertain")throw new Error(`Cannot mark a capability receipt in ${row.status} state uncertain.`);
      } else {
        await this.eventWriter.append(client,this.tenantId,{
          id:crypto.randomUUID(),runId:row.run_id,type:"receipt.uncertain",occurredAt:new Date().toISOString(),
          actor:{type:"runtime"},subject:{type:"receipt",id:row.logical_key},stepId:row.step_id,
          payload:{attempt},
        });
      }
      await client.query("COMMIT");
      return this.mapReceipt(row);
    } catch(error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {client.release();}
  }

  async getCapabilityReceipt(key: string, attempt?: number): Promise<CapabilityReceipt | null> {
    const client = await this.connect();
    try {
      const result = attempt === undefined
        ? await client.query<{ logical_key: string; attempt: number; run_id: string; step_id: string; payload_hash: string; status: CapabilityReceipt["status"]; result: CapabilityResult | null; error: string | null; created_at: Date; updated_at: Date }>(
            "SELECT * FROM ordinatio_capability_receipts WHERE tenant_id=$2 AND logical_key = $1 ORDER BY attempt DESC LIMIT 1", [key,this.tenantId])
        : await client.query<{ logical_key: string; attempt: number; run_id: string; step_id: string; payload_hash: string; status: CapabilityReceipt["status"]; result: CapabilityResult | null; error: string | null; created_at: Date; updated_at: Date }>(
            "SELECT * FROM ordinatio_capability_receipts WHERE tenant_id=$3 AND logical_key = $1 AND attempt = $2", [key, attempt,this.tenantId]);
      return result.rows[0] ? this.mapReceipt(result.rows[0]) : null;
    } finally { client.release(); }
  }

  private mapReceipt(row: {
    logical_key: string; attempt: number; run_id: string; step_id: string; payload_hash: string;
    status: CapabilityReceipt["status"]; result: CapabilityResult | null; error: string | null;
    created_at: Date; updated_at: Date;
  }): CapabilityReceipt {
    return {
      key: row.logical_key, attempt: row.attempt, runId: row.run_id, stepId: row.step_id,
      payloadHash: row.payload_hash, status: row.status,
      ...(row.result ? { result: row.result } : {}), ...(row.error ? { error: row.error } : {}),
      createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    };
  }

  async acquireLease(runId: string, workerId: string, leaseMs: number): Promise<WorkerLease | null> {
    if (!workerId.trim() || !Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
      throw new Error("workerId and a positive integer lease duration are required.");
    }
    const token=crypto.randomUUID();
    const client=await this.connect();
    try {
      await client.query("BEGIN");
      const run=await client.query<{id:string}>(
        "SELECT id FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[runId,this.tenantId],
      );
      if(!run.rows[0])throw new Error("Cannot acquire a worker lease for a run outside the current tenant.");
      const result=await client.query<{run_id:string;worker_id:string;lease_token:string;expires_at:Date}>(
        `INSERT INTO ordinatio_worker_leases (run_id,tenant_id,worker_id,lease_token,expires_at)
         VALUES ($1,$5,$2,$3,NOW()+($4*INTERVAL '1 millisecond'))
         ON CONFLICT (run_id) DO UPDATE SET worker_id=EXCLUDED.worker_id,lease_token=EXCLUDED.lease_token,
           expires_at=EXCLUDED.expires_at
         WHERE ordinatio_worker_leases.expires_at<=NOW()
         RETURNING run_id,worker_id,lease_token,expires_at`,
        [runId,workerId,token,leaseMs,this.tenantId],
      );
      await client.query("COMMIT");
      const row=result.rows[0];
      return row?{runId:row.run_id,workerId:row.worker_id,token:row.lease_token,expiresAt:row.expires_at.toISOString()}:null;
    } catch(error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {client.release();}
  }

  async renewLease(lease: WorkerLease, leaseMs: number): Promise<WorkerLease | null> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new Error("A positive integer lease duration is required.");
    const client = await this.connect();
    try {
      const result = await client.query<{ run_id: string; worker_id: string; lease_token: string; expires_at: Date }>(
        "UPDATE ordinatio_worker_leases SET expires_at = GREATEST(NOW() + ($3 * INTERVAL '1 millisecond'), expires_at + INTERVAL '1 millisecond') WHERE run_id = $1 AND lease_token = $2 AND expires_at > NOW() RETURNING run_id, worker_id, lease_token, expires_at",
        [lease.runId, lease.token, leaseMs],
      );
      const row = result.rows[0];
      return row ? { runId: row.run_id, workerId: row.worker_id, token: row.lease_token, expiresAt: row.expires_at.toISOString() } : null;
    } finally { client.release(); }
  }

  async releaseLease(lease: WorkerLease): Promise<boolean> {
    const client = await this.connect();
    try {
      const result = await client.query("DELETE FROM ordinatio_worker_leases WHERE run_id = $1 AND lease_token = $2 RETURNING run_id", [lease.runId, lease.token]);
      return result.rows.length === 1;
    } finally { client.release(); }
  }

  async isLeaseActive(lease: WorkerLease): Promise<boolean> {
    const client = await this.connect();
    try {
      const result = await client.query("SELECT 1 FROM ordinatio_worker_leases WHERE run_id = $1 AND lease_token = $2 AND expires_at > NOW()", [lease.runId, lease.token]);
      return result.rows.length === 1;
    } finally { client.release(); }
  }

  async appendOperatorActionEventInTransaction(
    client: TenantSqlClient,
    event: Omit<ExecutionEvent, "sequence">,
  ): Promise<ExecutionEvent> {
    if (event.actor?.type !== "operator") throw new Error("Operator action audit events require trusted operator attribution.");
    const appended = await this.eventWriter.append(client, this.tenantId, event);
    return appended.event;
  }

  async getRunInTransaction(client: TenantSqlClient, runId: string): Promise<RunRecord | null> {
    const result = await client.query<{ snapshot: unknown; snapshot_version: number }>(
      "SELECT snapshot, snapshot_version FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
      [runId,this.tenantId],
    );
    const row = result.rows[0];
    return row ? upgradeRunSnapshot(row.snapshot, Number(row.snapshot_version)) : null;
  }

  async getCapabilityReceiptInTransaction(client: TenantSqlClient, key: string, attempt?: number): Promise<CapabilityReceipt | null> {
    const result = attempt === undefined
      ? await client.query<{ logical_key:string;attempt:number;run_id:string;step_id:string;payload_hash:string;status:CapabilityReceipt["status"];result:CapabilityResult|null;error:string|null;created_at:Date;updated_at:Date }>(
          "SELECT * FROM ordinatio_capability_receipts WHERE tenant_id=$2 AND logical_key=$1 ORDER BY attempt DESC LIMIT 1",[key,this.tenantId])
      : await client.query<{ logical_key:string;attempt:number;run_id:string;step_id:string;payload_hash:string;status:CapabilityReceipt["status"];result:CapabilityResult|null;error:string|null;created_at:Date;updated_at:Date }>(
          "SELECT * FROM ordinatio_capability_receipts WHERE logical_key=$1 AND attempt=$2",[key,attempt]);
    return result.rows[0] ? this.mapReceipt(result.rows[0]) : null;
  }

  async getRunByObjectiveIdentity(identity: ObjectiveSubmissionIdentity): Promise<ObjectiveSubmissionLookup> {
    validateObjectiveSubmissionIdentity(identity);
    if (identity.tenantId !== this.tenantId) throw new Error("Objective lookup tenant does not match the PostgreSQL store tenant.");
    const client = await this.connect();
    try {
      const result = await client.query<{ snapshot: unknown; snapshot_version: number }>(
        "SELECT snapshot, snapshot_version FROM ordinatio_runs WHERE tenant_id=$1 AND objective_id=$2",
        [this.tenantId, identity.objectiveId],
      );
      if (result.rows.length === 0) return { outcome: "absent" };
      if (result.rows.length !== 1) return { outcome: "conflict", reason: "snapshot_identity_mismatch" };
      const row = result.rows[0];
      if (!row) return { outcome: "absent" };
      const run = upgradeRunSnapshot(row.snapshot, Number(row.snapshot_version));
      return matchObjectiveSubmissionIdentity(run, identity);
    } finally { client.release(); }
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const client = await this.connect();
    try {
      const result = await client.query<{ snapshot: unknown; snapshot_version: number }>(
        "SELECT snapshot, snapshot_version FROM ordinatio_runs WHERE id = $1 AND tenant_id = $2", [runId,this.tenantId],
      );
      const row = result.rows[0];
      return row ? upgradeRunSnapshot(row.snapshot, Number(row.snapshot_version)) : null;
    } finally { client.release(); }
  }

  async listRecoverableRuns(): Promise<RunRecord[]> {
    const client = await this.connect();
    try {
      const result = await client.query<{ snapshot: unknown; snapshot_version: number }>(
        "SELECT snapshot, snapshot_version FROM ordinatio_runs WHERE tenant_id=$1 AND status IN ('running', 'awaiting_approval', 'interrupted', 'failed') ORDER BY updated_at", [this.tenantId],
      );
      return result.rows.map((row) => upgradeRunSnapshot(row.snapshot, Number(row.snapshot_version)));
    } finally { client.release(); }
  }

  async getJournalCheckpoint(runId: string): Promise<{ sequence: number; eventId: string | null }> {
    const client = await this.connect();
    try {
      const result = await client.query<{ sequence: string | null; event_id: string | null }>(
        "SELECT MAX(sequence)::text AS sequence,(ARRAY_AGG(id ORDER BY sequence DESC))[1] AS event_id FROM ordinatio_execution_events WHERE run_id=$1 AND tenant_id=$2",
        [runId,this.tenantId],
      );
      return { sequence: Number(result.rows[0]?.sequence ?? 0), eventId: result.rows[0]?.event_id ?? null };
    } finally { client.release(); }
  }

  async listEventsPage(runId: string, afterSequence: number, limit: number): Promise<import("../core/execution-store.js").ExecutionEventPage> {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("afterSequence must be non-negative and limit must be between 1 and 100.");
    }
    const client = await this.connect();
    try {
      const result = await client.query<{
        id:string;run_id:string;sequence:string;event_type:ExecutionEvent["type"];occurred_at:Date;recorded_at:Date;
        schema_version:number;correlation_id:string|null;causation_id:string|null;
        actor_type:NonNullable<ExecutionEvent["actor"]>["type"];actor_id:string|null;
        subject_type:NonNullable<ExecutionEvent["subject"]>["type"];subject_id:string;
        fencing_context:ExecutionEvent["fencingContext"]|null;step_id:string|null;payload:Record<string,unknown>|null;
      }>(
        `SELECT id,run_id,sequence,event_type,occurred_at,recorded_at,schema_version,correlation_id,causation_id,
                actor_type,actor_id,subject_type,subject_id,fencing_context,step_id,payload
         FROM ordinatio_execution_events WHERE run_id=$1 AND tenant_id=$4 AND sequence>$2 ORDER BY sequence LIMIT $3`,
        [runId,afterSequence,limit+1,this.tenantId],
      );
      const hasMore=result.rows.length>limit;
      const rows=result.rows.slice(0,limit);
      const events=rows.map(row=>({
        id:row.id,runId:row.run_id,sequence:Number(row.sequence),type:row.event_type,
        occurredAt:row.occurred_at.toISOString(),recordedAt:row.recorded_at.toISOString(),schemaVersion:1 as const,
        ...(row.correlation_id!==null?{correlationId:row.correlation_id}:{}),
        ...(row.causation_id!==null?{causationId:row.causation_id}:{}),
        actor:{type:row.actor_type,...(row.actor_id?{id:row.actor_id}:{})},
        subject:{type:row.subject_type,id:row.subject_id},
        ...(row.fencing_context?{fencingContext:row.fencing_context}:{}),
        ...(row.step_id?{stepId:row.step_id}:{}),...(row.payload?{payload:row.payload}:{}),
      }));
      return {events,hasMore,nextAfterSequence:hasMore?events.at(-1)?.sequence??null:null};
    } finally { client.release(); }
  }

  async listEvents(runId: string): Promise<ExecutionEvent[]> {
    const client = await this.connect();
    try {
      const result = await client.query<{
        id: string; run_id: string; sequence: string; event_type: ExecutionEvent["type"];
        occurred_at: Date; recorded_at: Date; schema_version: number; correlation_id: string | null;
        causation_id: string | null; actor_type: NonNullable<ExecutionEvent["actor"]>["type"]; actor_id: string | null;
        subject_type: NonNullable<ExecutionEvent["subject"]>["type"]; subject_id: string; fencing_context: ExecutionEvent["fencingContext"] | null;
        step_id: string | null; payload: Record<string, unknown> | null;
      }>(
        `SELECT id, run_id, sequence, event_type, occurred_at, recorded_at, schema_version,
                correlation_id, causation_id, actor_type, actor_id, subject_type, subject_id,
                fencing_context, step_id, payload
         FROM ordinatio_execution_events WHERE run_id = $1 AND tenant_id = $2 ORDER BY sequence`,
        [runId,this.tenantId],
      );
      return result.rows.map((row) => ({
        id: row.id, runId: row.run_id, sequence: Number(row.sequence), type: row.event_type,
        occurredAt: row.occurred_at.toISOString(), recordedAt: row.recorded_at.toISOString(),
        schemaVersion: 1,
        ...(row.correlation_id !== null ? { correlationId: row.correlation_id } : {}),
        ...(row.causation_id !== null ? { causationId: row.causation_id } : {}),
        actor: { type: row.actor_type, ...(row.actor_id ? { id: row.actor_id } : {}) },
        subject: { type: row.subject_type, id: row.subject_id },
        ...(row.fencing_context ? { fencingContext: row.fencing_context } : {}),
        ...(row.step_id ? { stepId: row.step_id } : {}), ...(row.payload ? { payload: row.payload } : {}),
      }));
    } finally { client.release(); }
  }
}
