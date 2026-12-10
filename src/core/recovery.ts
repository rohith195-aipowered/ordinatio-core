import type { ExecutionStore } from "./execution-store.js";
import type { ExecutionEvent, RunRecord } from "./types.js";

/**
 * Mark work interrupted after restart. A capability running at crash time is never
 * retried automatically: its external side effect may already have happened.
 */
export async function recoverInterruptedRuns(
  store: ExecutionStore,
  options: { now?: () => Date; createId?: () => string } = {},
): Promise<RunRecord[]> {
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? (() => crypto.randomUUID());
  const candidates = await store.listRecoverableRuns();
  const recovered: RunRecord[] = [];

  for (const run of candidates) {
    const interruptedSteps = run.steps.filter((step) => step.status === "running");
    if (interruptedSteps.length === 0 && run.status !== "running") continue;

    const timestamp = now().toISOString();
    for (const record of interruptedSteps) {
      record.status = "interrupted";
      record.error = "Process stopped while this capability was running. Reconcile external effects before retrying.";
    }
    run.status = "interrupted";
    run.updatedAt = timestamp;
    const existing = await store.listEvents(run.id);
    const event: ExecutionEvent = {
      id: createId(), runId: run.id, sequence: existing.length + 1,
      type: "run.interrupted", occurredAt: timestamp,
      payload: { interruptedStepIds: interruptedSteps.map((record) => record.step.id), automaticRetry: false },
    };
    await store.saveRun(run, event);
    recovered.push(run);
  }
  return recovered;
}
