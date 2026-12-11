import { describe, expect, it, vi } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { hashCapabilityPayload } from "../src/core/idempotency.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import type { ExecutionPlan, Objective } from "../src/core/types.js";

const objective: Objective = { id: "receipt-objective", description: "Execute one task", successCriteria: ["Done"], tenantId: "tenant-a", requestedBy: "test" };
const plan: ExecutionPlan = {
  objectiveId: objective.id, rationale: "receipt test",
  steps: [{ id: "step-a", description: "Call provider", capability: "provider.call", input: { amount: 10, nested: { b: 2, a: 1 } }, dependsOn: [], risk: "low", requiresApproval: false }],
};

function makeOrchestrator(store: MemoryExecutionStore, execute: () => Promise<{ output: Record<string, unknown>; summary: string }>) {
  return new Orchestrator({
    planner: { async createPlan() { return plan; } },
    evaluator: { async evaluate() { return { passed: true, satisfiedCriteria: ["Done"], unmetCriteria: [], explanation: "Done" }; } },
    capabilities: [{ id: "provider.call", description: "Provider call", async execute() { return execute(); } }],
    approvalGate: { async requestApproval() { return true; } },
    policyEngine: new StaticPolicyEngine([{ id: "receipt-test-grant", principal: "test", capability: "provider.call", permissions: [], maxRisk: "high", allowedSideEffects: ["irreversible"] }]),
    store, createId: (() => { let index = 0; return () => index++ === 0 ? "run-1" : `event-${index}`; })(),
  });
}

describe("durable capability receipts", () => {
  it("uses a stable logical key and rejects payload changes within an attempt", async () => {
    const store = new MemoryExecutionStore();
    const hash = hashCapabilityPayload({ nested: { a: 1, b: 2 }, amount: 10 });
    const first = await store.beginCapability("run:step", "run", "step", hash, 1);
    expect(first.created).toBe(true);
    const duplicate = await store.beginCapability("run:step", "run", "step", hash, 1);
    expect(duplicate.created).toBe(false);
    expect(duplicate.receipt.status).toBe("started");
    await expect(store.beginCapability("run:step", "run", "step", hashCapabilityPayload({ amount: 11 }), 1))
      .rejects.toThrow(/integrity mismatch/i);
  });

  it("persists completion and returns the receipt without starting a duplicate", async () => {
    const store = new MemoryExecutionStore();
    const hash = hashCapabilityPayload(plan.steps[0]!.input);
    await store.beginCapability("run-1:step-a", "run-1", "step-a", hash, 1);
    const result = { output: { providerId: "p-1" }, summary: "Provider accepted" };
    await store.completeCapability("run-1:step-a", 1, result);
    const execute = vi.fn(async () => ({ output: {}, summary: "must not execute" }));
    const orchestrator = makeOrchestrator(store, execute);
    const run = await orchestrator.run(objective);
    expect(run.status).toBe("succeeded");
    expect(run.steps[0]?.result).toEqual(result);
    expect(execute).not.toHaveBeenCalled();
  });

  it("marks thrown provider calls uncertain and never automatically repeats them", async () => {
    const store = new MemoryExecutionStore();
    const execute = vi.fn(async () => { throw new Error("provider timed out"); });
    const run = await makeOrchestrator(store, execute).run(objective);
    expect(run.status).toBe("interrupted");
    expect(run.steps[0]?.status).toBe("interrupted");
    const receipt = await store.getCapabilityReceipt("run-1:step-a", 1);
    expect(receipt?.status).toBe("uncertain");
    expect(execute).toHaveBeenCalledOnce();
  });

  it("leaves downstream steps pending when a provider outcome is uncertain", async () => {
    const store = new MemoryExecutionStore();
    const twoStepPlan: ExecutionPlan = {
      ...plan,
      steps: [
        plan.steps[0]!,
        { ...plan.steps[0]!, id: "step-b", description: "Follow-up", dependsOn: ["step-a"] },
      ],
    };
    const orchestrator = new Orchestrator({
      planner: { async createPlan() { return twoStepPlan; } },
      evaluator: { async evaluate() { return { passed: true, satisfiedCriteria: ["Done"], unmetCriteria: [], explanation: "Done" }; } },
      capabilities: [{ id: "provider.call", description: "Provider call", async execute() { throw new Error("connection dropped"); } }],
      approvalGate: { async requestApproval() { return true; } },
      policyEngine: new StaticPolicyEngine([{ id: "receipt-test-grant", principal: "test", capability: "provider.call", permissions: [], maxRisk: "high", allowedSideEffects: ["irreversible"] }]),
      store, createId: (() => { let index = 0; return () => index++ === 0 ? "run-1" : `event-${index}`; })(),
    });
    const run = await orchestrator.run(objective);
    expect(run.status).toBe("interrupted");
    expect(run.steps.map((step) => step.status)).toEqual(["interrupted", "pending"]);
  });

  it("requires a new explicit attempt to create another receipt", async () => {
    const store = new MemoryExecutionStore();
    const hash = hashCapabilityPayload({ action: "send" });
    await store.beginCapability("r:s", "r", "s", hash, 1);
    await store.markCapabilityUncertain("r:s", 1, "timeout");
    const retry = await store.beginCapability("r:s", "r", "s", hash, 2);
    expect(retry.created).toBe(true);
    expect(retry.receipt.attempt).toBe(2);
    expect(await store.getCapabilityReceipt("r:s")).toMatchObject({ attempt: 2, status: "started" });
  });
});
