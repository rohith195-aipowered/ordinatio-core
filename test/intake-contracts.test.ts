import { describe, expect, it } from "vitest";
import { assertIntakeTransition, evaluateIntakeReadiness } from "../src/intelligence/intake-contracts.js";
import { validateIntakeCommand, validateIntakeConversation, validateIntakeTurn } from "../src/intelligence/intake-validation.js";

describe("GAP-014A intake lifecycle contracts", () => {
  it("allows only declared lifecycle transitions", () => {
    expect(() => assertIntakeTransition("collecting", "awaiting_confirmation")).not.toThrow();
    expect(() => assertIntakeTransition("submitted", "collecting")).toThrow(/Invalid intake transition/);
    expect(() => assertIntakeTransition("submission_pending", "submitted")).not.toThrow();
  });

  it("requires interpretation and all required answers before readiness", () => {
    const interpretation = {
      schemaVersion: 1 as const, status: "needs_clarification" as const,
      understoodGoal: "Launch a service", questions: [{
        id: "city", question: "Where?", reason: "Location changes feasibility.",
        required: true, answerType: "text" as const,
      }], knownFacts: [], missingInformation: ["city"], conflicts: [],
    };
    expect(evaluateIntakeReadiness(interpretation, [], []).ready).toBe(false);
    expect(evaluateIntakeReadiness(interpretation, [{ questionId: "city", value: "Hyderabad", provenance: "founder", sourceTurnId: "t1" }], []).ready).toBe(true);
  });

  it("keeps unresolved conflicts as readiness blockers", () => {
    const ready = { schemaVersion: 1 as const, status: "ready_for_objective" as const, goal: "Launch",
      desiredOutcomes: ["Pilot"], extractedFacts: [], assumptions: [], unresolvedRisks: [] };
    expect(evaluateIntakeReadiness(ready, [], [{ id: "c1", description: "Different launch dates", factIds: ["f1", "f2"] }]).blockers).toContain("unresolved_conflicts");
  });

  it("rejects authority-bearing command fields", () => {
    expect(() => validateIntakeCommand({ idempotencyKey: "k1", expectedRevision: 1, type: "append_message", payload: { message: "hello", tenantId: "forged" } })).toThrow(/authority field/);
  });

  it("rejects submitted conversations without a Core run identity", () => {
    expect(() => validateIntakeConversation({ id: "c1", schemaVersion: 1, tenantId: "t1", principalId: "p1", status: "submitted", revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })).toThrow(/Core run identity/);
  });

  it("requires founder-authored answers to reference a question and value", () => {
    expect(() => validateIntakeTurn({ id: "t1", conversationId: "c1", sequence: 1, actor: "assistant", kind: "answer", questionId: "q1", answer: "x", idempotencyKey: "k1", createdAt: new Date().toISOString() })).toThrow(/founder actor/);
  });
});
