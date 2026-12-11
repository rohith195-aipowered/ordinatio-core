import type { CapabilityReceiptReconciliation, ExecutionStore } from "./execution-store.js";
import type { CapabilityResult, ExecutionEvent, RunRecord } from "./types.js";

export type InterruptedStepResolution =
  | { outcome: "completed"; result: CapabilityResult }
  | { outcome: "failed" }
  | { outcome: "retry"; confirmNoExternalEffect: true };

export interface ReconciliationRequest {
  runId: string;
  stepId: string;
  operatorId: string;
  reason: string;
  resolution: InterruptedStepResolution;
}

/** Explicit human reconciliation for an uncertain external action. */
export async function reconcileInterruptedStep(
  store: ExecutionStore,
  request: ReconciliationRequest,
  options: { now?: () => Date; createId?: () => string } = {},
): Promise<RunRecord> {
  if (!request.operatorId.trim() || !request.reason.trim()) throw new Error("An operator identity and reconciliation reason are required.");
  if (request.resolution.outcome === "retry" && request.resolution.confirmNoExternalEffect !== true) {
    throw new Error("Retry requires explicit confirmation that no external effect occurred.");
  }
  const run = await store.getRun(request.runId);
  if (!run) throw new Error(`Run not found: ${request.runId}`);
  if (run.status !== "interrupted") throw new Error("Only interrupted runs can be reconciled.");
  const step = run.steps.find((item) => item.step.id === request.stepId);
  if (!step) throw new Error(`Step not found: ${request.stepId}`);
  if (step.status !== "interrupted") throw new Error("Only interrupted steps can be reconciled.");

  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? (() => crypto.randomUUID());
  const expectedRunUpdatedAt = run.updatedAt;
  const proposedTimestamp = now().getTime();
  const timestamp = new Date(Math.max(proposedTimestamp, Date.parse(run.updatedAt) + 1)).toISOString();
  const originalAttempt = step.attempt ?? 1;
  let type: ExecutionEvent["type"];
  if (request.resolution.outcome === "completed") {
    step.status = "succeeded";
    step.result = request.resolution.result;
    delete step.error;
    type = "step.reconciled";
  } else if (request.resolution.outcome === "failed") {
    step.status = "failed";
    step.error = "Operator confirmed the action did not complete.";
    type = "step.reconciled";
  } else {
    step.status = "pending";
    step.attempt = (step.attempt ?? 1) + 1;
    delete step.error;
    type = "step.retry_authorized";
  }
  run.updatedAt = timestamp;
  const event: Omit<ExecutionEvent, "sequence"> = {
    id: createId(), runId: run.id,
    type, occurredAt: timestamp, stepId: request.stepId,
    payload: {
      outcome: request.resolution.outcome,
      operatorId: request.operatorId,
      reason: request.reason,
      ...(request.resolution.outcome === "retry" ? { confirmNoExternalEffect: true, attempt: step.attempt } : {}),
    },
  };
  const attempt = originalAttempt;
  const key = run.id + ":" + step.step.id;
  const receipt: CapabilityReceiptReconciliation = request.resolution.outcome === "completed"
    ? { key, runId: run.id, stepId: step.step.id, attempt, expectedRunUpdatedAt, outcome: "completed", result: request.resolution.result }
    : request.resolution.outcome === "failed"
      ? { key, runId: run.id, stepId: step.step.id, attempt, expectedRunUpdatedAt, outcome: "failed", error: "Operator confirmed failure: " + request.reason }
      : { key, runId: run.id, stepId: step.step.id, attempt, expectedRunUpdatedAt, outcome: "retry", error: "Operator authorized retry after confirming no external effect: " + request.reason };
  await store.reconcileInterruptedStep(run, event, receipt);
  return run;
}
