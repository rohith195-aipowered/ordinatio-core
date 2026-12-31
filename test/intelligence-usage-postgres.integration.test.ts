import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "../src/core/plan-validator.js";
import { readFile } from "node:fs/promises";
import { Pool, type QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresIntelligenceUsageStore } from "../src/db/postgres-intelligence-usage-store.js";
import type { IntelligenceRequestReservation } from "../src/intelligence/model-gateway.js";

const connectionString = process.env.TEST_DATABASE_URL;
// GitHub Actions provisions PostgreSQL for this suite. Fail the CI job if that
// contract is accidentally removed; otherwise describe.skipIf would silently
// turn the required checkpoint integration proof into a skipped suite.
if (process.env.CI === "true" && !connectionString) {
  throw new Error("TEST_DATABASE_URL is required in CI; PostgreSQL checkpoint integration tests must not be skipped.");
}
const integration = describe.skipIf(!connectionString);

integration("PostgresIntelligenceUsageStore integration", () => {
  const adminPool = new Pool({ connectionString });
  let appPool: Pool;
  let store: PostgresIntelligenceUsageStore;
  const tenantId = `intelligence-test-${randomUUID()}`;

  beforeAll(async () => {
    const role = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname='ordinatio_app'");
    if (role.rows.length === 0) await adminPool.query("CREATE ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    else await adminPool.query("ALTER ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    await adminPool.query("GRANT USAGE ON SCHEMA public TO ordinatio_app");
    await adminPool.query(await readFile("src/db/migrations/017_intelligence_budget_audit.sql", "utf8"));
    await adminPool.query(await readFile("src/db/migrations/021_intelligence_result_checkpoints.sql", "utf8"));
    const appUrl = new URL(connectionString!);
    appUrl.username = "ordinatio_app";
    appUrl.password = "ordinatio_app";
    appPool = new Pool({ connectionString: appUrl.toString() });
    store = new PostgresIntelligenceUsageStore(appPool, tenantId, Buffer.alloc(32, 7));
  });

  afterAll(async () => {
    // Audit rows are intentionally append-only; this test uses a unique tenant namespace.
    if (appPool) await appPool.end();
    await adminPool.end();
  });

  function reservation(overrides: Partial<IntelligenceRequestReservation> = {}): IntelligenceRequestReservation {
    return {
      tenantId,
      principalId: "founder-a",
      correlationId: "conversation-a",
      requestId: randomUUID(),
      operation: "interpret_intent",
      provider: "integration-provider",
      model: "approved-model",
      promptVersion: "interpret-v1",
      windowId: "2026-12",
      policyId: "budget-policy-v1",
      policyVersion: "1",
      requestHash: "a".repeat(64),
      inputBytes: 64,
      reservedCostMicros: 20,
      maxRequests: 10,
      maxCostMicros: 100,
      tenantMaxRequests: 50,
      tenantMaxCostMicros: 1_000,
      createdAt: new Date().toISOString(),
      ...overrides,
    };
  }

  it("persists reservations and settlements with append-only hash/usage audit records", async () => {
    const request = reservation();
    await store.reserve(request);
    await expect(store.settle({
      tenantId,
      principalId: "another-principal",
      requestId: request.requestId,
      outcome: "succeeded",
      actualCostMicros: 7,
      completedAt: new Date().toISOString(),
    })).rejects.toThrow();
    await store.settle({
      tenantId,
      principalId: request.principalId,
      requestId: request.requestId,
      outcome: "succeeded",
      actualCostMicros: 7,
      outputHash: "b".repeat(64),
      outputBytes: 128,
      inputTokens: 10,
      outputTokens: 20,
      completedAt: new Date().toISOString(),
    });
    const events = await store.listAuditEvents();
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      event: "request_reserved",
      requestId: request.requestId,
      requestHash: "a".repeat(64),
      reservedCostMicros: 20,
    });
    expect(events[1]).toMatchObject({
      event: "request_settled",
      requestId: request.requestId,
      outcome: "succeeded",
      actualCostMicros: 7,
      outputHash: "b".repeat(64),
    });
    await store.settle({
      tenantId,
      principalId: request.principalId,
      requestId: request.requestId,
      outcome: "succeeded",
      actualCostMicros: 7,
      outputHash: "b".repeat(64),
      outputBytes: 128,
      inputTokens: 10,
      outputTokens: 20,
      completedAt: new Date(Date.now() + 1_000).toISOString(),
    });
    expect(await store.listAuditEvents()).toHaveLength(2);
    await expect(appPool.query(
      "UPDATE ordinatio_intelligence_audit_events SET payload='{}'::jsonb WHERE tenant_id=$1 AND request_id=$2",
      [tenantId, request.requestId],
    )).rejects.toThrow();
    await expect(appPool.query(
      "DELETE FROM ordinatio_intelligence_audit_events WHERE tenant_id=$1 AND request_id=$2",
      [tenantId, request.requestId],
    )).rejects.toThrow();
    await expect(store.settle({
      tenantId,
      principalId: request.principalId,
      requestId: request.requestId,
      outcome: "succeeded",
      actualCostMicros: 8,
      outputHash: "b".repeat(64),
      outputBytes: 128,
      inputTokens: 10,
      outputTokens: 20,
      completedAt: new Date().toISOString(),
    })).rejects.toThrow(/different result/);
  });

  it("enforces principal-window quota atomically across concurrent reservations", async () => {
    const first = reservation({ windowId: "one-request-only", maxRequests: 1, requestId: randomUUID() });
    const second = reservation({ windowId: "one-request-only", maxRequests: 1, requestId: randomUUID() });
    const outcomes = await Promise.allSettled([store.reserve(first), store.reserve(second)]);
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === "rejected")).toHaveLength(1);
  });



  it("enforces tenant-wide spend ceilings across distinct principals", async () => {
    const first = reservation({
      principalId: "founder-cost-a",
      windowId: "tenant-cost-limit",
      tenantMaxCostMicros: 30,
      reservedCostMicros: 20,
    });
    await store.reserve(first);
    await store.settle({
      tenantId,
      principalId: first.principalId,
      requestId: first.requestId,
      outcome: "succeeded",
      actualCostMicros: 20,
      completedAt: new Date().toISOString(),
    });
    const second = reservation({
      principalId: "founder-cost-b",
      windowId: "tenant-cost-limit",
      tenantMaxCostMicros: 30,
      reservedCostMicros: 25,
    });
    await expect(store.reserve(second)).rejects.toThrow(/Tenant intelligence spend ceiling/);
  });

  it("enforces a tenant-wide quota across distinct principals", async () => {
    const first = reservation({
      principalId: "founder-a",
      windowId: "tenant-wide-limit",
      maxRequests: 10,
      tenantMaxRequests: 1,
      requestId: randomUUID(),
    });
    const second = reservation({
      principalId: "founder-b",
      windowId: "tenant-wide-limit",
      maxRequests: 10,
      tenantMaxRequests: 1,
      requestId: randomUUID(),
    });
    const outcomes = await Promise.allSettled([store.reserve(first), store.reserve(second)]);
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === "rejected")).toHaveLength(1);
  });

  it("uses a consistent lock order when a duplicate reservation races settlement", async () => {
    const request = reservation({ windowId: "settlement-lock-order" });
    await store.reserve(request);
    const settlement = {
      tenantId,
      principalId: request.principalId,
      requestId: request.requestId,
      outcome: "succeeded" as const,
      actualCostMicros: 5,
      outputHash: "c".repeat(64),
      outputBytes: 64,
      completedAt: new Date().toISOString(),
    };
    const outcomes = await Promise.allSettled([
      store.settle(settlement),
      store.reserve(request),
    ]);
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === "rejected")).toHaveLength(1);
    expect((await store.listAuditEvents()).filter((event) => event.requestId === request.requestId)).toHaveLength(2);
  });

  it("fails closed when policy changes inside an existing window or request IDs are reused", async () => {
    const first = reservation({ windowId: "fixed-policy-window" });
    await store.reserve(first);
    await expect(store.reserve(reservation({
      windowId: "fixed-policy-window",
      policyVersion: "2",
    }))).rejects.toThrow(/policy changed/);
    await expect(store.reserve(first)).rejects.toThrow();
  });


  it("persists encrypted immutable checkpoints and recovers the exact model output", async () => {
    const request = reservation({ requestId: randomUUID(), windowId: "checkpoint-window" });
    await store.reserve(request);
    const checkpoint = {
      tenantId,
      principalId: request.principalId,
      requestId: request.requestId,
      operation: request.operation,
      requestHash: request.requestHash,
      provider: request.provider,
      model: request.model,
      output: { status: "ready_for_objective", goal: "Launch a service" },
      resultHash: "d".repeat(64),
      outputBytes: Buffer.byteLength(canonicalJson({ status: "ready_for_objective", goal: "Launch a service" }), "utf8"),
      actualCostMicros: 7,
      inputTokens: 10,
      outputTokens: 20,
      completedAt: new Date().toISOString(),
    };
    checkpoint.resultHash = createHash("sha256").update(canonicalJson(checkpoint.output)).digest("hex");
    await store.saveResultCheckpoint(checkpoint);
    await store.saveResultCheckpoint(checkpoint);
    const recovered = await store.getResultCheckpoint({
      tenantId, principalId: request.principalId, requestId: request.requestId,
    });
    expect(recovered).toMatchObject(checkpoint);
    async function tenantQuery<T extends QueryResultRow>(sql: string, values: unknown[] = []) {
      const client = await appPool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('ordinatio.tenant_id',$1,true)", [tenantId]);
        const result = await client.query<T>(sql, values);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { /* preserve the original failure */ }
        throw error;
      } finally {
        client.release();
      }
    }
    const raw = await tenantQuery<{ ciphertext: Buffer }>(
      "SELECT ciphertext FROM ordinatio_intelligence_result_checkpoints WHERE tenant_id=$1 AND request_id=$2",
      [tenantId, request.requestId],
    );
    expect(raw.rows[0]?.ciphertext.toString("utf8")).not.toContain("Launch a service");
    await expect(tenantQuery(
      "UPDATE ordinatio_intelligence_result_checkpoints SET result_hash=$3 WHERE tenant_id=$1 AND request_id=$2",
      [tenantId, request.requestId, "e".repeat(64)],
    )).rejects.toThrow();
    await expect(tenantQuery(
      "DELETE FROM ordinatio_intelligence_result_checkpoints WHERE tenant_id=$1 AND request_id=$2",
      [tenantId, request.requestId],
    )).rejects.toThrow();
    const otherTenant = new PostgresIntelligenceUsageStore(appPool, `${tenantId}-other`, Buffer.alloc(32, 7));
    expect(await otherTenant.getResultCheckpoint({
      tenantId: `${tenantId}-other`, principalId: request.principalId, requestId: request.requestId,
    })).toBeNull();
  });

  it("recovers an encrypted checkpoint after reconstructing the store and rejects a wrong key", async () => {
    const request = reservation({ requestId: randomUUID(), windowId: "checkpoint-reconstruction" });
    await store.reserve(request);
    const output = { status: "ready_for_objective", goal: "Research demand", nested: { safe: true } };
    const encoded = canonicalJson(output);
    const checkpoint = {
      tenantId,
      principalId: request.principalId,
      requestId: request.requestId,
      operation: request.operation,
      requestHash: request.requestHash,
      provider: request.provider,
      model: request.model,
      output,
      resultHash: createHash("sha256").update(encoded).digest("hex"),
      outputBytes: Buffer.byteLength(encoded, "utf8"),
      actualCostMicros: 7,
      completedAt: new Date().toISOString(),
    };
    await store.saveResultCheckpoint(checkpoint);
    const restartedStore = new PostgresIntelligenceUsageStore(appPool, tenantId, Buffer.alloc(32, 7));
    await expect(restartedStore.getResultCheckpoint({
      tenantId, principalId: request.principalId, requestId: request.requestId,
    })).resolves.toMatchObject(checkpoint);
    const wrongKeyStore = new PostgresIntelligenceUsageStore(appPool, tenantId, Buffer.alloc(32, 8));
    await expect(wrongKeyStore.getResultCheckpoint({
      tenantId, principalId: request.principalId, requestId: request.requestId,
    })).rejects.toThrow(/authentication or integrity/i);
  });

  it("rejects a checkpoint whose ciphertext has been tampered with", async () => {
    const request = reservation({ requestId: randomUUID(), windowId: "checkpoint-tamper" });
    await store.reserve(request);
    const output = { status: "ready_for_objective", goal: "Tamper test" };
    const encoded = canonicalJson(output);
    await store.saveResultCheckpoint({
      tenantId,
      principalId: request.principalId,
      requestId: request.requestId,
      operation: request.operation,
      requestHash: request.requestHash,
      provider: request.provider,
      model: request.model,
      output,
      resultHash: createHash("sha256").update(encoded).digest("hex"),
      outputBytes: Buffer.byteLength(encoded, "utf8"),
      actualCostMicros: 7,
      completedAt: new Date().toISOString(),
    });
    await adminPool.query("ALTER TABLE ordinatio_intelligence_result_checkpoints DISABLE TRIGGER ordinatio_intelligence_checkpoint_immutable_trigger");
    try {
      await adminPool.query(
        "UPDATE ordinatio_intelligence_result_checkpoints SET ciphertext=decode('00','hex') WHERE tenant_id=$1 AND request_id=$2",
        [tenantId, request.requestId],
      );
    } finally {
      await adminPool.query("ALTER TABLE ordinatio_intelligence_result_checkpoints ENABLE TRIGGER ordinatio_intelligence_checkpoint_immutable_trigger");
    }
    const restartedStore = new PostgresIntelligenceUsageStore(appPool, tenantId, Buffer.alloc(32, 7));
    await expect(restartedStore.getResultCheckpoint({
      tenantId, principalId: request.principalId, requestId: request.requestId,
    })).rejects.toThrow(/authentication or integrity/i);
  });

  it("isolates audit reads by tenant", async () => {
    const otherTenant = new PostgresIntelligenceUsageStore(appPool, `${tenantId}-other`, Buffer.alloc(32, 7));
    expect(await otherTenant.listAuditEvents()).toEqual([]);
  });
});
