import { describe, expect, it, vi } from "vitest";
import { ProductionRecoveryProjectionWorker } from "../src/host/production-recovery-projection-worker.js";
import type { ExecutionOutboxClaim, ExecutionOutboxStore } from "../src/core/execution-outbox.js";
import type { RecoveryProjectionStore } from "../src/core/recovery-projection.js";

const claim: ExecutionOutboxClaim = {
  tenantId: "tenant-a",
  event: {
    id: "event-1", runId: "run-1", sequence: 1, type: "run.created",
    occurredAt: "2027-01-01T00:00:00.000Z", recordedAt: "2027-01-01T00:00:00.000Z",
    schemaVersion: 1, actor: { type: "runtime" }, subject: { type: "run", id: "run-1" },
  },
  workerId: "worker-a", leaseExpiresAt: "2027-01-01T00:01:00.000Z", claimGeneration: "1",
};

function setup(
  apply: () => Promise<"applied" | "duplicate">,
  claims: ExecutionOutboxClaim[] = [claim],
  projectionTenant = "tenant-a",
) {
  const outbox = {
    claimOutboxBatch: vi.fn(async () => claims),
    acknowledgeOutbox: vi.fn(async () => true),
    retryOutbox: vi.fn(async () => true),
  } as unknown as ExecutionOutboxStore & {
    claimOutboxBatch: ReturnType<typeof vi.fn>;
    acknowledgeOutbox: ReturnType<typeof vi.fn>;
    retryOutbox: ReturnType<typeof vi.fn>;
  };
  const projections = {
    tenantId: projectionTenant,
    applyOutboxClaim: vi.fn(apply),
  } as unknown as RecoveryProjectionStore & { applyOutboxClaim: ReturnType<typeof vi.fn> };
  const onError = vi.fn();
  const worker = new ProductionRecoveryProjectionWorker({ outbox, projections, workerId: "worker-a", onError });
  return { worker, outbox, projections, onError };
}

describe("ProductionRecoveryProjectionWorker", () => {
  it("commits projection application before acknowledging a claim", async () => {
    const order: string[] = [];
    const { worker, outbox, projections } = setup(async () => { order.push("projection"); return "applied"; });
    outbox.acknowledgeOutbox.mockImplementation(async () => { order.push("ack"); return true; });
    await expect(worker.processBatch()).resolves.toBe(1);
    expect(order).toEqual(["projection", "ack"]);
    expect(projections.applyOutboxClaim).toHaveBeenCalledWith(claim);
  });

  it("acknowledges a safely recognized duplicate after projection commit", async () => {
    const { worker, outbox } = setup(async () => "duplicate");
    await expect(worker.processBatch()).resolves.toBe(1);
    expect(outbox.acknowledgeOutbox).toHaveBeenCalledOnce();
    expect(outbox.retryOutbox).not.toHaveBeenCalled();
  });

  it("does not acknowledge a failed projection and schedules a safe retry", async () => {
    const { worker, outbox, onError } = setup(async () => { throw new Error("private provider detail"); });
    await expect(worker.processBatch()).resolves.toBe(0);
    expect(outbox.acknowledgeOutbox).not.toHaveBeenCalled();
    expect(outbox.retryOutbox).toHaveBeenCalledWith(claim, 5_000, "recovery_projection_apply_failed");
    expect(onError).toHaveBeenCalledOnce();
  });

  it("does not schedule a projection retry when acknowledgement fails after a successful commit", async () => {
    const { worker, outbox, projections, onError } = setup(async () => "applied");
    const acknowledgementError = new Error("acknowledgement database unavailable");
    outbox.acknowledgeOutbox.mockRejectedValueOnce(acknowledgementError);
    await expect(worker.processBatch()).resolves.toBe(0);
    expect(projections.applyOutboxClaim).toHaveBeenCalledOnce();
    expect(outbox.acknowledgeOutbox).toHaveBeenCalledOnce();
    expect(outbox.retryOutbox).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(acknowledgementError, "worker-a");
  });

  it("reports a fenced acknowledgement without scheduling a projection retry", async () => {
    const { worker, outbox, onError } = setup(async () => "applied");
    outbox.acknowledgeOutbox.mockResolvedValueOnce(false);
    await expect(worker.processBatch()).resolves.toBe(0);
    expect(outbox.retryOutbox).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/acknowledgement was rejected or fenced/i) }),
      "worker-a",
    );
  });

  it("rejects a claim from another tenant without applying or acknowledging it", async () => {
    const foreignClaim = { ...claim, tenantId: "tenant-b" };
    const { worker, outbox, projections, onError } = setup(async () => "applied", [foreignClaim]);
    await expect(worker.processBatch()).resolves.toBe(0);
    expect(projections.applyOutboxClaim).not.toHaveBeenCalled();
    expect(outbox.acknowledgeOutbox).not.toHaveBeenCalled();
    expect(outbox.retryOutbox).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("allows only one competing worker to receive a currently leased event", async () => {
    let leased = false;
    const applied: string[] = [];
    const acknowledged: string[] = [];
    const sharedOutbox = {
      async claimOutboxBatch(workerId: string) {
        if (leased) return [];
        leased = true;
        return [{ ...claim, workerId }];
      },
      async acknowledgeOutbox(delivery: ExecutionOutboxClaim) {
        acknowledged.push(delivery.workerId);
        return true;
      },
      async retryOutbox() { return true; },
    } as unknown as ExecutionOutboxStore;
    const projections = {
      tenantId: "tenant-a",
      async applyOutboxClaim(delivery: ExecutionOutboxClaim) {
        applied.push(delivery.workerId);
        return "applied" as const;
      },
    } as unknown as RecoveryProjectionStore;
    const first = new ProductionRecoveryProjectionWorker({
      outbox: sharedOutbox, projections, workerId: "worker-a", onError: vi.fn(),
    });
    const second = new ProductionRecoveryProjectionWorker({
      outbox: sharedOutbox, projections, workerId: "worker-b", onError: vi.fn(),
    });

    await Promise.all([first.processBatch(), second.processBatch()]);
    expect(applied).toHaveLength(1);
    expect(acknowledged).toEqual([applied[0]]);
  });

  it("enforces bounded worker configuration", () => {
    expect(() => new ProductionRecoveryProjectionWorker({
      outbox: {} as ExecutionOutboxStore,
      projections: { tenantId: "tenant-a" } as RecoveryProjectionStore,
      workerId: "worker-a", batchSize: 501, onError: vi.fn(),
    })).toThrow(/Invalid recovery projection worker limits/);
  });
});
