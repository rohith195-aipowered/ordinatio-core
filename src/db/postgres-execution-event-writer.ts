import type { ExecutionEvent } from "../core/types.js";
import { normalizeExecutionEvent, sameExecutionEvent } from "../core/execution-event.js";
import type { TenantSqlClient } from "./postgres-tenant-transaction.js";

interface EventRow {
  id: string;
  run_id: string;
  sequence: string;
  event_type: ExecutionEvent["type"];
  occurred_at: Date | string;
  recorded_at: Date | string;
  schema_version: number;
  correlation_id: string | null;
  causation_id: string | null;
  actor_type: NonNullable<ExecutionEvent["actor"]>["type"];
  actor_id: string | null;
  subject_type: NonNullable<ExecutionEvent["subject"]>["type"];
  subject_id: string;
  fencing_context: ExecutionEvent["fencingContext"] | null;
  step_id: string | null;
  payload: Record<string, unknown> | null;
}

/**
 * Shared append primitive. Call only inside the caller's existing transaction and
 * after its execution-state locks have been acquired. It serializes per-run sequence,
 * appends the immutable journal row, and creates its outbox row atomically.
 */
export interface AppendedExecutionEvent { event: ExecutionEvent; inserted: boolean; }

export class PostgresExecutionEventWriter {
  async append(client: TenantSqlClient, tenantId: string, event: Omit<ExecutionEvent, "sequence">): Promise<AppendedExecutionEvent> {
    if (!tenantId.trim() || !event.runId.trim()) throw new Error("Tenant and run identity are required for journal append.");
    const normalized = normalizeExecutionEvent(event);
    const run = await client.query<{ id: string }>(
      "SELECT id FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
      [normalized.runId, tenantId],
    );
    if (!run.rows[0]) throw new Error("Cannot append an event for a run outside the current tenant.");
    const duplicate = await client.query<EventRow>(
      `SELECT id,run_id,sequence,event_type,occurred_at,recorded_at,schema_version,
              correlation_id,causation_id,actor_type,actor_id,subject_type,subject_id,
              fencing_context,step_id,payload
       FROM ordinatio_execution_events WHERE id=$1`,
      [normalized.id],
    );
    if (duplicate.rows[0]) {
      const row = duplicate.rows[0];
      if (row.run_id !== normalized.runId) throw new Error("Execution event ID is already assigned to another run.");
      const existing: ExecutionEvent = {
        id: row.id, runId: row.run_id, sequence: Number(row.sequence), type: row.event_type,
        occurredAt: new Date(row.occurred_at).toISOString(), recordedAt: new Date(row.recorded_at).toISOString(),
        schemaVersion: 1,
        ...(row.correlation_id !== null ? { correlationId: row.correlation_id } : {}),
        ...(row.causation_id !== null ? { causationId: row.causation_id } : {}),
        actor: { type: row.actor_type, ...(row.actor_id ? { id: row.actor_id } : {}) },
        subject: { type: row.subject_type, id: row.subject_id },
        ...(row.fencing_context ? { fencingContext: row.fencing_context } : {}),
        ...(row.step_id ? { stepId: row.step_id } : {}),
        ...(row.payload !== null ? { payload: row.payload } : {}),
      };
      if (!sameExecutionEvent(existing, normalized)) throw new Error("Execution event ID collision: the same ID was submitted with different content.");
      return { event: existing, inserted: false };
    }
    const sequenceResult = await client.query<{ last_sequence: string }>(
      "SELECT COALESCE(MAX(sequence),0)::text AS last_sequence FROM ordinatio_execution_events WHERE run_id=$1",
      [normalized.runId],
    );
    const appended: ExecutionEvent = {
      ...normalized,
      sequence: Number(sequenceResult.rows[0]?.last_sequence ?? "0") + 1,
    };
    const inserted = await client.query<{ recorded_at: Date | string }>(
      `INSERT INTO ordinatio_execution_events
        (id,tenant_id,run_id,sequence,event_type,occurred_at,step_id,payload,schema_version,
         correlation_id,causation_id,actor_type,actor_id,subject_type,subject_id,fencing_context)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,1,$9,$10,$11,$12,$13,$14,$15::jsonb)
       RETURNING recorded_at`,
      [appended.id,tenantId,appended.runId,appended.sequence,appended.type,appended.occurredAt,
        appended.stepId ?? null,appended.payload === undefined ? null : JSON.stringify(appended.payload),
        appended.correlationId ?? null,appended.causationId ?? null,appended.actor?.type ?? "runtime",
        appended.actor?.id ?? null,appended.subject?.type ?? (appended.stepId ? "step" : "run"),
        appended.subject?.id ?? appended.stepId ?? appended.runId,
        appended.fencingContext ? JSON.stringify(appended.fencingContext) : null],
    );
    await client.query(
      `INSERT INTO ordinatio_execution_outbox (event_id,tenant_id,run_id,event_sequence)
       VALUES ($1,$2,$3,$4)`,
      [appended.id,tenantId,appended.runId,appended.sequence],
    );
    appended.recordedAt = inserted.rows[0] ? new Date(inserted.rows[0].recorded_at).toISOString() : new Date().toISOString();
    return { event: appended, inserted: true };
  }
}
