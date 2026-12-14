import { describe, expect, it, vi } from "vitest";
import { OperatorSagaResumeWorker } from "../src/core/operator-saga-resume-worker.js";
import type { PostgresExecutionStore } from "../src/db/postgres-execution-store.js";
import type { PostgresOperatorActionLedger } from "../src/db/postgres-operator-action-ledger.js";
import type { SagaCompensationResult } from "../src/core/saga.js";

function setup(initialEvents: Array<Record<string, unknown>> = [], result: SagaCompensationResult = {
  status: "compensated" as const, compensatedStepIds: ["step-a"], skippedReadOnlyStepIds: [],
}) {
  const events = [...initialEvents];
  const execution = {
    tenantId: "tenant-a",
    withTransaction: vi.fn(async (operation: (client: object) => Promise<unknown>) => operation({})),
    listEvents: vi.fn(async () => events),
  };
  const operation = {
    operationId: "223e4567-e89b-42d3-a456-426614174000",
    idempotencyKey: "123e4567-e89b-42d3-a456-426614174000",
    actionType: "resume_saga" as const, principalId: "operator-a", targetRunId: "run-a",
    targetSubjectId: null, state: "in_progress" as const, responseStatus: 202,
    responsePayload: { action: "resume_saga", operationId: "223e4567-e89b-42d3-a456-426614174000", runId: "run-a", state: "accepted" },
    operationResultStatus: null, operationResultPayload: null, claimGeneration: 2,
    resultEventIds: ["operator-request-event"], availableAt: new Date().toISOString(),
  };
  const ledger = {
    tenantId: "tenant-a",
    getOperation: vi.fn(async () => operation),
    claimOperation: vi.fn(async () => 3),
    renewOperationLease: vi.fn(async () => true),
    completeOperation: vi.fn(async () => true),
    blockOperation: vi.fn(async () => true),
    releaseOperationLease: vi.fn(async () => true),
    listRunnableOperations: vi.fn(async () => [operation.operationId]),
    wakeCompletedOperations: vi.fn(async () => 0),
  };
  const nextSequence = () => Math.max(0, ...events.map((event) => typeof event.sequence === "number" ? event.sequence : 0)) + 1;
  const resume = vi.fn(async (_store: unknown, request: Record<string, unknown>) => {
    events.push({
      id: "saga-start-event", runId: "run-a", sequence: nextSequence(), type: "saga.started",
      payload: { operationId: request.operationId, trigger: "operator_reconciliation" },
    });
    events.push({
      id: result.status === "compensated" ? "saga-completed-event" : "saga-interrupted-event",
      runId: "run-a", sequence: nextSequence(),
      type: result.status === "compensated" ? "saga.completed" : "saga.interrupted",
      payload: { status: result.status, operationId: request.operationId },
    });
    return result;
  });
  const worker = new OperatorSagaResumeWorker(
    execution as unknown as PostgresExecutionStore,
    ledger as unknown as PostgresOperatorActionLedger,
    {} as never,
    "tenant-a",
    5000,
    resume as never,
  );
  return { worker, execution, ledger, operation, events, resume };
}

describe("OperatorSagaResumeWorker", () => {
  it("sweeps late saga completions before selecting runnable operations", async () => {
    const { worker, ledger } = setup();
    await worker.processNext("host-worker-sweep", 10);
    expect(ledger.wakeCompletedOperations).toHaveBeenCalledTimes(1);
    expect(ledger.wakeCompletedOperations.mock.invocationCallOrder[0])
      .toBeLessThan(ledger.listRunnableOperations.mock.invocationCallOrder[0]!);
  });

  it("runs the saga under a worker identity and completes only the matching fenced operation", async () => {
    const { worker, ledger, operation, events, resume } = setup();
    const result = await worker.processOperation(operation.operationId, "host-worker-a");
    expect(result).toMatchObject({ state: "completed", operationId: operation.operationId });
    expect(resume).toHaveBeenCalledWith(expect.anything(), {
      runId: "run-a", workerId: "host-worker-a", operatorId: "operator-a", operationId: operation.operationId,
    }, {});
    expect(ledger.completeOperation).toHaveBeenCalledWith(
      expect.anything(), operation.idempotencyKey, "host-worker-a", 3,
      expect.objectContaining({ status: 200, payload: expect.objectContaining({ state: "completed" }) }),
      expect.arrayContaining(["saga-start-event", "saga-completed-event"]),
    );
    expect(events).toHaveLength(2);
  });

  it("finalizes a saga that committed before a worker crash without invoking compensation again", async () => {
    const operationId = "223e4567-e89b-42d3-a456-426614174000";
    const { worker, ledger, operation, resume } = setup([
      { id: "saga-start-event", runId: "run-a", sequence: 4, type: "saga.started", payload: { operationId } },
      { id: "saga-completed-event", runId: "run-a", sequence: 5, type: "saga.completed", payload: { status: "compensated", operationId, compensatedStepIds: ["step-a"], skippedReadOnlyStepIds: ["read-only"] } },
    ]);
    const result = await worker.processOperation(operationId, "host-worker-b");
    expect(result).toMatchObject({ state: "completed", operationId, result: { status: "compensated", compensatedStepIds: ["step-a"], skippedReadOnlyStepIds: ["read-only"] } });
    expect(resume).not.toHaveBeenCalled();
    expect(ledger.completeOperation).toHaveBeenCalled();
  });

  it("re-enters an unfinished operation with the same durable operation ID after a worker crash", async () => {
    const operationId = "223e4567-e89b-42d3-a456-426614174000";
    const { worker, operation, resume } = setup([
      { id: "saga-start-event", runId: "run-a", sequence: 4, type: "saga.started",
        payload: { operationId, trigger: "operator_reconciliation" } },
    ]);
    const result = await worker.processOperation(operationId, "host-worker-recovery");
    expect(result).toMatchObject({ state: "completed", operationId });
    expect(resume).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      runId: operation.targetRunId, operationId,
    }), {});
  });

  it("does not mistake another operation's saga completion for this operation's completion", async () => {
    const operationId = "223e4567-e89b-42d3-a456-426614174000";
    const { worker, resume } = setup([
      { id: "saga-start-event", runId: "run-a", sequence: 4, type: "saga.started", payload: { operationId } },
      { id: "other-saga-completed", runId: "run-a", sequence: 5, type: "saga.completed",
        payload: { operationId: "another-operation", status: "compensated" } },
    ], { status: "interrupted", compensatedStepIds: [], skippedReadOnlyStepIds: [] });
    const result = await worker.processOperation(operationId, "host-worker-correlation");
    expect(result).toMatchObject({ state: "awaiting_recovery", operationId });
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("releases the operation lease when failure occurs before the journal checkpoint is read", async () => {
    const { worker, execution, ledger, operation } = setup();
    execution.listEvents.mockRejectedValueOnce(new Error("temporary journal read failure"));
    const result = await worker.processOperation(operation.operationId, "host-worker-read-failure");
    expect(result).toEqual({ state: "retry_scheduled", operationId: operation.operationId });
    expect(ledger.releaseOperationLease).toHaveBeenCalledWith(
      expect.anything(), operation.idempotencyKey, "host-worker-read-failure", 3,
    );
    expect(ledger.blockOperation).not.toHaveBeenCalled();
  });

  it("parks nonterminal saga outcomes until an operator reconciliation wakes the operation", async () => {
    const { worker, ledger, operation } = setup([], {
      status: "interrupted", compensatedStepIds: [], skippedReadOnlyStepIds: [],
    });
    const result = await worker.processOperation(operation.operationId, "host-worker-c");
    expect(result).toEqual({ state: "awaiting_recovery", operationId: operation.operationId, sagaStatus: "interrupted" });
    expect(ledger.blockOperation).toHaveBeenCalledWith(expect.anything(), operation.idempotencyKey, "host-worker-c", 3, expect.any(Number));
    expect(ledger.completeOperation).not.toHaveBeenCalled();
  });
});
