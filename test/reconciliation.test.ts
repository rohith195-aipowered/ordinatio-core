import { describe, expect, it } from "vitest";
import { reconcileInterruptedStep } from "../src/core/control-plane.js";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import type { RunRecord } from "../src/core/types.js";

function makeRun(): RunRecord {
  const objective = {
    tenantId: "tenant-a", id: "objective-a", description: "Perform external action",
    successCriteria: ["Action resolved"], requestedBy: "operator-test",
  };
  const step = {
    id: "send", description: "Send external action", capability: "provider.send",
    input: { destination: "customer" }, dependsOn: [], risk: "low" as const, requiresApproval: false,
  };
  return {
    schemaVersion: 1, id: "run-a", objective,
    plan: { objectiveId: objective.id, rationale: "One step", steps: [step] },
    status: "interrupted",
    steps: [{ step, status: "interrupted", attempt: 1, error: "provider timeout" }],
    createdAt: "2026-12-11T10:00:00.000Z", updatedAt: "2026-12-11T10:01:00.000Z",
  };
}

async function seededStore() {
  const store = new MemoryExecutionStore();
  const run = makeRun();
  await store.appendRunEvent(run, {
    id: "created", runId: run.id, type: "run.created", occurredAt: run.createdAt,
  });
  await store.beginCapability("run-a:send", "run-a", "send", "payload-hash", 1);
  await store.markCapabilityUncertain("run-a:send", 1, "provider timeout");
  return store;
}

const requestBase = { runId: "run-a", stepId: "send", operatorId: "operator-1", reason: "Checked provider records" };

describe("atomic interrupted-step reconciliation", () => {
  it("atomically records operator-confirmed completion in run, event, and receipt", async () => {
    const store = await seededStore();
    const result = { output: { providerId: "p-123" }, summary: "Provider confirmed completion" };
    await reconcileInterruptedStep(store, { ...requestBase, resolution: { outcome: "completed", result } }, {
      now: () => new Date("2026-12-11T10:02:00.000Z"), createId: () => "reconciled-event",
    });
    expect((await store.getRun("run-a"))?.steps[0]).toMatchObject({ status: "succeeded", result });
    expect(await store.getCapabilityReceipt("run-a:send", 1)).toMatchObject({ status: "completed", result });
    expect((await store.listEvents("run-a")).at(-1)).toMatchObject({
      sequence: 4, type: "step.reconciled", stepId: "send",
      payload: { outcome: "completed", operatorId: "operator-1", reason: requestBase.reason },
    });
  });

  it("marks the receipt failed when an operator confirms the action failed", async () => {
    const store = await seededStore();
    await reconcileInterruptedStep(store, { ...requestBase, resolution: { outcome: "failed" } });
    expect((await store.getRun("run-a"))?.steps[0]).toMatchObject({ status: "failed" });
    expect(await store.getCapabilityReceipt("run-a:send", 1)).toMatchObject({ status: "failed" });
  });

  it("closes the old uncertain attempt as reconciled before authorizing a new attempt", async () => {
    const store = await seededStore();
    await reconcileInterruptedStep(store, { ...requestBase, resolution: { outcome: "retry", confirmNoExternalEffect: true } });
    expect((await store.getRun("run-a"))?.steps[0]).toMatchObject({ status: "pending", attempt: 2 });
    expect(await store.getCapabilityReceipt("run-a:send", 1)).toMatchObject({ status: "reconciled" });
    expect((await store.listEvents("run-a")).at(-1)).toMatchObject({
      type: "step.retry_authorized", payload: { outcome: "retry", attempt: 2, confirmNoExternalEffect: true },
    });
    const retry = await store.beginCapability("run-a:send", "run-a", "send", "payload-hash", 2);
    expect(retry.created).toBe(true);
    expect(retry.receipt.status).toBe("started");
  });

  it("rejects a second stale reconciliation after the first transaction commits", async () => {
    const store = await seededStore();
    const first = reconcileInterruptedStep(store, { ...requestBase, resolution: { outcome: "failed" } });
    const second = reconcileInterruptedStep(store, { ...requestBase, resolution: { outcome: "completed", result: { output: {}, summary: "late" } } });
    const outcomes = await Promise.allSettled([first, second]);
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === "rejected")).toHaveLength(1);
    expect((await store.listEvents("run-a"))).toHaveLength(4);
  });

  it("requires a matching uncertain receipt and preserves the run if receipt is absent", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun();
    await store.appendRunEvent(run, { id: "created", runId: run.id, type: "run.created", occurredAt: run.createdAt });
    await expect(reconcileInterruptedStep(store, { ...requestBase, resolution: { outcome: "failed" } }))
      .rejects.toThrow(/receipt/i);
    expect((await store.getRun("run-a"))?.steps[0]?.status).toBe("interrupted");
    expect(await store.listEvents("run-a")).toHaveLength(1);
  });
});
