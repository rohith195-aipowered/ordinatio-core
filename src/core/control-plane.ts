import type { ExecutionStore } from "./execution-store.js";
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
  const history = await store.listEvents(run.id);
  const timestamp = now().toISOString();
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
  const event: ExecutionEvent = {
    id: createId(), runId: run.id, sequence: history.length + 1,
    type, occurredAt: timestamp, stepId: request.stepId,
    payload: {
      outcome: request.resolution.outcome,
      operatorId: request.operatorId,
      reason: request.reason,
      ...(request.resolution.outcome === "retry" ? { confirmNoExternalEffect: true, attempt: step.attempt } : {}),
    },
  };
  await store.saveRun(run, event);
  return run;
}
