import { describe, expect, it, vi } from "vitest";
import { CapabilityRegistry } from "../src/core/capability-registry.js";
import { MemoryCapabilityConcurrencyStore } from "../src/core/capability-concurrency.js";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import type { Objective, Planner } from "../src/core/types.js";

const objective: Objective = {
  id: "concurrency-objective", tenantId: "tenant-a", requestedBy: "test",
  description: "Execute one governed capability", successCriteria: ["done"],
};
const plan = {
  objectiveId: objective.id, rationale: "Concurrency runtime test",
  steps: [{ id: "step-1", description: "Run capability", capability: "task.run", capabilityVersion: "1.0.0", input: {}, dependsOn: [], risk: "low" as const, requiresApproval: false }],
};

describe("Orchestrator capability concurrency", () => {
  it("prevents a second independent run from invoking a capability above its concurrency ceiling", async () => {
    const concurrency = new MemoryCapabilityConcurrencyStore();
    await concurrency.setPolicy({
      tenantId: "tenant-a", capabilityId: "task.run", capabilityVersion: "1.0.0",
      policy: { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 },
    });
    let entered!: () => void;
    let release!: () => void;
    const providerEntered = new Promise<void>(resolve => { entered = resolve; });
    const providerGate = new Promise<void>(resolve => { release = resolve; });
    let invocations = 0;
    const registry = new CapabilityRegistry([{
      id: "task.run", version: "1.0.0", description: "Governed task",
      inputSchema: { type: "object", additionalProperties: true },
      outputSchema: { type: "object", additionalProperties: true },
      sideEffect: "read_only", idempotencySupport: "native", timeoutMs: 10_000, risk: "low",
      concurrencyLimit: { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 },
      async execute() {
        invocations += 1;
        entered();
        await providerGate;
        return { output: { done: true }, summary: "Done" };
      },
    }]);
    const store = new MemoryExecutionStore();
    const planner: Planner = { async createPlan(input) { return { ...plan, objectiveId: input.id }; } };
    const policyEngine = new StaticPolicyEngine([{
      id: "task-grant", principal: "test", capability: "task.run", permissions: [],
      maxRisk: "low", allowedSideEffects: ["read_only"],
    }]);
    const make = (prefix: string) => {
      let sequence = 0;
      return new Orchestrator({
        planner, capabilityRegistry: registry, store, capabilityConcurrencyStore: concurrency,
        policyEngine,
        evaluator: { async evaluate() { return { passed: true, satisfiedCriteria: ["done"], unmetCriteria: [], explanation: "Done" }; } },
        approvalGate: { async requestApproval() { return { approved: true, approverId: "test" }; } },
        createId: () => `${prefix}-${++sequence}`,
      });
    };

    const firstPromise = make("first").run(objective);
    await providerEntered;
    const second = await make("second").run({ ...objective, id: "concurrency-objective-2" });
    expect(second.status).toBe("failed");
    expect(invocations).toBe(1);
    release();
    const first = await firstPromise;
    expect(first.status).toBe("succeeded");
    expect(await concurrency.getReceipt({
      tenantId: "tenant-a", receiptKey: `${first.id}:step-1`, attempt: 1,
    })).toMatchObject({ status: "completed" });
  });

  it("waits for an in-flight lease renewal before returning a successful forward result", async () => {
    vi.useFakeTimers();
    try {
      const concurrency = new MemoryCapabilityConcurrencyStore();
      await concurrency.setPolicy({
        tenantId: "tenant-a", capabilityId: "task.run", capabilityVersion: "1.0.0",
        policy: { maxConcurrent: 1, leaseDurationMs: 5_000, recoveryGracePeriodMs: 60_000 },
      });
      const originalRenew = concurrency.renew.bind(concurrency);
      let renewCalls = 0;
      let releaseRenewal!: () => void;
      let signalRenewal!: () => void;
      const renewalGate = new Promise<void>(resolve => { releaseRenewal = resolve; });
      const renewalStarted = new Promise<void>(resolve => { signalRenewal = resolve; });
      concurrency.renew = async reservation => {
        renewCalls += 1;
        if (renewCalls === 2) {
          signalRenewal();
          await renewalGate;
        }
        return originalRenew(reservation);
      };
      let providerEntered!: () => void;
      let releaseProvider!: () => void;
      const entered = new Promise<void>(resolve => { providerEntered = resolve; });
      const providerGate = new Promise<void>(resolve => { releaseProvider = resolve; });
      const registry = new CapabilityRegistry([{
        id: "task.run", version: "1.0.0", description: "Governed task",
        inputSchema: { type: "object", additionalProperties: true },
        outputSchema: { type: "object", additionalProperties: true },
        sideEffect: "read_only", idempotencySupport: "native", timeoutMs: 5_000, risk: "low",
        concurrencyLimit: { maxConcurrent: 1, leaseDurationMs: 5_000, recoveryGracePeriodMs: 60_000 },
        async execute() {
          providerEntered();
          await providerGate;
          return { output: { done: true }, summary: "Done" };
        },
      }]);
      const planner: Planner = { async createPlan(input) { return { ...plan, objectiveId: input.id }; } };
      const policyEngine = new StaticPolicyEngine([{
        id: "task-grant", principal: "test", capability: "task.run", permissions: [],
        maxRisk: "low", allowedSideEffects: ["read_only"],
      }]);
      const store = new MemoryExecutionStore();
      const orchestrator = new Orchestrator({
        planner, capabilityRegistry: registry, store, capabilityConcurrencyStore: concurrency, policyEngine,
        evaluator: { async evaluate() { return { passed: true, satisfiedCriteria: ["done"], unmetCriteria: [], explanation: "Done" }; } },
        approvalGate: { async requestApproval() { return { approved: true, approverId: "test" }; } },
      });
      let settled = false;
      const execution = orchestrator.run(objective).then(result => { settled = true; return result; });
      await entered;
      await vi.advanceTimersByTimeAsync(1_700);
      await renewalStarted;
      releaseProvider();
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(false);
      releaseRenewal();
      const result = await execution;
      expect(result.status).toBe("succeeded");
      expect(renewCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

});
