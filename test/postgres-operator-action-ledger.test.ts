import { describe, expect, it, vi } from "vitest";
import { PostgresOperatorActionLedger } from "../src/db/postgres-operator-action-ledger.js";
import type { TenantSqlClient } from "../src/db/postgres-tenant-transaction.js";

const identity = {
  idempotencyKey: "123e4567-e89b-42d3-a456-426614174000",
  actionType: "reconcile_forward_step" as const,
  principalId: "operator-a",
  targetRunId: "run-a",
  targetSubjectId: "step-a",
  requestSchemaVersion: 1,
  requestHash: "a".repeat(64),
};

function clientWithExisting(row: Record<string, unknown>) {
  const queries: string[] = [];
  return {
    queries,
    query: vi.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.includes("INSERT INTO ordinatio_operator_action_idempotency")) return { rows: [] };
      if (sql.includes("SELECT action_type,principal_id")) return { rows: [row] };
      return { rows: [] };
    }),
  };
}

describe("PostgresOperatorActionLedger replay precedence", () => {
  it("returns response-expired before comparing a changed request hash when the row is redacted", async () => {
    const client = clientWithExisting({
      action_type: "reconcile_forward_step", principal_id: "operator-a", target_run_id: "run-a",
      target_subject_id: "step-a", request_schema_version: 1, request_hash: "b".repeat(64),
      state: "completed", response_status: 200, response_payload: null,
      response_redacted_at: new Date(), operation_id: null,
    });
    const ledger = new PostgresOperatorActionLedger("tenant-a");
    const result = await ledger.claim(client as unknown as TenantSqlClient, identity);
    expect(result).toEqual({ kind: "response_expired" });
    expect(client.queries).toHaveLength(2);
  });

  it("returns a strict key conflict for a non-redacted row with a different request hash", async () => {
    const client = clientWithExisting({
      action_type: "reconcile_forward_step", principal_id: "operator-a", target_run_id: "run-a",
      target_subject_id: "step-a", request_schema_version: 1, request_hash: "b".repeat(64),
      state: "completed", response_status: 200, response_payload: { ok: true },
      response_redacted_at: null, operation_id: null,
    });
    const result = await new PostgresOperatorActionLedger("tenant-a").claim(client as unknown as TenantSqlClient, identity);
    expect(result).toEqual({ kind: "conflict" });
  });

  it("replays the complete stored response for a matching intact terminal row", async () => {
    const response = { action: "reconcile_forward_step", runId: "run-a", subjectId: "step-a",
      outcome: "completed", eventIds: ["event-1"], updatedAt: "2026-12-13T00:00:00.000Z" };
    const client = clientWithExisting({
      action_type: "reconcile_forward_step", principal_id: "operator-a", target_run_id: "run-a",
      target_subject_id: "step-a", request_schema_version: 1, request_hash: identity.requestHash,
      state: "completed", response_status: 200, response_payload: response,
      response_redacted_at: null, operation_id: null,
    });
    const result = await new PostgresOperatorActionLedger("tenant-a").claim(client as unknown as TenantSqlClient, identity);
    expect(result).toEqual({ kind: "replay", response: { status: 200, payload: response } });
  });
});
