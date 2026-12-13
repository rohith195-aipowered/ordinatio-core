import { describe, expect, it } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { recoverInterruptedRuns } from "../src/core/recovery.js";
import { reconcileInterruptedStep } from "../src/core/control-plane.js";
import { hashCapabilityPayload } from "../src/core/idempotency.js";
import type { ExecutionEvent, RunRecord } from "../src/core/types.js";

const run: RunRecord = {
    schemaVersion: 1,
  id: "run-crash-1",
  objective: { id: "obj-1", description: "Perform an external action", successCriteria: ["Done"], tenantId: "tenant-a", requestedBy: "test" },
  plan: { objectiveId: "obj-1", rationale: "test", steps: [{
    id: "send", description: "Send message", capability: "message.send", input: {},
    dependsOn: [], risk: "high", requiresApproval: true,
  }] },
  status: "running",
  steps: [{ step: {
    id: "send", description: "Send message", capability: "message.send", input: {},
    dependsOn: [], risk: "high", requiresApproval: true,
  }, status: "running" }],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:01.000Z",
};

describe("ExecutionStore and recovery", () => {
  it("persists snapshots with ordered append-only events", async () => {
    const store = new MemoryExecutionStore();
    const event: ExecutionEvent = {
      id: "event-1", runId: run.id, sequence: 1, type: "run.started",
      occurredAt: "2026-01-01T00:00:01.000Z",
    };
    await store.saveRun(run, event);
    expect((await store.getRun(run.id))?.status).toBe("running");
    expect((await store.listEvents(run.id)).map((item) => item.type)).toEqual(["run.started"]);
  });

  it("marks in-flight capabilities interrupted and does not retry them", async () => {
    const store = new MemoryExecutionStore();
    await store.saveRun(run, {
      id: "event-1", runId: run.id, sequence: 1, type: "step.started",
      occurredAt: run.updatedAt, stepId: "send",
    });
    const recovered = await recoverInterruptedRuns(store, { workerId: "recovery-worker",
      now: () => new Date("2026-01-01T00:00:05.000Z"),
      createId: (() => { let n=0; return () => `recovery-event-${++n}`; })(),
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe("interrupted");
    expect(recovered[0]?.steps[0]?.status).toBe("interrupted");
    expect(recovered[0]?.steps[0]?.error).toMatch(/reconcile/i);
    const history = await store.listEvents(run.id);
    expect(history.some(event => event.type === "run.recovered")).toBe(true);
    expect(history.at(-1)?.type).toBe("recovery.blocked");
  });

  it("recovers a completed capability receipt after a crash before step success is journaled", async () => {
    const store = new MemoryExecutionStore();
    const inFlightRun = structuredClone(run);
    await store.saveRun(inFlightRun, {
      id: "event-started", runId: inFlightRun.id, sequence: 1, type: "step.started",
      occurredAt: inFlightRun.updatedAt, stepId: "send",
    });
    const key = `${inFlightRun.id}:send`;
    const result = { output: { providerId: "provider-123" }, summary: "Message accepted" };
    await store.beginCapability(key, inFlightRun.id, "send", hashCapabilityPayload(inFlightRun.plan.steps[0]!.input), 1);
    await store.completeCapability(key, 1, result);
    const recovered = await recoverInterruptedRuns(store, { workerId: "recovery-worker",
      now: () => new Date("2026-01-01T00:00:05.000Z"),
      createId: (() => { let n=0; return () => `event-recovered-${++n}`; })(),
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe("interrupted");
    expect(recovered[0]?.steps[0]).toMatchObject({ status: "succeeded", attempt: 1, result });
    expect(recovered[0]?.steps[0]?.error).toBeUndefined();
    expect(await store.getCapabilityReceipt(key, 1)).toMatchObject({ status: "completed", result });
    expect((await store.getRun(run.id))?.steps[0]).toMatchObject({ status: "succeeded", result });
    const history = await store.listEvents(run.id);
    expect(history.find(event => event.type === "run.recovered")).toMatchObject({
      type: "run.recovered",
      payload: { recoveredCompletedStepIds: ["send"], interruptedStepIds: [], automaticRetry: false },
    });
    expect(history.at(-1)?.type).toBe("recovery.completed");
  });

  it("does not trust a completed receipt with a mismatched payload hash", async () => {
    const store = new MemoryExecutionStore();
    const inFlightRun = structuredClone(run);
    await store.saveRun(inFlightRun, {
      id: "event-started-mismatch", runId: inFlightRun.id, sequence: 1, type: "step.started",
      occurredAt: inFlightRun.updatedAt, stepId: "send",
    });
    const key = `${inFlightRun.id}:send`;
    await store.beginCapability(key, inFlightRun.id, "send", "wrong-payload-hash", 1);
    await store.completeCapability(key, 1, { output: { providerId: "unknown" }, summary: "Unknown" });
    const recovered = await recoverInterruptedRuns(store, { workerId: "recovery-worker",
      now: () => new Date("2026-01-01T00:00:05.000Z"),
      createId: (() => { let n=0; return () => `event-recovered-mismatch-${++n}`; })(),
    });
    expect(recovered[0]?.steps[0]?.status).toBe("interrupted");
    expect(recovered[0]?.steps[0]?.error).toMatch(/integrity checks/i);
    const history = await store.listEvents(run.id);
    expect(history.find(event => event.type === "run.recovered")).toMatchObject({
      type: "run.recovered",
      payload: { recoveredCompletedStepIds: [], interruptedStepIds: ["send"], automaticRetry: false },
    });
    expect(history.at(-1)?.type).toBe("recovery.blocked");
  });

  it("atomically allocates unique event sequences for concurrent appends", async () => {
    const store = new MemoryExecutionStore();
    await store.appendRunEvent(run, { id: "append-1", runId: run.id, type: "run.started", occurredAt: run.updatedAt });
    const results = await Promise.all([
      store.appendRunEvent(run, { id: "append-2a", runId: run.id, type: "step.started", occurredAt: run.updatedAt }),
      store.appendRunEvent(run, { id: "append-2b", runId: run.id, type: "step.started", occurredAt: run.updatedAt }),
    ]);
    expect(results.map((event) => event.sequence).sort()).toEqual([2, 3]);
    expect((await store.listEvents(run.id)).map((event) => event.sequence)).toEqual([1, 2, 3]);
  });

  it("publishes memory outbox entries in run order and rejects stale delivery acknowledgements", async () => {
    const store=new MemoryExecutionStore("tenant-a");
    await store.saveRun(run,{id:"outbox-event-1",runId:run.id,sequence:1,type:"run.started",occurredAt:run.updatedAt});
    await store.appendRunEvent(run,{id:"outbox-event-2",runId:run.id,type:"step.started",occurredAt:run.updatedAt,stepId:"send"});
    const first=await store.claimOutboxBatch("worker-a",10,30_000);
    expect(first).toHaveLength(1);
    expect(first[0]?.event.sequence).toBe(1);
    expect(await store.claimOutboxBatch("worker-b",10,30_000)).toHaveLength(0);
    expect(await store.acknowledgeOutbox(first[0]!)).toBe(true);
    const second=await store.claimOutboxBatch("worker-b",10,30_000);
    expect(second).toHaveLength(1);
    expect(second[0]?.event.sequence).toBe(2);
    expect(await store.retryOutbox(second[0]!,0,"temporary failure")).toBe(true);
    const reclaimed=await store.claimOutboxBatch("worker-c",10,30_000);
    expect(reclaimed).toHaveLength(1);
    expect(BigInt(reclaimed[0]!.claimGeneration)).toBeGreaterThan(BigInt(second[0]!.claimGeneration));
    expect(await store.acknowledgeOutbox(second[0]!)).toBe(false);
    expect(await store.acknowledgeOutbox(reclaimed[0]!)).toBe(true);
  });

  it("paginates audit events with a stable per-run sequence cursor", async () => {
    const store = new MemoryExecutionStore();
    await store.saveRun(run, { id: "page-event-1", runId: run.id, sequence: 1, type: "run.started", occurredAt: run.updatedAt });
    await store.appendRunEvent(run, { id: "page-event-2", runId: run.id, type: "step.started", occurredAt: run.updatedAt, stepId: "send" });
    await store.appendRunEvent(run, { id: "page-event-3", runId: run.id, type: "step.succeeded", occurredAt: run.updatedAt, stepId: "send" });
    const first = await store.listEventsPage(run.id, 0, 2);
    expect(first.events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(first).toMatchObject({ hasMore: true, nextAfterSequence: 2 });
    const second = await store.listEventsPage(run.id, first.nextAfterSequence!, 2);
    expect(second.events.map((event) => event.sequence)).toEqual([3]);
    expect(second).toMatchObject({ hasMore: false, nextAfterSequence: null });
    await expect(store.listEventsPage(run.id, 0, 101)).rejects.toThrow(/limit/i);
  });

  it("rejects event sequence gaps", async () => {
    const store = new MemoryExecutionStore();
    await expect(store.saveRun(run, {
      id: "event-2", runId: run.id, sequence: 2, type: "run.started",
      occurredAt: run.updatedAt,
    })).rejects.toThrow(/sequence/i);
  });
});
