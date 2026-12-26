import { describe, expect, it, vi } from "vitest";
import { CapabilityRegistry, type CapabilityRegistration } from "../src/core/capability-registry.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import type { Objective, Planner } from "../src/core/types.js";

const inputSchema = {
  type: "object" as const,
  properties: {
    customerId: { type: "string" as const, minLength: 1 },
    amount: { type: "number" as const, minimum: 1, maximum: 5000 },
  },
  required: ["customerId", "amount"],
  additionalProperties: false,
};
const outputSchema = {
  type: "object" as const,
  properties: {
    accepted: { type: "boolean" as const },
    reference: { type: "string" as const, minLength: 1 },
  },
  required: ["accepted", "reference"],
  additionalProperties: false,
};

function registration(overrides: Partial<CapabilityRegistration> = {}): CapabilityRegistration {
  return {
    id: "billing.refund",
    version: "1.0.0",
    description: "Issue an approved customer refund.",
    inputSchema,
    outputSchema,
    sideEffect: "irreversible",
    idempotencySupport: "native",
    timeoutMs: 30_000,
    risk: "high",
    requiredPermissions: ["billing.refund"],
    async execute() {
      return { output: { accepted: true, reference: "refund-123" }, summary: "Refund accepted." };
    },
    ...overrides,
  };
}

describe("CapabilityRegistry", () => {
  it("registers immutable, versioned capability contracts", () => {
    const registry = new CapabilityRegistry([registration()]);
    const resolved = registry.resolve("billing.refund", "1.0.0");
    expect(resolved.version).toBe("1.0.0");
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.inputSchema)).toBe(true);
    expect(registry.list()).toMatchObject([{
      id: "billing.refund",
      version: "1.0.0",
      sideEffect: "irreversible",
      idempotencySupport: "native",
      timeoutMs: 30_000,
    }]);
  });

  it("validates input and output against declared schemas", () => {
    const registry = new CapabilityRegistry([registration()]);
    const capability = registry.resolve("billing.refund");
    expect(() => registry.validateInput(capability, { customerId: "cus-1", amount: 125 })).not.toThrow();
    expect(() => registry.validateInput(capability, { customerId: "cus-1" })).toThrow(/amount.*required/i);
    expect(() => registry.validateInput(capability, { customerId: "cus-1", amount: 6000 })).toThrow(/at most 5000/i);
    expect(() => registry.validateInput(capability, { customerId: "cus-1", amount: 100, admin: true })).toThrow(/additional property/i);
    expect(() => registry.validateResult(capability, {
      output: { accepted: true, reference: "ref-1" }, summary: "Accepted",
    })).not.toThrow();
    expect(() => registry.validateResult(capability, {
      output: { accepted: "yes", reference: "ref-1" }, summary: "Accepted",
    })).toThrow(/accepted.*expected boolean/i);
  });

  it("validates provider-neutral usage units without treating them as currency", () => {
    const registry = new CapabilityRegistry([registration()]);
    const capability = registry.resolve("billing.refund");
    const valid = {
      output: { accepted: true, reference: "ref-usage" },
      summary: "Accepted.",
      usage: { costMicros: 0, units: [{ unit: "tavily_api_credits", quantity: 12 }] },
    };
    expect(() => registry.validateResult(capability, valid)).not.toThrow();
    expect(() => registry.validateResult(capability, {
      ...valid, usage: { costMicros: 0, units: [{ unit: "Tavily Credits", quantity: 1 }] },
    })).toThrow(/lowercase identifier/);
    expect(() => registry.validateResult(capability, {
      ...valid, usage: { costMicros: 0, units: [{ unit: "tavily_api_credits", quantity: -1 }] },
    })).toThrow(/non-negative safe integer/);
    expect(() => registry.validateResult(capability, {
      ...valid, usage: { costMicros: 0, units: [{ unit: "tavily_api_credits", quantity: 1 }, { unit: "tavily_api_credits", quantity: 2 }] },
    })).toThrow(/unique/);
    expect(() => registry.validateResult(capability, {
      ...valid, usage: { costMicros: 0, unexpected: true },
    } as never)).toThrow(/optional units/);
  });

  it("validates and freezes trusted maximum provider usage declarations", () => {
    const declared = new CapabilityRegistry([registration({
      maxUsageUnits: [{ unit: "tavily_api_credits", quantity: 12 }],
    })]);
    const resolved = declared.resolve("billing.refund", "1.0.0");
    expect(resolved.maxUsageUnits).toEqual([{ unit: "tavily_api_credits", quantity: 12 }]);
    expect(Object.isFrozen(resolved.maxUsageUnits)).toBe(true);
    expect(() => new CapabilityRegistry([registration({
      maxUsageUnits: [{ unit: "Tavily Credits", quantity: 1 }],
    })])).toThrow(/invalid unit identifier/);
    expect(() => new CapabilityRegistry([registration({
      maxUsageUnits: [{ unit: "tavily_api_credits", quantity: -1 }],
    })])).toThrow(/non-negative safe integer/);
    expect(() => new CapabilityRegistry([registration({
      maxUsageUnits: [
        { unit: "tavily_api_credits", quantity: 1 },
        { unit: "tavily_api_credits", quantity: 2 },
      ],
    })])).toThrow(/duplicate unit/);
  });

  it("rejects duplicate versions and requires explicit version selection when ambiguous", () => {
    const registry = new CapabilityRegistry([registration(), registration({ version: "2.0.0" })]);
    expect(() => registry.resolve("billing.refund")).toThrow(/multiple versions/i);
    expect(registry.resolve("billing.refund", "2.0.0").version).toBe("2.0.0");
    expect(() => registry.register(registration())).toThrow(/already registered/i);
  });

  it("rejects unsafe or incomplete contract metadata", () => {
    expect(() => new CapabilityRegistry([registration({ timeoutMs: 0 })])).toThrow(/timeoutMs/i);
    expect(() => new CapabilityRegistry([registration({ sideEffect: "irreversible", risk: "low" })])).toThrow(/high risk/i);
    expect(() => new CapabilityRegistry([registration({
      inputSchema: { type: "object", properties: { amount: { type: "number", format: "currency" } } } as never,
    })])).toThrow(/unsupported capability schema keyword/i);
  });

  it("validates plans and provider results through the registry at execution time", async () => {
    const execute = vi.fn(registration().execute);
    const registry = new CapabilityRegistry([registration({ execute })]);
    const objective: Objective = {
      tenantId: "tenant-a", id: "objective-1", description: "Issue a refund",
      successCriteria: ["Refund is accepted"], requestedBy: "billing-agent",
    };
    const planner: Planner = {
      async createPlan(input) {
        return {
          objectiveId: input.id,
          rationale: "Issue a refund through the registered capability.",
          steps: [{
            id: "refund", description: "Issue refund", capability: "billing.refund",
            capabilityVersion: "1.0.0",
            input: { customerId: "cus-1", amount: 125 },
            dependsOn: [], risk: "high", requiresApproval: false,
          }],
        };
      },
    };
    const orchestrator = new Orchestrator({
      planner,
      evaluator: {
        async evaluate() {
          return { passed: true, satisfiedCriteria: ["Refund is accepted"], unmetCriteria: [], explanation: "Refund accepted." };
        },
      },
      capabilityRegistry: registry,
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-1" }; } },
      policyEngine: new StaticPolicyEngine([{
        id: "refund-policy-v1", principal: "billing-agent", capability: "billing.refund",
        permissions: ["billing.refund"], maxRisk: "high", allowedSideEffects: ["irreversible"],
      }]),
    });
    const result = await orchestrator.run(objective);
    expect(result.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledOnce();
  });

  it("enforces the registered timeout, aborts the provider, and leaves an uncertain receipt", async () => {
    const store = new MemoryExecutionStore();
    let providerSignal: AbortSignal | undefined;
    const execute = vi.fn((_input: Record<string, unknown>, context: import("../src/core/types.js").ExecutionContext) =>
      new Promise<{ output: Record<string, unknown>; summary: string }>((_resolve, reject) => {
        providerSignal = context.signal;
        context.signal?.addEventListener("abort", () => reject(context.signal?.reason), { once: true });
      }),
    );
    const registry = new CapabilityRegistry([registration({ timeoutMs: 25, execute })]);
    const objective: Objective = {
      tenantId: "tenant-a", id: "objective-timeout", description: "Issue a refund",
      successCriteria: ["Refund is accepted"], requestedBy: "billing-agent",
    };
    const orchestrator = new Orchestrator({
      planner: {
        async createPlan(input) {
          return {
            objectiveId: input.id, rationale: "Exercise the timeout boundary.",
            steps: [{
              id: "refund", description: "Issue refund", capability: "billing.refund",
              capabilityVersion: "1.0.0", input: { customerId: "cus-1", amount: 125 },
              dependsOn: [], risk: "high", requiresApproval: false,
            }],
          };
        },
      },
      evaluator: { async evaluate() { return { passed: true, satisfiedCriteria: ["Refund is accepted"], unmetCriteria: [], explanation: "Refund accepted." }; } },
      capabilityRegistry: registry,
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-1" }; } },
      policyEngine: new StaticPolicyEngine([{
        id: "refund-policy-v1", principal: "billing-agent", capability: "billing.refund",
        permissions: ["billing.refund"], maxRisk: "high", allowedSideEffects: ["irreversible"],
      }]),
      store,
      createId: (() => { let count = 0; return () => count++ === 0 ? "run-timeout" : `event-${count}`; })(),
    });

    const run = await orchestrator.run(objective);
    expect(run.status).toBe("interrupted");
    expect(run.steps[0]?.status).toBe("interrupted");
    expect(providerSignal?.aborted).toBe(true);
    expect(await store.getCapabilityReceipt("run-timeout:refund", 1)).toMatchObject({ status: "uncertain" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("stops awaiting a provider that ignores cancellation after a worker signal aborts", async () => {
    const store = new MemoryExecutionStore();
    let signal: AbortSignal | undefined;
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const execute = vi.fn((_input: Record<string, unknown>, context: import("../src/core/types.js").ExecutionContext) => {
      signal = context.signal;
      markStarted();
      return new Promise<{ output: Record<string, unknown>; summary: string }>(() => undefined);
    });
    const registered = registration({
      sideEffect: "read_only", risk: "low", timeoutMs: 5_000, execute,
    });
    const registry = new CapabilityRegistry([registered]);
    const objective: Objective = {
      tenantId: "tenant-a", id: "objective-cancel", description: "Read billing status",
      successCriteria: ["Status is read"], requestedBy: "billing-agent",
    };
    const step = {
      id: "read", description: "Read status", capability: "billing.refund", capabilityVersion: "1.0.0",
      input: { customerId: "cus-1", amount: 125 }, dependsOn: [], risk: "low" as const, requiresApproval: false,
    };
    const now = new Date().toISOString();
    const run = {
      schemaVersion: 1 as const, id: "run-cancel", objective,
      plan: { objectiveId: objective.id, rationale: "Resume and cancel.", steps: [step] },
      status: "interrupted" as const, steps: [{ step, status: "pending" as const }],
      createdAt: now, updatedAt: now,
    };
    await store.saveRun(run, {
      id: "event-cancel", runId: run.id, sequence: 1, type: "run.interrupted", occurredAt: now,
    });
    const orchestrator = new Orchestrator({
      planner: { async createPlan() { return { objectiveId: objective.id, rationale: "unused", steps: [step] }; } },
      evaluator: { async evaluate() { return { passed: true, satisfiedCriteria: ["Status is read"], unmetCriteria: [], explanation: "Read." }; } },
      capabilityRegistry: registry,
      approvalGate: { async requestApproval() { return true; } },
      policyEngine: new StaticPolicyEngine([{
        id: "billing-read-v1", principal: "billing-agent", capability: "billing.refund",
        permissions: ["billing.refund"], maxRisk: "low", allowedSideEffects: ["read_only"],
      }]),
      store,
    });
    const controller = new AbortController();
    const execution = orchestrator.resume(run.id, undefined, controller.signal);
    await started;
    controller.abort(new Error("Worker lease lost."));
    const resumed = await execution;
    expect(resumed.status).toBe("interrupted");
    expect(signal?.aborted).toBe(true);
    expect(await store.getCapabilityReceipt("run-cancel:read", 1)).toMatchObject({ status: "uncertain" });
  });

  it("blocks malformed capability input before invoking the provider", async () => {
    const execute = vi.fn(registration().execute);
    const registry = new CapabilityRegistry([registration({ execute })]);
    const objective: Objective = {
      tenantId: "tenant-a", id: "objective-2", description: "Issue a refund",
      successCriteria: ["Refund is accepted"], requestedBy: "billing-agent",
    };
    const orchestrator = new Orchestrator({
      planner: {
        async createPlan(input) {
          return {
            objectiveId: input.id, rationale: "Invalid provider input.",
            steps: [{
              id: "refund", description: "Issue refund", capability: "billing.refund",
              capabilityVersion: "1.0.0", input: { customerId: "cus-1", amount: 0 },
              dependsOn: [], risk: "high", requiresApproval: false,
            }],
          };
        },
      },
      evaluator: { async evaluate() { return { passed: false, satisfiedCriteria: [], unmetCriteria: [], explanation: "Not run." }; } },
      capabilityRegistry: registry,
      approvalGate: { async requestApproval() { return true; } },
      policyEngine: new StaticPolicyEngine([{
        id: "refund-policy-v1", principal: "billing-agent", capability: "billing.refund",
        permissions: ["billing.refund"], maxRisk: "high",
      }]),
    });
    const result = await orchestrator.run(objective);
    expect(result.status).toBe("failed");
    expect(execute).not.toHaveBeenCalled();
  });
});
