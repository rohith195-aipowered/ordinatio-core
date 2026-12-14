import { describe, expect, it } from "vitest";
import {
  IntentContractValidationError,
  parseIntentInterpretation,
  validateFounderIntentRequest,
  validateIntentInterpretation,
} from "../src/intelligence/intent-validation.js";

const validClarification = (): Record<string, any> => ({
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
    expect(() => validateIntentInterpretation(result)).toThrow(/valid bounded JSON value/);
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

  it("rejects unsupported interpretation fields rather than silently trusting them", () => {
    const result = { ...validClarification(), tenantId: "tenant-from-model" };
    expect(() => validateIntentInterpretation(result)).toThrow(/unsupported fields/);
  });
});
