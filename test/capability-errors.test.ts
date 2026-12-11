import { describe, expect, it, vi } from "vitest";
import { CapabilityExecutionError, classifyCapabilityError } from "../src/core/capability-errors.js";
import { CapabilityRegistry, type CapabilityRegistration } from "../src/core/capability-registry.js";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import type { Objective } from "../src/core/types.js";

const objective: Objective = {
  tenantId: "tenant-failure-test",
  id: "objective-failure-test",
  description: "Read a provider resource",
  successCriteria: ["The resource is read"],
  requestedBy: "test-agent",
};

function registration(execute: CapabilityRegistration["execute"]): CapabilityRegistration {
  return {
    id: "provider.read",
    version: "1.0.0",
    description: "Read a provider resource",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: { type: "object", properties: {}, additionalProperties: true },
    sideEffect: "read_only",
    idempotencySupport: "native",
    timeoutMs: 5_000,
    risk: "low",
    requiredPermissions: ["provider.read"],
    execute,
  };
}

describe("capability failure classification", () => {
  it("classifies known adapter errors and keeps unknown exceptions conservative", () => {
    expect(classifyCapabilityError(new CapabilityExecutionError("Provider is busy", {
      category: "transient",
    }))).toEqual({ category: "transient", retryable: true });

    expect(classifyCapabilityError(new CapabilityExecutionError("Quota exceeded", {
      category: "rate_limited",
      retryAfterMs: 1_500,
    }))).toEqual({ category: "rate_limited", retryable: true, retryAfterMs: 1_500 });

    expect(classifyCapabilityError(new Error("untyped provider error"))).toEqual({
      category: "unknown",
      retryable: false,
    });
  });

  it("requires retryAfterMs for rate limits and rejects it for other categories", () => {
    expect(() => new CapabilityExecutionError("Rate limited", { category: "rate_limited" })).toThrow(/retryAfterMs/);
    expect(() => new CapabilityExecutionError("Permanent", {
      category: "permanent",
      retryAfterMs: 100,
    })).toThrow(/only valid/);
  });

  it("journals failure classification without retrying an uncertain provider effect", async () => {
    const store = new MemoryExecutionStore();
    const execute = vi.fn(async () => {
      throw new CapabilityExecutionError("Provider temporarily unavailable", { category: "transient" });
    });
    const registry = new CapabilityRegistry([registration(execute)]);
    const orchestrator = new Orchestrator({
      planner: {
        async createPlan(input) {
          return {
            objectiveId: input.id,
            rationale: "Exercise classified provider failure.",
            steps: [{
              id: "read-resource",
              description: "Read resource",
              capability: "provider.read",
              capabilityVersion: "1.0.0",
              input: {},
              dependsOn: [],
              risk: "low",
              requiresApproval: false,
            }],
          };
        },
      },
      evaluator: {
        async evaluate() {
          return { passed: true, satisfiedCriteria: [], unmetCriteria: [], explanation: "Not reached." };
        },
      },
      capabilityRegistry: registry,
      approvalGate: { async requestApproval() { return true; } },
      policyEngine: new StaticPolicyEngine([{
        id: "provider-read-v1",
        principal: "test-agent",
        capability: "provider.read",
        permissions: ["provider.read"],
        maxRisk: "low",
        allowedSideEffects: ["read_only"],
      }]),
      store,
      createId: (() => { let count = 0; return () => count++ === 0 ? "run-failure-classification" : `event-${count}`; })(),
    });

    const run = await orchestrator.run(objective);
    const events = await store.listEvents(run.id);
    const interrupted = events.find((event) => event.type === "step.interrupted");

    expect(run.status).toBe("interrupted");
    expect(run.steps[0]?.status).toBe("interrupted");
    expect(execute).toHaveBeenCalledOnce();
    expect(await store.getCapabilityReceipt("run-failure-classification:read-resource", 1)).toMatchObject({
      status: "uncertain",
    });
    expect(interrupted?.payload).toMatchObject({
      errorCategory: "transient",
      retryable: true,
      automaticRetry: false,
      effectOutcome: "unknown",
    });
  });
});
