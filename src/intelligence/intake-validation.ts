import { canonicalJson } from "../core/plan-validator.js";
import type { IntakeCommand, IntakeConversation, IntakePrincipal, IntakeSnapshot, IntakeTurn } from "./intake-contracts.js";
import { INTAKE_SCHEMA_VERSION } from "./intake-contracts.js";
import { validateIntentInterpretation } from "./intent-validation.js";

export class IntakeContractValidationError extends Error {
  constructor(message: string) { super(message); this.name = "IntakeContractValidationError"; }
}
function fail(message: string): never { throw new IntakeContractValidationError(message); }
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
function str(value: unknown, label: string, max = 512): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail(`${label} must be a non-empty string up to ${max} characters.`);
}
function integer(value: unknown, label: string, min = 0): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < min) fail(`${label} must be a safe integer >= ${min}.`);
}
function timestamp(value: unknown, label: string): asserts value is string {
  str(value, label, 40);
  if (!Number.isFinite(Date.parse(value))) fail(`${label} must be an ISO-compatible timestamp.`);
};
const exact = (value: Record<string, unknown>, allowed: string[], label: string) => {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) fail(`${label} contains unsupported fields: ${extra.join(", ")}.`);
}
function boundedJson(value: unknown, label: string, maxBytes = 256 * 1024): void {
  let json: string;
  try { json = canonicalJson(value); } catch { fail(`${label} must be plain bounded JSON data.`); }
  if (Buffer.byteLength(json!, "utf8") > maxBytes) fail(`${label} exceeds ${maxBytes} bytes.`);
}

export function validateIntakePrincipal(value: unknown): asserts value is IntakePrincipal {
  if (!isRecord(value)) fail("Trusted intake principal must be an object.");
  exact(value, ["tenantId", "principalId"], "Trusted intake principal");
  str(value.tenantId, "tenantId", 256); str(value.principalId, "principalId", 256);
}

export function validateIntakeConversation(value: unknown): asserts value is IntakeConversation {
  if (!isRecord(value)) fail("Intake conversation must be an object.");
  exact(value, ["id", "schemaVersion", "tenantId", "principalId", "status", "revision", "createdAt", "updatedAt", "submittedRunId", "submittedObjectiveId", "blockedCode"], "Intake conversation");
  str(value.id, "id"); str(value.tenantId, "tenantId", 256); str(value.principalId, "principalId", 256);
  if (value.schemaVersion !== INTAKE_SCHEMA_VERSION) fail("Unsupported intake schemaVersion.");
  if (!["collecting", "awaiting_confirmation", "submission_pending", "submitted", "blocked", "abandoned"].includes(String(value.status))) fail("Unsupported intake status.");
  integer(value.revision, "revision", 1); timestamp(value.createdAt, "createdAt"); timestamp(value.updatedAt, "updatedAt");
  if (value.submittedRunId !== undefined) str(value.submittedRunId, "submittedRunId");
  if (value.submittedObjectiveId !== undefined) str(value.submittedObjectiveId, "submittedObjectiveId");
  if (value.blockedCode !== undefined) str(value.blockedCode, "blockedCode", 128);
  if (value.status === "submitted" && !value.submittedRunId) fail("Submitted conversations require a Core run identity.");
  if (value.status === "blocked" && !value.blockedCode) fail("Blocked conversations require a safe blockedCode.");
}

export function validateIntakeTurn(value: unknown): asserts value is IntakeTurn {
  if (!isRecord(value)) fail("Intake turn must be an object.");
  exact(value, ["id", "conversationId", "sequence", "actor", "kind", "content", "questionId", "answer", "supersedesTurnId", "idempotencyKey", "createdAt"], "Intake turn");
  str(value.id, "turn.id"); str(value.conversationId, "turn.conversationId");
  integer(value.sequence, "turn.sequence", 1);
  if (!["founder", "assistant", "system"].includes(String(value.actor))) fail("Unsupported turn actor.");
  if (!["message", "answer", "correction", "clarification", "review", "system"].includes(String(value.kind))) fail("Unsupported turn kind.");
  if (value.content !== undefined) str(value.content, "turn.content", 20_000);
  if (value.questionId !== undefined) str(value.questionId, "turn.questionId", 128);
  if (value.answer !== undefined) boundedJson(value.answer, "turn.answer", 16 * 1024);
  if (value.supersedesTurnId !== undefined) str(value.supersedesTurnId, "turn.supersedesTurnId");
  str(value.idempotencyKey, "turn.idempotencyKey", 256); timestamp(value.createdAt, "turn.createdAt");
  if ((value.kind === "answer" || value.kind === "correction") && (!value.questionId || value.answer === undefined || value.actor !== "founder")) fail("Answer/correction turns require a founder actor, questionId, and answer.");
}

export function validateIntakeSnapshot(value: unknown): asserts value is IntakeSnapshot {
  if (!isRecord(value)) fail("Intake snapshot must be an object.");
  exact(value, ["schemaVersion", "revision", "interpretation", "activeQuestionIds", "answeredQuestionIds", "unresolvedConflicts", "answers", "review"], "Intake snapshot");
  if (value.schemaVersion !== INTAKE_SCHEMA_VERSION) fail("Unsupported snapshot schemaVersion.");
  integer(value.revision, "snapshot.revision", 1);
  for (const field of ["activeQuestionIds", "answeredQuestionIds"] as const) {
    const list = value[field];
    if (!Array.isArray(list) || list.length > 12 || list.some((item) => typeof item !== "string" || !item.trim()) || new Set(list).size !== list.length) fail(`snapshot.${field} must contain up to 12 unique IDs.`);
  }
  if (!Array.isArray(value.unresolvedConflicts) || value.unresolvedConflicts.length > 20) fail("snapshot.unresolvedConflicts must contain up to 20 conflicts.");
  const conflictIds = new Set<string>();
  for (const [index, conflict] of value.unresolvedConflicts.entries()) {
    if (!isRecord(conflict)) fail(`snapshot.unresolvedConflicts[${index}] must be an object.`);
    exact(conflict, ["id", "description", "factIds", "resolvedByTurnId"], `snapshot.unresolvedConflicts[${index}]`);
    str(conflict.id, "conflict.id", 128); str(conflict.description, "conflict.description", 2_000);
    if (!Array.isArray(conflict.factIds) || conflict.factIds.length < 2 || conflict.factIds.length > 100 ||
        conflict.factIds.some((id) => typeof id !== "string" || !id.trim()) || new Set(conflict.factIds).size !== conflict.factIds.length) fail("Conflict factIds must contain 2–100 unique non-empty IDs.");
    if (conflict.resolvedByTurnId !== undefined) str(conflict.resolvedByTurnId, "conflict.resolvedByTurnId");
    if (conflictIds.has(conflict.id)) fail("Snapshot contains duplicate conflict IDs.");
    conflictIds.add(conflict.id);
  }
  if (!Array.isArray(value.answers) || value.answers.length > 100) fail("snapshot.answers must contain up to 100 answers.");
  const questionIds = new Set<string>();
  for (const [index, answer] of value.answers.entries()) {
    if (!isRecord(answer)) fail(`snapshot.answers[${index}] must be an object.`);
    exact(answer, ["questionId", "value", "provenance", "sourceTurnId"], `snapshot.answers[${index}]`);
    str(answer.questionId, "answer.questionId", 128); str(answer.sourceTurnId, "answer.sourceTurnId");
    if (answer.provenance !== "founder") fail("Answer provenance must be founder.");
    boundedJson(answer.value, "answer.value", 16 * 1024);
    if (questionIds.has(answer.questionId)) fail("Snapshot contains duplicate answers for a question.");
    questionIds.add(answer.questionId);
  }
  if (value.interpretation !== undefined) validateIntentInterpretation(value.interpretation);
  if (value.review !== undefined) {
    if (!isRecord(value.review)) fail("snapshot.review must be an object.");
    exact(value.review, ["goal", "desiredOutcomes", "userStatedFacts", "inferredAssumptions", "constraints", "unresolvedRisks", "draftHash"], "snapshot.review");
    str(value.review.goal, "review.goal", 20_000); str(value.review.draftHash, "review.draftHash", 128);
    for (const field of ["desiredOutcomes", "constraints", "unresolvedRisks"] as const) {
      if (!Array.isArray(value.review[field]) || value.review[field].length > 50 ||
          value.review[field].some((item) => typeof item !== "string" || !item.trim() || item.length > 4_096)) fail(`review.${field} must contain up to 50 non-empty strings.`);
    }
    if (!Array.isArray(value.review.userStatedFacts) || value.review.userStatedFacts.length > 100) fail("review.userStatedFacts must contain up to 100 facts.");
    for (const [index, fact] of value.review.userStatedFacts.entries()) {
      if (!isRecord(fact)) fail(`review.userStatedFacts[${index}] must be an object.`);
      exact(fact, ["id", "key", "value", "sourceTurnIds"], "review user-stated fact");
      str(fact.id, "review fact.id", 128); str(fact.key, "review fact.key", 256);
      if (!Array.isArray(fact.sourceTurnIds) || fact.sourceTurnIds.length < 1 || fact.sourceTurnIds.length > 50) fail("Review facts require source turn IDs.");
      fact.sourceTurnIds.forEach((id) => str(id, "review fact sourceTurnId"));
      boundedJson(fact.value, "review fact.value", 16 * 1024);
    }
    if (!Array.isArray(value.review.inferredAssumptions) || value.review.inferredAssumptions.length > 50) fail("review.inferredAssumptions must contain up to 50 assumptions.");
    for (const [index, assumption] of value.review.inferredAssumptions.entries()) {
      if (!isRecord(assumption)) fail(`review.inferredAssumptions[${index}] must be an object.`);
      exact(assumption, ["id", "statement", "rationale", "requiresConfirmation"], "review assumption");
      str(assumption.id, "review assumption.id", 128); str(assumption.statement, "review assumption.statement", 4_096);
      str(assumption.rationale, "review assumption.rationale", 4_096);
      if (typeof assumption.requiresConfirmation !== "boolean") fail("review assumption.requiresConfirmation must be boolean.");
    }
  }
  boundedJson(value, "Intake snapshot");
}

export function validateIntakeCommand(value: unknown): asserts value is IntakeCommand {
  if (!isRecord(value)) fail("Intake command must be an object.");
  exact(value, ["idempotencyKey", "expectedRevision", "type", "payload"], "Intake command");
  str(value.idempotencyKey, "command.idempotencyKey", 256); integer(value.expectedRevision, "command.expectedRevision", 1);
  if (!["append_message", "answer_question", "correct_answer", "update_interpretation", "confirm_submission", "block", "abandon"].includes(String(value.type))) fail("Unsupported intake command type.");
  if (!isRecord(value.payload)) fail("Intake command payload must be a plain object.");
  boundedJson(value.payload, "Intake command payload", 32 * 1024);
  exact(value.payload, Object.keys(value.payload), "Intake command payload");
  for (const key of Object.keys(value.payload)) {
    if (["tenantId", "principalId", "permissions", "approval", "execution", "runId", "objectiveId"].includes(key)) fail(`Intake command payload cannot contain authority field ${key}.`);
  }
}
