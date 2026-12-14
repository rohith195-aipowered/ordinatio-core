import { canonicalJson, cloneAndFreezeJson } from "../core/plan-validator.js";
import type {
  ClarificationAnswerType,
  FounderIntentRequest,
  IntentConflict,
  IntentInterpretation,
  ExtractedIntentFact,
} from "./intent-contracts.js";

export class IntentContractValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntentContractValidationError";
  }
}

const MAX_MESSAGE_LENGTH = 20_000;
const MAX_CONVERSATION_ID_LENGTH = 256;
const MAX_QUESTIONS = 12;
const MAX_FACTS = 100;
const MAX_CONFLICTS = 20;
const MAX_LIST_ITEMS = 50;
const MAX_CHOICES = 20;
const MAX_INTENT_PAYLOAD_BYTES = 256 * 1024;

function fail(message: string): never {
  throw new IntentContractValidationError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertJsonPayload(value: unknown, label: string): string {
  try {
    return canonicalJson(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid JSON value";
    fail(`${label} is not valid JSON data: ${message}`);
  }
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const permitted = new Set(allowed);
  const unknown = Object.keys(value).filter((key) => !permitted.has(key));
  if (unknown.length > 0) fail(`${label} contains unsupported fields: ${unknown.join(", ")}.`);
}

function requiredString(value: unknown, label: string, max = 4_096): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    fail(`${label} must be a non-empty string no longer than ${max} characters.`);
  }
}

function stringList(value: unknown, label: string, maxItems = MAX_LIST_ITEMS): asserts value is string[] {
  if (!Array.isArray(value) || value.length > maxItems ||
      value.some((item) => typeof item !== "string" || item.trim().length === 0 || item.length > 4_096)) {
    fail(`${label} must be an array of at most ${maxItems} non-empty strings.`);
  }
}

function assertBoundedPayload(value: unknown): void {
  let serialized: string;
  serialized = assertJsonPayload(value, "Intent interpretation");
  if (Buffer.byteLength(serialized, "utf8") > MAX_INTENT_PAYLOAD_BYTES) {
    fail(`Intent interpretation exceeds the ${MAX_INTENT_PAYLOAD_BYTES}-byte payload limit.`);
  }
}

function uniqueIds(values: readonly { id: string }[], label: string): void {
  const ids = new Set<string>();
  for (const item of values) {
    if (ids.has(item.id)) fail(`${label} contains duplicate id ${item.id}.`);
    ids.add(item.id);
  }
}

function validateFact(value: unknown, label: string): asserts value is ExtractedIntentFact {
  if (!isRecord(value)) fail(`${label} must be an object.`);
  exactKeys(value, ["id", "key", "value", "origin", "supportingText"], label);
  requiredString(value.id, `${label}.id`, 128);
  requiredString(value.key, `${label}.key`, 256);
  if (value.origin !== "user_stated" && value.origin !== "inferred") {
    fail(`${label}.origin must be user_stated or inferred.`);
  }
  if (value.supportingText !== undefined) requiredString(value.supportingText, `${label}.supportingText`, 2_000);
  try { canonicalJson(value.value); } catch { fail(`${label}.value must be a valid bounded JSON value.`); }
}

function validateFacts(value: unknown, label: string): asserts value is ExtractedIntentFact[] {
  if (!Array.isArray(value) || value.length > MAX_FACTS) {
    fail(`${label} must contain at most ${MAX_FACTS} facts.`);
  }
  for (const [index, fact] of value.entries()) validateFact(fact, `${label}[${index}]`);
  uniqueIds(value, label);
}

function validateConflict(value: unknown, label: string): asserts value is IntentConflict {
  if (!isRecord(value)) fail(`${label} must be an object.`);
  exactKeys(value, ["id", "description", "factIds"], label);
  requiredString(value.id, `${label}.id`, 128);
  requiredString(value.description, `${label}.description`);
  stringList(value.factIds, `${label}.factIds`, MAX_FACTS);
  if (value.factIds.length < 2 || new Set(value.factIds).size !== value.factIds.length) {
    fail(`${label}.factIds must contain at least two unique fact IDs.`);
  }
}

function validateQuestion(value: unknown, label: string): void {
  if (!isRecord(value)) fail(`${label} must be an object.`);
  exactKeys(value, ["id", "question", "reason", "required", "answerType", "choices"], label);
  requiredString(value.id, `${label}.id`, 128);
  requiredString(value.question, `${label}.question`, 2_000);
  requiredString(value.reason, `${label}.reason`, 2_000);
  if (typeof value.required !== "boolean") fail(`${label}.required must be a boolean.`);
  const answerType = value.answerType as ClarificationAnswerType;
  if (!["text", "single_choice", "number", "location"].includes(answerType)) {
    fail(`${label}.answerType is unsupported.`);
  }
  if (answerType === "single_choice") {
    stringList(value.choices, `${label}.choices`, MAX_CHOICES);
    if (value.choices.length < 2 || new Set(value.choices).size !== value.choices.length) {
      fail(`${label}.choices must contain at least two unique choices.`);
    }
  } else if (value.choices !== undefined) {
    fail(`${label}.choices is only valid for single_choice questions.`);
  }
}

function validateAssumption(value: unknown, label: string): void {
  if (!isRecord(value)) fail(`${label} must be an object.`);
  exactKeys(value, ["id", "statement", "rationale", "requiresConfirmation"], label);
  requiredString(value.id, `${label}.id`, 128);
  requiredString(value.statement, `${label}.statement`);
  requiredString(value.rationale, `${label}.rationale`);
  if (typeof value.requiresConfirmation !== "boolean") {
    fail(`${label}.requiresConfirmation must be a boolean.`);
  }
}

/** Validate user-authored intake data and reject authority-bearing/unknown fields. */
export function validateFounderIntentRequest(value: unknown): asserts value is FounderIntentRequest {
  if (!isRecord(value)) fail("Founder intent request must be an object.");
  assertJsonPayload(value, "Founder intent request");
  exactKeys(value, ["message", "conversationId", "locale"], "Founder intent request");
  requiredString(value.message, "Founder intent request.message", MAX_MESSAGE_LENGTH);
  requiredString(value.conversationId, "Founder intent request.conversationId", MAX_CONVERSATION_ID_LENGTH);
  if (value.locale !== undefined) {
    requiredString(value.locale, "Founder intent request.locale", 35);
    if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(value.locale)) {
      fail("Founder intent request.locale must be a valid BCP-47-style language tag.");
    }
  }
}

/** Validate a model/adapter interpretation without granting it execution authority. */
export function validateIntentInterpretation(value: unknown): asserts value is IntentInterpretation {
  if (!isRecord(value)) fail("Intent interpretation must be a plain JSON object.");
  assertJsonPayload(value, "Intent interpretation");
  if (value.schemaVersion !== 1) fail("Intent interpretation schemaVersion must be 1.");

  if (value.status === "needs_clarification") {
    exactKeys(value, ["schemaVersion", "status", "understoodGoal", "questions", "knownFacts", "missingInformation", "conflicts"], "Clarification interpretation");
    requiredString(value.understoodGoal, "understoodGoal");
    if (!Array.isArray(value.questions) || value.questions.length === 0 || value.questions.length > MAX_QUESTIONS) {
      fail(`Clarification interpretation must contain between 1 and ${MAX_QUESTIONS} questions.`);
    }
    value.questions.forEach((question, index) => validateQuestion(question, `questions[${index}]`));
    uniqueIds(value.questions as { id: string }[], "questions");
    validateFacts(value.knownFacts, "knownFacts");
    stringList(value.missingInformation, "missingInformation");
    if (!Array.isArray(value.conflicts) || value.conflicts.length > MAX_CONFLICTS) {
      fail(`conflicts must contain at most ${MAX_CONFLICTS} items.`);
    }
    value.conflicts.forEach((conflict, index) => validateConflict(conflict, `conflicts[${index}]`));
    uniqueIds(value.conflicts as { id: string }[], "conflicts");
    const factIds = new Set((value.knownFacts as ExtractedIntentFact[]).map((fact) => fact.id));
    for (const conflict of value.conflicts as IntentConflict[]) {
      if (conflict.factIds.some((id) => !factIds.has(id))) {
        fail(`Conflict ${conflict.id} references a fact that is not present in knownFacts.`);
      }
    }
    assertBoundedPayload(value);
    return;
  }

  if (value.status === "ready_for_objective") {
    exactKeys(value, ["schemaVersion", "status", "goal", "desiredOutcomes", "extractedFacts", "assumptions", "unresolvedRisks"], "Ready interpretation");
    requiredString(value.goal, "goal");
    stringList(value.desiredOutcomes, "desiredOutcomes", MAX_LIST_ITEMS);
    if (value.desiredOutcomes.length === 0) fail("Ready interpretation must contain at least one desired outcome.");
    validateFacts(value.extractedFacts, "extractedFacts");
    if (!Array.isArray(value.assumptions) || value.assumptions.length > MAX_LIST_ITEMS) {
      fail(`assumptions must contain at most ${MAX_LIST_ITEMS} items.`);
    }
    value.assumptions.forEach((assumption, index) => validateAssumption(assumption, `assumptions[${index}]`));
    uniqueIds(value.assumptions as { id: string }[], "assumptions");
    if ((value.assumptions as Array<{ requiresConfirmation: boolean }>).some((assumption) => assumption.requiresConfirmation)) {
      fail("A ready interpretation cannot contain assumptions that still require confirmation.");
    }
    stringList(value.unresolvedRisks, "unresolvedRisks");
    assertBoundedPayload(value);
    return;
  }

  fail("Intent interpretation status must be needs_clarification or ready_for_objective.");
}

/** Validate, clone, and deeply freeze untrusted interpretation data before use. */
export function parseIntentInterpretation(value: unknown): IntentInterpretation {
  validateIntentInterpretation(value);
  return cloneAndFreezeJson(value);
}
