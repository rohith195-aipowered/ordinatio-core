import { describe, expect, it, vi } from "vitest";
import { ProductionExecutionMonitor } from "../src/host/production-execution-monitor.js";
import type { RunRecord } from "../src/core/types.js";

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    schemaVersion: 1,
    id: "run-a",
    objective: { id: "objective-a", tenantId: "tenant-a", description: "Launch", successCriteria: [], requestedBy: "founder-a" },
    plan: { objectiveId: "objective-a", rationale: "test", steps: [] },
    status: "running",
    steps: [
      { step: { id: "step-1", description: "Build", capability: "task.run", input: { secret: "hidden" }, dependsOn: [], risk: "low", requiresApproval: false }, status: "succeeded" },
      { step: { id: "step-2", description: "Deploy", capability: "task.run", input: {}, dependsOn: ["step-1"], risk: "low", requiresApproval: false }, status: "running", attempt: 2 },
      { step: { id: "step-3", description: "Verify", capability: "task.run", input: {}, dependsOn: ["step-2"], risk: "low", requiresApproval: false }, status: "pending" },
    ],
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:01:00.000Z",
    ...overrides,
  };
}

function setup(run: RunRecord | null = makeRun()) {
  const execution = {
    tenantId: "tenant-a",
    getRun: vi.fn(async () => run),
    getJournalCheckpoint: vi.fn(async () => ({ sequence: 7, eventId: "event-7" })),
    listEventsPage: vi.fn(async () => ({
      events: [{
        id: "event-7", runId: "run-a", sequence: 7, type: "step.started" as const,
        occurredAt: "2026-12-29T00:01:00.000Z", actor: { type: "worker" as const, id: "worker-a" },
        subject: { type: "step" as const, id: "step-2" }, stepId: "step-2",
        payload: { secret: "must-not-leak" },
      }],
      hasMore: false,
      nextAfterSequence: null,
    })),
  };
  return { execution, monitor: new ProductionExecutionMonitor(execution as never, "tenant-a") };
}

describe("ProductionExecutionMonitor", () => {
  it("reports durable step progress and journal checkpoint without exposing inputs or results", async () => {
    const { execution, monitor } = setup();
    const progress = await monitor.getRunProgress("run-a");
    expect(progress).toMatchObject({
      tenantId: "tenant-a", runId: "run-a", objectiveId: "objective-a",
      status: "running", progressPercent: 33,
      steps: { total: 3, succeeded: 1, running: 1, pending: 1 },
      stepProgress: [{ stepId: "step-1", status: "succeeded", attempt: 1 }, { stepId: "step-2", status: "running", attempt: 2 }, { stepId: "step-3", status: "pending", attempt: 1 }],
      recovery: { state: "not_required", automaticRetry: false },
      journal: { lastEventSequence: 7, lastEventId: "event-7" },
    });
    expect(execution.getRun).toHaveBeenCalledWith("run-a");
  });

  it("surfaces interrupted and failed runs as attention-required without authorizing retry", async () => {
    const interrupted = makeRun({ status: "interrupted", steps: [
      { step: { id: "step-1", description: "External call", capability: "task.run", input: {}, dependsOn: [], risk: "high", requiresApproval: true }, status: "interrupted", attempt: 1 },
    ] });
    const { monitor } = setup(interrupted);
    const progress = await monitor.getRunProgress("run-a");
    expect(progress?.recovery).toEqual({
      state: "attention_required", reasons: ["run_interrupted", "step_interrupted"], automaticRetry: false,
    });
  });

  it("returns null for unknown runs and rejects a tenant mismatch", async () => {
    const missing = setup(null);
    expect(await missing.monitor.getRunProgress("missing")).toBeNull();
    expect(() => new ProductionExecutionMonitor({ ...missing.execution, tenantId: "tenant-b" } as never, "tenant-a"))
      .toThrow(/share one trusted tenant/i);
    const mismatch = setup(makeRun({ objective: { ...makeRun().objective, tenantId: "tenant-b" } }));
    await expect(mismatch.monitor.getRunProgress("run-a")).rejects.toThrow(/tenant does not match/i);
  });

  it("paginates a safe event view and omits raw event payloads", async () => {
    const { execution, monitor } = setup();
    const page = await monitor.getRunEvents("run-a", 4, 10);
    expect(page).toMatchObject({ runId: "run-a", journalSequence: 7, hasMore: false });
    expect(page?.events[0]).toMatchObject({ id: "event-7", sequence: 7, type: "step.started", stepId: "step-2" });
    expect(page?.events[0]).not.toHaveProperty("payload");
    expect(execution.listEventsPage).toHaveBeenCalledWith("run-a", 4, 10);
  });

  it("validates event cursors and page limits", async () => {
    const { monitor } = setup();
    await expect(monitor.getRunEvents("run-a", -1, 10)).rejects.toThrow(/cursor/i);
    await expect(monitor.getRunEvents("run-a", 0, 101)).rejects.toThrow(/page limit/i);
    await expect(monitor.getRunEvents("run-a", 8, 10)).rejects.toThrow(/ahead of the durable journal checkpoint/i);
  });

  it("reports completed empty plans as 100 percent", async () => {
    const { monitor } = setup(makeRun({ status: "succeeded", steps: [] }));
    expect((await monitor.getRunProgress("run-a"))?.progressPercent).toBe(100);
  });
});
