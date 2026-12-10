import type { ExecutionStore, WorkerLease } from "./execution-store.js";
import type { RunRecord } from "./types.js";

export interface ClaimedRun { run: RunRecord; lease: WorkerLease; }
export interface WorkerRuntimeOptions { store: ExecutionStore; workerId: string; leaseDurationMs?: number; }

/** Coordinates workers using expiring, token-fenced leases. */
export class WorkerRuntime {
  private readonly leaseDurationMs: number;

  constructor(private readonly options: WorkerRuntimeOptions) {
    if (!options.workerId.trim()) throw new Error("workerId is required.");
    this.leaseDurationMs = options.leaseDurationMs ?? 30_000;
    if (!Number.isSafeInteger(this.leaseDurationMs) || this.leaseDurationMs <= 0) throw new Error("leaseDurationMs must be a positive integer.");
  }

  async claimNext(): Promise<ClaimedRun | null> {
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

  async executeClaim(claim: ClaimedRun, orchestrator: { resume(runId: string, lease: WorkerLease): Promise<RunRecord> }): Promise<RunRecord> {
    if (claim.lease.workerId !== this.options.workerId || claim.run.id !== claim.lease.runId) throw new Error("Claim does not belong to this worker or run.");
    if (!(await this.options.store.isLeaseActive(claim.lease))) throw new Error("Cannot execute a claim with an expired or superseded lease.");
    let currentLease = claim.lease;
    let leaseLost = false;
    const heartbeatMs = Math.max(250, Math.floor(this.leaseDurationMs / 3));
    const timer = setInterval(async () => {
      try {
        const renewed = await this.options.store.renewLease(currentLease, this.leaseDurationMs);
        if (!renewed) leaseLost = true;
        else currentLease = renewed;
      } catch {
        leaseLost = true;
      }
    }, heartbeatMs);
    try {
      if (leaseLost) throw new Error("Worker lease was lost before execution.");
      return await orchestrator.resume(claim.run.id, claim.lease);
    } finally {
      clearInterval(timer);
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
