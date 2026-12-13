import { describe, expect, it, vi } from "vitest";
import { CapabilityRegistry, type CapabilityRegistration } from "../src/core/capability-registry.js";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { MemoryCapabilityAdmissionStore } from "../src/core/capability-admission.js";
import { MemoryCapabilityConcurrencyStore } from "../src/core/capability-concurrency.js";
import { recoverInterruptedSagas } from "../src/core/recovery.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import { compensateRun } from "../src/core/saga.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { reconcileInterruptedCompensation, reconcileInterruptedStep, resumeSagaCompensation } from "../src/core/control-plane.js";
import type { ExecutionEvent, Objective, RunRecord } from "../src/core/types.js";

const objective: Objective = {
  tenantId: "tenant-saga", id: "objective-saga", description: "Create and publish an order",
  successCriteria: ["Order published"], requestedBy: "order-agent",
};
const openObject = { type: "object" as const, additionalProperties: true };
function registration(overrides: Partial<CapabilityRegistration>, includeCompensation = true): CapabilityRegistration {
  const value: CapabilityRegistration = {
    id: "order.create", version: "1.0.0", description: "Create order",
    inputSchema: openObject, outputSchema: openObject, sideEffect: "reversible",
    idempotencySupport: "native", timeoutMs: 1_000, risk: "medium",
    compensationCapability: "order.cancel",
    async execute() { return { output: {}, summary: "ok" }; },
    ...overrides,
  };
  if (!includeCompensation) delete value.compensationCapability;
  return value;
}
function failedRun(): RunRecord {
  const first = { id: "create-a", description: "Create A", capability: "order.create", capabilityVersion: "1.0.0",
    input: { orderId: "A" }, dependsOn: [], risk: "medium" as const, requiresApproval: false };
  const second = { id: "create-b", description: "Create B", capability: "order.create", capabilityVersion: "1.0.0",
    input: { orderId: "B" }, dependsOn: ["create-a"], risk: "medium" as const, requiresApproval: false };
  return {
    schemaVersion: 1, id: "run-saga", objective,
    plan: { objectiveId: objective.id, rationale: "Saga test", steps: [first, second] },
    status: "failed",
    steps: [
      { step: first, status: "succeeded", result: { output: { id: "A" }, summary: "created A" } },
      { step: second, status: "succeeded", result: { output: { id: "B" }, summary: "created B" } },
    ],
    createdAt: new Date(0).toISOString(), updatedAt: new Date(1).toISOString(),
  };
}
async function seed(store: MemoryExecutionStore, run: RunRecord) {
  const event: ExecutionEvent = { id: "created", runId: run.id, sequence: 1, type: "run.created", occurredAt: run.createdAt };
  await store.saveRun(run, event);
}
function policy() {
  return new StaticPolicyEngine([{
    id: "order-compensation", principal: "order-agent", capability: "order.cancel",
    permissions: [], maxRisk: "medium", allowedSideEffects: ["reversible"], requiresApproval: true,
  }]);
}

describe("Saga compensation", () => {
  it("compensates successful steps in reverse order with approval and durable receipts", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const order: string[] = [];
    const cancel = vi.fn(async (input: Record<string, unknown>) => {
      order.push(String(input.originalStepId));
      return { output: { cancelled: true }, summary: "Cancelled" };
    });
    const registry = new CapabilityRegistry([
      registration({}),
      registration({
        id: "order.cancel",
        sideEffect: "reversible", risk: "medium", requiredPermissions: [],
        inputSchema: openObject, outputSchema: openObject, execute: cancel,
      }),
    ]);
    const requestApproval = vi.fn(async () => ({ approved: true, approverId: "operator-1" }));
    const result = await compensateRun(run, { registry, policyEngine: policy(), approvalGate: { requestApproval }, store });
    expect(result.status).toBe("compensated");
    expect(order).toEqual(["create-b", "create-a"]);
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(await store.getCapabilityReceipt("run-saga:create-b:compensation", 1)).toMatchObject({ status: "completed" });
    expect((await store.listEvents(run.id)).map((item) => item.type)).toContain("saga.compensation.succeeded");
    const replay = await compensateRun(run, { registry, policyEngine: policy(), approvalGate: { requestApproval }, store });
    expect(replay.status).toBe("compensated");
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("fails preflight before any side effect when a successful step lacks compensation", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const execute = vi.fn(async () => ({ output: {}, summary: "should not run" }));
    const registry = new CapabilityRegistry([
      registration({}, false),
      registration({ id: "order.cancel", execute, sideEffect: "reversible", risk: "medium" }, false),
    ]);
    const result = await compensateRun(run, { registry, policyEngine: policy(), approvalGate: { async requestApproval() { return true; } }, store });
    expect(result.status).toBe("failed");
    expect(result.compensatedStepIds).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("blocks compensation while an original forward step is uncertain", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    run.steps[1]!.status = "interrupted";
    await seed(store, run);
    const cancel = vi.fn(async () => ({ output: {}, summary: "cancelled" }));
    const registry = new CapabilityRegistry([
      registration({}),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium" }, false),
    ]);
    const result = await compensateRun(run, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } }, store,
    });
    expect(result.status).toBe("interrupted");
    expect(cancel).not.toHaveBeenCalled();
  });

  it("does not automatically repeat an uncertain compensation", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const cancel = vi.fn(async () => { throw new Error("provider connection dropped"); });
    const registry = new CapabilityRegistry([
      registration({}),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium" }, false),
    ]);
    const dependencies = { registry, policyEngine: policy(), approvalGate: { async requestApproval() { return true; } }, store };
    const first = await compensateRun(run, dependencies);
    const second = await compensateRun(run, dependencies);
    expect(first.status).toBe("interrupted");
    expect(second.status).toBe("interrupted");
    expect(cancel).toHaveBeenCalledOnce();
    expect(await store.getCapabilityReceipt("run-saga:create-b:compensation", 1)).toMatchObject({ status: "uncertain" });
  });
  it("automatically compensates a definite failure from an initial run and journals the saga lifecycle", async () => {
    const store = new MemoryExecutionStore();
    const order: string[] = [];
    const cancel = vi.fn(async (input: Record<string, unknown>) => {
      order.push(String(input.originalStepId));
      return { output: { cancelled: true }, summary: "Cancelled" };
    });
    const registry = new CapabilityRegistry([
      registration({}),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium", rateLimit: { maxCalls: 2, windowMs: 60_000 } }),
    ]);
    const plan = {
      objectiveId: objective.id, rationale: "Two dependent order writes.",
      steps: [
        { id: "create-a", description: "Create A", capability: "order.create", capabilityVersion: "1.0.0", input: { orderId: "A" }, dependsOn: [], risk: "medium" as const, requiresApproval: false },
        { id: "create-b", description: "Create B", capability: "order.create", capabilityVersion: "1.0.0", input: { orderId: "B" }, dependsOn: ["create-a"], risk: "medium" as const, requiresApproval: false },
      ],
    };
    let sequence = 0;
    const orchestrator = new Orchestrator({
      planner: { async createPlan() { return plan; } },
      evaluator: { async evaluate() { return { passed: false, satisfiedCriteria: [], unmetCriteria: ["Order published"], explanation: "Publishing failed." }; } },
      capabilityRegistry: registry,
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-1" }; } },
      policyEngine: new StaticPolicyEngine([
        { id: "order-forward", principal: "order-agent", capability: "order.create", permissions: [], maxRisk: "medium", allowedSideEffects: ["reversible"] },
        { id: "order-compensation", principal: "order-agent", capability: "order.cancel", permissions: [], maxRisk: "medium", allowedSideEffects: ["reversible"], requiresApproval: true },
      ]),
      store, capabilityAdmissionStore: new MemoryCapabilityAdmissionStore(), createId: () => `event-${++sequence}`,
    });

    const result = await orchestrator.run(objective);
    expect(result.status).toBe("failed");
    expect(order).toEqual(["create-b", "create-a"]);
    const events = await store.listEvents(result.id);
    expect(events.map((event) => event.type)).toContain("saga.started");
    expect(events.map((event) => event.type)).toContain("saga.completed");
    expect(events.find((event) => event.type === "saga.completed")?.payload).toMatchObject({
      status: "compensated", compensatedStepIds: ["create-b", "create-a"],
    });
  });

  it("automatically compensates after a resumed run reaches a definite failure", async () => {
    const store = new MemoryExecutionStore();
    const order: string[] = [];
    const cancel = vi.fn(async (input: Record<string, unknown>) => {
      order.push(String(input.originalStepId));
      return { output: { cancelled: true }, summary: "Cancelled" };
    });
    const create = vi.fn(async (input: Record<string, unknown>) => {
      if (input.orderId === "B") throw new Error("provider connection dropped");
      return { output: { id: input.orderId }, summary: `Created ${String(input.orderId)}` };
    });
    const registry = new CapabilityRegistry([
      registration({ execute: create }),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium" }),
    ]);
    const plan = {
      objectiveId: objective.id, rationale: "Two dependent order writes.",
      steps: [
        { id: "create-a", description: "Create A", capability: "order.create", capabilityVersion: "1.0.0", input: { orderId: "A" }, dependsOn: [], risk: "medium" as const, requiresApproval: false },
        { id: "create-b", description: "Create B", capability: "order.create", capabilityVersion: "1.0.0", input: { orderId: "B" }, dependsOn: ["create-a"], risk: "medium" as const, requiresApproval: false },
      ],
    };
    let sequence = 0;
    const dependencies = {
      planner: { async createPlan() { return plan; } },
      evaluator: { async evaluate() { return { passed: false, satisfiedCriteria: [], unmetCriteria: ["Order published"], explanation: "Publishing failed after recovery." }; } },
      capabilityRegistry: registry,
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-1" }; } },
      policyEngine: new StaticPolicyEngine([
        { id: "order-forward", principal: "order-agent", capability: "order.create", permissions: [], maxRisk: "medium", allowedSideEffects: ["reversible"] },
        { id: "order-compensation", principal: "order-agent", capability: "order.cancel", permissions: [], maxRisk: "medium", allowedSideEffects: ["reversible"], requiresApproval: true },
      ]),
      store, createId: () => `event-${++sequence}`,
    };
    const orchestrator = new Orchestrator(dependencies);
    const interrupted = await orchestrator.run(objective);
    expect(interrupted.status).toBe("interrupted");
    expect(cancel).not.toHaveBeenCalled();

    await reconcileInterruptedStep(store, {
      runId: interrupted.id, stepId: "create-b", operatorId: "operator-1",
      reason: "Provider confirmed the order was created.",
      resolution: { outcome: "completed", result: { output: { id: "B" }, summary: "Created B" } },
    });
    const resumed = await orchestrator.resume(interrupted.id);
    expect(resumed.status).toBe("failed");
    expect(order).toEqual(["create-b", "create-a"]);
    const events = await store.listEvents(interrupted.id);
    expect(events.map((event) => event.type)).toContain("saga.started");
    expect(events.map((event) => event.type)).toContain("saga.completed");
    expect(events.find((event) => event.type === "saga.completed")?.payload).toMatchObject({
      status: "compensated", compensatedStepIds: ["create-b", "create-a"],
    });
  });

  it("resumes an interrupted saga after an operator confirms compensation completed without replaying it", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const order: string[] = [];
    const cancel = vi.fn(async (input: Record<string, unknown>) => {
      order.push(String(input.originalStepId));
      if (input.originalStepId === "create-b") throw new Error("connection lost after request");
      return { output: { cancelled: true }, summary: "Cancelled" };
    });
    const registry = new CapabilityRegistry([
      registration({}),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium" }),
    ]);
    const append = async (type: ExecutionEvent["type"], id: string) => {
      run.updatedAt = new Date(Date.parse(run.updatedAt) + 1).toISOString();
      await store.appendRunEvent(run, {
        id, runId: run.id, type, occurredAt: run.updatedAt,
      });
    };
    await append("saga.started", "saga-started-1");
    const interrupted = await compensateRun(run, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-1" }; } },
      store,
    });
    expect(interrupted.status).toBe("interrupted");
    await append("saga.interrupted", "saga-interrupted-1");

    await reconcileInterruptedCompensation(store, {
      runId: run.id, originalStepId: "create-b", operatorId: "operator-1",
      reason: "Provider dashboard confirms the cancellation completed.",
      resolution: { outcome: "completed", result: { output: { cancelled: true }, summary: "Confirmed cancelled" } },
    });
    // Simulate a process crash immediately after the operator-authorized saga start was journaled.
    run.updatedAt = new Date(Date.parse(run.updatedAt) + 1).toISOString();
    await store.appendRunEvent(run, {
      id: "operator-resume-started-before-crash", runId: run.id,
      type: "saga.started", occurredAt: run.updatedAt,
      payload: { trigger: "operator_reconciliation", operatorId: "operator-1" },
    });
    const resumed = await resumeSagaCompensation(store, { runId: run.id, workerId: "operator-worker" }, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-1" }; } },
    });

    expect(resumed.status).toBe("compensated");
    expect(resumed.compensatedStepIds).toEqual(["create-b", "create-a"]);
    expect(order).toEqual(["create-b", "create-a"]);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(await store.getCapabilityReceipt(`${run.id}:create-b:compensation`, 1)).toMatchObject({ status: "completed" });
    const events = await store.listEvents(run.id);
    expect(events.map((event) => event.type)).toContain("saga.compensation.reconciled");
    expect(events.filter((event) => event.type === "saga.started")).toHaveLength(3);
    expect(events.at(-1)?.type).toBe("saga.completed");
  });

  it("requires a second explicit no-effect confirmation before retrying a failed compensation", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const cancel = vi.fn(async () => {
      if (cancel.mock.calls.length === 1) throw new Error("provider rejected before applying cancellation");
      return { output: { cancelled: true }, summary: "Cancelled on retry" };
    });
    const registry = new CapabilityRegistry([
      registration({}),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium" }),
    ]);
    const append = async (type: ExecutionEvent["type"], id: string) => {
      run.updatedAt = new Date(Date.parse(run.updatedAt) + 1).toISOString();
      await store.appendRunEvent(run, { id, runId: run.id, type, occurredAt: run.updatedAt });
    };
    await append("saga.started", "saga-started-retry");
    const interrupted = await compensateRun(run, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-1" }; } },
      store,
    });
    expect(interrupted.status).toBe("interrupted");
    await append("saga.interrupted", "saga-interrupted-retry");

    await reconcileInterruptedCompensation(store, {
      runId: run.id, originalStepId: "create-b", operatorId: "operator-1",
      reason: "Provider returned a definitive rejection.",
      resolution: { outcome: "failed" },
    });
    expect(await store.getCapabilityReceipt(`${run.id}:create-b:compensation`, 1)).toMatchObject({ status: "failed" });

    await reconcileInterruptedCompensation(store, {
      runId: run.id, originalStepId: "create-b", operatorId: "operator-1",
      reason: "Provider confirms no cancellation was applied; retry is safe.",
      resolution: { outcome: "retry", confirmNoExternalEffect: true },
    });
    const resumed = await resumeSagaCompensation(store, { runId: run.id, workerId: "operator-worker" }, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-1" }; } },
    });

    expect(resumed.status).toBe("compensated");
    expect(cancel).toHaveBeenCalledTimes(3);
    expect(await store.getCapabilityReceipt(`${run.id}:create-b:compensation`, 1)).toMatchObject({ status: "reconciled" });
    expect(await store.getCapabilityReceipt(`${run.id}:create-b:compensation`, 2)).toMatchObject({ status: "completed" });
    const events = await store.listEvents(run.id);
    expect(events.map((event) => event.type)).toContain("saga.compensation.retry_authorized");
    expect(events.at(-1)?.type).toBe("saga.completed");
  });

  it("rejects saga resume without a fresh operator reconciliation or while another worker owns the lease", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const cancel = vi.fn(async () => { throw new Error("provider timeout"); });
    const registry = new CapabilityRegistry([
      registration({}),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium" }),
    ]);
    await store.appendRunEvent(run, {
      id: "saga-started-guard", runId: run.id, type: "saga.started", occurredAt: new Date(2).toISOString(),
    });
    run.updatedAt = new Date(2).toISOString();
    const interrupted = await compensateRun(run, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } }, store,
    });
    expect(interrupted.status).toBe("interrupted");
    run.updatedAt = new Date(Date.parse(run.updatedAt) + 1).toISOString();
    await store.appendRunEvent(run, {
      id: "saga-interrupted-guard", runId: run.id, type: "saga.interrupted", occurredAt: run.updatedAt,
    });

    const dependencies = {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } },
    };
    await expect(resumeSagaCompensation(store, { runId: run.id, workerId: "worker-a" }, dependencies))
      .rejects.toThrow(/operator reconciliation/i);
    await reconcileInterruptedCompensation(store, {
      runId: run.id, originalStepId: "create-b", operatorId: "operator-1",
      reason: "Provider confirms cancellation completed.",
      resolution: { outcome: "completed", result: { output: { cancelled: true }, summary: "Verified" } },
    });
    const lease = await store.acquireLease(run.id, "worker-b", 60_000);
    expect(lease).not.toBeNull();
    await expect(resumeSagaCompensation(store, { runId: run.id, workerId: "worker-a" }, dependencies))
      .rejects.toThrow(/another worker/i);
    await store.releaseLease(lease!);
  });

  it("reconciles a saga interrupted by process death before its first terminal saga event", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const cancel = vi.fn(async () => {
      if (cancel.mock.calls.length === 1) throw new Error("process lost provider response");
      return { output: { cancelled: true }, summary: "Cancelled" };
    });
    const registry = new CapabilityRegistry([
      registration({}),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium" }),
    ]);
    run.updatedAt = new Date(Date.parse(run.updatedAt) + 1).toISOString();
    await store.appendRunEvent(run, {
      id: "initial-saga-started", runId: run.id, type: "saga.started",
      occurredAt: run.updatedAt, payload: { trigger: "forward_failure" },
    });
    const first = await compensateRun(run, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } }, store,
    });
    expect(first.status).toBe("interrupted");
    // Simulate a crash here: no saga.interrupted terminal event was written.
    await reconcileInterruptedCompensation(store, {
      runId: run.id, originalStepId: "create-b", operatorId: "operator-1",
      reason: "Provider audit confirms the cancellation completed.",
      resolution: { outcome: "completed", result: { output: { cancelled: true }, summary: "Verified" } },
    });
    const resumed = await resumeSagaCompensation(store, { runId: run.id, workerId: "recovery-worker" }, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } },
    });
    expect(resumed.status).toBe("compensated");
    expect(cancel).toHaveBeenCalledTimes(2);
    expect((await store.listEvents(run.id)).at(-1)?.type).toBe("saga.completed");
  });


  it("blocks compensation when trusted availability disables the compensation capability", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const cancel = vi.fn(async () => ({ output: { cancelled: true }, summary: "Cancelled" }));
    const registry = new CapabilityRegistry([
      registration({}),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium" }),
    ]);
    const result = await compensateRun(run, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } },
      store,
      capabilityAvailability: async () => "disabled",
    });
    expect(result).toMatchObject({ status: "interrupted", admissionBlocked: true, failedStepId: "create-b" });
    expect(cancel).not.toHaveBeenCalled();
    expect(await store.getCapabilityReceipt("run-saga:create-b:compensation")).toBeNull();
    expect((await store.listEvents(run.id)).at(-1)?.payload).toMatchObject({
      admissionBlocked: true, providerInvoked: false, automaticRetry: false,
    });
  });

  it("rate-limits compensation before receipt creation and safely resumes after the window resets", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const cancel = vi.fn(async (input: Record<string, unknown>) => ({
      output: { cancelled: true }, summary: "Cancelled " + String(input.originalStepId),
    }));
    const registry = new CapabilityRegistry([
      registration({}),
      registration({
        id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium",
        rateLimit: { maxCalls: 1, windowMs: 60_000 },
      }),
    ]);
    const admissionStore = new MemoryCapabilityAdmissionStore();
    const firstNow = () => new Date("2026-12-12T10:00:30.000Z");
    run.updatedAt = new Date(2).toISOString();
    await store.appendRunEvent(run, {
      id: "rate-limited-saga-start", runId: run.id, type: "saga.started",
      occurredAt: run.updatedAt, payload: { trigger: "forward_failure" },
    });
    const first = await compensateRun(run, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } },
      store, capabilityAdmissionStore: admissionStore, now: firstNow,
    });
    expect(first).toMatchObject({ status: "interrupted", admissionBlocked: true, retryAfterMs: 30_000 });
    expect(cancel).toHaveBeenCalledOnce();
    expect(await store.getCapabilityReceipt("run-saga:create-b:compensation", 1)).toMatchObject({ status: "completed" });
    expect(await store.getCapabilityReceipt("run-saga:create-a:compensation")).toBeNull();

    run.updatedAt = new Date(Math.max(firstNow().getTime(), Date.parse(run.updatedAt) + 1)).toISOString();
    await store.appendRunEvent(run, {
      id: "rate-limited-saga-interrupted", runId: run.id, type: "saga.interrupted",
      occurredAt: run.updatedAt,
      payload: { admissionBlocked: true, providerInvoked: false, failedStepId: "create-a", retryAfterMs: first.retryAfterMs },
    });
    await expect(resumeSagaCompensation(store, { runId: run.id, workerId: "admission-retry-worker" }, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } },
      capabilityAdmissionStore: admissionStore,
      now: () => new Date("2026-12-12T10:01:00.000Z"),
    })).rejects.toThrow(/authenticated operator identity/i);
    const resumed = await resumeSagaCompensation(store, { runId: run.id, workerId: "admission-retry-worker", operatorId: "operator-1" }, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } },
      capabilityAdmissionStore: admissionStore,
      now: () => new Date("2026-12-12T10:01:00.000Z"),
    });
    expect(resumed.status).toBe("compensated");
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(await store.getCapabilityReceipt("run-saga:create-b:compensation", 1)).toMatchObject({ status: "completed" });
    expect(await store.getCapabilityReceipt("run-saga:create-a:compensation", 1)).toMatchObject({ status: "completed" });
    expect((await store.listEvents(run.id)).filter((event) => event.type === "saga.started").at(-1)?.payload)
      .toMatchObject({ trigger: "admission_retry" });
  });

  it("applies the same availability and admission guard during automatic saga recovery", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const cancel = vi.fn(async () => ({ output: { cancelled: true }, summary: "Cancelled" }));
    const registry = new CapabilityRegistry([
      registration({}),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium" }),
    ]);
    run.updatedAt = new Date(2).toISOString();
    await store.appendRunEvent(run, {
      id: "recovery-saga-start", runId: run.id, type: "saga.started",
      occurredAt: run.updatedAt, payload: { trigger: "forward_failure" },
    });
    const outcomes = await recoverInterruptedSagas(store, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } },
      workerId: "saga-recovery-worker",
      capabilityAvailability: async () => "unavailable",
    });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: "interrupted", result: { admissionBlocked: true, status: "interrupted" } });
    expect(cancel).not.toHaveBeenCalled();
    expect(await store.getCapabilityReceipt("run-saga:create-b:compensation")).toBeNull();
    expect((await store.listEvents(run.id)).at(-1)?.payload).toMatchObject({
      admissionBlocked: true, providerInvoked: false,
    });
  });


  it("does not trust lifecycle metadata without a durable admission-block event", async () => {
    const store = new MemoryExecutionStore();
    const run = failedRun();
    await seed(store, run);
    const cancel = vi.fn(async () => ({ output: { cancelled: true }, summary: "Cancelled" }));
    const registry = new CapabilityRegistry([
      registration({}),
      registration({ id: "order.cancel", execute: cancel, sideEffect: "reversible", risk: "medium" }),
    ]);
    run.updatedAt = new Date(2).toISOString();
    await store.appendRunEvent(run, {
      id: "forged-saga-start", runId: run.id, type: "saga.started",
      occurredAt: run.updatedAt, payload: { trigger: "forward_failure" },
    });
    run.updatedAt = new Date(3).toISOString();
    await store.appendRunEvent(run, {
      id: "forged-admission-block", runId: run.id, type: "saga.interrupted",
      occurredAt: run.updatedAt, payload: { admissionBlocked: true, providerInvoked: false },
    });
    await expect(resumeSagaCompensation(store, {
      runId: run.id, workerId: "admission-retry-worker", operatorId: "operator-1",
    }, {
      registry, policyEngine: policy(),
      approvalGate: { async requestApproval() { return true; } },
    })).rejects.toThrow(/durable compensation admission-block event/i);
    expect(cancel).not.toHaveBeenCalled();
  });


  it("waits for an in-flight lease renewal before finalizing compensation", async () => {
    vi.useFakeTimers();
    try {
      const store = new MemoryExecutionStore();
      const run = failedRun();
      run.steps = [run.steps[0]!];
      run.plan = { ...run.plan, steps: [run.steps[0]!.step] };
      await seed(store, run);
      const concurrency = new MemoryCapabilityConcurrencyStore();
      const policyValue = { maxConcurrent: 1, leaseDurationMs: 5_000, recoveryGracePeriodMs: 60_000 };
      await concurrency.setPolicy({
        tenantId: objective.tenantId, capabilityId: "order.cancel", capabilityVersion: "1.0.0",
        policy: policyValue,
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
      const registry = new CapabilityRegistry([
        registration({}),
        registration({
          id: "order.cancel", timeoutMs: 5_000, sideEffect: "reversible", risk: "medium",
          inputSchema: openObject, outputSchema: openObject,
          concurrencyLimit: policyValue,
          async execute() {
            providerEntered();
            await providerGate;
            return { output: { cancelled: true }, summary: "Cancelled" };
          },
        }, false),
      ]);
      let settled = false;
      const execution = compensateRun(run, {
        registry, policyEngine: policy(),
        approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-1" }; } },
        store, capabilityConcurrencyStore: concurrency,
      }).then(result => { settled = true; return result; });
      await entered;
      await vi.advanceTimersByTimeAsync(1_700);
      await renewalStarted;
      releaseProvider();
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(false);
      releaseRenewal();
      const result = await execution;
      expect(result.status).toBe("compensated");
      expect(renewCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

});
