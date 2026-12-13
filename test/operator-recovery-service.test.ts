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

function createService(authorized = true, claimResult: unknown = { kind: "claimed" }) {
  const client = {};
  const execution = {
    tenantId: "tenant-a",
    withTransaction: vi.fn(async (operation: (client: object) => Promise<unknown>) => operation(client)),
    getRunInTransaction: vi.fn(async () => run),
    appendOperatorActionEventInTransaction: vi.fn(async (_client: object, event: Record<string, unknown>) => ({ ...event, sequence: 8 })),
  };
  const ledger = {
    tenantId: "tenant-a",
    claim: vi.fn(async () => claimResult),
    acceptOperation: vi.fn(async () => undefined),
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
  it("authorizes before claiming and atomically persists operator audit plus stable accepted response", async () => {
    const { service, execution, ledger, authorizer } = createService();
    const result = await service.resumeSaga(context, {
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174000", runId: "run-a", reason: "resume after approved recovery",
    });
    expect(result.status).toBe(202);
    expect(result.payload).toMatchObject({ action: "resume_saga", runId: "run-a", state: "accepted" });
    expect(authorizer.authorize).toHaveBeenCalledWith(context, "saga.resume", { runId: "run-a" });
    expect(execution.appendOperatorActionEventInTransaction).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({
        type: "operator.saga_resume_requested",
        actor: { type: "operator", id: "operator-a" },
        payload: expect.objectContaining({ operatorId: "operator-a", operationId: result.payload.operationId }),
      }),
    );
    expect(ledger.acceptOperation).toHaveBeenCalledWith(
      expect.anything(),
      "123e4567-e89b-42d3-a456-426614174000",
      result.payload.operationId,
      expect.objectContaining({ status: 202 }),
      [expect.any(String)],
    );
  });

  it("does not inspect or claim an idempotency key when authorization is denied", async () => {
    const { service, execution, ledger } = createService(false);
    await expect(service.resumeSaga(context, {
      idempotencyKey: "123e4567-e89b-42d3-a456-426614174000", runId: "run-a", reason: "resume",
    })).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
    expect(ledger.claim).not.toHaveBeenCalled();
    expect(execution.getRunInTransaction).not.toHaveBeenCalled();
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
  });
});
