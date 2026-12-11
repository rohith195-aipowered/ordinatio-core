import { describe, expect, it } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { WorkerRuntime } from "../src/core/worker-runtime.js";
import type { RunRecord } from "../src/core/types.js";

function makeRun(id: string): RunRecord {
  const step = { id: "step-1", description: "Pending work", capability: "task.run", input: {}, dependsOn: [], risk: "low" as const, requiresApproval: false };
  return {
    schemaVersion: 1,
    id, objective: { id: `obj-${id}`, description: "Test worker claim", successCriteria: ["Claim safely"], tenantId: "tenant-a", requestedBy: "test" },
    plan: { objectiveId: `obj-${id}`, rationale: "worker test", steps: [step] },
    status: "interrupted", steps: [{ step, status: "pending" }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
}

describe("WorkerRuntime", () => {
  it("allows only one concurrent worker to claim a run", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun("run-exclusive");
    await store.saveRun(run, { id: "event-1", runId: run.id, sequence: 1, type: "run.interrupted", occurredAt: run.createdAt });
    const first = new WorkerRuntime({ store, workerId: "worker-a" });
    const second = new WorkerRuntime({ store, workerId: "worker-b" });
    const claims = await Promise.all([first.claimNext(), second.claimNext()]);
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it("heartbeats and releases only the current lease token", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun("run-heartbeat");
    await store.saveRun(run, { id: "event-1", runId: run.id, sequence: 1, type: "run.started", occurredAt: run.createdAt });
    const worker = new WorkerRuntime({ store, workerId: "worker-a", leaseDurationMs: 1000 });
    const claim = await worker.claimNext();
    expect(claim).not.toBeNull();
    const renewed = await worker.heartbeat(claim!.lease);
    expect(renewed).not.toBeNull();
    expect(Date.parse(renewed!.expiresAt)).toBeGreaterThan(Date.parse(claim!.lease.expiresAt));
    expect(await worker.release(claim!.lease)).toBe(true);
    expect(await worker.heartbeat(claim!.lease)).toBeNull();
    expect(await worker.release(claim!.lease)).toBe(false);
  });

  it("hands a valid lease to the orchestrator for execution", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun("run-execute");
    await store.saveRun(run, { id: "event-1", runId: run.id, sequence: 1, type: "run.interrupted", occurredAt: run.createdAt });
    const worker = new WorkerRuntime({ store, workerId: "worker-a" });
    const claim = await worker.claimNext();
    expect(claim).not.toBeNull();
    let receivedLease: unknown;
    const fakeOrchestrator = { resume: async (_runId: string, lease: unknown) => { receivedLease = lease; return run; } };
    await worker.executeClaim(claim!, fakeOrchestrator);
    expect(receivedLease).toEqual(claim!.lease);
  });


  it("aborts the active execution signal when lease renewal fails", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun("run-lease-loss");
    await store.saveRun(run, { id: "event-1", runId: run.id, sequence: 1, type: "run.interrupted", occurredAt: run.createdAt });
    store.renewLease = async () => null;
    const worker = new WorkerRuntime({ store, workerId: "worker-a", leaseDurationMs: 150 });
    const claim = await worker.claimNext();
    expect(claim).not.toBeNull();
    let receivedSignal: AbortSignal | undefined;
    const fakeOrchestrator = {
      resume: async (_runId: string, _lease: unknown, signal?: AbortSignal) => {
        receivedSignal = signal;
        await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
        return run;
      },
    };
    await worker.executeClaim(claim!, fakeOrchestrator);
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("rejects journal writes from an expired lease", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun("run-stale-write");
    await store.saveRun(run, { id: "event-1", runId: run.id, sequence: 1, type: "run.interrupted", occurredAt: run.createdAt });
    const lease = await store.acquireLease(run.id, "worker-a", 1);
    expect(lease).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(store.appendRunEvent(run, {
      id: "stale-event", runId: run.id, type: "run.started", occurredAt: new Date().toISOString(),
    }, lease!)).rejects.toThrow(/stale worker write/i);
  });
\n  it("rejects attempts to operate on another worker's lease", async () => {
    const store = new MemoryExecutionStore();
    const run = makeRun("run-owner");
    await store.saveRun(run, { id: "event-1", runId: run.id, sequence: 1, type: "run.started", occurredAt: run.createdAt });
    const owner = new WorkerRuntime({ store, workerId: "worker-a" });
    const other = new WorkerRuntime({ store, workerId: "worker-b" });
    const claim = await owner.claimNext();
    expect(() => other.release(claim!.lease)).toThrow(/own lease/i);
  });
});
