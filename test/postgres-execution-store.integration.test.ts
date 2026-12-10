import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresExecutionStore } from "../src/db/postgres-execution-store.js";
import type { ExecutionEvent, RunRecord } from "../src/core/types.js";

const connectionString = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connectionString);

integration("PostgresExecutionStore integration", () => {
  const pool = new Pool({ connectionString });
  const store = new PostgresExecutionStore(pool);
  const runId = `pg-integration-${crypto.randomUUID()}`;
  const run: RunRecord = {
    id: runId,
    objective: { id: `obj-${runId}`, description: "Exercise durable storage", successCriteria: ["Persist safely"], requestedBy: "integration-test" },
    plan: { objectiveId: `obj-${runId}`, rationale: "Postgres integration", steps: [] },
    status: "running", steps: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };

  beforeAll(async () => {
    const migration1 = await readFile("src/db/migrations/001_execution_store.sql", "utf8");
    const migration2 = await readFile("src/db/migrations/002_approval_decisions.sql", "utf8");
    const migration3 = await readFile("src/db/migrations/003_worker_leases.sql", "utf8");
    await pool.query(migration1);
    await pool.query(migration2);
    await pool.query(migration3);
  });

  afterAll(async () => {
    await pool.query("DELETE FROM ordinatio_runs WHERE id = $1", [runId]);
    await pool.end();
  });

  const event = (sequence: number, type: ExecutionEvent["type"], id: string): ExecutionEvent => ({
    id, runId, sequence, type, occurredAt: new Date().toISOString(),
  });

  it("serializes concurrent writes and rejects stale event sequence numbers", async () => {
    await store.saveRun(run, event(1, "run.created", "event-1"));
    const attempts = await Promise.allSettled([
      store.saveRun({ ...run, updatedAt: new Date().toISOString() }, event(2, "run.started", "event-2a")),
      store.saveRun({ ...run, updatedAt: new Date().toISOString() }, event(2, "run.started", "event-2b")),
    ]);
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((item) => item.status === "rejected")).toHaveLength(1);
    const history = await store.listEvents(runId);
    expect(history.map((item) => item.sequence)).toEqual([1, 2]);
  });

  it("allows one concurrent worker lease and supports heartbeat and safe release", async () => {
    const claims = await Promise.all([store.acquireLease(runId, "worker-a", 30000), store.acquireLease(runId, "worker-b", 30000)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const lease = claims.find(Boolean)!;
    expect(await store.renewLease(lease, 60000)).not.toBeNull();
    expect(await store.releaseLease(lease)).toBe(true);
    expect(await store.renewLease(lease, 60000)).toBeNull();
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
});
