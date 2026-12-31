import { describe, expect, it, vi } from "vitest";
import {
  BudgetedIntelligenceModelGateway,
  MemoryIntelligenceUsageStore,
  deriveIntelligenceRequestId,
} from "../src/intelligence/model-gateway.js";
import type {
  IntelligenceBudgetPolicy,
  IntelligenceModelAdapter,
} from "../src/intelligence/model-gateway.js";

const policy: IntelligenceBudgetPolicy = {
  policyId: "failure-policy", policyVersion: "1", windowId: "failure-window",
  allowedModels: ["test-model"],
  modelByOperation: {
    interpret_intent: "test-model", compose_objective: "test-model", propose_plan: "test-model",
  },
  promptVersionByOperation: {
    interpret_intent: "v1", compose_objective: "v1", propose_plan: "v1",
  },
  maxRequests: 20, maxCostMicros: 100_000,
  tenantMaxRequests: 30, tenantMaxCostMicros: 200_000,
  maxRequestCostMicros: 1_000, maxInputBytes: 16_384,
  maxOutputBytes: 16_384, maxOutputTokens: 1_000, timeoutMs: 1_000,
};

class FaultInjectingStore extends MemoryIntelligenceUsageStore {
  failCheckpointWrites = false;
  failSettlements = 0;

  override async saveResultCheckpoint(checkpoint: Parameters<MemoryIntelligenceUsageStore["saveResultCheckpoint"]>[0]) {
    if (this.failCheckpointWrites) throw new Error("injected checkpoint persistence failure");
    return super.saveResultCheckpoint(checkpoint);
  }

  override async settle(settlement: Parameters<MemoryIntelligenceUsageStore["settle"]>[0]) {
    if (this.failSettlements > 0) {
      this.failSettlements -= 1;
      throw new Error("injected settlement failure");
    }
    return super.settle(settlement);
  }
}

function fixture(store = new FaultInjectingStore()) {
  const generate = vi.fn(async () => ({
    output: { status: "ready_for_objective", goal: "Research safely" },
    usage: { costMicros: 12, inputTokens: 8, outputTokens: 9 },
  }));
  const adapter: IntelligenceModelAdapter = { providerId: "failure-test-provider", generate };
  const gateway = new BudgetedIntelligenceModelGateway(adapter, store, async () => policy);
  const context = {
    tenantId: "failure-tenant", principalId: "failure-founder",
    correlationId: "failure-conversation",
    requestId: deriveIntelligenceRequestId("failure-tenant", "failure-founder", "stable-founder-command", "interpret_intent"),
  };
  return { store, generate, gateway, context };
}

describe("GAP-018 model checkpoint and settlement failure injection", () => {
  it("blocks provider replay when a successful provider response cannot be checkpointed", async () => {
    const f = fixture();
    f.store.failCheckpointWrites = true;

    await expect(f.gateway.invoke(f.context, "interpret_intent", { message: "Research safely" }))
      .rejects.toThrow(/checkpoint could not be confirmed/i);
    expect(f.generate).toHaveBeenCalledTimes(1);

    f.store.failCheckpointWrites = false;
    await expect(f.gateway.invoke(f.context, "interpret_intent", { message: "Research safely" }))
      .rejects.toThrow(/already been used|replay is forbidden/i);
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  it("recovers a persisted checkpoint after settlement failure without calling the provider again", async () => {
    const f = fixture();
    f.store.failSettlements = 1;

    await expect(f.gateway.invoke(f.context, "interpret_intent", { message: "Research safely" }))
      .rejects.toThrow(/settlement could not be confirmed/i);
    expect(f.generate).toHaveBeenCalledTimes(1);

    const recovered = await f.gateway.invoke(f.context, "interpret_intent", { message: "Research safely" });
    expect(recovered.output).toEqual({ status: "ready_for_objective", goal: "Research safely" });
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.store.listAuditEvents().filter((event) => event.event === "request_settled")).toHaveLength(1);
  });
});
