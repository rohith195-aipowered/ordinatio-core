import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresBusinessContextStore } from "../src/db/postgres-business-context-store.js";

const connectionString = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connectionString);

integration("PostgresBusinessContextStore integration", () => {
  const adminPool = new Pool({ connectionString });
  let appPool: Pool;
  let store: PostgresBusinessContextStore;

  beforeAll(async () => {
    await adminPool.query(await readFile("src/db/migrations/008_business_context.sql", "utf8"));
    const role = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname = 'ordinatio_app'");
    if (role.rows.length === 0) await adminPool.query("CREATE ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    else await adminPool.query("ALTER ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    await adminPool.query("GRANT USAGE ON SCHEMA public TO ordinatio_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ordinatio_business_facts, ordinatio_business_fact_versions, ordinatio_context_snapshots TO ordinatio_app");
    const appUrl = new URL(connectionString!);
    appUrl.username = "ordinatio_app";
    appUrl.password = "ordinatio_app";
    appPool = new Pool({ connectionString: appUrl.toString() });
    store = new PostgresBusinessContextStore(appPool, "context-tenant-a");
  });

  afterAll(async () => {
    if (appPool) await appPool.end();
    await adminPool.end();
  });

  const input = (value: string) => ({
    entityType: "business", entityId: "acme", key: "display_name", value,
    source: { type: "user" as const, reference: "integration:test" },
    status: "verified" as const, recordedBy: "integration-user",
  });

  it("enforces tenant isolation at the PostgreSQL RLS boundary", async () => {
    const created = await store.createFact(input("Acme"));
    const otherTenant = new PostgresBusinessContextStore(appPool, "context-tenant-b");
    expect(await otherTenant.getFact(created.id)).toBeNull();
    expect(await otherTenant.listFacts()).toEqual([]);
  });

  it("serializes concurrent revisions and preserves append-only history", async () => {
    const created = await store.createFact({ ...input("Acme One"), key: "legal_name" });
    const attempts = await Promise.allSettled([
      store.reviseFact(created.id, 1, { ...input("Acme Two"), key: "legal_name" }),
      store.reviseFact(created.id, 1, { ...input("Acme Three"), key: "legal_name" }),
    ]);
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((item) => item.status === "rejected")).toHaveLength(1);
    const history = await store.getFactHistory(created.id);
    expect(history).toHaveLength(2);
    expect(history[0]?.status).toBe("superseded");
    expect(history[1]?.current).toBe(true);
    await expect(adminPool.query("UPDATE ordinatio_business_fact_versions SET status = 'rejected' WHERE fact_id = $1", [created.id])).rejects.toThrow(/immutable/);
  });

  it("persists immutable context snapshots with tenant-bound retrieval", async () => {
    const created = await store.createFact({ ...input("Snapshot Business"), key: "snapshot_name" });
    const facts = await store.listFacts({ factIds: [created.id] });
    const { makeContextSnapshot } = await import("../src/core/business-context.js");
    const snapshot = makeContextSnapshot("context-tenant-a", facts, { id: crypto.randomUUID(), runId: "run-context-1" });
    await store.saveSnapshot(snapshot);
    expect((await store.getSnapshot(snapshot.id))?.contentHash).toBe(snapshot.contentHash);
    const otherTenant = new PostgresBusinessContextStore(appPool, "context-tenant-b");
    expect(await otherTenant.getSnapshot(snapshot.id)).toBeNull();
    await expect(adminPool.query("DELETE FROM ordinatio_context_snapshots WHERE snapshot_id = $1", [snapshot.id])).rejects.toThrow(/immutable/);
  });
});
