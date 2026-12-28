import { describe, expect, it } from "vitest";
import {
  INTAKE_SUBMISSION_RECONCILIATION_TRANSITIONS,
  assertCoreLookupMatchesIdentity,
  assertSubmissionReconciliationTransition,
  canTransitionSubmissionReconciliation,
  type IntakeSubmissionReconciliationIdentity,
} from "../src/intelligence/intake-submission-reconciliation-contracts.js";

const identity: IntakeSubmissionReconciliationIdentity = {
  principal: { tenantId: "tenant-a", principalId: "founder-a" },
  conversationId: "conversation-a",
  objectiveId: "objective-a",
  confirmationIdempotencyKey: "confirm-a",
  confirmedRevision: 4,
  draftHash: "a".repeat(64),
};

describe("GAP-014E submission reconciliation state machine", () => {
  it("allows only the declared transitions", () => {
    expect(canTransitionSubmissionReconciliation("not_started", "claimed")).toBe(true);
    expect(canTransitionSubmissionReconciliation("lookup_in_progress", "confirmed_submitted")).toBe(true);
    expect(canTransitionSubmissionReconciliation("lookup_in_progress", "outcome_unknown")).toBe(true);
    expect(canTransitionSubmissionReconciliation("confirmed_absent", "retry_scheduled")).toBe(true);
    expect(canTransitionSubmissionReconciliation("integrity_conflict", "claimed")).toBe(false);
    expect(canTransitionSubmissionReconciliation("confirmed_submitted", "claimed")).toBe(false);
    expect(() => assertSubmissionReconciliationTransition("confirmed_submitted", "claimed")).toThrow(
      "Invalid intake submission reconciliation transition",
    );
  });

  it("keeps unknown outcomes recoverable without treating them as absence", () => {
    expect(INTAKE_SUBMISSION_RECONCILIATION_TRANSITIONS.outcome_unknown).toEqual(["retry_scheduled", "claimed"]);
    expect(INTAKE_SUBMISSION_RECONCILIATION_TRANSITIONS.lookup_in_progress).toContain("confirmed_absent");
    expect(INTAKE_SUBMISSION_RECONCILIATION_TRANSITIONS.lookup_in_progress).toContain("outcome_unknown");
  });

  it("requires exact tenant, principal, objective and non-empty run identity", () => {
    expect(() => assertCoreLookupMatchesIdentity(identity, {
      status: "found", tenantId: "tenant-a", principalId: "founder-a",
      objectiveId: "objective-a", runId: "run-a",
    })).not.toThrow();
    expect(() => assertCoreLookupMatchesIdentity(identity, {
      status: "found", tenantId: "tenant-b", principalId: "founder-a",
      objectiveId: "objective-a", runId: "run-a",
    })).toThrow("does not match");
    expect(() => assertCoreLookupMatchesIdentity(identity, {
      status: "found", tenantId: "tenant-a", principalId: "founder-a",
      objectiveId: "objective-b", runId: "run-a",
    })).toThrow("does not match");
    expect(() => assertCoreLookupMatchesIdentity(identity, {
      status: "found", tenantId: "tenant-a", principalId: "founder-a",
      objectiveId: "objective-a", runId: " ",
    })).toThrow("does not match");
  });
});
