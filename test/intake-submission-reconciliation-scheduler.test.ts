import { describe, expect, it, vi } from "vitest";
import { IntakeSubmissionReconciliationScheduler } from "../src/intelligence/intake-submission-reconciliation-scheduler.js";
import type { IntakePrincipal } from "../src/intelligence/intake-contracts.js";
import type {
  IntakeSubmissionReconciliationIdentity,
  IntakeSubmissionReconciliationStore,
} from "../src/intelligence/intake-submission-reconciliation-contracts.js";

const principal: IntakePrincipal = { tenantId: "tenant-a", principalId: "founder-a" };
const identity = (conversationId: string): IntakeSubmissionReconciliationIdentity => ({
  principal, conversationId, objectiveId: `objective-${conversationId}`,
  confirmationIdempotencyKey: `confirm-${conversationId}`, confirmedRevision: 4,
  draftHash: "a".repeat(64),
});

describe("IntakeSubmissionReconciliationScheduler", () => {
  it("discovers and processes due identities in the trusted owner scope", async () => {
    const listDue = vi.fn().mockResolvedValue([identity("conversation-1"), identity("conversation-2")]);
    const store = { listDue } as unknown as IntakeSubmissionReconciliationStore;
    const reconcile = vi.fn()
      .mockResolvedValueOnce({ outcome: "submitted", runId: "run-1" })
      .mockResolvedValueOnce({ outcome: "retry_scheduled", nextAttemptAt: "2026-12-28T10:00:00.000Z" });
    const scheduler = new IntakeSubmissionReconciliationScheduler({
      store, runtime: { reconcile }, now: () => new Date("2026-12-28T09:00:00.000Z"), batchSize: 10,
    });

    const result = await scheduler.runOnce(principal);

    expect(listDue).toHaveBeenCalledWith({
      principal, now: "2026-12-28T09:00:00.000Z", limit: 10,
    });
    expect(reconcile).toHaveBeenNthCalledWith(1, identity("conversation-1"));
    expect(reconcile).toHaveBeenNthCalledWith(2, identity("conversation-2"));
    expect(result).toEqual({
      discovered: 2, processed: 2, submitted: 1, retryScheduled: 1,
      unknown: 0, conflicts: 0, idle: 0,
    });
  });

  it("rejects invalid batch sizes and does not start unbounded work", () => {
    const store = { listDue: vi.fn() } as unknown as IntakeSubmissionReconciliationStore;
    expect(() => new IntakeSubmissionReconciliationScheduler({
      store, runtime: { reconcile: vi.fn() }, batchSize: 501,
    })).toThrow(/batchSize/);
    expect(store.listDue).not.toHaveBeenCalled();
  });
});
