import type { ExecutionStore } from "../core/execution-store.js";
import type { ExecutionEvent, RunRecord } from "../core/types.js";

interface QueryResult<Row> { rows: Row[]; }
interface SqlClient {
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>;
  release(): void;
}
interface SqlPool { connect(): Promise<SqlClient>; }

/** PostgreSQL adapter compatible with pg.Pool; the caller owns the pool lifecycle. */
export class PostgresExecutionStore implements ExecutionStore {
  constructor(private readonly pool: SqlPool) {}

  async saveRun(run: RunRecord, event: ExecutionEvent): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO ordinatio_runs (id, status, objective_id, snapshot, created_at, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status, snapshot = EXCLUDED.snapshot, updated_at = EXCLUDED.updated_at`,
        [run.id, run.status, run.objective.id, JSON.stringify(run), run.createdAt, run.updatedAt],
      );
      await client.query(
        `INSERT INTO ordinatio_execution_events
           (id, run_id, sequence, event_type, occurred_at, step_id, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [event.id, event.runId, event.sequence, event.type, event.occurredAt,
          event.stepId ?? null, JSON.stringify(event.payload ?? {})],
      );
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
