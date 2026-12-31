import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { createProductionIntelligence } from "../src/host/production-intelligence.js";
import { BudgetedIntelligenceModelGateway } from "../src/intelligence/model-gateway.js";
import type { TenantSqlPool } from "../src/db/postgres-tenant-transaction.js";

const key = Buffer.alloc(32, 7).toString("base64");
const pool = { connect: vi.fn() } as unknown as TenantSqlPool;
const adapter = {
  providerId: "test-provider",
  async generate() { return { output: { ok: true } }; },
};
const resolvePolicy = async () => ({
  policyId: "test-policy",
  policyVersion: "1",
  windowId: "2026-12",
  allowedModels: ["test-model"],
  modelByOperation: {
    interpret_intent: "test-model",
    compose_objective: "test-model",
    propose_plan: "test-model",
  },
  promptVersionByOperation: {
    interpret_intent: "v1",
    compose_objective: "v1",
    propose_plan: "v1",
  },
  maxRequests: 10,
  maxCostMicros: 100_000,
  tenantMaxRequests: 20,
  tenantMaxCostMicros: 200_000,
  maxRequestCostMicros: 10_000,
  maxInputBytes: 16_384,
  maxOutputBytes: 16_384,
  maxOutputTokens: 1_000,
  timeoutMs: 10_000,
});

describe("production intelligence composition", () => {
  it("constructs the durable tenant-scoped gateway from trusted inputs", () => {
    const result = createProductionIntelligence({
      pool,
      tenantId: "tenant-a",
      adapter,
      resolvePolicy,
      env: { ORDINATIO_INTELLIGENCE_CHECKPOINT_KEY: key },
    });
    expect(result.usageStore.tenantId).toBe("tenant-a");
    expect(result.gateway).toBeInstanceOf(BudgetedIntelligenceModelGateway);
  });

  it("fails closed when the checkpoint key is missing", () => {
    expect(() => createProductionIntelligence({
      pool, tenantId: "tenant-a", adapter, resolvePolicy, env: {},
    })).toThrow("ORDINATIO_INTELLIGENCE_CHECKPOINT_KEY is required");
  });

  it("rejects malformed base64 and keys that are not exactly 32 bytes", () => {
    expect(() => createProductionIntelligence({
      pool, tenantId: "tenant-a", adapter, resolvePolicy,
      env: { ORDINATIO_INTELLIGENCE_CHECKPOINT_KEY: "not base64!" },
    })).toThrow("canonical base64");
    expect(() => createProductionIntelligence({
      pool, tenantId: "tenant-a", adapter, resolvePolicy,
      env: { ORDINATIO_INTELLIGENCE_CHECKPOINT_KEY: Buffer.alloc(31).toString("base64") },
    })).toThrow("exactly 32 bytes");
  });
});
