import type { BeginCapabilityResult, CapabilityReceipt, CapabilityReceiptReconciliation, ExecutionStore, WorkerLease } from "./execution-store.js";
import type { CapabilityResult, ExecutionEvent, RunRecord } from "./types.js";

/**
 * Tenant boundary for application code. Pass this scoped store to orchestrators,
 * workers, recovery, and control-plane operations; never expose the backing store.
 */
export class TenantExecutionStore implements ExecutionStore {
  constructor(
    readonly tenantId: string,
    private readonly backing: ExecutionStore,
  ) {
    if (!tenantId.trim()) throw new Error("tenantId is required.");
  }

  private assertRun(run: RunRecord): void {
    if (run.objective.tenantId !== this.tenantId) throw new Error("Tenant boundary violation: run belongs to another tenant.");
  }

  async appendRunEvent(run: RunRecord, event: Omit<ExecutionEvent, "sequence">, lease?: WorkerLease): Promise<ExecutionEvent> {
    this.assertRun(run);
    const existing = await this.backing.getRun(run.id);
    if (existing && existing.objective.tenantId !== this.tenantId) throw new Error("Tenant boundary violation: run ID is owned by another tenant.");
    return this.backing.appendRunEvent(run, event, lease);
  }
  async reconcileInterruptedStep(run: RunRecord, event: Omit<ExecutionEvent, "sequence">, receipt: CapabilityReceiptReconciliation): Promise<void> {
    this.assertRun(run);
    if (receipt.runId !== run.id || event.runId !== run.id || event.stepId !== receipt.stepId) {
      throw new Error("Tenant boundary violation: reconciliation identities do not match.");
    }
    await this.requireOwnedRun(run.id);
    await this.requireOwnedReceipt(receipt.key, receipt.attempt);
    return this.backing.reconcileInterruptedStep(run, event, receipt);
  }
  async reconcileCompensationReceipt(event: Omit<ExecutionEvent, "sequence">, receipt: CapabilityReceiptReconciliation): Promise<void> {
    if (event.runId !== receipt.runId || !event.stepId ||
        receipt.stepId !== `${event.stepId}::compensation` ||
        receipt.key !== `${event.runId}:${event.stepId}:compensation`) {
      throw new Error("Tenant boundary violation: compensation reconciliation identities do not match.");
    }
    await this.requireOwnedRun(event.runId);
    await this.requireOwnedReceipt(receipt.key, receipt.attempt);
    return this.backing.reconcileCompensationReceipt(event, receipt);
  }
  async saveRun(run: RunRecord, event: ExecutionEvent): Promise<void> {
    this.assertRun(run);
    const existing = await this.backing.getRun(run.id);
    if (existing && existing.objective.tenantId !== this.tenantId) throw new Error("Tenant boundary violation: run ID is owned by another tenant.");
    return this.backing.saveRun(run, event);
  }
  async getRunByObjectiveIdentity(identity: import("./objective-submission-identity.js").ObjectiveSubmissionIdentity): Promise<import("./objective-submission-identity.js").ObjectiveSubmissionLookup> {
    if (identity.tenantId !== this.tenantId) throw new Error("Tenant boundary violation: objective lookup belongs to another tenant.");
    return this.backing.getRunByObjectiveIdentity(identity);
  }
  async getRun(runId: string): Promise<RunRecord | null> {
    const run = await this.backing.getRun(runId);
    if (run && run.objective.tenantId !== this.tenantId) throw new Error("Tenant boundary violation: run belongs to another tenant.");
    return run;
  }
  async listRecoverableRuns(): Promise<RunRecord[]> {
    return (await this.backing.listRecoverableRuns()).filter((run) => run.objective.tenantId === this.tenantId);
  }
  async listEventsPage(runId: string, afterSequence: number, limit: number): Promise<import("./execution-store.js").ExecutionEventPage> {
    await this.requireOwnedRun(runId);
    return this.backing.listEventsPage(runId, afterSequence, limit);
  }
  async listEvents(runId: string): Promise<ExecutionEvent[]> {
    await this.requireOwnedRun(runId);
    return this.backing.listEvents(runId);
  }
  async beginCapability(key: string, runId: string, stepId: string, payloadHash: string, attempt: number): Promise<BeginCapabilityResult> {
    await this.requireOwnedRun(runId);
    return this.backing.beginCapability(key, runId, stepId, payloadHash, attempt);
  }
  async completeCapability(key: string, attempt: number, result: CapabilityResult, lease?: WorkerLease): Promise<CapabilityReceipt> {
    await this.requireOwnedReceipt(key, attempt);
    return this.backing.completeCapability(key, attempt, result, lease);
  }
  async markCapabilityUncertain(key: string, attempt: number, error: string): Promise<CapabilityReceipt> {
    await this.requireOwnedReceipt(key, attempt);
    return this.backing.markCapabilityUncertain(key, attempt, error);
  }
  async getCapabilityReceipt(key: string, attempt?: number): Promise<CapabilityReceipt | null> {
    const receipt = await this.backing.getCapabilityReceipt(key, attempt);
    if (receipt && (await this.getRun(receipt.runId)) === null) throw new Error("Tenant boundary violation: capability receipt has no visible owning run.");
    return receipt;
  }
  async acquireLease(runId: string, workerId: string, leaseMs: number): Promise<WorkerLease | null> {
    await this.requireOwnedRun(runId);
    return this.backing.acquireLease(runId, workerId, leaseMs);
  }
  async renewLease(lease: WorkerLease, leaseMs: number): Promise<WorkerLease | null> {
    await this.requireOwnedRun(lease.runId);
    return this.backing.renewLease(lease, leaseMs);
  }
  async releaseLease(lease: WorkerLease): Promise<boolean> {
    await this.requireOwnedRun(lease.runId);
    return this.backing.releaseLease(lease);
  }
  async isLeaseActive(lease: WorkerLease): Promise<boolean> {
    await this.requireOwnedRun(lease.runId);
    return this.backing.isLeaseActive(lease);
  }
  private async requireOwnedRun(runId: string): Promise<RunRecord> {
    const run = await this.getRun(runId);
    if (!run) throw new Error("Run not found in this tenant.");
    return run;
  }
  private async requireOwnedReceipt(key: string, attempt: number): Promise<void> {
    const receipt = await this.backing.getCapabilityReceipt(key, attempt);
    if (!receipt) throw new Error("Capability receipt not found.");
    await this.requireOwnedRun(receipt.runId);
  }
}
