import { describe, expect, it } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { TenantExecutionStore } from "../src/core/tenant-execution-store.js";
import type { RunRecord } from "../src/core/types.js";

function makeRun(id: string, tenantId: string): RunRecord {
  return {
    schemaVersion: 1,
    id,
    objective: { tenantId, id: `objective-${id}`, description: "Tenant isolation", successCriteria: ["Isolated"], requestedBy: "test" },
    plan: { objectiveId: `objective-${id}`, rationale: "tenant test", steps: [] },
    status: "interrupted", steps: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
}

describe("TenantExecutionStore", () => {
  it("isolates run reads, event history, recovery lists, and writes", async () => {
    const backing = new MemoryExecutionStore();
    const tenantA = new TenantExecutionStore("tenant-a", backing);
    const tenantB = new TenantExecutionStore("tenant-b", backing);
    const runA = makeRun("run-a", "tenant-a");
    const runB = makeRun("run-b", "tenant-b");
    await tenantA.saveRun(runA, { id: "event-a", runId: runA.id, sequence: 1, type: "run.interrupted", occurredAt: runA.createdAt });
    await tenantB.saveRun(runB, { id: "event-b", runId: runB.id, sequence: 1, type: "run.interrupted", occurredAt: runB.createdAt });

    expect((await tenantA.listRecoverableRuns()).map((run) => run.id)).toEqual(["run-a"]);
    await expect(tenantA.getRun("run-b")).rejects.toThrow(/tenant boundary/i);
    await expect(tenantA.listEvents("run-b")).rejects.toThrow(/tenant boundary/i);
    await expect(tenantA.saveRun(runB, { id: "event-b2", runId: runB.id, sequence: 2, type: "run.interrupted", occurredAt: runB.updatedAt }))
      .rejects.toThrow(/tenant boundary/i);
  });

  it("prevents a tenant from claiming another tenant's run lease", async () => {
    const backing = new MemoryExecutionStore();
    const tenantA = new TenantExecutionStore("tenant-a", backing);
    const tenantB = new TenantExecutionStore("tenant-b", backing);
    const runA = makeRun("lease-a", "tenant-a");
    await tenantA.saveRun(runA, { id: "lease-event", runId: runA.id, sequence: 1, type: "run.interrupted", occurredAt: runA.createdAt });
    await expect(tenantB.acquireLease(runA.id, "worker-b", 1000)).rejects.toThrow(/tenant boundary/i);
  });

  it("prevents cross-tenant receipt access and mutation", async () => {
    const backing = new MemoryExecutionStore();
    const tenantA = new TenantExecutionStore("tenant-a", backing);
    const tenantB = new TenantExecutionStore("tenant-b", backing);
    const runA = makeRun("receipt-a", "tenant-a");
    await tenantA.saveRun(runA, { id: "receipt-event", runId: runA.id, sequence: 1, type: "run.interrupted", occurredAt: runA.createdAt });
    await tenantA.beginCapability("receipt-a:step", runA.id, "step", "payload-hash", 1);
    await expect(tenantB.getCapabilityReceipt("receipt-a:step", 1)).rejects.toThrow(/tenant boundary/i);
    await expect(tenantB.completeCapability("receipt-a:step", 1, { output: {}, summary: "forbidden" }))
      .rejects.toThrow(/tenant boundary/i);
  });
});
