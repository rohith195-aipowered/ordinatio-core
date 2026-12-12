import type { ExecutionStore, WorkerLease } from "./execution-store.js";
import type { CapabilityRegistry, CapabilityRegistration } from "./capability-registry.js";
import type { CapabilityAdmissionStore, CapabilityAvailability } from "./capability-admission.js";
import type { CapabilityConcurrencyStore } from "./capability-concurrency.js";
import type { PolicyEngine } from "./policy.js";
import { recoverInterruptedRuns, recoverInterruptedSagas, type SagaRecoveryOutcome } from "./recovery.js";
import type { ApprovalGate, RunRecord } from "./types.js";

export interface ClaimedRun { run: RunRecord; lease: WorkerLease; }
export interface WorkerRuntimeOptions { store: ExecutionStore; workerId: string; leaseDurationMs?: number; capabilityAdmissionStore?: CapabilityAdmissionStore; capabilityConcurrencyStore?: CapabilityConcurrencyStore; capabilityAvailability?: (tenantId: string, capability: CapabilityRegistration) => Promise<CapabilityAvailability>; }

/** Coordinates workers using expiring, token-fenced leases. */
export class WorkerRuntime {
  private readonly leaseDurationMs: number;

  constructor(private readonly options: WorkerRuntimeOptions) {
    if (!options.workerId.trim()) throw new Error("workerId is required.");
    this.leaseDurationMs = options.leaseDurationMs ?? 30_000;
    if (!Number.isSafeInteger(this.leaseDurationMs) || this.leaseDurationMs <= 0) throw new Error("leaseDurationMs must be a positive integer.");
  }

  /**
   * Recover interrupted forward executions once during process startup, before
   * this worker begins claiming resumable runs. Each run is protected by a lease.
   */
  async recoverRunsOnStartup(options: {
    now?: () => Date;
    createId?: () => string;
  } = {}): Promise<RunRecord[]> {
    await this.options.capabilityConcurrencyStore?.recoverExpiredSlots();
    return recoverInterruptedRuns(this.options.store, {
      ...options,
      workerId: this.options.workerId,
      leaseMs: this.leaseDurationMs,
    });
  }

  /**
   * Explicit startup hook for durable saga recovery. Call once before this worker
   * begins claiming new work. Recovery itself acquires per-run leases and renews
   * them while provider compensation is in progress.
   */
  async recoverSagasOnStartup(dependencies: {
    registry: CapabilityRegistry;
    policyEngine: PolicyEngine;
    approvalGate: ApprovalGate;
    now?: () => Date;
    createId?: () => string;
    capabilityAdmissionStore?: CapabilityAdmissionStore;
    capabilityConcurrencyStore?: CapabilityConcurrencyStore;
    capabilityAvailability?: (tenantId: string, capability: CapabilityRegistration) => Promise<CapabilityAvailability>;
  }): Promise<SagaRecoveryOutcome[]> {
    await this.options.capabilityConcurrencyStore?.recoverExpiredSlots();
    return recoverInterruptedSagas(this.options.store, {
      ...dependencies,
      workerId: this.options.workerId,
      leaseMs: this.leaseDurationMs,
      ...(this.options.capabilityAdmissionStore ? { capabilityAdmissionStore: this.options.capabilityAdmissionStore } : {}),
      ...(this.options.capabilityConcurrencyStore ? { capabilityConcurrencyStore: this.options.capabilityConcurrencyStore } : {}),
      ...(this.options.capabilityAvailability ? { capabilityAvailability: this.options.capabilityAvailability } : {}),
    });
  }

  async claimNext(): Promise<ClaimedRun | null> {
    await this.options.capabilityConcurrencyStore?.recoverExpiredSlots();
    // Repeat the lease-fenced recovery scan on each polling cycle. If another
    // worker dies after this process starts, its lease will eventually expire
    // and this worker can recover the abandoned run without requiring a restart.
    await recoverInterruptedRuns(this.options.store, {
      workerId: this.options.workerId,
      leaseMs: this.leaseDurationMs,
    });
    const candidates = await this.options.store.listRecoverableRuns();
    for (const candidate of candidates) {
      if (candidate.status !== "interrupted" || candidate.steps.some((step) => ["interrupted", "running", "failed", "skipped"].includes(step.status)) || !candidate.steps.some((step) => step.status === "pending")) continue;
      const lease = await this.options.store.acquireLease(candidate.id, this.options.workerId, this.leaseDurationMs);
      if (!lease) continue;
      const run = await this.options.store.getRun(candidate.id);
      if (!run || run.status !== "interrupted" || run.steps.some((step) => ["interrupted", "running", "failed", "skipped"].includes(step.status)) || !run.steps.some((step) => step.status === "pending")) {
        await this.options.store.releaseLease(lease);
        continue;
      }
      return { run, lease };
    }
    return null;
  }

  async executeClaim(claim: ClaimedRun, orchestrator: { resume(runId: string, lease: WorkerLease, signal?: AbortSignal): Promise<RunRecord> }): Promise<RunRecord> {
    if (claim.lease.workerId !== this.options.workerId || claim.run.id !== claim.lease.runId) throw new Error("Claim does not belong to this worker or run.");
    if (!(await this.options.store.isLeaseActive(claim.lease))) throw new Error("Cannot execute a claim with an expired or superseded lease.");
    let currentLease = claim.lease;
    const controller = new AbortController();
    let heartbeatInFlight: Promise<void> | undefined;
    const heartbeatMs = Math.max(50, Math.floor(this.leaseDurationMs / 3));
    const timer = setInterval(() => {
      if (heartbeatInFlight || controller.signal.aborted) return;
      heartbeatInFlight = (async () => {
        try {
          const renewed = await this.options.store.renewLease(currentLease, this.leaseDurationMs);
          if (!renewed) controller.abort(new Error("Worker lease was lost; active execution must stop."));
          else currentLease = renewed;
        } catch (error) {
          controller.abort(error instanceof Error ? error : new Error(String(error)));
        }
      })().finally(() => { heartbeatInFlight = undefined; });
    }, heartbeatMs);
    try {
      if (controller.signal.aborted) throw controller.signal.reason;
      return await orchestrator.resume(claim.run.id, claim.lease, controller.signal);
    } finally {
      clearInterval(timer);
      await heartbeatInFlight;
      await this.options.store.releaseLease(currentLease);
    }
  }

  heartbeat(lease: WorkerLease): Promise<WorkerLease | null> {
    if (lease.workerId !== this.options.workerId) throw new Error("A worker can only heartbeat its own lease.");
    return this.options.store.renewLease(lease, this.leaseDurationMs);
  }

  release(lease: WorkerLease): Promise<boolean> {
    if (lease.workerId !== this.options.workerId) throw new Error("A worker can only release its own lease.");
    return this.options.store.releaseLease(lease);
  }
}
