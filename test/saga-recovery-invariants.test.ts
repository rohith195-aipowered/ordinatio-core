import { describe, expect, it, vi } from "vitest";
import { CapabilityRegistry, type CapabilityRegistration } from "../src/core/capability-registry.js";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { hashCapabilityPayload } from "../src/core/idempotency.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import { recoverInterruptedSagas } from "../src/core/recovery.js";
import { WorkerRuntime } from "../src/core/worker-runtime.js";
import type { ExecutionEvent, Objective, RunRecord } from "../src/core/types.js";

const objective: Objective = {
  tenantId: "tenant-recovery", id: "objective-recovery",
  description: "Create dependent provider records", successCriteria: ["Records created"],
  requestedBy: "saga-agent",
};
const schema = { type: "object" as const, additionalProperties: true };

function registration(overrides: Partial<CapabilityRegistration>, includeCompensation = true): CapabilityRegistration {
  const value: CapabilityRegistration = {
    id: "provider.create", version: "1.0.0", description: "Create provider record",
    inputSchema: schema, outputSchema: schema, sideEffect: "reversible",
    idempotencySupport: "native", timeoutMs: 1_000, risk: "medium",
    compensationCapability: "provider.cancel",
    async execute() { return { output: { id: "created" }, summary: "Created" }; },
    ...overrides,
  };
  if (!includeCompensation) delete value.compensationCapability;
  return value;
}

function makeRun(): RunRecord {
  const first = {
    id: "create-a", description: "Create A", capability: "provider.create", capabilityVersion: "1.0.0",
    input: { recordId: "A" }, dependsOn: [], risk: "medium" as const, requiresApproval: false,
  };
  const second = {
    id: "create-b", description: "Create B", capability: "provider.create", capabilityVersion: "1.0.0",
    input: { recordId: "B" }, dependsOn: ["create-a"], risk: "medium" as const, requiresApproval: false,
  };
  return {
    schemaVersion: 1, id: "run-recovery", objective,
    plan: { objectiveId: objective.id, rationale: "Crash recovery test", steps: [first, second] },
    status: "failed",
    steps: [
      { step: first, status: "succeeded", result: { output: { id: "A" }, summary: "Created A" } },
      { step: second, status: "succeeded", result: { output: { id: "B" }, summary: "Created B" } },
    ],
    createdAt: new Date(0).toISOString(), updatedAt: new Date(1).toISOString(),
  };
}

function compensationInput(run: RunRecord, stepId: string): Record<string, unknown> {
  const record = run.steps.find((item) => item.step.id === stepId)!;
  return {
    originalStepId: stepId,
    originalInput: record.step.input,
    originalOutput: record.result!.output,
    originalSummary: record.result!.summary,
    originalIdempotencyKey: `${run.id}:${stepId}`,
  };
}

async function seedInterruptedSaga(store: MemoryExecutionStore, run: RunRecord): Promise<void> {
  const created: ExecutionEvent = {
    id: "run-created", runId: run.id, sequence: 1, type: "run.created", occurredAt: run.createdAt,
  };
  await store.saveRun(run, created);
  run.updatedAt = new Date(2).toISOString();
  await store.appendRunEvent(run, {
    id: "saga-started-before-crash", runId: run.id, type: "saga.started",
    occurredAt: run.updatedAt, payload: { trigger: "forward_failure", sagaAttempt: 1 },
  });
}

function dependencies(cancel: ReturnType<typeof vi.fn>) {
  return {
    registry: new CapabilityRegistry([
      registration({}),
      registration({
        id: "provider.cancel", version: "1.0.0", description: "Cancel provider record",
        sideEffect: "reversible", execute: cancel,
      }, false),
    ]),
    policyEngine: new StaticPolicyEngine([{
      id: "recovery-compensation", principal: "saga-agent", capability: "provider.cancel",
      permissions: [], maxRisk: "medium", allowedSideEffects: ["reversible"],
    }]),
    approvalGate: { async requestApproval() { return { approved: true, approverId: "recovery-operator" }; } },
    workerId: "recovery-worker",
    now: () => new Date(10),
    createId: (() => { let index = 0; return () => `recovery-event-${++index}`; })(),
  };
}

describe("saga crash recovery invariants", () => {
  it("replays only missing compensation receipts and reuses completed reversals", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun();
    await seedInterruptedSaga(store, run);

    const inputB = compensationInput(run, "create-b");
    const keyB = `${run.id}:create-b:compensation`;
    await store.beginCapability(keyB, run.id, "create-b::compensation", hashCapabilityPayload(inputB), 1);
    await store.completeCapability(keyB, 1, { output: { cancelled: true }, summary: "B cancelled before crash" });

    const cancel = vi.fn(async (input: Record<string, unknown>) => ({
      output: { cancelled: true }, summary: `Cancelled ${String(input.originalStepId)}`,
    }));
    const outcomes = await recoverInterruptedSagas(store, dependencies(cancel));

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ runId: run.id, status: "compensated" });
    expect(outcomes[0]?.result?.compensatedStepIds).toEqual(["create-b", "create-a"]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ originalStepId: "create-a" }), expect.anything());
    expect(await store.getCapabilityReceipt(keyB, 1)).toMatchObject({ status: "completed" });
    expect(await store.getCapabilityReceipt(`${run.id}:create-a:compensation`, 1)).toMatchObject({ status: "completed" });
    expect((await store.listEvents(run.id)).at(-1)?.type).toBe("recovery.completed");
  });

  it("never replays a compensation whose receipt was started when the process died", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun();
    await seedInterruptedSaga(store, run);
    const inputB = compensationInput(run, "create-b");
    const keyB = `${run.id}:create-b:compensation`;
    await store.beginCapability(keyB, run.id, "create-b::compensation", hashCapabilityPayload(inputB), 1);

    const cancel = vi.fn(async () => ({ output: { cancelled: true }, summary: "Must not run" }));
    const outcomes = await recoverInterruptedSagas(store, dependencies(cancel));

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ runId: run.id, status: "interrupted" });
    expect(outcomes[0]?.reason).toMatch(/operator reconciliation/i);
    expect(cancel).not.toHaveBeenCalled();
    expect(await store.getCapabilityReceipt(keyB, 1)).toMatchObject({ status: "started" });
    expect((await store.listEvents(run.id)).at(-1)?.type).toBe("recovery.blocked");
  });

  it("integrates saga recovery into the worker startup hook", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun();
    await seedInterruptedSaga(store, run);
    const cancel = vi.fn(async (input: Record<string, unknown>) => ({
      output: { cancelled: true }, summary: `Cancelled ${String(input.originalStepId)}`,
    }));
    const worker = new WorkerRuntime({ store, workerId: "startup-worker", leaseDurationMs: 500 });
    const outcomes = await worker.recoverSagasOnStartup(dependencies(cancel));
    expect(outcomes).toMatchObject([{ runId: run.id, status: "compensated" }]);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect((await store.listEvents(run.id)).at(-1)?.type).toBe("recovery.completed");
  });

  it("allows only one startup recovery worker to compensate a run", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun();
    await seedInterruptedSaga(store, run);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const cancel = vi.fn(async (input: Record<string, unknown>) => {
      enter();
      await gate;
      return { output: { cancelled: true }, summary: `Cancelled ${String(input.originalStepId)}` };
    });
    const first = new WorkerRuntime({ store, workerId: "recovery-a", leaseDurationMs: 1_000 });
    const second = new WorkerRuntime({ store, workerId: "recovery-b", leaseDurationMs: 1_000 });
    const firstRun = first.recoverSagasOnStartup(dependencies(cancel));
    await entered;
    const secondOutcomes = await second.recoverSagasOnStartup(dependencies(vi.fn()));
    expect(secondOutcomes).toMatchObject([{ runId: run.id, status: "busy" }]);
    release();
    const firstOutcomes = await firstRun;
    expect(firstOutcomes).toMatchObject([{ runId: run.id, status: "compensated" }]);
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("renews the startup recovery lease while a compensation is running", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun();
    await seedInterruptedSaga(store, run);
    const cancel = vi.fn(async (input: Record<string, unknown>) => {
      await new Promise((resolve) => setTimeout(resolve, 220));
      return { output: { cancelled: true }, summary: `Cancelled ${String(input.originalStepId)}` };
    });
    const worker = new WorkerRuntime({ store, workerId: "slow-recovery-worker", leaseDurationMs: 120 });
    const outcomes = await worker.recoverSagasOnStartup(dependencies(cancel));
    expect(outcomes).toMatchObject([{ runId: run.id, status: "compensated" }]);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect((await store.listEvents(run.id)).at(-1)?.type).toBe("recovery.completed");
  });

  it("finishes the saga journal when every compensation receipt completed before the crash", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun();
    await seedInterruptedSaga(store, run);
    for (const stepId of ["create-b", "create-a"]) {
      const input = compensationInput(run, stepId);
      const key = `${run.id}:${stepId}:compensation`;
      await store.beginCapability(key, run.id, `${stepId}::compensation`, hashCapabilityPayload(input), 1);
      await store.completeCapability(key, 1, { output: { cancelled: true }, summary: `Cancelled ${stepId}` });
    }

    const cancel = vi.fn(async () => ({ output: {}, summary: "Must not run" }));
    const outcomes = await recoverInterruptedSagas(store, dependencies(cancel));

    expect(outcomes[0]).toMatchObject({ runId: run.id, status: "compensated" });
    expect(outcomes[0]?.result?.compensatedStepIds).toEqual(["create-b", "create-a"]);
    expect(cancel).not.toHaveBeenCalled();
    expect((await store.listEvents(run.id)).at(-1)?.type).toBe("recovery.completed");
  });
});
