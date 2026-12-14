import { describe, expect, it } from "vitest";
import type { NeedsClarificationInterpretation } from "../src/intelligence/intent-contracts.js";
import {
  IntentContractValidationError,
  parseIntentInterpretation,
  validateFounderIntentRequest,
  validateIntentInterpretation,
} from "../src/intelligence/intent-validation.js";

const validClarification = (): NeedsClarificationInterpretation => ({
  schemaVersion: 1 as const,
  status: "needs_clarification" as const,
  understoodGoal: "Start a cleaning services business.",
  questions: [{
    id: "target-customer",
    question: "Who should the first service target?",
    reason: "The target customer changes service design and pricing.",
    required: true,
    answerType: "single_choice" as const,
    choices: ["Residential households", "Commercial offices"],
  }],
  knownFacts: [{
    id: "city",
    key: "launch_city",
    value: "Hyderabad",
    origin: "user_stated" as const,
    supportingText: "in Hyderabad",
  }],
  missingInformation: ["target customer"],
  conflicts: [],
});

describe("founder intent contracts", () => {
  it("accepts user-authored intake requests without authority fields", () => {
    expect(() => validateFounderIntentRequest({
      message: "I want to start a cleaning business.",
      conversationId: "conversation-1",
      locale: "en-IN",
    })).not.toThrow();
  });

  it("rejects tenant, principal, permission, and other unrecognized request fields", () => {
    for (const field of ["tenantId", "principalId", "permissions", "businessContext", "objective", "plan"]) {
      expect(() => validateFounderIntentRequest({
        message: "Start a business",
        conversationId: "conversation-1",
        [field]: "untrusted",
      })).toThrow(IntentContractValidationError);
    }
  });

  it("rejects blank and oversized user messages", () => {
    expect(() => validateFounderIntentRequest({ message: " ", conversationId: "c1" })).toThrow();
    expect(() => validateFounderIntentRequest({ message: "x".repeat(20_001), conversationId: "c1" })).toThrow();
  });

  it("accepts a bounded clarification interpretation", () => {
    expect(() => validateIntentInterpretation(validClarification())).not.toThrow();
  });

  it("rejects a clarification result with no questions", () => {
    const result = validClarification();
    result.questions = [];
    expect(() => validateIntentInterpretation(result)).toThrow(/between 1 and/);
  });

  it("rejects conflicts that reference facts outside the extracted fact set", () => {
    const result = validClarification();
    result.conflicts = [{ id: "conflict-1", description: "Contradiction", factIds: ["city", "missing"] }];
    expect(() => validateIntentInterpretation(result)).toThrow(/not present in knownFacts/);
  });

  it("requires unique identifiers and unique single-choice options", () => {
    const duplicateQuestions = validClarification();
    duplicateQuestions.questions.push({ ...duplicateQuestions.questions[0]!, id: "target-customer" });
    expect(() => validateIntentInterpretation(duplicateQuestions)).toThrow(/duplicate id/);

    const duplicateChoices = validClarification();
    duplicateChoices.questions[0]!.choices = ["A", "A"];
    expect(() => validateIntentInterpretation(duplicateChoices)).toThrow(/unique choices/);
  });

  it("rejects an assumption requiring confirmation in a ready result", () => {
    expect(() => validateIntentInterpretation({
      schemaVersion: 1,
      status: "ready_for_objective",
      goal: "Launch a bounded cleaning service pilot.",
      desiredOutcomes: ["A validated pilot plan"],
      extractedFacts: [],
      assumptions: [{
        id: "assumption-1",
        statement: "The founder has a team.",
        rationale: "Inferred from the request.",
        requiresConfirmation: true,
      }],
      unresolvedRisks: [],
    })).toThrow(/still require confirmation/);
  });

  it("returns a deeply frozen copy of a valid interpretation", () => {
    const input = validClarification();
    const parsed = parseIntentInterpretation(input);
    expect(parsed).not.toBe(input);
    expect(parsed.status).toBe("needs_clarification");
    if (parsed.status !== "needs_clarification") throw new Error("Expected a clarification interpretation.");
    expect(Object.isFrozen(parsed.questions)).toBe(true);
    expect(Object.isFrozen(parsed.questions[0])).toBe(true);
  });

  it("rejects non-JSON values in extracted facts", () => {
    const result = validClarification();
    result.knownFacts[0]!.value = Number.NaN;
    expect(() => validateIntentInterpretation(result)).toThrow(/valid JSON data|valid bounded JSON value/);
  });


  it("rejects an interpretation whose aggregate serialized payload exceeds the bound", () => {
    const result = validClarification();
    result.knownFacts = Array.from({ length: 100 }, (_, index) => ({
      id: `fact-${index}`,
      key: `key-${index}`,
      value: "x".repeat(4_096),
      origin: "user_stated",
    }));
    expect(() => validateIntentInterpretation(result)).toThrow(/payload limit/);
  });


  it("rejects inherited authority and required fields on intake objects", () => {
    const inherited = Object.create({
      message: "Start a business",
      conversationId: "conversation-1",
      tenantId: "attacker-tenant",
    }) as Record<string, unknown>;
    expect(() => validateFounderIntentRequest(inherited)).toThrow(/must be an object|plain JSON object/);
  });

  it("rejects class instances, dates, arrays, and null as request envelopes", () => {
    class RequestEnvelope {
      message = "Start a business";
      conversationId = "conversation-1";
    }
    for (const value of [new RequestEnvelope(), new Date(), [], null]) {
      expect(() => validateFounderIntentRequest(value)).toThrow(IntentContractValidationError);
    }
  });

  it("rejects own prototype-pollution-shaped and symbol keys", () => {
    const polluted = JSON.parse(
      '{"message":"Start a business","conversationId":"c1","__proto__":{"tenantId":"attacker"}}',
    ) as unknown;
    expect(() => validateFounderIntentRequest(polluted)).toThrow(/unsupported fields/);

    const symbolKeyed = {
      message: "Start a business",
      conversationId: "c1",
      [Symbol("tenantId")]: "attacker",
    };
    expect(() => validateFounderIntentRequest(symbolKeyed)).toThrow(/valid JSON data/);
  });

  it("rejects accessor properties without executing their getter", () => {
    let getterInvoked = false;
    const request = {
      conversationId: "c1",
      get message() {
        getterInvoked = true;
        return "Start a business";
      },
    };
    expect(() => validateFounderIntentRequest(request)).toThrow(/valid JSON data/);
    expect(getterInvoked).toBe(false);
  });

  it("rejects sparse arrays, cycles, excessive nesting, and oversized JSON node graphs", () => {
    const sparse = validClarification();
    sparse.knownFacts[0]!.value = Array(1);
    expect(() => validateIntentInterpretation(sparse)).toThrow(/Sparse arrays/);

    const circularValue: Record<string, unknown> = {};
    circularValue.self = circularValue;
    const circular = validClarification();
    circular.knownFacts[0]!.value = circularValue as never;
    expect(() => validateIntentInterpretation(circular)).toThrow(/circular references/);

    let nested: unknown = "leaf";
    for (let depth = 0; depth < 40; depth += 1) nested = [nested];
    const tooDeep = validClarification();
    tooDeep.knownFacts[0]!.value = nested as never;
    expect(() => validateIntentInterpretation(tooDeep)).toThrow(/maximum depth/);

    const tooManyNodes = validClarification();
    tooManyNodes.knownFacts[0]!.value = Array.from({ length: 10_001 }, () => null);
    expect(() => validateIntentInterpretation(tooManyNodes)).toThrow(/node limit/);
  });

  it("rejects malformed interpretation envelopes and inherited interpretation fields", () => {
    for (const value of [null, [], new Date(), Object.create({ schemaVersion: 1 })]) {
      expect(() => validateIntentInterpretation(value)).toThrow(IntentContractValidationError);
    }
  });

  it("rejects question choices on non-choice answer types and malformed fact origins", () => {
    const questionWithChoices = validClarification();
    questionWithChoices.questions[0]!.answerType = "text";
    questionWithChoices.questions[0]!.choices = ["A", "B"];
    expect(() => validateIntentInterpretation(questionWithChoices)).toThrow(/only valid for single_choice/);

    const invalidOrigin = validClarification();
    invalidOrigin.knownFacts[0]!.origin = "system" as never;
    expect(() => validateIntentInterpretation(invalidOrigin)).toThrow(/origin must be/);
  });

  it("rejects invalid locale tags and unsupported primitive request values", () => {
    expect(() => validateFounderIntentRequest({
      message: "Start a business",
      conversationId: "c1",
      locale: "en--IN",
    })).toThrow(/BCP-47/);
    for (const value of ["message", 42, true, undefined]) {
      expect(() => validateFounderIntentRequest(value)).toThrow(IntentContractValidationError);
    }
  });

  it("rejects unsupported interpretation fields rather than silently trusting them", () => {
    const result = { ...validClarification(), tenantId: "tenant-from-model" };
    expect(() => validateIntentInterpretation(result)).toThrow(/unsupported fields/);
  });
});
