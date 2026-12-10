import type { ExecutionStore } from "../core/execution-store.js";
import type { ExecutionEvent, RunRecord } from "../core/types.js";

interface QueryResult<Row> { rows: Row[]; }
interface SqlClient {
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>;
  release(): void;
}
interface SqlPool { connect(): Promise<SqlClient>; }

/**
 * PostgreSQL adapter compatible with pg.Pool.
 * A per-run row lock serializes snapshot/event writes and allocates event sequence numbers safely.
 */
export class PostgresExecutionStore implements ExecutionStore {
  constructor(private readonly pool: SqlPool) {}

  async saveRun(run: RunRecord, event: ExecutionEvent): Promise<void> {
    if (event.runId !== run.id) throw new Error("Event runId must match the run snapshot.");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Create the lock row once. Concurrent first writers converge on the same row.
      await client.query(
        `INSERT INTO ordinatio_runs (id, status, objective_id, snapshot, created_at, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [run.id, run.status, run.objective.id, JSON.stringify(run), run.createdAt, run.updatedAt],
      );
      await client.query("SELECT id FROM ordinatio_runs WHERE id = $1 FOR UPDATE", [run.id]);
      const sequenceResult = await client.query<{ last_sequence: string }>(
        "SELECT COALESCE(MAX(sequence), 0)::text AS last_sequence FROM ordinatio_execution_events WHERE run_id = $1",
        [run.id],
      );
      const expected = Number(sequenceResult.rows[0]?.last_sequence ?? "0") + 1;
      if (event.sequence !== expected) {
        throw new Error(`Invalid event sequence for run ${run.id}; expected ${expected}, received ${event.sequence}.`);
      }
      await client.query(
        `UPDATE ordinatio_runs
         SET status = $2, objective_id = $3, snapshot = $4::jsonb, updated_at = $5
         WHERE id = $1`,
        [run.id, run.status, run.objective.id, JSON.stringify(run), run.updatedAt],
      );
      await client.query(
        `INSERT INTO ordinatio_execution_events
           (id, run_id, sequence, event_type, occurred_at, step_id, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [event.id, event.runId, event.sequence, event.type, event.occurredAt,
          event.stepId ?? null, JSON.stringify(event.payload ?? {})],
      );
      if (event.type === "run.approved" || event.type === "run.rejected") {
        await client.query(
          `INSERT INTO ordinatio_approval_decisions (run_id, decision, decided_at, payload)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (run_id) DO NOTHING`,
          [run.id, event.type === "run.approved" ? "approved" : "rejected",
            event.occurredAt, JSON.stringify(event.payload ?? {})],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<{ snapshot: RunRecord }>(
        "SELECT snapshot FROM ordinatio_runs WHERE id = $1", [runId],
      );
      return result.rows[0]?.snapshot ?? null;
    } finally { client.release(); }
  }

  async listRecoverableRuns(): Promise<RunRecord[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<{ snapshot: RunRecord }>(
        "SELECT snapshot FROM ordinatio_runs WHERE status IN ('running', 'awaiting_approval') ORDER BY updated_at",
      );
      return result.rows.map((row) => row.snapshot);
    } finally { client.release(); }
  }

  async listEvents(runId: string): Promise<ExecutionEvent[]> {
    const client = await this.pool.connect();
    try {
      const result = await client.query<{ id: string; run_id: string; sequence: string; event_type: ExecutionEvent["type"]; occurred_at: Date; step_id: string | null; payload: Record<string, unknown> | null }>(
        "SELECT id, run_id, sequence, event_type, occurred_at, step_id, payload FROM ordinatio_execution_events WHERE run_id = $1 ORDER BY sequence",
        [runId],
      );
      return result.rows.map((row) => ({
        id: row.id, runId: row.run_id, sequence: Number(row.sequence), type: row.event_type,
        occurredAt: row.occurred_at.toISOString(), ...(row.step_id ? { stepId: row.step_id } : {}),
        ...(row.payload ? { payload: row.payload } : {}),
      }));
    } finally { client.release(); }
  }
}
