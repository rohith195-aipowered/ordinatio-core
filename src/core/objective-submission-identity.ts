import type { RunRecord } from "./types.js";

/** Trusted Core identity for one confirmed objective submission. */
export interface ObjectiveSubmissionIdentity {
  tenantId: string;
  principalId: string;
  objectiveId: string;
}
export type ObjectiveSubmissionLookup =
  | { outcome: "found"; run: RunRecord }
  | { outcome: "absent" }
  | { outcome: "conflict"; reason: "principal_mismatch" | "snapshot_identity_mismatch" };

export function validateObjectiveSubmissionIdentity(identity: ObjectiveSubmissionIdentity): void {
  if (![identity.tenantId, identity.principalId, identity.objectiveId].every((v) => typeof v === "string" && v.trim().length > 0)) {
    throw new Error("Tenant, principal, and objective identity are required for Core submission lookup.");
  }
}

/** Verify the complete identity in the persisted snapshot; never trust the SQL key alone. */
export function matchObjectiveSubmissionIdentity(run: RunRecord, identity: ObjectiveSubmissionIdentity): ObjectiveSubmissionLookup {
  if (run.objective.tenantId !== identity.tenantId || run.objective.id !== identity.objectiveId) {
    return { outcome: "conflict", reason: "snapshot_identity_mismatch" };
  }
  if (run.objective.requestedBy !== identity.principalId) {
    return { outcome: "conflict", reason: "principal_mismatch" };
  }
  return { outcome: "found", run };
}
