import type { IntakePrincipal } from "./intake-contracts.js";

/**
 * GAP-014E reconciliation is deliberately separate from IntakeStatus.
 * A conversation remains submission_pending until a Core run is authoritatively
 * linked or a definitive safe failure is established.
 */
export type IntakeSubmissionReconciliationStatus =
  | "not_started"
  | "claimed"
  | "lookup_in_progress"
  | "confirmed_submitted"
  | "confirmed_absent"
  | "outcome_unknown"
  | "retry_scheduled"
  | "integrity_conflict";

export const INTAKE_SUBMISSION_RECONCILIATION_TRANSITIONS: Readonly<
  Record<IntakeSubmissionReconciliationStatus, readonly IntakeSubmissionReconciliationStatus[]>
> = Object.freeze({
  not_started: ["claimed"],
  claimed: ["claimed", "lookup_in_progress", "confirmed_submitted", "outcome_unknown", "integrity_conflict"],
  lookup_in_progress: ["claimed", "confirmed_submitted", "confirmed_absent", "outcome_unknown", "integrity_conflict"],
  confirmed_submitted: [],
  confirmed_absent: ["retry_scheduled"],
  outcome_unknown: ["retry_scheduled", "claimed"],
  retry_scheduled: ["claimed"],
  integrity_conflict: [],
});

export function canTransitionSubmissionReconciliation(
  from: IntakeSubmissionReconciliationStatus,
  to: IntakeSubmissionReconciliationStatus,
): boolean {
  return INTAKE_SUBMISSION_RECONCILIATION_TRANSITIONS[from].includes(to);
}

export function assertSubmissionReconciliationTransition(
  from: IntakeSubmissionReconciliationStatus,
  to: IntakeSubmissionReconciliationStatus,
): void {
  if (!canTransitionSubmissionReconciliation(from, to)) {
    throw new Error(`Invalid intake submission reconciliation transition: ${from} -> ${to}.`);
  }
}

export interface IntakeSubmissionReconciliationIdentity {
  principal: IntakePrincipal;
  conversationId: string;
  objectiveId: string;
  confirmationIdempotencyKey: string;
  confirmedRevision: number;
  draftHash: string;
}

export interface IntakeSubmissionReconciliationLease {
  ownerId: string;
  token: string;
  expiresAt: string;
}

export interface IntakeSubmissionReconciliationRecord extends IntakeSubmissionReconciliationIdentity {
  status: IntakeSubmissionReconciliationStatus;
  attempt: number;
  nextAttemptAt?: string;
  lease?: IntakeSubmissionReconciliationLease;
  /** Set only after authoritative Core lookup and exact identity verification. */
  coreRunId?: string;
  /** Stable machine-readable reason; never store secrets or raw provider output here. */
  reasonCode?: string;
  createdAt: string;
  updatedAt: string;
}

export type CoreObjectiveLookupResult =
  | { status: "found"; runId: string; tenantId: string; principalId: string; objectiveId: string }
  | { status: "absent"; authoritative: true }
  | { status: "unknown"; reasonCode: string }
  | { status: "conflict"; reasonCode: string };

/**
 * The lookup contract must be tenant/principal scoped and authoritative.
 * "absent" is meaningful only when authoritative=true; transport failures,
 * timeouts, and incomplete indexes must be represented as "unknown".
 */
export interface CoreObjectiveSubmissionLookup {
  findByObjectiveIdentity(identity: {
    tenantId: string;
    principalId: string;
    objectiveId: string;
  }): Promise<CoreObjectiveLookupResult>;
}

/** Durable store contract for lease-fenced reconciliation work. */
export interface IntakeSubmissionReconciliationStore {
  get(identity: Pick<IntakeSubmissionReconciliationIdentity, "principal" | "conversationId">):
    Promise<IntakeSubmissionReconciliationRecord | null>;
  /** Enumerate due work only inside the caller's trusted tenant/principal scope. */
  listDue(input: { principal: IntakePrincipal; now: string; limit: number }): Promise<IntakeSubmissionReconciliationIdentity[]>;
  claim(input: {
    identity: IntakeSubmissionReconciliationIdentity;
    workerId: string;
    now: string;
    leaseMs: number;
  }): Promise<{ record: IntakeSubmissionReconciliationRecord; lease: IntakeSubmissionReconciliationLease } | null>;
  transition(input: {
    identity: IntakeSubmissionReconciliationIdentity;
    expectedStatus: IntakeSubmissionReconciliationStatus;
    nextStatus: IntakeSubmissionReconciliationStatus;
    lease?: IntakeSubmissionReconciliationLease;
    now: string;
    nextAttemptAt?: string;
    coreRunId?: string;
    reasonCode?: string;
  }): Promise<IntakeSubmissionReconciliationRecord>;
}

/**
 * Only a verified Core run can complete intake. "absent" and "unknown" never
 * authorize an intake transition to submitted or a blind Core submission retry.
 */
export function assertCoreLookupMatchesIdentity(
  identity: IntakeSubmissionReconciliationIdentity,
  result: Extract<CoreObjectiveLookupResult, { status: "found" }>,
): void {
  if (result.tenantId !== identity.principal.tenantId ||
      result.principalId !== identity.principal.principalId ||
      result.objectiveId !== identity.objectiveId ||
      !result.runId.trim()) {
    throw new Error("Core objective lookup result does not match the pending submission identity.");
  }
}
