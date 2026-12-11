import type { ExecutionStore } from "./execution-store.js";
import { hashCapabilityPayload } from "./idempotency.js";
import type { ExecutionEvent, RunRecord } from "./types.js";

/**
 * Recover a run after process restart.
 *
 * A completed durable capability receipt is authoritative evidence that the
 * external operation returned successfully. Reconstruct that step from the
 * receipt instead of incorrectly converting it to an uncertain operation.
 * Started, uncertain, missing, or mismatched receipts remain interrupted and
 * require operator reconciliation; they are never retried automatically.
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
    const runningSteps = run.steps.filter((step) => step.status === "running");
    if (runningSteps.length === 0 && run.status !== "running") continue;

    const recoveredCompletedStepIds: string[] = [];
    const interruptedStepIds: string[] = [];

    for (const record of runningSteps) {
      const attempt = record.attempt ?? 1;
      const key = `${run.id}:${record.step.id}`;
      const receipt = await store.getCapabilityReceipt(key, attempt);
      const expectedPayloadHash = hashCapabilityPayload(record.step.input);
      const receiptMatches = receipt !== null &&
        receipt.key === key &&
        receipt.runId === run.id &&
        receipt.stepId === record.step.id &&
        receipt.attempt === attempt &&
        receipt.payloadHash === expectedPayloadHash;

      if (receiptMatches && receipt.status === "completed" && receipt.result) {
        record.status = "succeeded";
        record.attempt = attempt;
        record.result = structuredClone(receipt.result);
        delete record.error;
        recoveredCompletedStepIds.push(record.step.id);
        continue;
      }

      record.status = "interrupted";
      record.attempt = attempt;
      record.error = receipt?.status === "completed"
        ? "A completed capability receipt failed identity, payload, or result integrity checks. Operator reconciliation is required."
        : "Process stopped while this capability was running. Reconcile external effects before retrying.";
      interruptedStepIds.push(record.step.id);
    }

    const timestampNow = now().getTime();
    const previousTimestamp = Date.parse(run.updatedAt);
    const timestamp = new Date(Math.max(
      timestampNow,
      Number.isFinite(previousTimestamp) ? previousTimestamp + 1 : timestampNow,
    )).toISOString();
    run.status = "interrupted";
    run.updatedAt = timestamp;
    const event: Omit<ExecutionEvent, "sequence"> = {
      id: createId(),
      runId: run.id,
      type: "run.recovered",
      occurredAt: timestamp,
      payload: {
        recoveredCompletedStepIds,
        interruptedStepIds,
        automaticRetry: false,
      },
    };
    // Snapshot and event are persisted atomically by the execution-store adapter.
    await store.appendRunEvent(run, event);
    recovered.push(run);
  }
  return recovered;
}
