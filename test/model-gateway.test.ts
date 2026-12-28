import { describe, expect, it, vi } from "vitest";
import {
  BudgetedIntelligenceModelGateway,
  IntelligenceBudgetExceededError,
  IntelligenceModelTimeoutError,
  MemoryIntelligenceUsageStore,
  type IntelligenceBudgetPolicy,
  type IntelligenceModelAdapter,
} from "../src/intelligence/model-gateway.js";

const policy = (overrides: Partial<IntelligenceBudgetPolicy> = {}): IntelligenceBudgetPolicy => ({
  policyId: "intelligence-v1",
  policyVersion: "1",
  windowId: "2026-12",
  allowedModels: ["model-safe"],
  modelByOperation: {
    interpret_intent: "model-safe",
    compose_objective: "model-safe",
    propose_plan: "model-safe",
  },
  promptVersionByOperation: {
    interpret_intent: "interpret-v1",
    compose_objective: "compose-v1",
    propose_plan: "plan-v1",
  },
  maxRequests: 4,
  maxCostMicros: 100,
  tenantMaxRequests: 20,
  tenantMaxCostMicros: 500,
  maxRequestCostMicros: 25,
  maxInputBytes: 10_000,
  maxOutputBytes: 10_000,
  maxOutputTokens: 2_000,
  timeoutMs: 100,
  ...overrides,
});

function context(requestId = "request-1") {
  return {
    tenantId: "tenant-a",
    principalId: "founder-a",
    correlationId: "conversation-1",
    requestId,
  };
}

describe("BudgetedIntelligenceModelGateway", () => {
  it("reserves quota before provider invocation and appends hash-only audit events", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const generate = vi.fn(async () => ({
      output: { status: "ready_for_objective" },
      usage: { inputTokens: 10, outputTokens: 20, costMicros: 7 },
    }));
    const adapter: IntelligenceModelAdapter = { providerId: "fake-provider", generate };
    const gateway = new BudgetedIntelligenceModelGateway(adapter, store, async () => policy());
    const result = await gateway.invoke(context(), "interpret_intent", { message: "start a business" });
    expect(result.output).toEqual({ status: "ready_for_objective" });
    await expect(store.settle({
      tenantId: "tenant-a",
      principalId: "different-principal",
      requestId: "request-1",
      outcome: "succeeded",
      actualCostMicros: 7,
      completedAt: new Date().toISOString(),
    })).rejects.toThrow(/does not exist for this principal/);
    expect(result.requestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.resultHash).toMatch(/^[a-f0-9]{64}$/);
    expect(generate).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({
      maxOutputTokens: 2_000,
      maxCostMicros: 25,
    }));
    const events = store.listAuditEvents("tenant-a");
    expect(events.map((event) => event.event)).toEqual(["request_reserved", "request_settled"]);
    expect(events[0]).toMatchObject({
      operation: "interpret_intent",
      provider: "fake-provider",
      model: "model-safe",
      promptVersion: "interpret-v1",
      reservedCostMicros: 25,
    });
    expect(events[1]).toMatchObject({
      outcome: "succeeded",
      actualCostMicros: 7,
      inputTokens: 10,
      outputTokens: 20,
    });
    await store.settle({
      tenantId: "tenant-a",
      principalId: "founder-a",
      requestId: "request-1",
      outcome: "succeeded",
      actualCostMicros: 7,
      outputHash: result.resultHash,
      outputBytes: Buffer.byteLength(JSON.stringify(result.output), "utf8"),
      inputTokens: 10,
      outputTokens: 20,
      completedAt: new Date(Date.now() + 1_000).toISOString(),
    });
    expect(store.listAuditEvents("tenant-a")).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain("start a business");
  });

  it("enforces the request quota before a second provider call", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const generate = vi.fn(async () => ({ output: { ok: true }, usage: { costMicros: 1 } }));
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake", generate },
      store,
      async () => policy({ maxRequests: 1 }),
    );
    await gateway.invoke(context("request-a"), "interpret_intent", { message: "one" });
    await expect(gateway.invoke(context("request-b"), "interpret_intent", { message: "two" }))
      .rejects.toThrow(/request quota is exhausted/);
    expect(generate).toHaveBeenCalledOnce();
  });



  it("enforces tenant-wide spend ceilings across different principals", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const generate = vi.fn(async () => ({ output: { ok: true }, usage: { costMicros: 20 } }));
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake", generate },
      store,
      async () => policy({ tenantMaxCostMicros: 30, maxRequestCostMicros: 25 }),
    );
    await gateway.invoke({
      tenantId: "tenant-a", principalId: "founder-a", correlationId: "conversation-a", requestId: "tenant-cost-a",
    }, "interpret_intent", { message: "first" });
    await expect(gateway.invoke({
      tenantId: "tenant-a", principalId: "founder-b", correlationId: "conversation-b", requestId: "tenant-cost-b",
    }, "interpret_intent", { message: "second" })).rejects.toThrow(/Tenant intelligence spend ceiling/);
    expect(generate).toHaveBeenCalledOnce();
  });

  it("enforces a tenant-wide quota across different principals", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const generate = vi.fn(async () => ({ output: { ok: true }, usage: { costMicros: 1 } }));
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake", generate },
      store,
      async () => policy({ tenantMaxRequests: 1 }),
    );
    await gateway.invoke({
      tenantId: "tenant-a", principalId: "founder-a", correlationId: "conversation-a", requestId: "tenant-a-request",
    }, "interpret_intent", { message: "one" });
    await expect(gateway.invoke({
      tenantId: "tenant-a", principalId: "founder-b", correlationId: "conversation-b", requestId: "tenant-b-request",
    }, "interpret_intent", { message: "two" })).rejects.toThrow(/Tenant intelligence request quota/);
    expect(generate).toHaveBeenCalledOnce();
  });

  it("charges the full reservation on provider failure and forbids replay of the same request id", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const generate = vi.fn(async () => { throw new Error("provider unavailable"); });
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake", generate },
      store,
      async () => policy({ maxCostMicros: 50 }),
    );
    await expect(gateway.invoke(context(), "interpret_intent", { message: "hello" }))
      .rejects.toThrow("Intelligence provider request failed.");
    expect(store.listAuditEvents().at(-1)).toMatchObject({
      event: "request_settled",
      outcome: "provider_error",
      actualCostMicros: 25,
    });
    await expect(gateway.invoke(context(), "interpret_intent", { message: "hello" }))
      .rejects.toThrow(/already been used/);
    expect(generate).toHaveBeenCalledOnce();
  });

  it("settles a timeout conservatively and does not retry an uncertain provider call", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const generate = vi.fn((_input: unknown) => new Promise<{ output: unknown }>(() => {}));
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake", generate },
      store,
      async () => policy({ timeoutMs: 5 }),
    );
    await expect(gateway.invoke(context(), "interpret_intent", { message: "hello" }))
      .rejects.toBeInstanceOf(IntelligenceModelTimeoutError);
    expect(store.listAuditEvents().at(-1)).toMatchObject({
      outcome: "timed_out",
      actualCostMicros: 25,
    });
    expect(generate).toHaveBeenCalledOnce();
  });

  it("rejects oversized model output after recording the provider cost", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake", async generate() { return { output: { value: "x".repeat(200) }, usage: { costMicros: 4 } }; } },
      store,
      async () => policy({ maxOutputBytes: 32 }),
    );
    await expect(gateway.invoke(context(), "interpret_intent", { message: "hello" }))
      .rejects.toThrow(/output exceeds/);
    expect(store.listAuditEvents().at(-1)).toMatchObject({
      outcome: "invalid_output",
      actualCostMicros: 4,
    });
  });

  it("blocks further use when provider-reported cost exceeds the reservation", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake", async generate() { return { output: { ok: true }, usage: { costMicros: 40 } }; } },
      store,
      async () => policy({ maxCostMicros: 50 }),
    );
    await expect(gateway.invoke(context(), "interpret_intent", { message: "hello" }))
      .rejects.toBeInstanceOf(IntelligenceBudgetExceededError);
    expect(store.listAuditEvents().at(-1)).toMatchObject({
      outcome: "budget_overrun",
      actualCostMicros: 40,
    });
    await expect(gateway.invoke(context("request-2"), "interpret_intent", { message: "again" }))
      .rejects.toThrow(/spend ceiling/);
  });


  it("rejects provider-reported output token counts above the configured limit", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake", async generate() {
        return { output: { ok: true }, usage: { costMicros: 1, outputTokens: 2_001 } };
      } },
      store,
      async () => policy(),
    );
    await expect(gateway.invoke(context(), "interpret_intent", { message: "hello" }))
      .rejects.toThrow(/configured token limit/);
    expect(store.listAuditEvents().at(-1)).toMatchObject({
      outcome: "invalid_output",
      actualCostMicros: 1,
    });
  });


  it("recovers a checkpointed provider result after usage settlement fails without a second inference", async () => {
    class FlakySettlementStore extends MemoryIntelligenceUsageStore {
      failNextSettlement = true;
      override async settle(input: Parameters<MemoryIntelligenceUsageStore["settle"]>[0]): Promise<void> {
        if (this.failNextSettlement) {
          this.failNextSettlement = false;
          throw new Error("simulated settlement outage");
        }
        return super.settle(input);
      }
    }
    const store = new FlakySettlementStore();
    const generate = vi.fn(async () => ({
      output: { status: "ready_for_objective", goal: "Launch in Hyderabad" },
      usage: { inputTokens: 11, outputTokens: 17, costMicros: 9 },
    }));
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake-provider", generate },
      store,
      async () => policy(),
    );
    await expect(gateway.invoke(context("checkpoint-recovery"), "interpret_intent", { message: "launch in Hyderabad" }))
      .rejects.toThrow(/audit settlement could not be confirmed/);
    const recovered = await gateway.invoke(
      context("checkpoint-recovery"),
      "interpret_intent",
      { message: "launch in Hyderabad" },
    );
    expect(recovered.output).toEqual({ status: "ready_for_objective", goal: "Launch in Hyderabad" });
    expect(generate).toHaveBeenCalledOnce();
    expect(store.listAuditEvents().filter((event) => event.event === "request_settled")).toHaveLength(1);
  });

  it("rejects a retry whose payload differs from the immutable checkpoint request hash", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const generate = vi.fn(async () => ({ output: { ok: true }, usage: { costMicros: 1 } }));
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake-provider", generate },
      store,
      async () => policy(),
    );
    await gateway.invoke(context("checkpoint-hash"), "interpret_intent", { message: "first" });
    await expect(gateway.invoke(context("checkpoint-hash"), "interpret_intent", { message: "changed" }))
      .rejects.toThrow(/checkpoint does not match the retried request/);
    expect(generate).toHaveBeenCalledOnce();
  });

  it("rejects disallowed models and oversized input before reservation", async () => {
    const store = new MemoryIntelligenceUsageStore();
    const generate = vi.fn(async () => ({ output: { ok: true } }));
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "fake", generate },
      store,
      async () => policy({
        allowedModels: ["other-model"],
        modelByOperation: {
          interpret_intent: "model-safe",
          compose_objective: "model-safe",
          propose_plan: "model-safe",
        },
      }),
    );
    await expect(gateway.invoke(context(), "interpret_intent", { message: "hello" }))
      .rejects.toThrow(/not in the intelligence allowlist/);
    expect(store.listAuditEvents()).toEqual([]);
    const oversized = new BudgetedIntelligenceModelGateway(
      { providerId: "fake", generate },
      store,
      async () => policy({ maxInputBytes: 4 }),
    );
    await expect(oversized.invoke(context("request-2"), "interpret_intent", { message: "hello" }))
      .rejects.toThrow(/input exceeds/);
    expect(generate).not.toHaveBeenCalled();
    expect(store.listAuditEvents()).toEqual([]);
  });
});
