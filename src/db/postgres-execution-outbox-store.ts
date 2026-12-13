import type { ExecutionEvent } from "../core/types.js";
import type { ExecutionOutboxClaim, ExecutionOutboxStore } from "../core/execution-outbox.js";
import { PostgresTenantTransactionRunner, type TenantSqlPool } from "./postgres-tenant-transaction.js";

interface ClaimedRow {
  event_id: string; tenant_id: string; lease_owner: string; lease_expires_at: Date | string;
  claim_generation: string; attempts: number;
  run_id: string; event_sequence: string; event_type: ExecutionEvent["type"];
  occurred_at: Date | string; recorded_at: Date | string; schema_version: number;
  correlation_id: string | null; causation_id: string | null;
  actor_type: NonNullable<ExecutionEvent["actor"]>["type"]; actor_id: string | null;
  subject_type: NonNullable<ExecutionEvent["subject"]>["type"]; subject_id: string;
  fencing_context: ExecutionEvent["fencingContext"] | null;
  step_id: string | null; payload: Record<string, unknown> | null;
}

function iso(value: Date | string): string { return new Date(value).toISOString(); }

function mapClaim(row: ClaimedRow): ExecutionOutboxClaim {
  const event: ExecutionEvent = {
    id: row.event_id, runId: row.run_id, sequence: Number(row.event_sequence), type: row.event_type,
    occurredAt: iso(row.occurred_at), recordedAt: iso(row.recorded_at), schemaVersion: 1,
    ...(row.correlation_id !== null ? { correlationId: row.correlation_id } : {}),
    ...(row.causation_id !== null ? { causationId: row.causation_id } : {}),
    actor: { type: row.actor_type, ...(row.actor_id ? { id: row.actor_id } : {}) },
    subject: { type: row.subject_type, id: row.subject_id },
    ...(row.fencing_context ? { fencingContext: row.fencing_context } : {}),
    ...(row.step_id ? { stepId: row.step_id } : {}),
    ...(row.payload !== null ? { payload: row.payload } : {}),
  };
  return {
    tenantId: row.tenant_id, event, workerId: row.lease_owner,
    leaseExpiresAt: iso(row.lease_expires_at), claimGeneration: String(row.claim_generation),
  };
}

/** PostgreSQL outbox delivery adapter. Delivery bookkeeping never mutates execution state. */
export class PostgresExecutionOutboxStore implements ExecutionOutboxStore {
  private readonly transactions: PostgresTenantTransactionRunner;

  constructor(pool: TenantSqlPool, readonly tenantId: string) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for outbox delivery.");
    this.transactions = new PostgresTenantTransactionRunner(pool, tenantId);
  }

  async claimOutboxBatch(workerId: string, limit: number, leaseMs: number): Promise<ExecutionOutboxClaim[]> {
    if (!workerId.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 600000) {
      throw new Error("workerId, limit (1-500), and leaseMs (1000-600000) are required.");
    }
    return this.transactions.run(async client => {
      const result = await client.query<ClaimedRow>(
        `WITH candidates AS (
           SELECT o.event_id
           FROM ordinatio_execution_outbox o
           WHERE o.tenant_id=$1 AND o.published_at IS NULL AND o.available_at<=NOW()
             AND (o.lease_expires_at IS NULL OR o.lease_expires_at<=NOW())
             AND NOT EXISTS (
               SELECT 1 FROM ordinatio_execution_outbox earlier
               WHERE earlier.tenant_id=o.tenant_id AND earlier.run_id=o.run_id
                 AND earlier.event_sequence<o.event_sequence AND earlier.published_at IS NULL
             )
           ORDER BY o.created_at,o.run_id,o.event_sequence
           FOR UPDATE OF o SKIP LOCKED
           LIMIT $2
         ), claimed AS (
           UPDATE ordinatio_execution_outbox o
           SET lease_owner=$3, lease_expires_at=NOW()+($4*INTERVAL '1 millisecond'),
               claim_generation=o.claim_generation+1, attempts=o.attempts+1
           FROM candidates c WHERE o.event_id=c.event_id
           RETURNING o.*
         )
         SELECT c.event_id,c.tenant_id,c.lease_owner,c.lease_expires_at,c.claim_generation,c.attempts,
                e.run_id,e.sequence AS event_sequence,e.event_type,e.occurred_at,e.recorded_at,e.schema_version,
                e.correlation_id,e.causation_id,e.actor_type,e.actor_id,e.subject_type,e.subject_id,
                e.fencing_context,e.step_id,e.payload
         FROM claimed c JOIN ordinatio_execution_events e ON e.id=c.event_id
         ORDER BY e.run_id,e.sequence`,
        [this.tenantId,limit,workerId,leaseMs],
      );
      return result.rows.map(mapClaim);
    });
  }

  async acknowledgeOutbox(claim: ExecutionOutboxClaim): Promise<boolean> {
    this.assertClaim(claim);
    return this.transactions.run(async client => {
      const result = await client.query(
        `UPDATE ordinatio_execution_outbox
         SET published_at=NOW(),lease_owner=NULL,lease_expires_at=NULL,last_error=NULL
         WHERE event_id=$1 AND tenant_id=$2 AND lease_owner=$3
           AND claim_generation=$4::bigint AND published_at IS NULL AND lease_expires_at>NOW()
         RETURNING event_id`,
        [claim.event.id, this.tenantId, claim.workerId, claim.claimGeneration],
      );
      return result.rows.length === 1;
    });
  }

  async retryOutbox(claim: ExecutionOutboxClaim, delayMs: number, safeError: string): Promise<boolean> {
    this.assertClaim(claim);
    if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 86400000) {
      throw new Error("Outbox retry delay must be between 0 and 86400000 milliseconds.");
    }
    if (typeof safeError !== "string" || !safeError.trim()) throw new Error("A sanitized delivery error is required.");
    const boundedError = safeError.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 1000);
    return this.transactions.run(async client => {
      const result = await client.query(
        `UPDATE ordinatio_execution_outbox
         SET available_at=NOW()+($5*INTERVAL '1 millisecond'),
             lease_owner=NULL,lease_expires_at=NULL,last_error=$6
         WHERE event_id=$1 AND tenant_id=$2 AND lease_owner=$3
           AND claim_generation=$4::bigint AND published_at IS NULL AND lease_expires_at>NOW()
         RETURNING event_id`,
        [claim.event.id,this.tenantId,claim.workerId,claim.claimGeneration,delayMs,boundedError],
      );
      return result.rows.length === 1;
    });
  }

  private assertClaim(claim: ExecutionOutboxClaim): void {
    if (claim.tenantId !== this.tenantId || !claim.event.id.trim() || !claim.workerId.trim() ||
        !/^[1-9][0-9]*$/.test(claim.claimGeneration)) {
      throw new Error("Outbox claim tenant, event, worker, or fencing generation is invalid.");
    }
  }
}
