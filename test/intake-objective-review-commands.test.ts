import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { canonicalJson } from "../src/core/plan-validator.js";
import { IntakeObjectiveReviewCommands } from "../src/intelligence/intake-objective-review-commands.js";
import type { IntakeConversation, IntakePrincipal, IntakeSessionStore, IntakeSnapshot, IntakeTurn } from "../src/intelligence/intake-contracts.js";
import type { GovernedObjectiveIntelligence, GovernedObjectiveResult } from "../src/intelligence/governed-objective-intelligence.js";
import { validateIntakeCommand } from "../src/intelligence/intake-validation.js";

const principal: IntakePrincipal = { tenantId: "tenant-a", principalId: "founder-a" };
const interpretation = {
  schemaVersion: 1 as const,
  status: "ready_for_objective" as const,
  goal: "Launch a premium cleaning service in Hyderabad",
  desiredOutcomes: ["Launch the service"],
  extractedFacts: [{
    id: "fact-city", key: "city", value: "Hyderabad", origin: "user_stated" as const,
    supportingText: "Hyderabad",
  }],
  assumptions: [],
  unresolvedRisks: [],
};
const reviewDraft = {
  goal: interpretation.goal,
  desiredOutcomes: interpretation.desiredOutcomes,
  userStatedFacts: [{ id: "fact-city", key: "city", value: "Hyderabad", sourceTurnIds: ["founder-turn"] }],
  inferredAssumptions: [],
  constraints: [],
  unresolvedRisks: [],
};
const draftHash = createHash("sha256").update(canonicalJson(reviewDraft)).digest("hex");

function setup(options: { replay?: boolean } = {}) {
  let conversation: IntakeConversation = {
    id: "conversation-1", schemaVersion: 1, tenantId: principal.tenantId, principalId: principal.principalId,
    status: options.replay ? "submission_pending" : "awaiting_confirmation", revision: options.replay ? 5 : 4,
    createdAt: "2026-12-28T10:00:00.000Z", updatedAt: "2026-12-28T10:00:00.000Z",
  };
  const snapshot: IntakeSnapshot = {
    schemaVersion: 1, revision: options.replay ? 5 : 4, interpretation,
    activeQuestionIds: [], answeredQuestionIds: [], unresolvedConflicts: [], answers: [],
    review: { ...reviewDraft, draftHash },
  };
  const turns: IntakeTurn[] = [{
    id: "founder-turn", conversationId: "conversation-1", sequence: 1,
    actor: "founder", kind: "message", content: "I want to launch a premium cleaning service in Hyderabad.",
    idempotencyKey: "start-key", createdAt: "2026-12-28T10:00:00.000Z",
  }];
  const applyCommand = vi.fn(async (input: any) => {
    validateIntakeCommand(input.command);
    if (options.replay) return { outcome: "replayed" as const, result: { conversation: { ...conversation, submittedObjectiveId: "stable-objective" } } };
    conversation = {
      ...conversation, status: input.nextStatus, revision: conversation.revision + 1,
      ...(input.submittedObjectiveId ? { submittedObjectiveId: input.submittedObjectiveId } : {}),
      ...(input.submittedRunId ? { submittedRunId: input.submittedRunId } : {}),
    };
    if (input.turn) turns.push({
      ...input.turn, id: "review-turn", conversationId: conversation.id, sequence: turns.length + 1,
      idempotencyKey: input.command.idempotencyKey, createdAt: "2026-12-28T10:01:00.000Z",
    });
    return { outcome: "applied" as const, result: { conversation } };
  });
  const store = {
    getConversation: async () => conversation,
    getSnapshot: async () => snapshot,
    listTurns: async () => [...turns],
    applyCommand,
  } as unknown as IntakeSessionStore;
  const process = vi.fn(async (input: any) => ({
    status: "submitted" as const,
    correlationId: input.request.conversationId,
    objectiveId: input.objectiveId,
    catalogueVersion: "catalogue-v1",
    run: { id: "core-run-1" },
    assignments: [], assumptions: [], unresolvedRisks: [], audit: [],
  } as unknown as Extract<GovernedObjectiveResult, { status: "submitted" }>));
  const intelligence = { process } as unknown as GovernedObjectiveIntelligence;
  return { commands: new IntakeObjectiveReviewCommands(store, principal, intelligence), applyCommand, process };
}

describe("IntakeObjectiveReviewCommands", () => {
  it("binds confirmation to the exact revision and hash, persists intent, then submits the reviewed interpretation", async () => {
    const h = setup();
    const result = await h.commands.confirm({
      conversationId: "conversation-1", expectedRevision: 4, draftHash, idempotencyKey: "confirm-1",
    });
    expect(result.status).toBe("submitted");
    expect(h.applyCommand).toHaveBeenCalledTimes(2);
    expect(h.applyCommand.mock.calls[0]?.[0]).toMatchObject({
      nextStatus: "submission_pending",
      command: { type: "confirm_submission", expectedRevision: 4, payload: { draftHash } },
      submittedObjectiveId: expect.any(String),
    });
    expect(h.process).toHaveBeenCalledWith(expect.objectContaining({
      reviewedInterpretation: interpretation,
      objectiveId: expect.any(String),
      idempotencyKey: "confirm-1",
    }));
    expect(h.applyCommand.mock.calls[1]?.[0].command.payload).toEqual({ draftHash });
    expect(() => validateIntakeCommand(h.applyCommand.mock.calls[1]?.[0].command)).not.toThrow();
  });

  it("rejects a stale or modified review without invoking the governed pipeline", async () => {
    const h = setup();
    const result = await h.commands.confirm({
      conversationId: "conversation-1", expectedRevision: 3, draftHash, idempotencyKey: "confirm-stale",
    });
    expect(result.status).toBe("conflict");
    expect(h.process).not.toHaveBeenCalled();
    expect(h.applyCommand).not.toHaveBeenCalled();
  });

  it("recognizes a retry against the persisted submission_pending revision without re-running Core", async () => {
    const h = setup({ replay: true });
    const result = await h.commands.confirm({
      conversationId: "conversation-1", expectedRevision: 4, draftHash, idempotencyKey: "confirm-replay",
    });
    expect(result.status).toBe("submission_pending");
    expect(h.applyCommand).toHaveBeenCalledTimes(1);
    expect(h.process).not.toHaveBeenCalled();
  });
});
