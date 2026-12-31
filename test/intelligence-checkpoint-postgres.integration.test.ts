import { readFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresIntelligenceUsageStore } from "../src/db/postgres-intelligence-usage-store.js";
import type { IntelligenceRequestReservation, IntelligenceResultCheckpoint } from "../src/intelligence/usage-store.js";

const connectionString = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connectionString);

integration("PostgresIntelligenceUsageStore encrypted checkpoint recovery", () => {
  const adminPool = new Pool({ connectionString });
  let appPool: Pool;
  const tenantId = "intelligence-checkpoint-tenant";
  const principalId = "founder-1";
  const key = Buffer.alloc(32, 0x4a);
  const wrongKey = Buffer.alloc(32, 0x5b);

  beforeAll(async () => {
    try {
      await adminPool.query("CREATE ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    } catch (error) {
      if ((error as { code?: string }).code !== "42710") throw error;
    }
    await adminPool.query(await readFile("src/db/migrations/017_intelligence_budget_audit.sql", "utf8"));
    await adminPool.query(await readFile("src/db/migrations/021_intelligence_result_checkpoints.sql", "utf8"));
    await adminPool.query("GRANT USAGE ON SCHEMA public TO ordinatio_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE ON ordinatio_intelligence_tenant_budget_windows, ordinatio_intelligence_budget_windows TO ordinatio_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE ON ordinatio_intelligence_requests TO ordinatio_app");
    await adminPool.query("GRANT SELECT, INSERT ON ordinatio_intelligence_audit_events, ordinatio_intelligence_result_checkpoints TO ordinatio_app");
    const appUrl = new URL(connectionString!);
    appUrl.username = "ordinatio_app";
    appUrl.password = "ordinatio_app";
    appPool = new Pool({ connectionString: appUrl.toString() });
  });

  afterAll(async () => {
    key.fill(0);
    wrongKey.fill(0);
    if (appPool) await appPool.end();
    await adminPool.end();
  });

  function reservation(requestId: string): IntelligenceRequestReservation {
    return {
      tenantId, principalId, correlationId: "correlation-" + requestId, requestId,
      operation: "interpret_intent", provider: "test-provider", model: "test-model",
      promptVersion: "v1", windowId: "checkpoint-window", policyId: "checkpoint-policy",
      policyVersion: "1", requestHash: "a".repeat(64), inputBytes: 24,
      reservedCostMicros: 500, maxRequests: 100, maxCostMicros: 100_000,
      tenantMaxRequests: 200, tenantMaxCostMicros: 200_000,
      createdAt: new Date().toISOString(),
    };
  }

  function checkpoint(requestId: string): IntelligenceResultCheckpoint {
    const output = { intent: "research", summary: "Compare market demand", nested: { safe: true } };
    const encoded = JSON.stringify(output);
    return {
      tenantId, principalId, requestId, operation: "interpret_intent",
      requestHash: "a".repeat(64), provider: "test-provider", model: "test-model",
      output, resultHash: "d5f4f8e1b2c8d9e6a4f0b3c7d1e5a9f2c6b8d0e4f1a3c5b7d9e2f4a6c8b0d1e3",
      outputBytes: Buffer.byteLength(encoded), actualCostMicros: 120,
      completedAt: new Date().toISOString(),
    };
  }

  async function save(requestId: string) {
    const store = new PostgresIntelligenceUsageStore(appPool, tenantId, key);
    await store.reserve(reservation(requestId));
    const value = checkpoint(requestId);
    const { createHash } = await import("node:crypto");
    value.resultHash = createHash("sha256").update(JSON.stringify(value.output)).digest("hex");
    value.outputBytes = Buffer.byteLength(JSON.stringify(value.output));
    await store.saveResultCheckpoint(value);
    return value;
  }

  it("recovers an encrypted checkpoint from a reconstructed store without provider access", async () => {
    const requestId = crypto.randomUUID();
    const expected = await save(requestId);
    const restartedStore = new PostgresIntelligenceUsageStore(appPool, tenantId, key);
    await expect(restartedStore.getResultCheckpoint({ tenantId, principalId, requestId })).resolves.toEqual(expected);
    const raw = await adminPool.query(
      "SELECT ciphertext FROM ordinatio_intelligence_result_checkpoints WHERE tenant_id=$1 AND request_id=$2",
      [tenantId, requestId],
    );
    expect(raw.rows[0].ciphertext).not.toContain(Buffer.from(JSON.stringify(expected.output)));
  });

  it("rejects a checkpoint when reconstructed with the wrong key", async () => {
    const requestId = crypto.randomUUID();
    await save(requestId);
    const wrongKeyStore = new PostgresIntelligenceUsageStore(appPool, tenantId, wrongKey);
    await expect(wrongKeyStore.getResultCheckpoint({ tenantId, principalId, requestId })).rejects.toThrow(/authentication or integrity/i);
  });

  it("rejects tampered ciphertext and never returns partially decoded output", async () => {
    const requestId = crypto.randomUUID();
    await save(requestId);
    await adminPool.query("ALTER TABLE ordinatio_intelligence_result_checkpoints DISABLE TRIGGER ordinatio_intelligence_checkpoint_immutable_trigger");
    try {
      await adminPool.query(
        "UPDATE ordinatio_intelligence_result_checkpoints SET ciphertext = decode('00','hex') WHERE tenant_id=$1 AND request_id=$2",
        [tenantId, requestId],
      );
    } finally {
      await adminPool.query("ALTER TABLE ordinatio_intelligence_result_checkpoints ENABLE TRIGGER ordinatio_intelligence_checkpoint_immutable_trigger");
    }
    const restartedStore = new PostgresIntelligenceUsageStore(appPool, tenantId, key);
    await expect(restartedStore.getResultCheckpoint({ tenantId, principalId, requestId })).rejects.toThrow(/authentication or integrity/i);
  });

  it("keeps checkpoint rows tenant-isolated under the application role", async () => {
    const requestId = crypto.randomUUID();
    await save(requestId);
    const otherTenant = new PostgresIntelligenceUsageStore(appPool, "different-tenant", key);
    await expect(otherTenant.getResultCheckpoint({ tenantId: "different-tenant", principalId, requestId })).resolves.toBeNull();
  });
});
