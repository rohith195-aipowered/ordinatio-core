import { describe, expect, it, vi } from "vitest";
import { IntakeClarificationCommands } from "../src/intelligence/intake-clarification-commands.js";
import type { IntakeConversation, IntakePrincipal, IntakeSessionStore, IntakeSnapshot, IntakeTurn } from "../src/intelligence/intake-contracts.js";
import type { IntakeOrchestrator } from "../src/intelligence/intake-orchestrator.js";

const principal: IntakePrincipal = { tenantId: "tenant-a", principalId: "founder-a" };
const now = "2026-12-28T10:00:00.000Z";

function setup() {
  let conversation: IntakeConversation = {
    id: "conversation-1", schemaVersion: 1, tenantId: principal.tenantId,
    principalId: principal.principalId, status: "collecting", revision: 2,
    createdAt: now, updatedAt: now,
  };
  let snapshot: IntakeSnapshot = {
    schemaVersion: 1, revision: 2,
    interpretation: {
      schemaVersion: 1, status: "needs_clarification",
      understoodGoal: "Launch a service",
      questions: [
        { id: "q-city", question: "Which city?", reason: "Location affects feasibility.", required: true, answerType: "single_choice", choices: ["Hyderabad", "Pune"] },
      ],
      knownFacts: [], missingInformation: ["city"],
      conflicts: [{ id: "c-city", description: "Two different launch cities were stated.", factIds: ["f-a", "f-b"] }],
    },
    activeQuestionIds: ["q-city"], answeredQuestionIds: [],
    unresolvedConflicts: [{ id: "c-city", description: "Two different launch cities were stated.", factIds: ["f-a", "f-b"] }],
    answers: [],
  };
  const turns: IntakeTurn[] = [{
    id: "old-answer", conversationId: "conversation-1", sequence: 1,
    actor: "founder", kind: "answer", questionId: "q-city", answer: "Pune",
    content: "Answer to Which city? [q-city]: Pune", idempotencyKey: "old-key", createdAt: now,
  }];
  const applyCommand = vi.fn(async (input: any) => {
    if (input.command.expectedRevision !== conversation.revision) return { outcome: "conflict" as const, currentRevision: conversation.revision };
    conversation = { ...conversation, revision: conversation.revision + 1, updatedAt: now };
    snapshot = input.snapshot;
    const turn = input.turn ? {
      ...input.turn, conversationId: conversation.id, sequence: turns.length + 1,
      idempotencyKey: input.command.idempotencyKey, createdAt: now,
    } as IntakeTurn : undefined;
    if (turn) turns.push(turn);
    return { outcome: "applied" as const, result: { conversation, ...(turn ? { turn } : {}) } };
  });
  const store = {
    getConversation: async () => conversation,
    getSnapshot: async () => snapshot,
    listTurns: async () => [...turns],
    applyCommand,
  } as unknown as IntakeSessionStore;
  const sendMessage = vi.fn(async () => ({ status: "needs_clarification" as const, conversationId: conversation.id, revision: conversation.revision, interpretation: snapshot.interpretation as Extract<NonNullable<IntakeSnapshot["interpretation"]>, { status: "needs_clarification" }>, blockers: [] }));
  const orchestrator = { sendMessage } as unknown as IntakeOrchestrator;
  return { commands: new IntakeClarificationCommands(store, principal, orchestrator), applyCommand, sendMessage, turns: () => turns, snapshot: () => snapshot };
}

describe("IntakeClarificationCommands", () => {
  it("validates and durably records a typed answer before re-interpretation", async () => {
    const h = setup();
    await h.commands.answerQuestion({
      conversationId: "conversation-1", questionId: "q-city", answer: "Hyderabad",
      idempotencyKey: "answer-1", expectedRevision: 2,
    });
    expect(h.applyCommand).toHaveBeenCalledWith(expect.objectContaining({
      command: expect.objectContaining({ type: "answer_question" }),
      turn: expect.objectContaining({ actor: "founder", kind: "answer", questionId: "q-city", answer: "Hyderabad" }),
    }));
    expect(h.snapshot().answers).toEqual([expect.objectContaining({ questionId: "q-city", value: "Hyderabad", provenance: "founder" })]);
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("rejects answers outside the question's declared choices", async () => {
    const h = setup();
    await expect(h.commands.answerQuestion({
      conversationId: "conversation-1", questionId: "q-city", answer: "Delhi", idempotencyKey: "answer-bad",
    })).rejects.toThrow(/allowed choices/);
    expect(h.applyCommand).not.toHaveBeenCalled();
  });

  it("requires a correction to supersede an earlier founder answer to the same question", async () => {
    const h = setup();
    await h.commands.correctAnswer({
      conversationId: "conversation-1", questionId: "q-city", answer: "Hyderabad",
      supersedesTurnId: "old-answer", idempotencyKey: "correct-1", expectedRevision: 2,
    });
    expect(h.applyCommand).toHaveBeenCalledWith(expect.objectContaining({
      command: expect.objectContaining({ type: "correct_answer" }),
      turn: expect.objectContaining({ kind: "correction", supersedesTurnId: "old-answer" }),
    }));
  });

  it("records explicit conflict resolution with a founder turn before re-interpretation", async () => {
    const h = setup();
    await h.commands.resolveConflict({
      conversationId: "conversation-1", conflictId: "c-city",
      resolution: "Use Hyderabad; Pune was an outdated option.",
      idempotencyKey: "resolve-1", expectedRevision: 2,
    });
    expect(h.snapshot().unresolvedConflicts[0]?.resolvedByTurnId).toBeTruthy();
    expect(h.applyCommand).toHaveBeenCalledWith(expect.objectContaining({
      command: expect.objectContaining({ type: "update_interpretation" }),
      turn: expect.objectContaining({ actor: "founder", kind: "message" }),
    }));
  });
});
