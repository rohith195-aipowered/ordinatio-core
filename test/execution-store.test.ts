import { describe, expect, it } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { recoverInterruptedRuns } from "../src/core/recovery.js";
import { reconcileInterruptedStep } from "../src/core/control-plane.js";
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
    const recovered = await recoverInterruptedRuns(store, {
      now: () => new Date("2026-01-01T00:00:05.000Z"),
      createId: () => "event-2",
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe("interrupted");
    expect(recovered[0]?.steps[0]?.status).toBe("interrupted");
    expect(recovered[0]?.steps[0]?.error).toMatch(/reconcile/i);
    expect((await store.listEvents(run.id)).at(-1)?.type).toBe("run.interrupted");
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

  it("rejects event sequence gaps", async () => {
    const store = new MemoryExecutionStore();
    await expect(store.saveRun(run, {
      id: "event-2", runId: run.id, sequence: 2, type: "run.started",
      occurredAt: run.updatedAt,
    })).rejects.toThrow(/sequence/i);
  });
});
