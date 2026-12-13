import { beforeEach, describe, expect, it, vi } from "vitest";
import { OperatorSagaResumeWorker } from "../src/core/operator-saga-resume-worker.js";
import type { PostgresExecutionStore } from "../src/db/postgres-execution-store.js";
import type { PostgresOperatorActionLedger } from "../src/db/postgres-operator-action-ledger.js";
import type { SagaCompensationResult } from "../src/core/saga.js";

const resume = vi.hoisted(() => vi.fn());
vi.mock("../src/core/control-plane.js", () => ({ resumeSagaCompensation: resume }));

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
    listRunnableOperations: vi.fn(async () => [operation.operationId]),
  };
  resume.mockImplementation(async (_store: unknown, request: Record<string, unknown>) => {
    events.push({
      id: "saga-start-event", runId: "run-a", sequence: events.length + 1, type: "saga.started",
      payload: { operationId: request.operationId, trigger: "operator_reconciliation" },
    });
    events.push({
      id: "saga-completed-event", runId: "run-a", sequence: events.length + 1, type: "saga.completed",
      payload: { status: "compensated" },
    });
    return result;
  });
  const worker = new OperatorSagaResumeWorker(
    execution as unknown as PostgresExecutionStore,
    ledger as unknown as PostgresOperatorActionLedger,
    {} as never,
    "tenant-a",
    5000,
  );
  return { worker, execution, ledger, operation, events };
}

describe("OperatorSagaResumeWorker", () => {
  beforeEach(() => resume.mockReset());

  it("runs the saga under a worker identity and completes only the matching fenced operation", async () => {
    const { worker, ledger, operation, events } = setup();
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
    const { worker, ledger, operation } = setup([
      { id: "saga-start-event", runId: "run-a", sequence: 4, type: "saga.started", payload: { operationId } },
      { id: "saga-completed-event", runId: "run-a", sequence: 5, type: "saga.completed", payload: { status: "compensated" } },
    ]);
    const result = await worker.processOperation(operationId, "host-worker-b");
    expect(result).toMatchObject({ state: "completed", operationId });
    expect(resume).not.toHaveBeenCalled();
    expect(ledger.completeOperation).toHaveBeenCalled();
  });

  it("parks nonterminal saga outcomes until an operator reconciliation wakes the operation", async () => {
    const { worker, ledger, operation } = setup([], {
      status: "interrupted", compensatedStepIds: [], skippedReadOnlyStepIds: [],
    });
    const result = await worker.processOperation(operation.operationId, "host-worker-c");
    expect(result).toEqual({ state: "awaiting_recovery", operationId: operation.operationId, sagaStatus: "interrupted" });
    expect(ledger.blockOperation).toHaveBeenCalledWith(expect.anything(), operation.idempotencyKey, "host-worker-c", 3);
    expect(ledger.completeOperation).not.toHaveBeenCalled();
  });
});
