import type { IntentInterpretation, IntentJsonValue } from "./intent-contracts.js";

export const INTAKE_SCHEMA_VERSION = 1 as const;
export type IntakeStatus = "collecting" | "awaiting_confirmation" | "submission_pending" | "submitted" | "blocked" | "abandoned";
export type IntakeActor = "founder" | "assistant" | "system";
export type IntakeCommandType = "append_message" | "answer_question" | "correct_answer" | "update_interpretation" | "confirm_submission" | "block" | "abandon";
export type IntakeAnswerValue = string | number | boolean | string[] | Record<string, IntentJsonValue>;

export interface IntakePrincipal {
  /** Supplied by a verified host; never accepted from a founder command payload. */
  tenantId: string;
  /** Supplied by a verified host; never accepted from a founder command payload. */
  principalId: string;
}

export interface IntakeConversation {
  id: string;
  schemaVersion: typeof INTAKE_SCHEMA_VERSION;
  tenantId: string;
  principalId: string;
  status: IntakeStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
  submittedRunId?: string;
  submittedObjectiveId?: string;
  blockedCode?: string;
}

export interface IntakeTurn {
  id: string;
  conversationId: string;
  sequence: number;
  actor: IntakeActor;
  kind: "message" | "answer" | "correction" | "clarification" | "review" | "system";
  content?: string;
  questionId?: string;
  answer?: IntakeAnswerValue;
  supersedesTurnId?: string;
  idempotencyKey: string;
  createdAt: string;
}

export interface ClarificationAnswer {
  questionId: string;
  value: IntakeAnswerValue;
  /** This is provenance, not authority; the trusted adapter derives it from the authenticated command actor. */
  provenance: "founder";
  sourceTurnId: string;
}

export interface IntakeConflict {
  id: string;
  description: string;
  factIds: string[];
  resolvedByTurnId?: string;
}

export interface IntakeObjectiveReview {
  goal: string;
  desiredOutcomes: string[];
  userStatedFacts: Array<{ id: string; key: string; value: IntentJsonValue; sourceTurnIds: string[] }>;
  inferredAssumptions: Array<{ id: string; statement: string; rationale: string; requiresConfirmation: boolean }>;
  constraints: string[];
  unresolvedRisks: string[];
  draftHash: string;
}

export interface IntakeSnapshot {
  schemaVersion: typeof INTAKE_SCHEMA_VERSION;
  revision: number;
  interpretation?: IntentInterpretation;
  activeQuestionIds: string[];
  answeredQuestionIds: string[];
  unresolvedConflicts: IntakeConflict[];
  answers: ClarificationAnswer[];
  review?: IntakeObjectiveReview;
}

export interface IntakeCommand<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  idempotencyKey: string;
  expectedRevision: number;
  type: IntakeCommandType;
  payload: TPayload;
}

export interface IntakeReadiness {
  ready: boolean;
  blockers: string[];
}

/** Deterministic transition policy. Model output alone never authorizes a transition. */
export const INTAKE_TRANSITIONS: Readonly<Record<IntakeStatus, readonly IntakeStatus[]>> = Object.freeze({
  collecting: ["collecting", "awaiting_confirmation", "abandoned"],
  awaiting_confirmation: ["collecting", "submission_pending", "abandoned"],
  submission_pending: ["submitted", "blocked", "abandoned"],
  submitted: [],
  blocked: [],
  abandoned: [],
});

export function canTransitionIntake(from: IntakeStatus, to: IntakeStatus): boolean {
  return INTAKE_TRANSITIONS[from].includes(to);
}

export function assertIntakeTransition(from: IntakeStatus, to: IntakeStatus): void {
  if (!canTransitionIntake(from, to)) {
    throw new Error(`Invalid intake transition: ${from} -> ${to}.`);
  }
}

export function evaluateIntakeReadiness(
  interpretation: IntentInterpretation | undefined,
  answers: readonly ClarificationAnswer[],
  unresolvedConflicts: readonly IntakeConflict[],
): IntakeReadiness {
  const blockers: string[] = [];
  if (!interpretation) blockers.push("interpretation_missing");
  if (unresolvedConflicts.some((conflict) => !conflict.resolvedByTurnId)) blockers.push("unresolved_conflicts");
  if (interpretation?.status === "needs_clarification") {
    const answered = new Set(answers.map((answer) => answer.questionId));
    for (const question of interpretation.questions) {
      if (question.required && !answered.has(question.id)) blockers.push(`required_question:${question.id}`);
    }
    if (interpretation.conflicts.length > 0 && unresolvedConflicts.length === 0) blockers.push("conflict_resolution_missing");
  }
  if (interpretation?.status === "ready_for_objective" &&
      interpretation.assumptions.some((assumption) => assumption.requiresConfirmation)) {
    blockers.push("assumption_confirmation_required");
  }
  return { ready: blockers.length === 0, blockers: [...new Set(blockers)] };
}

export interface IntakeSessionStore {
  createConversation(principal: IntakePrincipal, options?: { conversationId?: string; startRequestHash?: string }): Promise<IntakeConversation>;
  getConversation(principal: IntakePrincipal, conversationId: string): Promise<IntakeConversation | null>;
  getSnapshot(principal: IntakePrincipal, conversationId: string): Promise<IntakeSnapshot | null>;
  listTurns(principal: IntakePrincipal, conversationId: string): Promise<IntakeTurn[]>;
  applyCommand(input: {
    principal: IntakePrincipal;
    conversationId: string;
    command: IntakeCommand;
    nextStatus: IntakeStatus;
    snapshot: IntakeSnapshot;
    turn?: Omit<IntakeTurn, "id" | "conversationId" | "sequence" | "createdAt" | "idempotencyKey"> & { id?: string };
    submittedRunId?: string;
    submittedObjectiveId?: string;
    blockedCode?: string;
  }): Promise<
    | { outcome: "applied" | "replayed"; result: { conversation: IntakeConversation; turn?: IntakeTurn } }
    | { outcome: "conflict"; currentRevision: number }
    | { outcome: "not_found" }
  >;
  deleteConversation(principal: IntakePrincipal, conversationId: string): Promise<boolean>;
}
