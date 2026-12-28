import { randomUUID } from "node:crypto";
import { PostgresTenantTransactionRunner, type TenantSqlClient, type TenantSqlPool } from "./postgres-tenant-transaction.js";
import type {
  IntakeSubmissionReconciliationIdentity,
  IntakeSubmissionReconciliationLease,
  IntakeSubmissionReconciliationRecord,
  IntakeSubmissionReconciliationStatus,
  IntakeSubmissionReconciliationStore,
} from "../intelligence/intake-submission-reconciliation-contracts.js";
import { assertSubmissionReconciliationTransition } from "../intelligence/intake-submission-reconciliation-contracts.js";

interface ReconciliationRow {
  tenant_id: string; principal_id: string; conversation_id: string; objective_id: string;
  confirmation_idempotency_key: string; confirmed_revision: string | number; draft_hash: string;
  status: IntakeSubmissionReconciliationStatus; attempt: number; next_attempt_at: Date | string | null;
  lease_owner_id: string | null; lease_token: string | null; lease_expires_at: Date | string | null;
  core_run_id: string | null; reason_code: string | null; created_at: Date | string; updated_at: Date | string;
}
const iso = (value: Date | string | null): string | undefined => value === null ? undefined : new Date(value).toISOString();

function mapRow(row: ReconciliationRow): IntakeSubmissionReconciliationRecord {
  const nextAttemptAt = iso(row.next_attempt_at);
  return {
    principal: { tenantId: row.tenant_id, principalId: row.principal_id },
    conversationId: row.conversation_id, objectiveId: row.objective_id,
    confirmationIdempotencyKey: row.confirmation_idempotency_key,
    confirmedRevision: Number(row.confirmed_revision), draftHash: row.draft_hash,
    status: row.status, attempt: Number(row.attempt),
    ...(nextAttemptAt ? { nextAttemptAt } : {}),
    ...(row.lease_owner_id && row.lease_token && row.lease_expires_at
      ? { lease: { ownerId: row.lease_owner_id, token: row.lease_token, expiresAt: iso(row.lease_expires_at)! } } : {}),
    ...(row.core_run_id ? { coreRunId: row.core_run_id } : {}),
    ...(row.reason_code ? { reasonCode: row.reason_code } : {}),
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** PostgreSQL-backed reconciliation state with owner-scoped RLS and lease fencing. */
export class PostgresIntakeSubmissionReconciliationStore implements IntakeSubmissionReconciliationStore {
  private readonly transactions: PostgresTenantTransactionRunner;
  constructor(private readonly pool: TenantSqlPool, readonly tenantId: string) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for reconciliation storage.");
    this.transactions = new PostgresTenantTransactionRunner(pool, tenantId);
  }
  private run<T>(principal: IntakeSubmissionReconciliationIdentity["principal"], operation: (client: TenantSqlClient) => Promise<T>): Promise<T> {
    if (principal.tenantId !== this.tenantId || !principal.principalId.trim()) {
      throw new Error("Reconciliation principal does not match the store tenant.");
    }
    return this.transactions.run(async client => {
      await client.query("SELECT set_config('ordinatio.principal_id',$1,true)", [principal.principalId]);
      return operation(client);
    });
  }
  private key(identity: IntakeSubmissionReconciliationIdentity): unknown[] {
    return [this.tenantId, identity.principal.principalId, identity.conversationId];
  }
  async get(identity: Pick<IntakeSubmissionReconciliationIdentity,"principal"|"conversationId">): Promise<IntakeSubmissionReconciliationRecord|null> {
    return this.run(identity.principal, async client => {
      const result=await client.query<ReconciliationRow>(
        "SELECT * FROM ordinatio_intake_submission_reconciliations WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3",
        [this.tenantId,identity.principal.principalId,identity.conversationId]);
      return result.rows[0] ? mapRow(result.rows[0]) : null;
    });
  }
  async listDue(input: { principal: IntakeSubmissionReconciliationIdentity["principal"]; now: string; limit: number }): Promise<IntakeSubmissionReconciliationIdentity[]> {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 500) {
      throw new Error("Due-work limit must be an integer between 1 and 500.");
    }
    const now = new Date(input.now);
    if (Number.isNaN(now.getTime())) throw new Error("A valid due-work timestamp is required.");
    return this.run(input.principal, async client => {
      const result = await client.query<ReconciliationRow>(
        `SELECT r.* FROM ordinatio_intake_submission_reconciliations r
         JOIN ordinatio_intake_conversations c
           ON c.tenant_id=r.tenant_id AND c.principal_id=r.principal_id AND c.conversation_id=r.conversation_id
         WHERE r.tenant_id=$1 AND r.principal_id=$2 AND c.status='submission_pending'
           AND r.status IN ('not_started','claimed','lookup_in_progress','confirmed_submitted','outcome_unknown','retry_scheduled')
           AND (r.next_attempt_at IS NULL OR r.next_attempt_at <= $3::timestamptz)
           AND (r.lease_expires_at IS NULL OR r.lease_expires_at <= $3::timestamptz)
         ORDER BY COALESCE(r.next_attempt_at,r.created_at),r.created_at
         LIMIT $4`,
        [this.tenantId,input.principal.principalId,now.toISOString(),input.limit]);
      return result.rows.map(row => ({
        principal: { tenantId: row.tenant_id, principalId: row.principal_id },
        conversationId: row.conversation_id,
        objectiveId: row.objective_id,
        confirmationIdempotencyKey: row.confirmation_idempotency_key,
        confirmedRevision: Number(row.confirmed_revision),
        draftHash: row.draft_hash,
      }));
    });
  }
  async claim(input: { identity: IntakeSubmissionReconciliationIdentity; workerId: string; now: string; leaseMs: number }): Promise<{record:IntakeSubmissionReconciliationRecord;lease:IntakeSubmissionReconciliationLease}|null> {
    if (!input.workerId.trim() || input.workerId.length>200 || !Number.isSafeInteger(input.leaseMs) || input.leaseMs<1000 || input.leaseMs>300000) {
      throw new Error("A valid workerId and lease duration (1s–5m) are required.");
    }
    const {identity}=input;
    return this.run(identity.principal,async client=>{
      const conv=await client.query<{status:string;revision:string|number;submitted_objective_id:string|null;snapshot:{review?:{draftHash?:string}}}>(
        "SELECT status,revision,submitted_objective_id,snapshot FROM ordinatio_intake_conversations WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3 FOR UPDATE",
        this.key(identity));
      const c=conv.rows[0];
      if(!c || c.status!=="submission_pending" || c.submitted_objective_id!==identity.objectiveId ||
        Number(c.revision)!==identity.confirmedRevision || c.snapshot.review?.draftHash!==identity.draftHash) {
        throw new Error("Pending intake identity does not match the durable conversation checkpoint.");
      }
      const now=new Date(input.now);
      if(Number.isNaN(now.getTime())) throw new Error("A valid claim timestamp is required.");
      const token=randomUUID(), expires=new Date(now.getTime()+input.leaseMs).toISOString();
      await client.query(
        `INSERT INTO ordinatio_intake_submission_reconciliations
         (tenant_id,principal_id,conversation_id,objective_id,confirmation_idempotency_key,confirmed_revision,draft_hash,status,attempt,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'not_started',0,$8,$8) ON CONFLICT (tenant_id,principal_id,conversation_id) DO NOTHING`,
        [...this.key(identity),identity.objectiveId,identity.confirmationIdempotencyKey,identity.confirmedRevision,identity.draftHash,now.toISOString()]);
      const locked=await client.query<ReconciliationRow>(
        "SELECT * FROM ordinatio_intake_submission_reconciliations WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3 FOR UPDATE",
        this.key(identity));
      const row=locked.rows[0];
      if(!row || row.objective_id!==identity.objectiveId || row.confirmation_idempotency_key!==identity.confirmationIdempotencyKey ||
        Number(row.confirmed_revision)!==identity.confirmedRevision || row.draft_hash!==identity.draftHash) {
        throw new Error("Reconciliation identity conflict; refusing to claim.");
      }
      if(row.status==="integrity_conflict" || row.status==="confirmed_absent") return null;
      const leaseUntil=row.lease_expires_at ? new Date(row.lease_expires_at).getTime() : 0;
      if(row.lease_token && leaseUntil>now.getTime()) return null;
      if(row.next_attempt_at && new Date(row.next_attempt_at).getTime()>now.getTime()) return null;
      const nextStatus: IntakeSubmissionReconciliationStatus = row.status==="confirmed_submitted" ? "confirmed_submitted" : "claimed";
      const updated=await client.query<ReconciliationRow>(
        `UPDATE ordinatio_intake_submission_reconciliations SET status=$4,attempt=attempt+1,
         lease_owner_id=$5,lease_token=$6,lease_expires_at=$7,updated_at=$8
         WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3 RETURNING *`,
        [...this.key(identity),nextStatus,input.workerId,token,expires,now.toISOString()]);
      const record=mapRow(updated.rows[0]!);
      return {record,lease:record.lease!};
    });
  }
  async transition(input: {identity:IntakeSubmissionReconciliationIdentity;expectedStatus:IntakeSubmissionReconciliationStatus;nextStatus:IntakeSubmissionReconciliationStatus;lease?:IntakeSubmissionReconciliationLease;now:string;nextAttemptAt?:string;coreRunId?:string;reasonCode?:string}):Promise<IntakeSubmissionReconciliationRecord>{
    assertSubmissionReconciliationTransition(input.expectedStatus,input.nextStatus);
    return this.run(input.identity.principal,async client=>{
      const values=[...this.key(input.identity),input.expectedStatus,input.nextStatus,input.now,
        input.nextAttemptAt??null,input.coreRunId??null,input.reasonCode??null,
        input.lease?.token??null,input.lease?.ownerId??null];
      const result=await client.query<ReconciliationRow>(
        `UPDATE ordinatio_intake_submission_reconciliations SET status=$5,next_attempt_at=$7,
          core_run_id=COALESCE($8,core_run_id),reason_code=$9,
          lease_owner_id=CASE WHEN $5 IN ('confirmed_submitted','confirmed_absent','integrity_conflict') THEN NULL ELSE lease_owner_id END,
          lease_token=CASE WHEN $5 IN ('confirmed_submitted','confirmed_absent','integrity_conflict') THEN NULL ELSE lease_token END,
          lease_expires_at=CASE WHEN $5 IN ('confirmed_submitted','confirmed_absent','integrity_conflict') THEN NULL ELSE lease_expires_at END,
          updated_at=$6
         WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3 AND status=$4
           AND ($10::uuid IS NULL OR (lease_token=$10 AND lease_owner_id=$11 AND lease_expires_at > $6::timestamptz))
         RETURNING *`,values);
      if(!result.rows[0]) throw new Error("Reconciliation transition lost its status or lease fence.");
      return mapRow(result.rows[0]);
    });
  }
}
