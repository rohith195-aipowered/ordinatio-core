import { resumeSagaCompensation } from "./control-plane.js";
import type { SagaCompensationResult } from "./saga.js";
import type { PostgresExecutionStore } from "../db/postgres-execution-store.js";
import type { PostgresOperatorActionLedger } from "../db/postgres-operator-action-ledger.js";

export type OperatorSagaResumeDependencies = Parameters<typeof resumeSagaCompensation>[2];
export type SagaResumeWorkerResult =
  | { state: "claimed"; operationId: string; claimGeneration: number }
  | { state: "busy" | "not_found" | "already_terminal"; operationId: string }
  | { state: "completed"; operationId: string; result: SagaCompensationResult }
  | { state: "awaiting_recovery"; operationId: string; sagaStatus: SagaCompensationResult["status"] }
  | { state: "lease_lost" | "blocked_for_recovery" | "retry_scheduled"; operationId: string };

/**
 * Durable worker for operator-accepted saga resume operations.
 * The operation lease fences ledger completion; the existing run lease and
 * capability receipts fence actual compensation execution and provider replay.
 */
export class OperatorSagaResumeWorker {
  constructor(
    private readonly execution: PostgresExecutionStore,
    private readonly ledger: PostgresOperatorActionLedger,
    private readonly dependencies: OperatorSagaResumeDependencies,
    readonly tenantId: string,
    private readonly operationLeaseMs = 60_000,
    private readonly resumeSaga: typeof resumeSagaCompensation = resumeSagaCompensation,
  ) {
    if (!tenantId.trim() || execution.tenantId !== tenantId || ledger.tenantId !== tenantId) {
      throw new Error("Saga resume worker, execution store, and ledger must share one trusted tenant.");
    }
    if (!Number.isSafeInteger(operationLeaseMs) || operationLeaseMs < 1000 || operationLeaseMs > 600000) {
      throw new Error("Operation lease must be between 1000 and 600000 milliseconds.");
    }
  }

  async processNext(workerId: string, limit = 10): Promise<SagaResumeWorkerResult[]> {
    if (!workerId.trim()) throw new Error("A host-configured worker identity is required.");
    const operationIds = await this.execution.withTransaction(async (client) => {
      await this.ledger.wakeCompletedOperations(client);
      return this.ledger.listRunnableOperations(client, limit);
    });
    const results: SagaResumeWorkerResult[] = [];
    for (const operationId of operationIds) results.push(await this.processOperation(operationId, workerId));
    return results;
  }

  async processOperation(operationId: string, workerId: string): Promise<SagaResumeWorkerResult> {
    if (!operationId.trim() || !workerId.trim()) throw new Error("Operation and host worker identities are required.");
    const claim = await this.execution.withTransaction(async (client) => {
      const existing = await this.ledger.getOperation(client, operationId);
      if (!existing || existing.actionType !== "resume_saga") return { kind: "not_found" as const };
      if (existing.state !== "in_progress") return { kind: "terminal" as const, existing };
      const generation = await this.ledger.claimOperation(client, existing.idempotencyKey, workerId, this.operationLeaseMs);
      if (generation === null) return { kind: "busy" as const };
      const current = await this.ledger.getOperation(client, operationId);
      if (!current) throw new Error("Claimed saga operation disappeared.");
      return { kind: "claimed" as const, operation: current, generation };
    });
    if (claim.kind === "not_found") return { state: "not_found", operationId };
    if (claim.kind === "busy") return { state: "busy", operationId };
    if (claim.kind === "terminal") return { state: "already_terminal", operationId };
    const operation = claim.operation;
    const generation = claim.generation;
    let leaseLost = false;
    let renewalPending = false;
    let attemptStartSequence: number | null = null;
    const heartbeat = setInterval(() => {
      if (renewalPending || leaseLost) return;
      renewalPending = true;
      void this.execution.withTransaction((client) =>
        this.ledger.renewOperationLease(client, operation.idempotencyKey, workerId, generation, this.operationLeaseMs),
      ).then((renewed) => { if (!renewed) leaseLost = true; })
        .catch(() => { leaseLost = true; })
        .finally(() => { renewalPending = false; });
    }, Math.max(500, Math.floor(this.operationLeaseMs / 3)));

    try {
      const priorEvents = await this.execution.listEvents(operation.targetRunId);
      attemptStartSequence = priorEvents.reduce((max, event) => Math.max(max, event.sequence), 0);
      const priorStart = priorEvents.find((event) =>
        event.type === "saga.started" && event.payload?.operationId === operationId,
      );
      const priorCompletion = priorStart
        ? priorEvents.find((event) => event.sequence > priorStart.sequence && event.type === "saga.completed" && event.payload?.operationId === operationId && event.payload?.status === "compensated")
        : undefined;
      if (priorCompletion) {
        const eventIds = priorEvents.filter((event) => event.sequence >= priorStart!.sequence && event.sequence <= priorCompletion.sequence).map((event) => event.id);
        const compensatedStepIds = Array.isArray(priorCompletion.payload?.compensatedStepIds)
          ? priorCompletion.payload.compensatedStepIds.filter((id): id is string => typeof id === "string")
          : [];
        const skippedReadOnlyStepIds = Array.isArray(priorCompletion.payload?.skippedReadOnlyStepIds)
          ? priorCompletion.payload.skippedReadOnlyStepIds.filter((id): id is string => typeof id === "string")
          : [];
        const response = {
          status: 200,
          payload: {
            action: "resume_saga", operationId, runId: operation.targetRunId,
            state: "completed", sagaStatus: "compensated", compensatedStepIds, skippedReadOnlyStepIds,
          },
        };
        const finalized = await this.execution.withTransaction((client) =>
          this.ledger.completeOperation(client, operation.idempotencyKey, workerId, generation,
            { status: response.status, payload: response.payload }, eventIds),
        );
        return finalized ? { state: "completed", operationId, result: {
          status: "compensated", compensatedStepIds, skippedReadOnlyStepIds,
        } } : { state: "lease_lost", operationId };
      }

      const result = await this.resumeSaga(this.execution, {
        runId: operation.targetRunId,
        workerId,
        operatorId: operation.principalId,
        operationId,
      }, this.dependencies);
      if (leaseLost) return { state: "lease_lost", operationId };
      const events = await this.execution.listEvents(operation.targetRunId);
      const start = events.find((event) =>
        event.type === "saga.started" && event.payload?.operationId === operationId,
      );
      const terminalEvent = events.find((event) => event.sequence > (start?.sequence ?? Number.MAX_SAFE_INTEGER) &&
        ["saga.completed","saga.failed","saga.interrupted","saga.rejected"].includes(event.type) && event.payload?.operationId === operationId && event.payload?.status === "compensated");
      if (result.status === "compensated" && (!start || !terminalEvent || terminalEvent.type !== "saga.completed")) {
        throw new Error("A compensated saga must have a durable, operation-correlated saga.completed event before its operator operation can close.");
      }
      const eventIds = start && terminalEvent
        ? events.filter((event) => event.sequence >= start.sequence && event.sequence <= terminalEvent.sequence).map((event) => event.id)
        : operation.resultEventIds;
      if (result.status !== "compensated") {
        const parked = await this.execution.withTransaction((client) =>
          this.ledger.blockOperation(client, operation.idempotencyKey, workerId, generation, attemptStartSequence ?? 0),
        );
        return parked
          ? { state: "awaiting_recovery", operationId, sagaStatus: result.status }
          : { state: "lease_lost", operationId };
      }
      const response = {
        status: 200,
        payload: {
          action: "resume_saga", operationId, runId: operation.targetRunId,
          state: "completed", sagaStatus: result.status,
          compensatedStepIds: result.compensatedStepIds,
          skippedReadOnlyStepIds: result.skippedReadOnlyStepIds,
        },
      };
      const finalized = await this.execution.withTransaction((client) =>
        this.ledger.completeOperation(client, operation.idempotencyKey, workerId, generation,
          { status: response.status, payload: response.payload }, eventIds),
      );
      return finalized ? { state: "completed", operationId, result } : { state: "lease_lost", operationId };
    } catch {
      if (leaseLost) return { state: "lease_lost", operationId };
      const persisted = await this.execution.withTransaction((client) =>
        attemptStartSequence === null
          ? this.ledger.releaseOperationLease(client, operation.idempotencyKey, workerId, generation)
          : this.ledger.blockOperation(client, operation.idempotencyKey, workerId, generation, attemptStartSequence),
      ).catch(() => false);
      if (!persisted) return { state: "lease_lost", operationId };
      return attemptStartSequence === null
        ? { state: "retry_scheduled", operationId }
        : { state: "blocked_for_recovery", operationId };
    } finally {
      clearInterval(heartbeat);
    }
  }
}
