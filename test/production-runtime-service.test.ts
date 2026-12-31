import { afterEach, describe, expect, it, vi } from "vitest";
import { ProductionRuntimeService } from "../src/host/production-runtime-service.js";
import type { ProductionHost } from "../src/host/production-host.js";
import type { ProductionIntakeWorkflow } from "../src/host/production-intake-workflow.js";

function runtimeFixture(overrides: {
  tenantId?: string;
  principalId?: string;
  runOnce?: ReturnType<typeof vi.fn>;
  onError?: ReturnType<typeof vi.fn>;
} = {}) {
  const tenantId = overrides.tenantId ?? "tenant-a";
  const hostPrincipalId = "founder-a";
  const principalId = overrides.principalId ?? hostPrincipalId;
  const runOnce = overrides.runOnce ?? vi.fn().mockResolvedValue({
    discovered: 0, processed: 0, submitted: 0, retryScheduled: 0, unknown: 0, conflicts: 0, idle: 0,
  });
  const onError = overrides.onError ?? vi.fn();
  const close = vi.fn().mockResolvedValue(undefined);
  const executeNext = vi.fn().mockResolvedValue(null);
  const claimOutboxBatch = vi.fn().mockResolvedValue([]);
  const evaluateEscalations = vi.fn().mockResolvedValue(0);
  const production = {
    host: { context: { tenantId, principalId: hostPrincipalId }, executeNext },
    stores: {
      intake: { tenantId },
      intakeReconciliation: { tenantId },
      outbox: { tenantId, claimOutboxBatch },
      recoveryProjections: { tenantId, evaluateEscalations },
    },
    config: { workerId: "runtime-worker" },
    close,
  } as unknown as ProductionHost;
  const workflow = { scheduler: { runOnce } } as unknown as ProductionIntakeWorkflow;
  const principal = { tenantId, principalId };
  return {
    service: new ProductionRuntimeService({
      production, workflow, principal,
      reconciliationIntervalMs: 250,
      pollIntervalMs: 1000,
      onError,
    }),
    runOnce, onError, close, executeNext, claimOutboxBatch, evaluateEscalations,
  };
}

afterEach(() => vi.useRealTimers());

describe("ProductionRuntimeService", () => {
  it("rejects a principal that does not match the verified production host identity", () => {
    expect(() => runtimeFixture({ principalId: "other-founder" })).toThrow(/verified production host identity/i);
  });

  it("starts recovery projection and escalation supervision and shuts every loop down cleanly", async () => {
    vi.useFakeTimers();
    const fixture = runtimeFixture();
    fixture.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.runOnce).toHaveBeenCalledTimes(1);
    expect(fixture.claimOutboxBatch).toHaveBeenCalledTimes(1);
    expect(fixture.evaluateEscalations).toHaveBeenCalledTimes(1);
    await fixture.service.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.runOnce).toHaveBeenCalledTimes(1);
    expect(fixture.claimOutboxBatch).toHaveBeenCalledTimes(1);
    expect(fixture.evaluateEscalations).toHaveBeenCalledTimes(1);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it("reports reconciliation failures and continues scheduling later ticks", async () => {
    vi.useFakeTimers();
    const runOnce = vi.fn()
      .mockRejectedValueOnce(new Error("temporary database failure"))
      .mockResolvedValue({
        discovered: 0, processed: 0, submitted: 0, retryScheduled: 0, unknown: 0, conflicts: 0, idle: 0,
      });
    const fixture = runtimeFixture({ runOnce });
    fixture.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.onError).toHaveBeenCalledWith(expect.any(Error), "intake_reconciliation");
    await vi.advanceTimersByTimeAsync(250);
    expect(runOnce).toHaveBeenCalledTimes(2);
    await fixture.service.stop();
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it("rejects recovery stores that are not bound to the verified tenant", () => {
    const tenantMismatch = runtimeFixture();
    const mismatchedProduction = {
      ...((tenantMismatch as unknown as { service: ProductionRuntimeService }).service as unknown as { options?: unknown }),
    };
    expect(() => new ProductionRuntimeService({
      production: {
        host: { context: { tenantId: "tenant-a", principalId: "founder-a" } },
        stores: {
          intake: { tenantId: "tenant-a" },
          intakeReconciliation: { tenantId: "tenant-a" },
          outbox: { tenantId: "tenant-b" },
          recoveryProjections: { tenantId: "tenant-a" },
        },
        config: { workerId: "runtime-worker" },
        close: vi.fn(),
      } as unknown as ProductionHost,
      workflow: { scheduler: { runOnce: vi.fn() } } as unknown as ProductionIntakeWorkflow,
      principal: { tenantId: "tenant-a", principalId: "founder-a" },
      onError: vi.fn(),
    })).toThrow(/stores must match the verified tenant/i);
    expect(mismatchedProduction).toBeDefined();
  });

  it("reports escalation failures and continues evaluating on later ticks", async () => {
    vi.useFakeTimers();
    const fixture = runtimeFixture();
    fixture.evaluateEscalations
      .mockRejectedValueOnce(new Error("temporary escalation database failure"))
      .mockResolvedValue(0);
    fixture.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.onError).toHaveBeenCalledWith(expect.any(Error), "recovery_escalation");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fixture.evaluateEscalations).toHaveBeenCalledTimes(2);
    await fixture.service.stop();
  });

  it("does not restart after shutdown closes the production host", async () => {
    const fixture = runtimeFixture();
    fixture.service.start();
    await fixture.service.stop();
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(() => fixture.service.start()).toThrow(/cannot be restarted/i);
    expect(fixture.close).toHaveBeenCalledTimes(1);
  });

  it("keeps reconciliation single-flight while the execution worker continues polling", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runOnce = vi.fn(async () => {
      await gate;
      return { discovered: 0, processed: 0, submitted: 0, retryScheduled: 0, unknown: 0, conflicts: 0, idle: 0 };
    });
    const fixture = runtimeFixture({ runOnce });
    fixture.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(runOnce).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runOnce).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    await fixture.service.stop();
    expect(fixture.close).toHaveBeenCalledTimes(1);
    expect(fixture.executeNext).toHaveBeenCalled();
  });
});
