import type { CapabilityReceiptReconciliation } from "./execution-store.js";
import type { CapabilityResult, ExecutionEvent, RunRecord } from "./types.js";
import { hashCapabilityPayload } from "./idempotency.js";
import { resolveTenantContext, type TenantContext, type VerifiedIdentity } from "./tenant-identity.js";
import type { PostgresExecutionStore } from "../db/postgres-execution-store.js";
import type { PostgresOperatorActionLedger, OperatorActionResponse } from "../db/postgres-operator-action-ledger.js";
import type { TenantSqlClient } from "../db/postgres-tenant-transaction.js";
import type { RecoveryProjectionStore } from "./recovery-projection.js";

export type OperatorAction = "run.read" | "audit.read" | "recovery.read" | "recovery.reconcile" | "saga.resume";
const OPERATOR_CONTEXT_BRAND: unique symbol = Symbol("OperatorContext");
export interface OperatorContext extends TenantContext { readonly [OPERATOR_CONTEXT_BRAND]: true; }
export function createOperatorContext(identity: VerifiedIdentity, tenantId: string): OperatorContext {
  return { ...resolveTenantContext(identity, tenantId), [OPERATOR_CONTEXT_BRAND]: true };
}
export interface OperatorAuthorizer {
  authorize(context: OperatorContext, action: OperatorAction, resource: { runId?: string }): Promise<boolean>;
}
export type OperatorResolution =
  | { outcome: "completed"; result: CapabilityResult }
  | { outcome: "failed" }
  | { outcome: "retry"; confirmNoExternalEffect: true };
export interface OperatorReconciliationRequest {
  idempotencyKey: string; runId: string; stepId: string; reason: string; resolution: OperatorResolution;
}
export interface OperatorCompensationReconciliationRequest {
  idempotencyKey: string; runId: string; originalStepId: string; reason: string; resolution: OperatorResolution;
}
export type OperatorSagaResumeAdmissionResult =
  | { status: 202; payload: { action: "resume_saga"; operationId: string; runId: string; state: "accepted" } }
  | { status: 409; payload: { action: "resume_saga"; runId: string; state: "rejected"; reasonCode: string; eventIds: string[] } };
export interface OperatorActionResult {
  status: number;
  payload: {
    action: "reconcile_forward_step" | "reconcile_compensation";
    runId: string; subjectId: string; outcome: OperatorResolution["outcome"] | "rejected";
    eventIds: string[]; updatedAt: string;
  };
}
export interface OperatorAuditPageRequest { afterSequence?: number; limit?: number; }
export interface OperatorRecoveryQueuePageRequest { cursor?: string; limit?: number; }
export interface OperatorAuditEntry {
  id: string; sequence: number; type: ExecutionEvent["type"]; occurredAt: string; recordedAt?: string;
  actor?: ExecutionEvent["actor"]; subject?: ExecutionEvent["subject"]; stepId?: string;
  correlationId?: string; causationId?: string; fencingContext?: ExecutionEvent["fencingContext"];
  metadata: Record<string, string | number | boolean>;
}
export class OperatorActionError extends Error {
  constructor(readonly code: "FORBIDDEN" | "NOT_FOUND" | "IDEMPOTENCY_KEY_CONFLICT" | "IDEMPOTENCY_RESPONSE_EXPIRED" | "ACTION_REJECTED",
    message: string, readonly status: number, readonly reasonCode?: string) { super(message); this.name = "OperatorActionError"; }
}
function assertContext(context: OperatorContext, tenantId: string): void {
  if (context[OPERATOR_CONTEXT_BRAND] !== true || !context.principalId.trim() || context.tenantId !== tenantId) {
    throw new OperatorActionError("FORBIDDEN", "Verified operator context is required.", 403);
  }
}
function assertReason(reason: string): void {
  if (typeof reason !== "string" || !reason.trim() || reason.length > 1000) throw new Error("A non-empty reconciliation reason of at most 1000 characters is required.");
}
function assertResolution(resolution: OperatorResolution): void {
  if (!resolution || !["completed", "failed", "retry"].includes(resolution.outcome)) throw new Error("A valid reconciliation outcome is required.");
  if (resolution.outcome === "retry" && resolution.confirmNoExternalEffect !== true) throw new Error("Retry requires explicit confirmation that no external effect occurred.");
}
function toStoredResponse(value: OperatorActionResult): OperatorActionResponse {
  return { status: value.status, payload: value.payload as unknown as Record<string, unknown> };
}
function fromStoredResponse(value: OperatorActionResponse): OperatorActionResult {
  return { status: value.status, payload: value.payload as unknown as OperatorActionResult["payload"] };
}
function createEvent(run: RunRecord, type: ExecutionEvent["type"], stepId: string, principalId: string,
  resolution: OperatorResolution, attempt: number, reason: string): Omit<ExecutionEvent, "sequence"> {
  return {
    id: crypto.randomUUID(), runId: run.id, type, occurredAt: run.updatedAt, stepId,
    payload: { operatorId: principalId, outcome: resolution.outcome, attempt, reason,
      reasonCode: "operator_reconciliation",
      ...(resolution.outcome === "retry" ? { confirmNoExternalEffect: true } : {}) },
  };
}
function createReceipt(run: RunRecord, stepId: string, attempt: number, resolution: OperatorResolution,
  expectedRunUpdatedAt: string, reason: string, compensation = false): CapabilityReceiptReconciliation {
  const key = compensation ? `${run.id}:${stepId}:compensation` : `${run.id}:${stepId}`;
  const receiptStepId = compensation ? `${stepId}::compensation` : stepId;
  if (resolution.outcome === "completed") return {
    key, runId: run.id, stepId: receiptStepId, attempt, expectedRunUpdatedAt,
    outcome: "completed", result: resolution.result,
  };
  if (resolution.outcome === "failed") return {
    key, runId: run.id, stepId: receiptStepId, attempt, expectedRunUpdatedAt,
    outcome: "failed", error: `Operator confirmed failure: ${reason}`,
  };
  return {
    key, runId: run.id, stepId: receiptStepId, attempt, expectedRunUpdatedAt,
    outcome: "retry", error: `Operator authorized retry after confirming no external effect: ${reason}`,
  };
}

/** Authorization precedes ledger lookup; reconciliation and its complete replay response share one DB transaction. */
export class OperatorRecoveryService {
  constructor(
    private readonly execution: PostgresExecutionStore,
    private readonly ledger: PostgresOperatorActionLedger,
    private readonly authorizer: OperatorAuthorizer,
    readonly tenantId: string,
    private readonly recovery?: RecoveryProjectionStore,
  ) {
    if (!tenantId.trim() || execution.tenantId !== tenantId || ledger.tenantId !== tenantId ||
        (recovery !== undefined && recovery.tenantId !== tenantId)) {
      throw new Error("Operator service, execution store, and ledger must share one trusted tenant.");
    }
  }

  async listRecoveryQueue(context: OperatorContext, page: OperatorRecoveryQueuePageRequest = {}): Promise<{
    items: NonNullable<Awaited<ReturnType<RecoveryProjectionStore["getRunProjection"]>>>["escalations"];
    hasMore: boolean; nextCursor: string | null;
  }> {
    assertContext(context, this.tenantId);
    if (!(await this.authorizer.authorize(context, "recovery.read", {}))) {
      throw new OperatorActionError("FORBIDDEN", "Operator is not authorized to read the recovery queue.", 403);
    }
    if (!this.recovery) throw new Error("Recovery projection store is required for recovery queue reads.");
    const limit = page.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Recovery queue limit must be between 1 and 100.");
    let after: { openedAt: string; escalationKey: string } | null = null;
    if (page.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(page.cursor, "base64url").toString("utf8")) as { openedAt?: unknown; escalationKey?: unknown };
        if (typeof decoded.openedAt !== "string" || !Number.isFinite(Date.parse(decoded.openedAt)) ||
            typeof decoded.escalationKey !== "string" || !decoded.escalationKey) throw new Error("invalid cursor");
        after = { openedAt: new Date(decoded.openedAt).toISOString(), escalationKey: decoded.escalationKey };
      } catch {
        throw new Error("Recovery queue cursor is invalid.");
      }
    }
    const result = await this.recovery.listOpenEscalationsPage(after, limit);
    return {
      items: result.items, hasMore: result.hasMore,
      nextCursor: result.nextCursor ? Buffer.from(JSON.stringify(result.nextCursor)).toString("base64url") : null,
    };
  }

  async getRecoveryCase(context: OperatorContext, runId: string): Promise<{
    runId: string; status: RunRecord["status"]; projection: Awaited<ReturnType<RecoveryProjectionStore["getRunProjection"]>>;
    freshness: "fresh" | "stale" | "missing"; unresolvedItems: NonNullable<Awaited<ReturnType<RecoveryProjectionStore["getRunProjection"]>>>["items"];
    openEscalations: NonNullable<Awaited<ReturnType<RecoveryProjectionStore["getRunProjection"]>>>["escalations"];
  }> {
    assertContext(context, this.tenantId);
    if (!(await this.authorizer.authorize(context, "recovery.read", { runId }))) {
      throw new OperatorActionError("FORBIDDEN", "Operator is not authorized to read recovery state.", 403);
    }
    if (!this.recovery) throw new Error("Recovery projection store is required for recovery reads.");
    const run = await this.execution.getRun(runId);
    if (!run) throw new OperatorActionError("NOT_FOUND", "Run not found.", 404);
    const [projection, checkpoint] = await Promise.all([
      this.recovery.getRunProjection(runId), this.execution.getJournalCheckpoint(runId),
    ]);
    const freshness = !projection ? "missing" : projection.summary.lastEventSequence === checkpoint.sequence ? "fresh" : "stale";
    return {
      runId, status: run.status, projection, freshness,
      unresolvedItems: projection?.items.filter((item) => item.firstUnresolvedAt !== null) ?? [],
      openEscalations: projection?.escalations.filter((item) => item.state === "open") ?? [],
    };
  }

  async getAuditTrail(context: OperatorContext, runId: string, page: OperatorAuditPageRequest = {}): Promise<{
    runId: string; entries: OperatorAuditEntry[]; hasMore: boolean; nextAfterSequence: number | null;
  }> {
    assertContext(context, this.tenantId);
    if (!(await this.authorizer.authorize(context, "audit.read", { runId }))) {
      throw new OperatorActionError("FORBIDDEN", "Operator is not authorized to read this audit trail.", 403);
    }
    const run = await this.execution.getRun(runId);
    if (!run) throw new OperatorActionError("NOT_FOUND", "Run not found.", 404);
    const afterSequence = page.afterSequence ?? 0;
    const limit = page.limit ?? 50;
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) throw new Error("Audit cursor sequence must be a non-negative integer.");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("Audit page limit must be between 1 and 100.");
    const result = await this.execution.listEventsPage(runId, afterSequence, limit);
    const allowed = ["attempt","sagaAttempt","outcome","reasonCode","trigger","admissionBlocked","providerInvoked","compensationAttempt","nextAttempt"] as const;
    const entries = result.events.map((event): OperatorAuditEntry => {
      const metadata: Record<string, string | number | boolean> = {};
      for (const key of allowed) {
        const value = event.payload?.[key];
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") metadata[key] = value;
      }
      return {
        id:event.id,sequence:event.sequence,type:event.type,occurredAt:event.occurredAt,
        ...(event.recordedAt?{recordedAt:event.recordedAt}:{}),
        ...(event.actor?{actor:event.actor}:{}),...(event.subject?{subject:event.subject}:{}),
        ...(event.stepId?{stepId:event.stepId}:{}),...(event.correlationId?{correlationId:event.correlationId}:{}),
        ...(event.causationId?{causationId:event.causationId}:{}),
        ...(event.fencingContext?{fencingContext:event.fencingContext}:{}),metadata,
      };
    });
    return { runId, entries, hasMore:result.hasMore, nextAfterSequence:result.nextAfterSequence };
  }

  async resumeSaga(context: OperatorContext, request: {
    idempotencyKey: string; runId: string; reason: string;
  }): Promise<OperatorSagaResumeAdmissionResult> {
    assertContext(context, this.tenantId);
    if (!(await this.authorizer.authorize(context, "saga.resume", { runId: request.runId }))) {
      throw new OperatorActionError("FORBIDDEN", "Operator is not authorized to resume this saga.", 403);
    }
    assertReason(request.reason);
    const reason=request.reason.trim();
    const requestHash=hashCapabilityPayload({
      requestSchemaVersion:1,tenantId:context.tenantId,principalId:context.principalId,
      actionType:"resume_saga",targetRunId:request.runId,targetSubjectId:null,reason,
    });
    return this.execution.withTransaction(async client=>{
      const claim=await this.ledger.claim(client,{
        idempotencyKey:request.idempotencyKey,actionType:"resume_saga",principalId:context.principalId,
        targetRunId:request.runId,requestSchemaVersion:1,requestHash,
      });
      if(claim.kind==="response_expired")throw new OperatorActionError("IDEMPOTENCY_RESPONSE_EXPIRED","The original response was redacted; this action will not be repeated.",410);
      if(claim.kind==="conflict")throw new OperatorActionError("IDEMPOTENCY_KEY_CONFLICT","This idempotency key belongs to a different operator action.",409);
      if(claim.kind==="replay"||claim.kind==="in_progress") {
        if(claim.response.status===202) return {
          status:202,
          payload:claim.response.payload as unknown as Extract<OperatorSagaResumeAdmissionResult,{status:202}>["payload"],
        };
        if(claim.response.status===409) return {
          status:409,
          payload:claim.response.payload as unknown as Extract<OperatorSagaResumeAdmissionResult,{status:409}>["payload"],
        };
        throw new Error("Stored saga-resume admission response has an unsupported status.");
      }
      await this.ledger.lockParkedOperationsForRun(client,request.runId);
      const run=await this.execution.getRunInTransaction(client,request.runId);
      if(!run)throw new OperatorActionError("NOT_FOUND","Run not found.",404);
      if(run.objective.tenantId!==context.tenantId) throw new Error("Run snapshot tenant ownership does not match its authoritative row.");
      if(!["failed","interrupted"].includes(run.status)){
        const rejectedEvent=await this.execution.appendOperatorActionEventInTransaction(client,{
          id:crypto.randomUUID(),runId:run.id,type:"operator.action_rejected",occurredAt:new Date().toISOString(),
          actor:{type:"operator",id:context.principalId},subject:{type:"run",id:run.id},
          payload:{operatorId:context.principalId,reasonCode:"run_not_recoverable_for_saga_resume"},
        });
        const rejected:OperatorSagaResumeAdmissionResult={
          status:409,payload:{action:"resume_saga",runId:run.id,state:"rejected",
            reasonCode:"run_not_recoverable_for_saga_resume",eventIds:[rejectedEvent.id]},
        };
        await this.ledger.complete(client,request.idempotencyKey,
          {status:rejected.status,payload:rejected.payload as unknown as Record<string,unknown>},
          [rejectedEvent.id],"rejected");
        return rejected;
      }
      const operationId=crypto.randomUUID();
      const event=await this.execution.appendOperatorActionEventInTransaction(client,{
        id:crypto.randomUUID(),runId:run.id,type:"operator.saga_resume_requested",occurredAt:new Date().toISOString(),
        actor:{type:"operator",id:context.principalId},subject:{type:"saga",id:run.id},
        payload:{operatorId:context.principalId,operationId,reasonCode:"operator_requested_saga_resume"},
      });
      const response={status:202 as const,payload:{action:"resume_saga" as const,operationId,runId:run.id,state:"accepted" as const}};
      await this.ledger.acceptOperation(client,request.idempotencyKey,operationId,
        {status:response.status,payload:response.payload as unknown as Record<string,unknown>},[event.id]);
      await this.ledger.wakeOperationsForRun(client,run.id);
      return response;
    });
  }

  async getSagaResumeOperationStatus(context: OperatorContext, operationId: string): Promise<{
    operationId:string;runId:string;state:"in_progress"|"completed"|"rejected"|"failed";
    acceptedResponseStatus:number|null;acceptedResponsePayload:Record<string,unknown>|null;
    resultStatus:number|null;resultPayload:Record<string,unknown>|null;eventIds:string[];blocked:boolean;
  }> {
    assertContext(context,this.tenantId);
    return this.execution.withTransaction(async client=>{
      // Resolve the tenant-scoped resource first, then authorize against its owning run.
      // RLS on the ledger ensures an operation from another tenant is indistinguishable
      // from a missing operation.
      const operation=await this.ledger.getOperation(client,operationId);
      if(!operation||operation.actionType!=="resume_saga")throw new OperatorActionError("NOT_FOUND","Saga operation not found.",404);
      if(!(await this.authorizer.authorize(context,"saga.resume",{runId:operation.targetRunId}))){
        throw new OperatorActionError("FORBIDDEN","Operator is not authorized to read this saga operation.",403);
      }
      if(operation.state==="accepted")throw new Error("Saga operation acceptance was not durably completed.");
      if(operation.responsePayload===null)throw new OperatorActionError("IDEMPOTENCY_RESPONSE_EXPIRED","The operation response was redacted.",410);
      return {operationId:operation.operationId,runId:operation.targetRunId,
        state:operation.state as "in_progress"|"completed"|"rejected"|"failed",
        acceptedResponseStatus:operation.responseStatus,acceptedResponsePayload:operation.responsePayload,
        resultStatus:operation.operationResultStatus,resultPayload:operation.operationResultPayload,eventIds:operation.resultEventIds,blocked:operation.state==="in_progress"&&operation.availableAt===null};
    });
  }

  async reconcileForwardStep(context: OperatorContext, request: OperatorReconciliationRequest): Promise<OperatorActionResult> {
    assertContext(context, this.tenantId);
    if (!(await this.authorizer.authorize(context, "recovery.reconcile", { runId: request.runId }))) {
      throw new OperatorActionError("FORBIDDEN", "Operator is not authorized to reconcile this run.", 403);
    }
    assertReason(request.reason); assertResolution(request.resolution);
    const reason = request.reason.trim();
    const requestHash = hashCapabilityPayload({
      requestSchemaVersion: 1, tenantId: context.tenantId, principalId: context.principalId,
      actionType: "reconcile_forward_step", targetRunId: request.runId, targetSubjectId: request.stepId,
      reason, resolution: request.resolution,
    });
    return this.executeReconciliation(context, {
      idempotencyKey: request.idempotencyKey, actionType: "reconcile_forward_step",
      targetRunId: request.runId, targetSubjectId: request.stepId, requestHash,
    }, async (client) => {
      const run = await this.execution.getRunInTransaction(client, request.runId);
      if (!run) throw new OperatorActionError("NOT_FOUND", "Run not found.", 404);
      if (run.objective.tenantId !== context.tenantId || run.status !== "interrupted") throw new OperatorActionError("ACTION_REJECTED","Run is not in an interrupted state.",409,"run_not_interrupted");
      const step = run.steps.find((item) => item.step.id === request.stepId);
      if (!step || step.status !== "interrupted") throw new OperatorActionError("ACTION_REJECTED","Step is not in an interrupted state.",409,"step_not_interrupted");
      const originalAttempt = step.attempt ?? 1;
      const expectedRunUpdatedAt = run.updatedAt;
      run.updatedAt = new Date(Math.max(Date.now(), Date.parse(run.updatedAt) + 1)).toISOString();
      if (request.resolution.outcome === "completed") {
        step.status = "succeeded"; step.result = request.resolution.result; delete step.error;
      } else if (request.resolution.outcome === "failed") {
        step.status = "failed"; step.error = "Operator confirmed the action did not complete.";
      } else {
        step.status = "pending"; step.attempt = originalAttempt + 1; delete step.error;
      }
      const event = createEvent(run, request.resolution.outcome === "retry" ? "step.retry_authorized" : "step.reconciled",
        request.stepId, context.principalId, request.resolution, originalAttempt, reason);
      const receipt = createReceipt(run, request.stepId, originalAttempt, request.resolution, expectedRunUpdatedAt, reason);
      const eventIds = await this.execution.reconcileInterruptedStepInTransaction(client, run, event, receipt);
      return { status: 200, payload: {
        action: "reconcile_forward_step", runId: run.id, subjectId: request.stepId,
        outcome: request.resolution.outcome, eventIds, updatedAt: run.updatedAt,
      } };
    });
  }

  async reconcileCompensation(context: OperatorContext, request: OperatorCompensationReconciliationRequest): Promise<OperatorActionResult> {
    assertContext(context, this.tenantId);
    if (!(await this.authorizer.authorize(context, "recovery.reconcile", { runId: request.runId }))) {
      throw new OperatorActionError("FORBIDDEN", "Operator is not authorized to reconcile this run.", 403);
    }
    assertReason(request.reason); assertResolution(request.resolution);
    const reason = request.reason.trim();
    const requestHash = hashCapabilityPayload({
      requestSchemaVersion: 1, tenantId: context.tenantId, principalId: context.principalId,
      actionType: "reconcile_compensation", targetRunId: request.runId, targetSubjectId: request.originalStepId,
      reason, resolution: request.resolution,
    });
    return this.executeReconciliation(context, {
      idempotencyKey: request.idempotencyKey, actionType: "reconcile_compensation",
      targetRunId: request.runId, targetSubjectId: request.originalStepId, requestHash,
    }, async (client) => {
      await this.ledger.lockParkedOperationsForRun(client, request.runId);
      const run = await this.execution.getRunInTransaction(client, request.runId);
      if (!run) throw new OperatorActionError("NOT_FOUND", "Run not found.", 404);
      if (run.objective.tenantId !== context.tenantId || !["failed", "interrupted"].includes(run.status)) {
        throw new OperatorActionError("ACTION_REJECTED","Run is not recoverable for compensation reconciliation.",409,"run_not_recoverable_for_compensation");
      }
      const original = run.steps.find((item) => item.step.id === request.originalStepId);
      if (!original || original.status !== "succeeded") throw new OperatorActionError("ACTION_REJECTED","The original forward step is not durably successful.",409,"forward_step_not_succeeded");
      const key = `${run.id}:${request.originalStepId}:compensation`;
      const currentReceipt = await this.execution.getCapabilityReceiptInTransaction(client, key);
      const retryingKnownFailure = request.resolution.outcome === "retry" && currentReceipt?.status === "failed";
      if (!currentReceipt || currentReceipt.stepId !== `${request.originalStepId}::compensation` ||
          (!["started", "uncertain"].includes(currentReceipt.status) && !retryingKnownFailure)) {
        throw new OperatorActionError("ACTION_REJECTED","No reconcilable compensation receipt exists.",409,"compensation_receipt_not_reconcilable");
      }
      const expectedRunUpdatedAt = run.updatedAt;
      const event = createEvent(run,
        request.resolution.outcome === "retry" ? "saga.compensation.retry_authorized" : "saga.compensation.reconciled",
        request.originalStepId, context.principalId, request.resolution, currentReceipt.attempt, reason);
      const receipt = createReceipt(run, request.originalStepId, currentReceipt.attempt,
        request.resolution, expectedRunUpdatedAt, reason, true);
      const eventIds = await this.execution.reconcileCompensationReceiptInTransaction(client, event, receipt);
      if (request.resolution.outcome !== "failed") await this.ledger.wakeOperationsForRun(client, request.runId);
      return { status: 200, payload: {
        action: "reconcile_compensation", runId: run.id, subjectId: request.originalStepId,
        outcome: request.resolution.outcome, eventIds, updatedAt: run.updatedAt,
      } };
    });
  }

  private async executeReconciliation(context: OperatorContext, identity: {
    idempotencyKey: string; actionType: "reconcile_forward_step" | "reconcile_compensation";
    targetRunId: string; targetSubjectId: string; requestHash: string;
  }, operation: (client: TenantSqlClient) => Promise<OperatorActionResult>): Promise<OperatorActionResult> {
    return this.execution.withTransaction(async (client) => {
      const claim = await this.ledger.claim(client, {
        ...identity, principalId: context.principalId, requestSchemaVersion: 1,
      });
      if (claim.kind === "response_expired") {
        throw new OperatorActionError("IDEMPOTENCY_RESPONSE_EXPIRED", "The original response was redacted; this action will not be repeated.", 410);
      }
      if (claim.kind === "conflict") {
        throw new OperatorActionError("IDEMPOTENCY_KEY_CONFLICT", "This idempotency key belongs to a different operator action.", 409);
      }
      if (claim.kind === "replay" || claim.kind === "in_progress") return fromStoredResponse(claim.response);
      let result: OperatorActionResult;
      try {
        result = await operation(client);
      } catch (error) {
        if (!(error instanceof OperatorActionError) || error.code !== "ACTION_REJECTED") throw error;
        const event = await this.execution.appendOperatorActionEventInTransaction(client, {
          id: crypto.randomUUID(), runId: identity.targetRunId, type: "operator.action_rejected",
          occurredAt: new Date().toISOString(),
          actor: { type: "operator", id: context.principalId },
          subject: { type: "run", id: identity.targetRunId },
          payload: { operatorId: context.principalId, reasonCode: error.reasonCode ?? "operator_action_rejected" },
        });
        result = {
          status: error.status,
          payload: {
            action: identity.actionType, runId: identity.targetRunId,
            subjectId: identity.targetSubjectId, outcome: "rejected",
            eventIds: [event.id], updatedAt: event.occurredAt,
          },
        };
        await this.ledger.complete(client, identity.idempotencyKey, toStoredResponse(result), [event.id], "rejected");
        return result;
      }
      await this.ledger.complete(client, identity.idempotencyKey, toStoredResponse(result), result.payload.eventIds);
      return result;
    });
  }
}
