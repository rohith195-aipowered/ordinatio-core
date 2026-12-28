import type { IntakePrincipal } from "./intake-contracts.js";
import type { IntakeSubmissionReconciliationIdentity, IntakeSubmissionReconciliationStore } from "./intake-submission-reconciliation-contracts.js";
import type { ReconciliationWorkerResult } from "./intake-submission-reconciliation-worker.js";

export interface ReconciliationSchedulerRuntime {
  reconcile(identity: IntakeSubmissionReconciliationIdentity): Promise<ReconciliationWorkerResult>;
}

export interface ReconciliationSchedulerOptions {
  store: IntakeSubmissionReconciliationStore;
  runtime: ReconciliationSchedulerRuntime;
  now?: () => Date;
  batchSize?: number;
}

/**
 * Bounded scheduler tick for a single trusted tenant/principal scope.
 * A host scheduler (cron, queue consumer, or durable job runner) invokes runOnce
 * repeatedly. Discovery is owner-scoped; worker leases provide cross-process fencing.
 */
export class IntakeSubmissionReconciliationScheduler {
  constructor(private readonly options: ReconciliationSchedulerOptions) {
    const batchSize = options.batchSize ?? 25;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 500) {
      throw new Error("Reconciliation scheduler batchSize must be between 1 and 500.");
    }
  }

  async runOnce(principal: IntakePrincipal): Promise<{
    discovered: number;
    processed: number;
    submitted: number;
    retryScheduled: number;
    unknown: number;
    conflicts: number;
    idle: number;
  }> {
    const now = this.options.now?.() ?? new Date();
    if (Number.isNaN(now.getTime())) throw new Error("Reconciliation scheduler clock returned an invalid date.");
    const identities = await this.options.store.listDue({
      principal,
      now: now.toISOString(),
      limit: this.options.batchSize ?? 25,
    });
    const summary = {
      discovered: identities.length, processed: 0, submitted: 0,
      retryScheduled: 0, unknown: 0, conflicts: 0, idle: 0,
    };
    for (const identity of identities) {
      const result = await this.options.runtime.reconcile(identity);
      summary.processed += 1;
      if (result.outcome === "submitted") summary.submitted += 1;
      else if (result.outcome === "retry_scheduled") summary.retryScheduled += 1;
      else if (result.outcome === "unknown") summary.unknown += 1;
      else if (result.outcome === "conflict") summary.conflicts += 1;
      else summary.idle += 1;
    }
    return summary;
  }
}
