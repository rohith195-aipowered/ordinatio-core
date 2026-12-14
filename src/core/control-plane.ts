import type { CapabilityReceiptReconciliation, ExecutionStore } from "./execution-store.js";
import type { CapabilityRegistry, CapabilityRegistration } from "./capability-registry.js";
import type { CapabilityAdmissionStore, CapabilityAvailability } from "./capability-admission.js";
import type { CapabilityConcurrencyStore } from "./capability-concurrency.js";
import { hashCapabilityPayload } from "./idempotency.js";
import { compensateRun, type SagaCompensationResult } from "./saga.js";
import type { PolicyEngine } from "./policy.js";
import type { ApprovalGate, CapabilityResult, ExecutionEvent, ExecutionEventType, RunRecord } from "./types.js";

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

export interface CompensationReconciliationRequest {
  runId: string;
  originalStepId: string;
  operatorId: string;
  reason: string;
  resolution: InterruptedStepResolution;
}

/** Resolve an uncertain compensation receipt without mutating the forward run snapshot. */
export async function reconcileInterruptedCompensation(
  store: ExecutionStore,
  request: CompensationReconciliationRequest,
  options: { now?: () => Date; createId?: () => string } = {},
): Promise<void> {
  if (!request.operatorId.trim() || !request.reason.trim()) throw new Error("An operator identity and reconciliation reason are required.");
  if (request.resolution.outcome === "retry" && request.resolution.confirmNoExternalEffect !== true) {
    throw new Error("Compensation retry requires explicit confirmation that no external effect occurred.");
  }
  const run = await store.getRun(request.runId);
  if (!run) throw new Error(`Run not found: ${request.runId}`);
  if (run.status !== "failed" && run.status !== "interrupted") throw new Error("Only failed or interrupted runs can reconcile compensation.");
  const original = run.steps.find((item) => item.step.id === request.originalStepId);
  if (!original || original.status !== "succeeded") throw new Error("The original forward step must be a persisted successful step.");
  const key = `${run.id}:${request.originalStepId}:compensation`;
  const receipt = await store.getCapabilityReceipt(key);
  const retryingKnownFailure = request.resolution.outcome === "retry" && receipt?.status === "failed";
  if (!receipt || receipt.stepId !== `${request.originalStepId}::compensation` ||
      (!["started", "uncertain"].includes(receipt.status) && !retryingKnownFailure)) {
    throw new Error("No reconcilable compensation receipt exists for this forward step.");
  }
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? (() => crypto.randomUUID());
  const timestamp = new Date(Math.max(now().getTime(), Date.parse(run.updatedAt) + 1)).toISOString();
  const type: ExecutionEvent["type"] = request.resolution.outcome === "retry"
    ? "saga.compensation.retry_authorized" : "saga.compensation.reconciled";
  const event: Omit<ExecutionEvent, "sequence"> = {
    id: createId(), runId: run.id, type, occurredAt: timestamp, stepId: request.originalStepId,
    payload: {
      outcome: request.resolution.outcome, operatorId: request.operatorId, reason: request.reason,
      compensationAttempt: receipt.attempt,
      ...(request.resolution.outcome === "retry" ? { confirmNoExternalEffect: true, nextAttempt: receipt.attempt + 1 } : {}),
      ...(request.resolution.outcome === "completed" ? { result: request.resolution.result } : {}),
    },
  };
  const update: CapabilityReceiptReconciliation = request.resolution.outcome === "completed"
    ? { key, runId: run.id, stepId: receipt.stepId, attempt: receipt.attempt, expectedRunUpdatedAt: run.updatedAt, outcome: "completed", result: request.resolution.result }
    : request.resolution.outcome === "failed"
      ? { key, runId: run.id, stepId: receipt.stepId, attempt: receipt.attempt, expectedRunUpdatedAt: run.updatedAt, outcome: "failed", error: `Operator confirmed compensation failure: ${request.reason}` }
      : { key, runId: run.id, stepId: receipt.stepId, attempt: receipt.attempt, expectedRunUpdatedAt: run.updatedAt, outcome: "retry", error: `Operator authorized compensation retry after confirming no external effect: ${request.reason}` };
  await store.reconcileCompensationReceipt(event, update);
}

export interface ResumeSagaCompensationRequest {
  runId: string;
  workerId: string;
  /** Authenticated operator identity authorizing this durable resume operation. */
  operatorId?: string;
  /** Durable idempotency-ledger operation handle, included in the saga start event for crash recovery. */
  operationId?: string;
}

/**
 * Continue a previously interrupted saga after either:
 * - an audited operator reconciliation of an uncertain compensation receipt; or
 * - a durable admission-only block proving no provider invocation/receipt was started.
 *
 * Admission-only retries require an authenticated operator identity but do not
 * fabricate a provider reconciliation. Execution is lease-fenced and completed
 * compensation receipts are reused without replaying completed reversals.
 */
export async function resumeSagaCompensation(
  store: ExecutionStore,
  request: ResumeSagaCompensationRequest,
  dependencies: {
    registry: CapabilityRegistry;
    policyEngine: PolicyEngine;
    approvalGate: ApprovalGate;
    now?: () => Date;
    createId?: () => string;
    leaseMs?: number;
    capabilityAdmissionStore?: CapabilityAdmissionStore;
    capabilityConcurrencyStore?: CapabilityConcurrencyStore;
    capabilityAvailability?: (tenantId: string, capability: CapabilityRegistration) => Promise<CapabilityAvailability>;
  },
): Promise<SagaCompensationResult> {
  if (!request.workerId.trim()) throw new Error("A worker identity is required to resume saga compensation.");
  const run = await store.getRun(request.runId);
  if (!run) throw new Error(`Run not found: ${request.runId}`);
  if (run.status !== "failed" && run.status !== "interrupted") {
    throw new Error("Only failed or interrupted runs can resume saga compensation.");
  }
  const events = await store.listEvents(run.id);
  const lifecycle = events.filter((event) =>
    ["saga.started", "saga.completed", "saga.failed", "saga.interrupted", "saga.rejected"].includes(event.type),
  );
  const lastLifecycle = lifecycle.at(-1);
  const lastInterrupted = lifecycle.filter((event) => event.type === "saga.interrupted").at(-1);
  const lastSagaStart = lifecycle.filter((event) => event.type === "saga.started").at(-1);
  const recoveringOperatorResume = lastLifecycle?.type === "saga.started" &&
    lastLifecycle.payload?.trigger === "operator_reconciliation" &&
    Boolean(lastInterrupted && lastInterrupted.sequence < lastLifecycle.sequence);
  const recoveringInitialSaga = lastLifecycle?.type === "saga.started" &&
    lastLifecycle.payload?.trigger === "forward_failure";
  const recoveringSagaFailure = lastLifecycle?.type === "saga.failed" && Boolean(lastSagaStart);
  const awaitingInterruption = lastLifecycle?.type === "saga.interrupted";
  const admissionBlockedResume = awaitingInterruption &&
    lastLifecycle?.payload?.admissionBlocked === true &&
    lastLifecycle.payload?.providerInvoked === false;
  if (!awaitingInterruption && !recoveringOperatorResume && !recoveringInitialSaga && !recoveringSagaFailure) {
    throw new Error("Saga is not awaiting operator reconciliation or recovery of an interrupted saga attempt.");
  }
  if (!lastInterrupted && !recoveringInitialSaga && !recoveringSagaFailure) {
    throw new Error("No interrupted saga attempt exists to reconcile.");
  }
  let resumeFromStepId: string | undefined;
  let operatorId: string | undefined;
  let reason: string | undefined;
  if (admissionBlockedResume && !request.operatorId?.trim()) {
    throw new Error("An authenticated operator identity is required to resume an admission-blocked saga.");
  }
  if (admissionBlockedResume) {
    const blockEvent = events.filter((event) =>
      event.type === "saga.compensation.interrupted" &&
      event.payload?.admissionBlocked === true &&
      event.payload?.providerInvoked === false &&
      event.sequence < (lastLifecycle?.sequence ?? 0),
    ).at(-1);
    const latestCompensationEvent = events.filter((event) =>
      event.type.startsWith("saga.compensation.") &&
      event.sequence < (lastLifecycle?.sequence ?? 0),
    ).at(-1);
    if (!blockEvent?.stepId || latestCompensationEvent?.id !== blockEvent.id ||
        lastLifecycle?.payload?.failedStepId !== blockEvent.stepId) {
      throw new Error("A matching latest durable compensation admission-block event is required; lifecycle metadata alone cannot authorize resumption.");
    }
    const blockedOriginal = run.steps.find((item) => item.step.id === blockEvent.stepId);
    if (!blockedOriginal || blockedOriginal.status !== "succeeded" || !blockedOriginal.result) {
      throw new Error("The admission-block event must reference a successful forward step.");
    }
    const forward = dependencies.registry.resolve(blockedOriginal.step.capability, blockedOriginal.step.capabilityVersion);
    if (!forward.compensationCapability) throw new Error("The blocked forward capability has no registered compensation.");
    const compensation = dependencies.registry.resolve(forward.compensationCapability);
    if (blockEvent.payload?.compensationCapability !== compensation.id) {
      throw new Error("The admission-block event does not match the registered compensation capability.");
    }
    const compensationInput = {
      originalStepId: blockedOriginal.step.id,
      originalInput: blockedOriginal.step.input,
      originalOutput: blockedOriginal.result.output,
      originalSummary: blockedOriginal.result.summary,
      originalIdempotencyKey: `${run.id}:${blockedOriginal.step.id}`,
    };
    const receipt = await store.getCapabilityReceipt(`${run.id}:${blockedOriginal.step.id}:compensation`);
    if (receipt && (receipt.payloadHash !== hashCapabilityPayload(compensationInput) ||
        !["reconciled", "completed"].includes(receipt.status))) {
      throw new Error("The blocked compensation has an uncertain or mismatched receipt and requires operator reconciliation.");
    }
    if (receipt?.status === "completed" && receipt.result) {
      dependencies.registry.validateResult(compensation, receipt.result);
    }
    resumeFromStepId = blockedOriginal.step.id;
  }
  if (!admissionBlockedResume) {
    const reconciliationBoundary = recoveringInitialSaga
      ? (lastLifecycle?.sequence ?? 0)
      : recoveringSagaFailure && lastLifecycle?.payload?.orchestrationError !== true
        ? (lastLifecycle?.sequence ?? 0)
        : (lastInterrupted?.sequence ?? 0);
    const reconciliation = events.filter((event) =>
      (event.type === "saga.compensation.reconciled" || event.type === "saga.compensation.retry_authorized") &&
      event.sequence > reconciliationBoundary,
    ).at(-1);
    if (!reconciliation || !reconciliation.stepId) {
      throw new Error("A durable operator reconciliation is required before resuming the saga.");
    }
    const payload = reconciliation.payload ?? {};
    const outcome = payload.outcome;
    operatorId = typeof payload.operatorId === "string" ? payload.operatorId.trim() : "";
    reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
    if (!operatorId || !reason || (outcome !== "completed" && outcome !== "retry")) {
      throw new Error("The latest saga reconciliation must be an audited completed or retry authorization.");
    }

    const original = run.steps.find((item) => item.step.id === reconciliation.stepId);
    if (!original || original.status !== "succeeded" || !original.result) {
      throw new Error("The reconciled compensation must reference a successful forward step.");
    }
    const forward = dependencies.registry.resolve(original.step.capability, original.step.capabilityVersion);
    if (!forward.compensationCapability) throw new Error("The forward capability has no registered compensation.");
    const compensation = dependencies.registry.resolve(forward.compensationCapability);
    const compensationInput = {
      originalStepId: original.step.id,
      originalInput: original.step.input,
      originalOutput: original.result.output,
      originalSummary: original.result.summary,
      originalIdempotencyKey: `${run.id}:${original.step.id}`,
    };
    const key = `${run.id}:${original.step.id}:compensation`;
    const receipt = await store.getCapabilityReceipt(key);
    if (!receipt || receipt.stepId !== `${original.step.id}::compensation` ||
        receipt.payloadHash !== hashCapabilityPayload(compensationInput)) {
      throw new Error("The compensation receipt does not match the canonical compensation payload.");
    }
    if (outcome === "completed") {
      if (reconciliation.type !== "saga.compensation.reconciled" ||
          receipt.status !== "completed" || !receipt.result) {
        throw new Error("The operator marked compensation complete, but no completed receipt is persisted.");
      }
      dependencies.registry.validateResult(compensation, receipt.result);
    } else if (reconciliation.type !== "saga.compensation.retry_authorized" ||
        receipt.status !== "reconciled" || !receipt.error ||
        payload.confirmNoExternalEffect !== true) {
      throw new Error("A retry requires a durable authorization and confirmation that no external effect occurred.");
    }
    resumeFromStepId = original.step.id;
  }

  const now = dependencies.now ?? (() => new Date());
  const createId = dependencies.createId ?? (() => crypto.randomUUID());
  const lease = await store.acquireLease(run.id, request.workerId, dependencies.leaseMs ?? 60_000);
  if (!lease) throw new Error("Another worker currently owns this run; saga resume was not started.");
  const appendLifecycle = async (type: ExecutionEventType, eventPayload: Record<string, unknown>, actor?: ExecutionEvent["actor"]) => {
    if (!(await store.isLeaseActive(lease))) throw new Error("Worker lease lost; saga resume is fenced off.");
    run.updatedAt = new Date(Math.max(now().getTime(), Date.parse(run.updatedAt) + 1)).toISOString();
    await store.appendRunEvent(run, {
      id: createId(), runId: run.id, type, occurredAt: run.updatedAt, payload: eventPayload,
      actor: actor ?? { type: "worker", id: request.workerId }, subject: { type: "saga", id: run.id },
    }, lease);
  };

  try {
    const previousStarts = lifecycle.filter((event) => event.type === "saga.started").length;
    await appendLifecycle("saga.started", {
      sagaAttempt: previousStarts + 1,
      trigger: admissionBlockedResume ? "admission_retry" : "operator_reconciliation",
      ...(resumeFromStepId ? { resumedFromStepId: resumeFromStepId } : {}),
      ...(admissionBlockedResume ? { operatorId: request.operatorId, reason: "Operator resumed after an admission-only block.", retryAfterMs: lastLifecycle?.payload?.retryAfterMs } : { operatorId: request.operatorId ?? operatorId, reason }),
      ...(request.operationId ? { operationId: request.operationId } : {}),
    }, request.operatorId ? { type: "operator", id: request.operatorId } : { type: "worker", id: request.workerId });
    const result = await compensateRun(run, {
      registry: dependencies.registry,
      policyEngine: dependencies.policyEngine,
      approvalGate: dependencies.approvalGate,
      store,
      now,
      createId,
      lease,
      ...(dependencies.capabilityAdmissionStore ? { capabilityAdmissionStore: dependencies.capabilityAdmissionStore } : {}),
      ...(dependencies.capabilityConcurrencyStore ? { capabilityConcurrencyStore: dependencies.capabilityConcurrencyStore } : {}),
      ...(dependencies.capabilityAvailability ? { capabilityAvailability: dependencies.capabilityAvailability } : {}),
    });
    const terminalType: ExecutionEventType = result.status === "compensated"
      ? "saga.completed" : `saga.${result.status}`;
    await appendLifecycle(terminalType, {
      sagaAttempt: previousStarts + 1,
      ...(request.operationId ? { operationId: request.operationId } : {}),
      status: result.status,
      compensatedStepIds: result.compensatedStepIds,
      skippedReadOnlyStepIds: result.skippedReadOnlyStepIds,
      ...(result.failedStepId ? { failedStepId: result.failedStepId } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.admissionBlocked ? { admissionBlocked: true, providerInvoked: false } : {}),
      ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
    });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await appendLifecycle("saga.failed", {
      sagaAttempt: lifecycle.filter((event) => event.type === "saga.started").length + 1,
      ...(request.operationId ? { operationId: request.operationId } : {}),
      reason: message,
      orchestrationError: true,
    });
    throw error;
  } finally {
    await store.releaseLease(lease);
  }
}
