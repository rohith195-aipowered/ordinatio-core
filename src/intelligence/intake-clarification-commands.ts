import { createHash } from "node:crypto";
import type { IntakeAnswerValue, IntakeCommand, IntakePrincipal, IntakeSessionStore, IntakeSnapshot } from "./intake-contracts.js";
import type { IntakeOrchestrator, IntakeOrchestrationResult } from "./intake-orchestrator.js";

/**
 * Typed command surface for GAP-014C. Every user answer/correction/conflict
 * resolution is first committed as an immutable founder turn and snapshot
 * update, then re-interpreted through the existing governed interpreter.
 * It never composes an objective or submits work to Core.
 */
export class IntakeClarificationCommands {
  constructor(
    private readonly store: IntakeSessionStore,
    private readonly principal: IntakePrincipal,
    private readonly orchestrator: IntakeOrchestrator,
  ) {}

  private key(value: string): void {
    if (typeof value !== "string" || !value.trim() || value.length > 256) {
      throw new Error("A valid idempotencyKey is required.");
    }
  }

  private async appendAndReinterpret(input: {
    conversationId: string;
    idempotencyKey: string;
    expectedRevision?: number;
    kind: "answer" | "correction" | "message";
    content: string;
    questionId?: string;
    answer?: IntakeAnswerValue;
    supersedesTurnId?: string;
  }): Promise<IntakeOrchestrationResult> {
    this.key(input.idempotencyKey);
    const conversation = await this.store.getConversation(this.principal, input.conversationId);
    const snapshot = await this.store.getSnapshot(this.principal, input.conversationId);
    if (!conversation || !snapshot) return { status: "blocked", conversationId: input.conversationId, reason: "Conversation or snapshot was not found." };
    if (conversation.status !== "collecting") return { status: "blocked", conversationId: input.conversationId, reason: `Conversation cannot accept clarification while status is ${conversation.status}.` };
    if (input.expectedRevision !== undefined && input.expectedRevision !== conversation.revision) {
      return { status: "blocked", conversationId: input.conversationId, reason: "Conversation revision is stale; reload before submitting this clarification." };
    }
    const nextSnapshot: IntakeSnapshot = {
      ...snapshot,
      revision: conversation.revision + 1,
      ...(input.questionId && input.answer !== undefined ? {
        answers: [
          ...snapshot.answers.filter((item) => item.questionId !== input.questionId),
          { questionId: input.questionId, value: input.answer, provenance: "founder" as const, sourceTurnId: createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 32) },
        ],
        answeredQuestionIds: [...new Set([...snapshot.answeredQuestionIds, input.questionId])],
      } : {}),
    };
    const command: IntakeCommand = {
      idempotencyKey: input.idempotencyKey,
      expectedRevision: conversation.revision,
      type: input.kind === "answer" ? "answer_question" : input.kind === "correction" ? "correct_answer" : "append_message",
      payload: {
        ...(input.questionId ? { questionId: input.questionId } : {}),
        ...(input.answer !== undefined ? { answer: input.answer } : {}),
        ...(input.supersedesTurnId ? { supersedesTurnId: input.supersedesTurnId } : {}),
        content: input.content,
      },
    };
    const applied = await this.store.applyCommand({
      principal: this.principal,
      conversationId: input.conversationId,
      command,
      nextStatus: "collecting",
      snapshot: nextSnapshot,
      turn: {
        id: createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 32),
        actor: "founder",
        kind: input.kind,
        content: input.content,
        ...(input.questionId ? { questionId: input.questionId } : {}),
        ...(input.answer !== undefined ? { answer: input.answer } : {}),
        ...(input.supersedesTurnId ? { supersedesTurnId: input.supersedesTurnId } : {}),
      },
    });
    if (applied.outcome === "conflict") return { status: "blocked", conversationId: input.conversationId, reason: `Conversation changed concurrently; current revision is ${applied.currentRevision}. Reload before continuing.` };
    if (applied.outcome === "not_found") return { status: "blocked", conversationId: input.conversationId, reason: "Conversation disappeared while saving clarification." };
    // The persisted answer is included in history. A distinct deterministic
    // command key prevents a replay from duplicating the original founder turn.
    return this.orchestrator.sendMessage({
      conversationId: input.conversationId,
      message: input.content,
      idempotencyKey: `reinterpret-${createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 48)}`,
    });
  }

  async answerQuestion(input: {
    conversationId: string;
    questionId: string;
    answer: IntakeAnswerValue;
    idempotencyKey: string;
    expectedRevision?: number;
  }): Promise<IntakeOrchestrationResult> {
    if (!input.questionId.trim() || input.questionId.length > 128) throw new Error("A valid questionId is required.");
    const snapshot = await this.store.getSnapshot(this.principal, input.conversationId);
    const question = snapshot?.interpretation?.status === "needs_clarification"
      ? snapshot.interpretation.questions.find((item) => item.id === input.questionId)
      : undefined;
    if (!question) throw new Error("Question is not active in the current interpretation.");
    if (question.answerType === "text" || question.answerType === "location") {
      if (typeof input.answer !== "string" || !input.answer.trim()) throw new Error("This question requires a non-empty text answer.");
    } else if (question.answerType === "number") {
      if (typeof input.answer !== "number" || !Number.isFinite(input.answer)) throw new Error("This question requires a finite numeric answer.");
    } else if (question.answerType === "single_choice") {
      if (typeof input.answer !== "string" || !question.choices?.includes(input.answer)) throw new Error("Answer must exactly match one of the allowed choices.");
    }
    const rendered = `Answer to "${question.question}" [${question.id}]: ${typeof input.answer === "string" ? input.answer : JSON.stringify(input.answer)}`;
    return this.appendAndReinterpret({ ...input, kind: "answer", content: rendered });
  }

  async correctAnswer(input: {
    conversationId: string;
    questionId: string;
    answer: IntakeAnswerValue;
    supersedesTurnId: string;
    idempotencyKey: string;
    expectedRevision?: number;
  }): Promise<IntakeOrchestrationResult> {
    if (!input.supersedesTurnId.trim()) throw new Error("A superseded answer turn ID is required.");
    const turns = await this.store.listTurns(this.principal, input.conversationId);
    const previous = turns.find((turn) => turn.id === input.supersedesTurnId);
    if (!previous || previous.actor !== "founder" || previous.questionId !== input.questionId || (previous.kind !== "answer" && previous.kind !== "correction")) {
      throw new Error("Correction must reference a prior founder answer to the same question.");
    }
    const snapshot = await this.store.getSnapshot(this.principal, input.conversationId);
    const question = snapshot?.interpretation?.status === "needs_clarification"
      ? snapshot.interpretation.questions.find((item) => item.id === input.questionId)
      : undefined;
    if (!question) throw new Error("Question is not active in the current interpretation.");
    if (question.answerType === "single_choice" && (typeof input.answer !== "string" || !question.choices?.includes(input.answer))) {
      throw new Error("Answer must exactly match one of the allowed choices.");
    }
    if ((question.answerType === "text" || question.answerType === "location") && (typeof input.answer !== "string" || !input.answer.trim())) {
      throw new Error("This question requires a non-empty text answer.");
    }
    if (question.answerType === "number" && (typeof input.answer !== "number" || !Number.isFinite(input.answer))) {
      throw new Error("This question requires a finite numeric answer.");
    }
    const rendered = `Correction to "${question.question}" [${question.id}]: ${typeof input.answer === "string" ? input.answer : JSON.stringify(input.answer)}`;
    return this.appendAndReinterpret({ ...input, kind: "correction", content: rendered });
  }

  async resolveConflict(input: {
    conversationId: string;
    conflictId: string;
    resolution: string;
    idempotencyKey: string;
    expectedRevision?: number;
  }): Promise<IntakeOrchestrationResult> {
    if (!input.conflictId.trim() || !input.resolution.trim() || input.resolution.length > 4_000) {
      throw new Error("A conflictId and a resolution of at most 4,000 characters are required.");
    }
    const conversation = await this.store.getConversation(this.principal, input.conversationId);
    const snapshot = await this.store.getSnapshot(this.principal, input.conversationId);
    if (!conversation || !snapshot) return { status: "blocked", conversationId: input.conversationId, reason: "Conversation or snapshot was not found." };
    if (conversation.status !== "collecting") return { status: "blocked", conversationId: input.conversationId, reason: "Conversation is not accepting conflict resolutions." };
    const conflict = snapshot.unresolvedConflicts.find((item) => item.id === input.conflictId && !item.resolvedByTurnId);
    if (!conflict) throw new Error("Conflict is not unresolved in the current snapshot.");
    const turnId = createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 32);
    const nextSnapshot: IntakeSnapshot = {
      ...snapshot,
      revision: conversation.revision + 1,
      unresolvedConflicts: snapshot.unresolvedConflicts.map((item) => item.id === input.conflictId ? { ...item, resolvedByTurnId: turnId } : item),
    };
    const applied = await this.store.applyCommand({
      principal: this.principal,
      conversationId: input.conversationId,
      command: {
        idempotencyKey: input.idempotencyKey,
        expectedRevision: conversation.revision,
        type: "update_interpretation",
        payload: { conflictId: input.conflictId, resolution: input.resolution },
      },
      nextStatus: "collecting",
      snapshot: nextSnapshot,
      turn: { id: turnId, actor: "founder", kind: "message", content: `Resolution of conflict ${input.conflictId}: ${input.resolution}` },
    });
    if (applied.outcome === "conflict") return { status: "blocked", conversationId: input.conversationId, reason: "Conversation changed concurrently; reload before resolving the conflict." };
    if (applied.outcome === "not_found") return { status: "blocked", conversationId: input.conversationId, reason: "Conversation disappeared while resolving the conflict." };
    return this.orchestrator.sendMessage({
      conversationId: input.conversationId,
      message: `Founder clarification: ${input.resolution}`,
      idempotencyKey: `reinterpret-${createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 48)}`,
    });
  }
}
