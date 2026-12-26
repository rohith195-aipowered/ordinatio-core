import { canonicalJson } from "../core/plan-validator.js";
import type { IntakeCommand, IntakeConversation, IntakePrincipal, IntakeSnapshot, IntakeTurn } from "./intake-contracts.js";
import { INTAKE_SCHEMA_VERSION } from "./intake-contracts.js";

export class IntakeContractValidationError extends Error {
  constructor(message: string) { super(message); this.name = "IntakeContractValidationError"; }
}
const fail = (message: string): never => { throw new IntakeContractValidationError(message); };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const str = (value: unknown, label: string, max = 512): asserts value is string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail(`${label} must be a non-empty string up to ${max} characters.`);
};
const integer = (value: unknown, label: string, min = 0): asserts value is number => {
  if (!Number.isSafeInteger(value) || (value as number) < min) fail(`${label} must be a safe integer >= ${min}.`);
};
const timestamp = (value: unknown, label: string): asserts value is string => {
  str(value, label, 40);
  if (!Number.isFinite(Date.parse(value))) fail(`${label} must be an ISO-compatible timestamp.`);
};
const exact = (value: Record<string, unknown>, allowed: string[], label: string) => {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) fail(`${label} contains unsupported fields: ${extra.join(", ")}.`);
};
const boundedJson = (value: unknown, label: string, maxBytes = 256 * 1024) => {
  let json: string;
  try { json = canonicalJson(value); } catch { fail(`${label} must be plain bounded JSON data.`); }
  if (Buffer.byteLength(json!, "utf8") > maxBytes) fail(`${label} exceeds ${maxBytes} bytes.`);
};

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
  if (!Array.isArray(value.answers) || value.answers.length > 100) fail("snapshot.answers must contain up to 100 answers.");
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
