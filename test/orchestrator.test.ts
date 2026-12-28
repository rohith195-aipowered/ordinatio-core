import { describe, expect, it, vi } from "vitest";
import { Orchestrator } from "../src/core/orchestrator.js";
import { validatePlan } from "../src/core/plan-validator.js";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { MemoryEvidenceStore } from "../src/core/evidence.js";
import { hashCapabilityPayload } from "../src/core/idempotency.js";
import { recoverInterruptedRuns } from "../src/core/recovery.js";
import { DenyByDefaultPolicyEngine, StaticPolicyEngine } from "../src/core/policy.js";
import type { ExecutionPlan, Objective, Planner, RunRecord } from "../src/core/types.js";

const objective: Objective = {
  id: "objective-1",
  description: "Complete a task",
  successCriteria: ["Task completed"],
  tenantId: "tenant-a", requestedBy: "test",
};

const basePlan: ExecutionPlan = {
  objectiveId: objective.id,
  rationale: "Deterministic test plan.",
  steps: [{
    id: "step-1", description: "Do the task", capability: "task.run",
    input: {}, dependsOn: [], risk: "low", requiresApproval: false,
  }],
};

function makeOrchestrator(overrides: Partial<ConstructorParameters<typeof Orchestrator>[0]> = {}) {
  const planner: Planner = { async createPlan() { return basePlan; } };
  return new Orchestrator({
    planner,
    evaluator: {
      async evaluate() {
        return { passed: true, satisfiedCriteria: ["Task completed"], unmetCriteria: [], explanation: "Done." };
      },
    },
    capabilities: [{
      id: "task.run", description: "Runs task",
      async execute() { return { output: { done: true }, summary: "Done" }; },
    }],
    approvalGate: { async requestApproval() { return true; } },
    policyEngine: new StaticPolicyEngine([
      { id: "test-grant", principal: "test", capability: "task.run", permissions: [], maxRisk: "high", allowedSideEffects: ["irreversible"] },
      { id: "first-grant", principal: "test", capability: "first.run", permissions: [], maxRisk: "high", allowedSideEffects: ["irreversible"] },
    ]),
    createId: () => "run-1",
    ...overrides,
  });
}

describe("Orchestrator", () => {

  it("returns the authoritative existing run for an exact repeat objective submission", async () => {
    const existing: RunRecord = {
      schemaVersion: 1, id: "existing-run", objective, plan: basePlan, status: "succeeded", steps: [],
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z",
    };
    const lookup = vi.fn(async () => ({ outcome: "found" as const, run: existing }));
    const planner = vi.fn(async () => basePlan);
    const execute = vi.fn(async () => ({ output: {}, summary: "must not execute" }));
    const store = { getRunByObjectiveIdentity: lookup } as unknown as import("../src/core/execution-store.js").ExecutionStore;
    const result = await makeOrchestrator({
      store, planner: { createPlan: planner },
      capabilities: [{ id: "task.run", description: "Runs task", execute }],
    }).run(objective);
    expect(result).toEqual(existing);
    expect(lookup).toHaveBeenCalledWith({ tenantId: objective.tenantId, principalId: objective.requestedBy, objectiveId: objective.id });
    expect(planner).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects an objective identity conflict without planning or executing", async () => {
    const lookup = vi.fn(async () => ({ outcome: "conflict" as const, reason: "principal_mismatch" as const }));
    const planner = vi.fn(async () => basePlan);
    const execute = vi.fn(async () => ({ output: {}, summary: "must not execute" }));
    const store = { getRunByObjectiveIdentity: lookup } as unknown as import("../src/core/execution-store.js").ExecutionStore;
    await expect(makeOrchestrator({
      store, planner: { createPlan: planner },
      capabilities: [{ id: "task.run", description: "Runs task", execute }],
    }).run(objective)).rejects.toThrow(/identity conflict: principal_mismatch/);
    expect(planner).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("executes a valid plan and evaluates the outcome", async () => {
    const result = await makeOrchestrator().run(objective);
    expect(result.status).toBe("succeeded");
    expect(result.steps[0]?.status).toBe("succeeded");
    expect(result.evaluation?.passed).toBe(true);
  });

  it("requests approval for high-risk steps and stops when rejected", async () => {
    const highRiskPlan: ExecutionPlan = {
      ...basePlan, steps: [{ ...basePlan.steps[0]!, risk: "high" }],
    };
    const requestApproval = vi.fn(async () => false);
    const execute = vi.fn(async () => ({ output: {}, summary: "should not run" }));
    const result = await makeOrchestrator({
      planner: { async createPlan() { return highRiskPlan; } },
      approvalGate: { requestApproval },
      capabilities: [{ id: "task.run", description: "Runs task", execute }],
    }).run(objective);
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(result.status).toBe("rejected");
  });

  it("runs a supplied governed plan without invoking the injected planner", async () => {
    const planner = vi.fn(async () => { throw new Error("default planner must not run"); });
    const execute = vi.fn(async () => ({ output: { done: true }, summary: "Done" }));
    const orchestrator = makeOrchestrator({
      planner: { createPlan: planner },
      capabilities: [{ id: "task.run", description: "Runs task", execute }],
    });
    const result = await orchestrator.runWithPlan(objective, basePlan);
    expect(result.status).toBe("succeeded");
    expect(planner).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("validates supplied plans before creating a durable run", async () => {
    const store = new MemoryExecutionStore();
    const malformed = {
      ...basePlan,
      steps: [{ ...basePlan.steps[0]!, dependsOn: "not-an-array" }],
    } as unknown as ExecutionPlan;
    await expect(makeOrchestrator({ store }).runWithPlan(objective, malformed)).rejects.toThrow(/dependsOn/);
    expect(await store.getRun("run-1")).toBeNull();
  });

  it("runs dependencies before dependents even when plan order is reversed", async () => {
    const order: string[] = [];
    const dependentFirst: ExecutionPlan = {
      objectiveId: objective.id,
      rationale: "Input order is not execution order.",
      steps: [
        { ...basePlan.steps[0]!, id: "second", dependsOn: ["first"] },
        { ...basePlan.steps[0]!, id: "first", capability: "first.run", dependsOn: [] },
      ],
    };
    const result = await makeOrchestrator({
      planner: { async createPlan() { return dependentFirst; } },
      capabilities: [
        { id: "task.run", description: "Second", async execute() { order.push("second"); return { output: {}, summary: "second" }; } },
        { id: "first.run", description: "First", async execute() { order.push("first"); return { output: {}, summary: "first" }; } },
      ],
    }).run(objective);
    expect(order).toEqual(["first", "second"]);
    expect(result.status).toBe("succeeded");
  });


  it("denies capabilities when no explicit policy grant exists", async () => {
    const execute = vi.fn(async () => ({ output: {}, summary: "must not run" }));
    const result = await makeOrchestrator({
      policyEngine: new DenyByDefaultPolicyEngine(),
      capabilities: [{ id: "task.run", description: "Runs task", execute }],
    }).run(objective);
    expect(result.status).toBe("rejected");
    expect(execute).not.toHaveBeenCalled();
  });

  it("denies a grant that does not contain every required permission", async () => {
    const execute = vi.fn(async () => ({ output: {}, summary: "must not run" }));
    const result = await makeOrchestrator({
      capabilities: [{ id: "task.run", description: "Runs task", requiredPermissions: ["billing.write"], execute }],
      policyEngine: new StaticPolicyEngine([
        { id: "read-only", principal: "test", capability: "task.run", permissions: ["billing.read"], maxRisk: "high", allowedSideEffects: ["irreversible"] },
      ]),
    }).run(objective);
    expect(result.status).toBe("rejected");
    expect(execute).not.toHaveBeenCalled();
  });

  it("derives approval from policy and trusted capability risk, not the planner flag", async () => {
    const requestApproval = vi.fn(async () => false);
    const execute = vi.fn(async () => ({ output: {}, summary: "must not run" }));
    const result = await makeOrchestrator({
      capabilities: [{ id: "task.run", description: "Runs task", risk: "high", execute }],
      policyEngine: new StaticPolicyEngine([
        { id: "high-risk-grant", principal: "test", capability: "task.run", permissions: [], maxRisk: "high", allowedSideEffects: ["irreversible"] },
      ]),
      approvalGate: { requestApproval },
    }).run(objective);
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(result.status).toBe("rejected");
  });

  it("rejects resumption when the approval-bound policy identity changes", async () => {
    const store = new MemoryExecutionStore();
    const gatedPlan: ExecutionPlan = { ...basePlan, steps: [{ ...basePlan.steps[0]!, risk: "high" }] };
    const firstPolicy = new StaticPolicyEngine([
      { id: "policy-v1", principal: "test", capability: "task.run", permissions: [], maxRisk: "high", allowedSideEffects: ["irreversible"] },
    ]);
    const orchestrator = makeOrchestrator({
      store,
      planner: { async createPlan() { return gatedPlan; } },
      policyEngine: firstPolicy,
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-7" }; } },
      capabilities: [{ id: "task.run", description: "Runs task", risk: "high", async execute() { throw new Error("provider timeout"); } }],
    });
    const interrupted = await orchestrator.run(objective);
    expect(interrupted.status).toBe("interrupted");
    const { reconcileInterruptedStep } = await import("../src/core/control-plane.js");
    await reconcileInterruptedStep(store, {
      runId: interrupted.id, stepId: "step-1", operatorId: "operator-7", reason: "Verified provider completion",
      resolution: { outcome: "completed", result: { output: { done: true }, summary: "Verified" } },
    });
    const changedPolicy = new StaticPolicyEngine([
      { id: "policy-v2", principal: "test", capability: "task.run", permissions: [], maxRisk: "high", allowedSideEffects: ["irreversible"] },
    ]);
    await expect(makeOrchestrator({
      store, planner: { async createPlan() { return gatedPlan; } }, policyEngine: changedPolicy,
      capabilities: [{ id: "task.run", description: "Runs task", risk: "high", async execute() { return { output: {}, summary: "must not execute" }; } }],
    }).resume(interrupted.id)).rejects.toThrow(/Approval is stale/);
  });

  it("persists a failed lifecycle when policy evaluation throws", async () => {
    const store = new MemoryExecutionStore();
    const result = await makeOrchestrator({
      store,
      policyEngine: { async evaluate() { throw new Error("policy backend unavailable"); } },
    }).run(objective);

    expect(result.status).toBe("failed");
    expect(result.steps[0]?.status).toBe("failed");
    expect((await store.getRun("run-1"))?.status).toBe("failed");
    expect((await store.listEvents("run-1")).at(-1)?.type).toBe("run.failed");
  });

  it("persists a failed lifecycle when the approval gate throws", async () => {
    const store = new MemoryExecutionStore();
    const result = await makeOrchestrator({
      store,
      capabilities: [{
        id: "task.run", description: "Runs task", risk: "high",
        async execute() { return { output: {}, summary: "Done" }; },
      }],
      approvalGate: { async requestApproval() { throw new Error("approval service unavailable"); } },
    }).run(objective);

    expect(result.status).toBe("failed");
    expect(result.steps[0]?.status).toBe("failed");
    expect((await store.getRun("run-1"))?.status).toBe("failed");
    expect((await store.listEvents("run-1")).map((event) => event.type)).toContain("run.awaiting_approval");
    expect((await store.listEvents("run-1")).at(-1)?.type).toBe("run.failed");
  });

  it("rejects dependency cycles before execution", () => {
    const cyclic: ExecutionPlan = {
      ...basePlan,
      steps: [
        { ...basePlan.steps[0]!, id: "a", dependsOn: ["b"] },
        { ...basePlan.steps[0]!, id: "b", dependsOn: ["a"] },
      ],
    };
    expect(() => validatePlan(cyclic)).toThrow(/cycle/i);
  });
  it("passes cloned and deeply frozen objective and plan data into execution", async () => {
    const callerObjective: Objective = {
      ...objective, context: { preferences: { mode: "safe" } },
    };
    let plannerObjective: Objective | undefined;
    let capabilityInput: Record<string, unknown> | undefined;
    let executionPlan: ExecutionPlan | undefined;
    const plan: ExecutionPlan = {
      ...basePlan,
      steps: [{ ...basePlan.steps[0]!, input: { nested: { value: 1 } } }],
    };
    const result = await makeOrchestrator({
      planner: { async createPlan(input) { plannerObjective = input; return plan; } },
      capabilities: [{
        id: "task.run", description: "Runs task",
        async execute(input, context) {
          capabilityInput = input;
          executionPlan = context.plan;
          return { output: { done: true }, summary: "Done" };
        },
      }],
    }).run(callerObjective);

    expect(result.status).toBe("succeeded");
    expect(plannerObjective).not.toBe(callerObjective);
    expect(Object.isFrozen(plannerObjective)).toBe(true);
    expect(Object.isFrozen(plannerObjective?.context?.preferences)).toBe(true);
    expect(Object.isFrozen(executionPlan)).toBe(true);
    expect(Object.isFrozen(executionPlan?.steps[0]?.input.nested)).toBe(true);
    expect(Object.isFrozen(capabilityInput)).toBe(true);
    expect(Object.isFrozen(callerObjective)).toBe(false);
  });

  it("rejects malformed planner output before creating a run", async () => {
    const store = new MemoryExecutionStore();
    await expect(makeOrchestrator({
      store,
      planner: { async createPlan() { return { ...basePlan, steps: [{ ...basePlan.steps[0]!, dependsOn: "not-an-array" }] } as unknown as ExecutionPlan; } },
    }).run(objective)).rejects.toThrow(/dependsOn/);
    expect(await store.getRun("run-1")).toBeNull();
  });


  it("captures capability output as provenance-bound evidence and requires criterion references", async () => {
    const evidenceStore = new MemoryEvidenceStore(objective.tenantId);
    let evaluatorEvidence: readonly import("../src/core/evidence.js").EvidenceArtifact[] = [];
    const result = await makeOrchestrator({
      evidenceStore,
      evaluator: {
        async evaluate(_objective, _plan, _results, evidence) {
          evaluatorEvidence = evidence ?? [];
          return {
            passed: true, satisfiedCriteria: ["Task completed"], unmetCriteria: [],
            explanation: "Capability output supports completion.",
            evidenceByCriterion: { "Task completed": [evaluatorEvidence[0]!.id] },
          };
        },
      },
    }).run(objective);
    expect(result.status).toBe("succeeded");
    expect(evaluatorEvidence).toHaveLength(1);
    expect(evaluatorEvidence[0]?.source.type).toBe("capability_output");
    expect(evaluatorEvidence[0]?.source.identity).toBe("task.run");
    expect(result.evaluation?.evidenceByCriterion?.["Task completed"]).toEqual([evaluatorEvidence[0]!.id]);
  });

  it("does not accept a passed evaluation without evidence for each satisfied criterion", async () => {
    const evidenceStore = new MemoryEvidenceStore(objective.tenantId);
    const result = await makeOrchestrator({
      evidenceStore,
      evaluator: {
        async evaluate() {
          return { passed: true, satisfiedCriteria: ["Task completed"], unmetCriteria: [], explanation: "Trust me." };
        },
      },
    }).run(objective);
    expect(result.status).toBe("failed");
    expect(result.evaluation).toBeUndefined();
  });

  it("reconstructs missing evidence from a completed receipt during worker recovery without rerunning the capability", async () => {
    const executionStore = new MemoryExecutionStore();
    const evidenceStore = new MemoryEvidenceStore(objective.tenantId);
    const timestamp = "2026-12-12T10:00:00.000Z";
    const running: RunRecord = {
      schemaVersion: 1, id: "run-1", objective, plan: basePlan, status: "running",
      steps: [{ step: basePlan.steps[0]!, status: "running", attempt: 1 }],
      createdAt: timestamp, updatedAt: timestamp,
    };
    await executionStore.saveRun(running, {
      id: "run-created", runId: running.id, sequence: 1, type: "run.created", occurredAt: timestamp,
    });
    const receiptKey = "run-1:step-1";
    await executionStore.beginCapability(receiptKey, running.id, "step-1", hashCapabilityPayload({}), 1);
    await executionStore.completeCapability(receiptKey, 1, {
      output: { done: true }, summary: "Completed by provider",
    });
    const recovered = await recoverInterruptedRuns(executionStore, {
      workerId: "recovery-worker", now: () => new Date("2026-12-12T10:00:05.000Z"),
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.steps[0]?.status).toBe("succeeded");

    const execute = vi.fn(async () => ({ output: { done: true }, summary: "must not execute again" }));
    const resumed = await makeOrchestrator({
      store: executionStore, evidenceStore,
      policyEngine: { async evaluate() { return { effect: "allow" as const, requiresApproval: false, reason: "recovery test grant", policyId: "recovery-test" }; } },
      capabilities: [{ id: "task.run", description: "Runs task", risk: "low", execute }],
      evaluator: {
        async evaluate(_objective, _plan, _results, evidence) {
          return {
            passed: true, satisfiedCriteria: ["Task completed"], unmetCriteria: [], explanation: "Recovered result checked.",
            evidenceByCriterion: { "Task completed": [evidence?.[0]!.id ?? "missing"] },
          };
        },
      },
    }).resume(running.id);
    expect(resumed.status).toBe("succeeded");
    expect(execute).not.toHaveBeenCalled();
    const artifacts = await evidenceStore.listArtifacts(running.id, "step-1");
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.payload).toMatchObject({ output: { done: true } });
  });

  it("requires trusted verification before satisfying criteria when policy demands it", async () => {
    const evidenceStore = new MemoryEvidenceStore(objective.tenantId);
    const { EvidenceVerificationCoordinator } = await import("../src/core/evidence.js");
    const coordinator = new EvidenceVerificationCoordinator(evidenceStore, objective.tenantId, [{
      identity: "independent-auditor", kind: "independent",
      async verify() {
        return { verdict: "verified", method: "independent-check", rationale: "Output was independently checked." };
      },
    }]);
    const result = await makeOrchestrator({
      evidenceStore,
      evidenceVerificationCoordinator: coordinator,
      evidenceVerificationPolicy: async () => ({
        allowedVerifierKinds: ["independent"], minimumVerifiedArtifactsPerCriterion: 1,
      }),
      evaluator: {
        async evaluate(_objective, _plan, _results, evidence) {
          return {
            passed: true, satisfiedCriteria: ["Task completed"], unmetCriteria: [], explanation: "Verified.",
            evidenceByCriterion: { "Task completed": [evidence?.[0]!.id ?? "missing"] },
          };
        },
      },
    }).run(objective);
    expect(result.status).toBe("succeeded");
    const artifacts = await evidenceStore.listArtifacts(result.id);
    expect(await evidenceStore.listVerifications(result.id, artifacts[0]!.id)).toHaveLength(1);
  });

  it("fails closed when required verification is missing", async () => {
    const evidenceStore = new MemoryEvidenceStore(objective.tenantId);
    const result = await makeOrchestrator({
      evidenceStore,
      evidenceVerificationPolicy: async () => ({
        allowedVerifierKinds: ["independent"], minimumVerifiedArtifactsPerCriterion: 1,
      }),
      evaluator: {
        async evaluate(_objective, _plan, _results, evidence) {
          return {
            passed: true, satisfiedCriteria: ["Task completed"], unmetCriteria: [], explanation: "Claimed done.",
            evidenceByCriterion: { "Task completed": [evidence?.[0]!.id ?? "missing"] },
          };
        },
      },
    }).run(objective);
    expect(result.status).toBe("failed");
  });


  it("applies trusted verification requirements only to configured success criteria", async () => {
    const evidenceStore = new MemoryEvidenceStore(objective.tenantId);
    const { EvidenceVerificationCoordinator } = await import("../src/core/evidence.js");
    const coordinator = new EvidenceVerificationCoordinator(evidenceStore, objective.tenantId, [{
      identity: "independent-auditor", kind: "independent",
      async verify() {
        return { verdict: "inconclusive", method: "partial-check", rationale: "The check could not establish the claim." };
      },
    }]);
    const scopedObjective = { ...objective, successCriteria: [...objective.successCriteria, "Optional criterion"] };
    const result = await makeOrchestrator({
      evidenceStore,
      evidenceVerificationCoordinator: coordinator,
      evidenceVerificationPolicy: async () => ({
        allowedVerifierKinds: ["independent"], minimumVerifiedArtifactsPerCriterion: 1,
        requiredCriteria: ["Optional criterion"],
      }),
      evaluator: {
        async evaluate(_objective, _plan, _results, evidence) {
          return {
            passed: true, satisfiedCriteria: ["Task completed"], unmetCriteria: ["Optional criterion"],
            explanation: "The completed task is traceable; the optional criterion is not claimed.",
            evidenceByCriterion: { "Task completed": [evidence?.[0]!.id ?? "missing"] },
          };
        },
      },
    }).run(scopedObjective);
    expect(result.status).toBe("succeeded");
    expect((await evidenceStore.listVerifications(result.id))[0]?.verdict).toBe("inconclusive");
  });

  it("fails closed when verification policy names a criterion outside the objective", async () => {
    const evidenceStore = new MemoryEvidenceStore(objective.tenantId);
    const { EvidenceVerificationCoordinator } = await import("../src/core/evidence.js");
    const coordinator = new EvidenceVerificationCoordinator(evidenceStore, objective.tenantId, []);
    const result = await makeOrchestrator({
      evidenceStore,
      evidenceVerificationCoordinator: coordinator,
      evidenceVerificationPolicy: async () => ({
        allowedVerifierKinds: ["independent"], minimumVerifiedArtifactsPerCriterion: 1,
        requiredCriteria: ["Not an objective criterion"],
      }),
    }).run(objective);
    expect(result.status).toBe("failed");
  });


  it("rejects evaluator references to evidence from another run", async () => {
    const evidenceStore = new class extends MemoryEvidenceStore {
      override async listArtifacts(runId: string, stepId?: string) {
        const foreign = await super.listArtifacts("foreign-run");
        const current = await super.listArtifacts(runId, stepId);
        return [...foreign, ...current];
      }
    }(objective.tenantId);
    const foreign = await evidenceStore.appendArtifact({
      id: "foreign-evidence", tenantId: objective.tenantId, runId: "foreign-run",
      source: { type: "external_observation", identity: "external-check" },
      claim: "Evidence belongs to another run.", mediaType: "application/json",
      payload: { verified: true }, observedAt: new Date().toISOString(),
    });
    const result = await makeOrchestrator({
      evidenceStore,
      evaluator: {
        async evaluate() {
          return {
            passed: true, satisfiedCriteria: ["Task completed"], unmetCriteria: [],
            explanation: "Attempt to reuse another run's evidence.",
            evidenceByCriterion: { "Task completed": [foreign.id] },
          };
        },
      },
    }).run(objective);
    expect(result.status).toBe("failed");
    expect(result.evaluation).toBeUndefined();
  });


  it("fails closed for disabled or unavailable capabilities before provider invocation", async () => {
    const execute = vi.fn(async () => ({ output: { done: true }, summary: "Done" }));
    const result = await makeOrchestrator({
      capabilities: [{ id: "task.run", description: "Runs task", execute }],
      capabilityAvailability: async () => "unavailable",
    }).run(objective);
    expect(result.status).toBe("failed");
    expect(result.steps[0]?.status).toBe("failed");
    expect(execute).not.toHaveBeenCalled();
  });

  it("enforces registered capability rate limits before invoking providers", async () => {
    const { CapabilityRegistry } = await import("../src/core/capability-registry.js");
    const { MemoryCapabilityAdmissionStore } = await import("../src/core/capability-admission.js");
    const calls = vi.fn(async () => ({ output: { done: true }, summary: "Done" }));
    const registry = new CapabilityRegistry([{
      id: "task.run", description: "Runs task", version: "1.0.0", risk: "low", execute: calls,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object", properties: { done: { type: "boolean" } }, required: ["done"], additionalProperties: false },
      sideEffect: "read_only", idempotencySupport: "native", timeoutMs: 5_000,
      rateLimit: { maxCalls: 1, windowMs: 60_000 },
    }]);
    const twoStepPlan: ExecutionPlan = {
      ...basePlan,
      steps: [
        { ...basePlan.steps[0]!, id: "first" },
        { ...basePlan.steps[0]!, id: "second", dependsOn: ["first"] },
      ],
    };
    const result = await makeOrchestrator({
      planner: { async createPlan() { return twoStepPlan; } },
      capabilities: [],
      capabilityRegistry: registry,
      policyEngine: new StaticPolicyEngine([{ id: "admission-test", principal: "test", capability: "task.run", permissions: [], maxRisk: "low", allowedSideEffects: ["read_only"] }]),
      capabilityAdmissionStore: new MemoryCapabilityAdmissionStore(),
      now: () => new Date("2026-12-12T10:00:00.000Z"),
    }).run(objective);
    expect(result.status).toBe("failed");
    expect(result.steps[0]?.status).toBe("succeeded");
    expect(result.steps[1]?.status).toBe("failed");
    expect(calls).toHaveBeenCalledOnce();
  });

  it("allows degraded capabilities while preserving trusted availability control", async () => {
    const execute = vi.fn(async () => ({ output: { done: true }, summary: "Done" }));
    const result = await makeOrchestrator({
      capabilities: [{ id: "task.run", description: "Runs task", execute }],
      capabilityAvailability: async () => "degraded",
    }).run(objective);
    expect(result.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledOnce();
  });

});
