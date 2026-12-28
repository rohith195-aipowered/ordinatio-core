import { describe, expect, it } from "vitest";
import { matchObjectiveSubmissionIdentity, validateObjectiveSubmissionIdentity } from "../src/core/objective-submission-identity.js";
import type { RunRecord } from "../src/core/types.js";

const identity = { tenantId: "tenant-a", principalId: "founder-a", objectiveId: "objective-a" };
const run: RunRecord = {
  schemaVersion: 1, id: "run-a",
  objective: { tenantId: "tenant-a", id: "objective-a", requestedBy: "founder-a", description: "x", successCriteria: [] },
  plan: { objectiveId: "objective-a", rationale: "x", steps: [] },
  status: "planned", steps: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("Core objective submission identity", () => {
  it("requires all identity dimensions", () => {
    expect(() => validateObjectiveSubmissionIdentity(identity)).not.toThrow();
    expect(() => validateObjectiveSubmissionIdentity({ ...identity, principalId: " " })).toThrow();
  });
  it("accepts only an exact tenant, principal, and objective match", () => {
    expect(matchObjectiveSubmissionIdentity(run, identity)).toEqual({ outcome: "found", run });
    expect(matchObjectiveSubmissionIdentity(run, { ...identity, principalId: "other" })).toEqual({ outcome: "conflict", reason: "principal_mismatch" });
    expect(matchObjectiveSubmissionIdentity(run, { ...identity, tenantId: "other" })).toEqual({ outcome: "conflict", reason: "snapshot_identity_mismatch" });
    expect(matchObjectiveSubmissionIdentity(run, { ...identity, objectiveId: "other" })).toEqual({ outcome: "conflict", reason: "snapshot_identity_mismatch" });
  });
});
