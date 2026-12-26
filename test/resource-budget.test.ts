import { describe, expect, it, vi } from "vitest";
import { MemoryResourceBudgetStore, type ResourceBudgetPolicy } from "../src/core/resource-budget.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { CapabilityRegistry } from "../src/core/capability-registry.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import type { Objective, ExecutionPlan } from "../src/core/types.js";

const policy: ResourceBudgetPolicy = {
  tenantBudgetId: "2026-12",
  tenantMaxCostMicros: 1_000,
  runMaxCostMicros: 800,
  tenantMaxCapabilityCalls: 20,
  runMaxCapabilityCalls: 10,
  tenantMaxSteps: 30,
  runMaxSteps: 10,
  maxRunDurationMs: 60_000,
};

describe("Resource budget governance", () => {
  it("reserves and settles idempotently against tenant-window and run budgets", async () => {
    const store = new MemoryResourceBudgetStore();
    const startedAt = new Date().toISOString();
    await store.initializeRun("tenant-a", "run-a", startedAt, 1, policy);
    const first = await store.reserveCapability("tenant-a", "run-a", "step-a", 1, 700);
    expect(first.status).toBe("reserved");
    expect(await store.reserveCapability("tenant-a", "run-a", "step-a", 1, 700)).toEqual(first);
    const settled = await store.settleCapability("tenant-a", "run-a", "step-a", 1, 600);
    expect(settled).toMatchObject({ status: "settled", reservedCostMicros: 700, actualCostMicros: 600 });
    expect(await store.settleCapability("tenant-a", "run-a", "step-a", 1, 600)).toEqual(settled);

    await store.initializeRun("tenant-a", "run-b", new Date().toISOString(), 1, policy);
    await expect(store.reserveCapability("tenant-a", "run-b", "step-b", 1, 500)).rejects.toThrow(/Tenant resource budget exceeded: cost limit/);
  });

  it("rejects policy mutation within a tenant billing window and enforces run duration", async () => {
    const store = new MemoryResourceBudgetStore();
    await store.initializeRun("tenant-a", "run-a", "2026-12-12T00:00:00.000Z", 1, policy);
    await expect(store.initializeRun("tenant-a", "run-b", "2026-12-12T00:00:01.000Z", 1, {
      ...policy, tenantMaxCostMicros: 2_000,
    })).rejects.toThrow(/policy changed/);
    await expect(store.assertWithinDuration("tenant-a", "run-a", "2026-12-12T00:00:00.000Z", "2026-12-12T00:01:01.000Z")).rejects.toThrow(/duration limit/);
  });

  it("does not execute a capability when its maximum reservation exceeds the run budget", async () => {
    const execute = vi.fn(async () => ({ output: { ok: true }, summary: "done" }));
    const registry = new CapabilityRegistry([{
      id: "task.run", version: "1.0.0", description: "Task", execute,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
      sideEffect: "read_only", idempotencySupport: "native", timeoutMs: 2_000, maxCostMicros: 100,
    }]);
    const objective: Objective = { id: "objective-budget", tenantId: "tenant-a", requestedBy: "founder", description: "Run task", successCriteria: ["Task done"] };
    const plan: ExecutionPlan = {
      objectiveId: objective.id, rationale: "Test budget",
      steps: [{ id: "step-a", description: "Run task", capability: "task.run", capabilityVersion: "1.0.0", input: {}, dependsOn: [], risk: "low", requiresApproval: false }],
    };
    const orchestrator = new Orchestrator({
      planner: { async createPlan() { return plan; } },
      evaluator: { async evaluate() { return { passed: true, satisfiedCriteria: ["Task done"], unmetCriteria: [], explanation: "done" }; } },
      capabilityRegistry: registry,
      approvalGate: { async requestApproval() { return true; } },
      policyEngine: new StaticPolicyEngine([{ id: "grant", principal: "founder", capability: "task.run", permissions: [], maxRisk: "high", allowedSideEffects: ["read_only"] }]),
      store: new MemoryExecutionStore(),
      resourceBudgetStore: new MemoryResourceBudgetStore(),
      resourceBudgetPolicy: async () => ({ ...policy, runMaxCostMicros: 50 }),
      createId: () => "run-budget",
    });
    const run = await orchestrator.run(objective);
    expect(run.status).toBe("failed");
    expect(execute).not.toHaveBeenCalled();
    expect(run.steps[0]?.status).toBe("failed");
  });

  it("requires approval when projected maximum cost reaches the configured threshold", async () => {
    const execute = vi.fn(async () => ({ output: { ok: true }, summary: "done" }));
    const requestApproval = vi.fn(async () => false);
    const registry = new CapabilityRegistry([{
      id: "task.run", version: "1.0.0", description: "Task", execute,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
      sideEffect: "read_only", idempotencySupport: "native", timeoutMs: 2_000, maxCostMicros: 100,
    }]);
    const objective: Objective = { id: "objective-approval", tenantId: "tenant-a", requestedBy: "founder", description: "Run task", successCriteria: ["Task done"] };
    const plan: ExecutionPlan = { objectiveId: objective.id, rationale: "Threshold approval", steps: [{ id: "step-a", description: "Run task", capability: "task.run", capabilityVersion: "1.0.0", input: {}, dependsOn: [], risk: "low", requiresApproval: false }] };
    const orchestrator = new Orchestrator({
      planner: { async createPlan() { return plan; } },
      evaluator: { async evaluate() { return { passed: true, satisfiedCriteria: ["Task done"], unmetCriteria: [], explanation: "done" }; } },
      capabilityRegistry: registry, approvalGate: { requestApproval },
      policyEngine: new StaticPolicyEngine([{ id: "grant", principal: "founder", capability: "task.run", permissions: [], maxRisk: "high", allowedSideEffects: ["read_only"] }]),
      store: new MemoryExecutionStore(), resourceBudgetStore: new MemoryResourceBudgetStore(),
      resourceBudgetPolicy: async () => ({ ...policy, approvalThresholdMicros: 100 }),
      createId: () => "run-approval-threshold",
    });
    const run = await orchestrator.run(objective);
    expect(run.status).toBe("rejected");
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it("charges reported usage and fails closed on unmetered capabilities", async () => {
    const execute = vi.fn(async () => ({ output: { ok: true }, summary: "done", usage: { costMicros: 30 } }));
    const registry = new CapabilityRegistry([{
      id: "task.run", version: "1.0.0", description: "Task", execute,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
      sideEffect: "read_only", idempotencySupport: "native", timeoutMs: 2_000, maxCostMicros: 100,
    }]);
    const objective: Objective = { id: "objective-usage", tenantId: "tenant-a", requestedBy: "founder", description: "Run task", successCriteria: ["Task done"] };
    const plan: ExecutionPlan = { objectiveId: objective.id, rationale: "Test usage", steps: [{ id: "step-a", description: "Run task", capability: "task.run", capabilityVersion: "1.0.0", input: {}, dependsOn: [], risk: "low", requiresApproval: false }] };
    const budgetStore = new MemoryResourceBudgetStore();
    const orchestrator = new Orchestrator({
      planner: { async createPlan() { return plan; } },
      evaluator: { async evaluate() { return { passed: true, satisfiedCriteria: ["Task done"], unmetCriteria: [], explanation: "done" }; } },
      capabilityRegistry: registry, approvalGate: { async requestApproval() { return true; } },
      policyEngine: new StaticPolicyEngine([{ id: "grant", principal: "founder", capability: "task.run", permissions: [], maxRisk: "high", allowedSideEffects: ["read_only"] }]),
      store: new MemoryExecutionStore(), resourceBudgetStore: budgetStore,
      resourceBudgetPolicy: async () => policy, createId: () => "run-usage",
    });
    const run = await orchestrator.run(objective);
    expect(run.status).toBe("succeeded");
    await budgetStore.initializeRun("tenant-a", "run-usage", run.createdAt, 1, policy);
    await expect(budgetStore.reserveCapability("tenant-a", "run-usage", "step-a", 1, 99)).rejects.toThrow(/same capability attempt/);
    expect((await budgetStore.settleCapability("tenant-a", "run-usage", "step-a", 1, 30)).actualCostMicros).toBe(30);
  });
  it("reserves and settles provider usage units independently from currency", async () => {
    const store = new MemoryResourceBudgetStore();
    const unitPolicy: ResourceBudgetPolicy = {
      ...policy,
      tenantMaxUsageUnits: [{ unit: "tavily_api_credits", quantity: 20 }],
      runMaxUsageUnits: [{ unit: "tavily_api_credits", quantity: 12 }],
    };
    await store.initializeRun("tenant-units", "run-units", new Date().toISOString(), 1, unitPolicy);
    const reserved = await store.reserveCapability("tenant-units", "run-units", "research", 1, 100, [
      { unit: "tavily_api_credits", quantity: 10 },
    ]);
    expect(reserved.reservedUsageUnits).toEqual([{ unit: "tavily_api_credits", quantity: 10 }]);
    expect(await store.reserveCapability("tenant-units", "run-units", "research", 1, 100, [
      { unit: "tavily_api_credits", quantity: 10 },
    ])).toEqual(reserved);
    await expect(store.reserveCapability("tenant-units", "run-units", "another", 1, 0, [
      { unit: "tavily_api_credits", quantity: 3 },
    ])).rejects.toThrow(/Run resource budget exceeded.*usage limit/);
    const settled = await store.settleCapability("tenant-units", "run-units", "research", 1, 25, [
      { unit: "tavily_api_credits", quantity: 6 },
    ]);
    expect(settled).toMatchObject({
      actualCostMicros: 25,
      actualUsageUnits: [{ unit: "tavily_api_credits", quantity: 6 }],
      status: "settled",
    });
    expect(await store.settleCapability("tenant-units", "run-units", "research", 1, 25, [
      { unit: "tavily_api_credits", quantity: 6 },
    ])).toEqual(settled);
    await expect(store.settleCapability("tenant-units", "run-units", "research", 1, 25, [
      { unit: "tavily_api_credits", quantity: 5 },
    ])).rejects.toThrow(/immutable/);
  });

  it("fails closed when provider usage has no matching tenant and run ceilings", async () => {
    const store = new MemoryResourceBudgetStore();
    await store.initializeRun("tenant-missing", "run-missing", new Date().toISOString(), 1, policy);
    await expect(store.reserveCapability("tenant-missing", "run-missing", "research", 1, 0, [
      { unit: "tavily_api_credits", quantity: 1 },
    ])).rejects.toThrow(/No tenant and run usage ceilings/);
  });

  it("rejects tenant usage-unit replacement without mutating the existing billing window", async () => {
    const store = new MemoryResourceBudgetStore();
    const original: ResourceBudgetPolicy = {
      ...policy,
      tenantMaxUsageUnits: [{ unit: "provider_a_credits", quantity: 20 }],
      runMaxUsageUnits: [{ unit: "provider_a_credits", quantity: 10 }],
    };
    // Keep the run start safely in the past because reserveCapability defaults to the current time.
    const startedAt = Date.now() - 1_000;
    const timestamp = (offsetMs: number) => new Date(startedAt + offsetMs).toISOString();
    await store.initializeRun("tenant-policy", "run-original", timestamp(0), 1, original);
    const replacement: ResourceBudgetPolicy = {
      ...policy,
      tenantMaxUsageUnits: [{ unit: "provider_b_credits", quantity: 20 }],
      runMaxUsageUnits: [{ unit: "provider_b_credits", quantity: 10 }],
    };
    await expect(store.initializeRun("tenant-policy", "run-replacement", timestamp(1), 1, replacement))
      .rejects.toThrow(/Tenant usage policy changed/);
    await store.initializeRun("tenant-policy", "run-after-rejection", timestamp(2), 1, original);
    await expect(store.reserveCapability("tenant-policy", "run-after-rejection", "research", 1, 0, [
      { unit: "provider_a_credits", quantity: 1 },
    ])).resolves.toMatchObject({ status: "reserved" });
  });

  it("charges the full reserved provider usage when actual usage is omitted", async () => {
    const store = new MemoryResourceBudgetStore();
    const unitPolicy: ResourceBudgetPolicy = {
      ...policy,
      tenantMaxUsageUnits: [{ unit: "tavily_api_credits", quantity: 20 }],
      runMaxUsageUnits: [{ unit: "tavily_api_credits", quantity: 12 }],
    };
    await store.initializeRun("tenant-conservative", "run-conservative", new Date().toISOString(), 1, unitPolicy);
    await store.reserveCapability("tenant-conservative", "run-conservative", "research", 1, 0, [
      { unit: "tavily_api_credits", quantity: 4 },
    ]);
    const settled = await store.settleCapability("tenant-conservative", "run-conservative", "research", 1, 0);
    expect(settled.actualUsageUnits).toEqual([{ unit: "tavily_api_credits", quantity: 4 }]);
  });

});
