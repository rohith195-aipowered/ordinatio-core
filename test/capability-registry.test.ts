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
