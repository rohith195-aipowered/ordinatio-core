import { describe, expect, it, vi } from "vitest";
import { createOperatorContext, OperatorRecoveryService } from "../src/core/operator-recovery.js";
import type { PostgresExecutionStore } from "../src/db/postgres-execution-store.js";
import type { PostgresOperatorActionLedger } from "../src/db/postgres-operator-action-ledger.js";
import type { RunRecord } from "../src/core/types.js";

const run: RunRecord = {
  schemaVersion: 1, id: "run-a",
  objective: { tenantId: "tenant-a", id: "objective-a", description: "test", successCriteria: [], requestedBy: "test" },
  plan: { objectiveId: "objective-a", rationale: "test", steps: [] },
  status: "interrupted", steps: [], createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z",
};
const context = createOperatorContext({ subject: "operator-a", tenantIds: ["tenant-a"] }, "tenant-a");

function createService(authorized = true, claimResult: unknown = { kind: "claimed" }, auditEvents: unknown[] = []) {
  const client = {};
  const execution = {
    tenantId: "tenant-a",
    withTransaction: vi.fn(async (operation: (client: object) => Promise<unknown>) => operation(client)),
    getRunInTransaction: vi.fn(async () => run),
    getRun: vi.fn(async () => run),
    listEventsPage: vi.fn(async () => ({ events: auditEvents, hasMore: false, nextAfterSequence: null })),
    appendOperatorActionEventInTransaction: vi.fn(async (_client: object, event: Record<string, unknown>) => ({ ...event, sequence: 8 })),
  };
  const ledger = {
    tenantId: "tenant-a",
    claim: vi.fn(async () => claimResult),
    getOperation: vi.fn(async () => ({
      operationId: "223e4567-e89b-42d3-a456-426614174000",
      actionType: "resume_saga" as const,
      targetRunId: "run-a",
      state: "completed" as const,
      responsePayload: { action: "resume_saga", operationId: "223e4567-e89b-42d3-a456-426614174000", runId: "run-a", state: "accepted" },
      responseStatus: 202,
      operationResultStatus: 200,
      operationResultPayload: { state: "completed" },
      resultEventIds: ["event-a"],
      availableAt: null,
    })),
    acceptOperation: vi.fn(async () => undefined),
    complete: vi.fn(async () => undefined),
    lockParkedOperationsForRun: vi.fn(async () => undefined),
    wakeOperationsForRun: vi.fn(async () => 0),
  };
  const authorizer = { authorize: vi.fn(async () => authorized) };
  const service = new OperatorRecoveryService(
    execution as unknown as PostgresExecutionStore,
    ledger as unknown as PostgresOperatorActionLedger,
    authorizer,
    "tenant-a",
  );
  return { service, execution, ledger, authorizer };
}

describe("OperatorRecoveryService saga resume admission", () => {
  it("authorizes operation status against the operation's owning run", async () => {
    const { service, ledger, authorizer } = createService();
    const result = await service.getSagaResumeOperationStatus(context, "223e4567-e89b-42d3-a456-426614174000");
    expect(result).toMatchObject({ operationId: "223e4567-e89b-42d3-a456-426614174000", runId: "run-a", state: "completed" });
    expect(ledger.getOperation).toHaveBeenCalledTimes(1);
    expect(authorizer.authorize).toHaveBeenCalledWith(context, "saga.resume", { runId: "run-a" });
  });

  it("denies operation status when the operator lacks access to its owning run", async () => {
    const { service, ledger, authorizer } = createService(false);
    await expect(service.getSagaResumeOperationStatus(context, "223e4567-e89b-42d3-a456-426614174000"))
      .rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
    expect(ledger.getOperation).toHaveBeenCalledTimes(1);
    expect(authorizer.authorize).toHaveBeenCalledWith(context, "saga.resume", { runId: "run-a" });
  });

  it("does not invoke resource authorization or disclose status for a missing operation", async () => {
    const { service, ledger, authorizer } = createService();
    ledger.getOperation.mockResolvedValueOnce(null as never);
    await expect(service.getSagaResumeOperationStatus(context, "missing-operation"))
      .rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    expect(authorizer.authorize).not.toHaveBeenCalled();
  });
  it("rejects a recovery projection store configured for another tenant", () => {
    const { execution, ledger, authorizer } = createService();
    const crossTenantProjection = { tenantId: "tenant-b" };
    expect(() => new OperatorRecoveryService(
      execution as unknown as PostgresExecutionStore,
      ledger as unknown as PostgresOperatorActionLedger,
      authorizer,
      "tenant-a",
      crossTenantProjection as never,
    )).toThrow(/trusted tenant/i);
  });

  it("authorizes before claiming and atomically persists operator audit plus stable accepted response", async () => {
    const { service, execution, ledger, authorizer } = createService();
    const result = await service.resumeSaga(context, {
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174000", runId: "run-a", reason: "resume after approved recovery",
    });
    expect(result.status).toBe(202);
    if (result.status !== 202) throw new Error("Expected an accepted saga-resume response.");
    expect(result.payload).toMatchObject({ action: "resume_saga", runId: "run-a", state: "accepted" });
    expect(authorizer.authorize).toHaveBeenCalledWith(context, "saga.resume", { runId: "run-a" });
    expect(execution.appendOperatorActionEventInTransaction).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({
        type: "operator.saga_resume_requested",
        actor: { type: "operator", id: "operator-a" },
        payload: expect.objectContaining({ operatorId: "operator-a", operationId: result.payload.operationId }),
      }),
    );
    expect(ledger.lockParkedOperationsForRun).toHaveBeenCalledWith(expect.anything(), "run-a");
    expect(ledger.wakeOperationsForRun).toHaveBeenCalledWith(expect.anything(), "run-a");
    expect(ledger.acceptOperation).toHaveBeenCalledWith(
      expect.anything(),
      "123e4567-e89b-42d3-a456-426614174000",
      result.payload.operationId,
      expect.objectContaining({ status: 202 }),
      [expect.any(String)],
    );
  });

  it("records an authorized saga-resume domain rejection without allocating an operation", async () => {
    const { service, execution, ledger } = createService();
    execution.getRunInTransaction.mockResolvedValue({ ...run, status: "succeeded" });
    const result = await service.resumeSaga(context, {
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174002", runId: "run-a", reason: "run already settled",
    });
    expect(result).toMatchObject({
      status: 409,
      payload: { action: "resume_saga", runId: "run-a", state: "rejected",
        reasonCode: "run_not_recoverable_for_saga_resume" },
    });
    expect(execution.appendOperatorActionEventInTransaction).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({
        type: "operator.action_rejected",
        actor: { type: "operator", id: "operator-a" },
        payload: { operatorId: "operator-a", reasonCode: "run_not_recoverable_for_saga_resume" },
      }),
    );
    expect(ledger.complete).toHaveBeenCalledWith(
      expect.anything(), "123e4567-e89b-42d3-a456-426614174002",
      expect.objectContaining({ status: 409 }), [expect.any(String)], "rejected",
    );
    expect(ledger.acceptOperation).not.toHaveBeenCalled();
    ledger.claim.mockResolvedValueOnce({
      kind: "replay", response: { status: 409, payload: result.payload as unknown as Record<string, unknown> },
    });
    const replayed = await service.resumeSaga(context, {
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174002", runId: "run-a", reason: "run already settled",
    });
    expect(replayed).toEqual(result);
    expect(execution.appendOperatorActionEventInTransaction).toHaveBeenCalledTimes(1);
    expect(ledger.complete).toHaveBeenCalledTimes(1);
  });

  it("does not inspect or claim an idempotency key when authorization is denied", async () => {
    const { service, execution, ledger } = createService(false);
    await expect(service.resumeSaga(context, {
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174000", runId: "run-a", reason: "resume",
    })).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
    expect(ledger.claim).not.toHaveBeenCalled();
    expect(execution.getRunInTransaction).not.toHaveBeenCalled();
  });

  it("returns bounded audit DTOs without exposing raw reasons, provider results, or response payloads", async () => {
    const event = {
      id: "audit-event", runId: "run-a", sequence: 7, type: "operator.reconciliation_recorded",
      occurredAt: "2026-12-13T00:00:00.000Z", actor: { type: "operator", id: "operator-a" },
      subject: { type: "run", id: "run-a" },
      payload: { attempt: 2, reasonCode: "operator_reconciliation", reason: "private operator narrative",
        result: { providerResponse: "sensitive" }, providerResponse: { token: "secret" } },
    };
    const { service } = createService(true, { kind: "claimed" }, [event]);
    const result = await service.getAuditTrail(context, "run-a", { limit: 10 });
    expect(result.entries[0]?.metadata).toEqual({ attempt: 2, reasonCode: "operator_reconciliation" });
    expect(result.entries[0]).not.toHaveProperty("payload");
    expect(result.entries[0]?.metadata).not.toHaveProperty("reason");
    await expect(service.getAuditTrail(context, "run-a", { limit: 101 })).rejects.toThrow(/limit/i);
  });

  it("persists an authorized domain rejection with a safe audit event and replay response", async () => {
    const { service, execution, ledger } = createService();
    const result = await service.reconcileForwardStep(context, {
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174001",
      runId: "run-a", stepId: "missing-step", reason: "step is no longer interrupted",
      resolution: { outcome: "failed" },
    });
    expect(result).toMatchObject({
      status: 409,
      payload: { action: "reconcile_forward_step", runId: "run-a", subjectId: "missing-step", outcome: "rejected" },
    });
    expect(execution.appendOperatorActionEventInTransaction).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({
        type: "operator.action_rejected",
        actor: { type: "operator", id: "operator-a" },
        payload: { operatorId: "operator-a", reasonCode: "step_not_interrupted" },
      }),
    );
    expect(ledger.complete).toHaveBeenCalledWith(
      expect.anything(), "123e4567-e89b-42d3-a456-426614174001",
      expect.objectContaining({ status: 409, payload: expect.objectContaining({ outcome: "rejected" }) }),
      [expect.any(String)], "rejected",
    );
  });

  it("authorizes audit reads before looking up the run", async () => {
    const { service, execution } = createService(false);
    await expect(service.getAuditTrail(context, "run-a")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(execution.getRun).not.toHaveBeenCalled();
    expect(execution.listEventsPage).not.toHaveBeenCalled();
  });

  it("replays the immutable accepted response without allocating another operation", async () => {
    const operationId = "223e4567-e89b-42d3-a456-426614174000";
    const { service, execution, ledger } = createService(true, {
      kind: "in_progress", operationId,
      response: { status: 202, payload: { action: "resume_saga", operationId, runId: "run-a", state: "accepted" } },
    });
    const result = await service.resumeSaga(context, {
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174000", runId: "run-a", reason: "resume",
    });
    expect(result).toEqual({
      status: 202, payload: { action: "resume_saga", operationId, runId: "run-a", state: "accepted" },
    });
    expect(execution.getRunInTransaction).not.toHaveBeenCalled();
    expect(execution.appendOperatorActionEventInTransaction).not.toHaveBeenCalled();
    expect(ledger.acceptOperation).not.toHaveBeenCalled();
    expect(ledger.lockParkedOperationsForRun).not.toHaveBeenCalled();
  });
});
