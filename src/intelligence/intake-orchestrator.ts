import { createHash } from "node:crypto";
import { canonicalJson } from "../core/plan-validator.js";
import type { IntakePrincipal, IntakeSessionStore, IntakeSnapshot, IntakeTurn } from "./intake-contracts.js";
import type { IntentConversationTurn, GovernedObjectiveIntelligence, GovernedInterpretationResult } from "./governed-objective-intelligence.js";
import { evaluateIntakeReadiness, INTAKE_SCHEMA_VERSION } from "./intake-contracts.js";
import { validateIntakePrincipal } from "./intake-validation.js";

export interface IntakeOrchestratorOptions {
  store: IntakeSessionStore;
  principal: IntakePrincipal;
  intelligence: GovernedObjectiveIntelligence;
}

export type IntakeOrchestrationResult =
  | { status: "needs_clarification"; conversationId: string; revision: number; interpretation: Extract<GovernedInterpretationResult, { status: "interpreted" }>["interpretation"]; blockers: string[] }
  | { status: "ready_for_review"; conversationId: string; revision: number; interpretation: Extract<GovernedInterpretationResult, { status: "interpreted" }>["interpretation"]; review: NonNullable<IntakeSnapshot["review"]> }
  | { status: "blocked"; conversationId: string; reason: string };

function requireMessage(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 20_000) {
    throw new Error("Founder message must be non-empty and no longer than 20,000 characters.");
  }
}

function historyFromTurns(turns: readonly IntakeTurn[]): IntentConversationTurn[] {
  return turns.flatMap((turn) => {
    if (!turn.content || (turn.actor !== "founder" && turn.actor !== "assistant")) return [];
    return [{ role: turn.actor === "founder" ? "user" as const : "assistant" as const, content: turn.content }];
  });
}

function stableTurnId(key: string): string {
  const hex = createHash("sha256").update(key).digest("hex").slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function makeReview(
  interpretation: Extract<GovernedInterpretationResult, { status: "interpreted" }>["interpretation"],
  turns: readonly IntakeTurn[],
  currentTurn: IntakeTurn,
): NonNullable<IntakeSnapshot["review"]> | undefined {
  if (interpretation.status !== "ready_for_objective") return undefined;
  const allTurns = [...turns, currentTurn];
  const userStatedFacts = interpretation.extractedFacts
    .filter((fact) => fact.origin === "user_stated")
    .flatMap((fact) => {
      const evidence = fact.supportingText?.trim();
      if (!evidence) return [];
      const sourceTurnIds = allTurns
        .filter((turn) => turn.actor === "founder" && typeof turn.content === "string" && turn.content.includes(evidence))
        .map((turn) => turn.id);
      if (sourceTurnIds.length === 0) return [];
      return [{ id: fact.id, key: fact.key, value: fact.value, sourceTurnIds: [...new Set(sourceTurnIds)] }];
    });
  const draft = {
    goal: interpretation.goal,
    desiredOutcomes: interpretation.desiredOutcomes,
    userStatedFacts,
    inferredAssumptions: interpretation.assumptions,
    constraints: [] as string[],
    unresolvedRisks: interpretation.unresolvedRisks,
  };
  return { ...draft, draftHash: createHash("sha256").update(canonicalJson(draft)).digest("hex") };
}

/**
 * Multi-turn, durable founder-intake adapter.
 * It stops at a reviewable interpretation. GAP-014D owns confirmation and
 * the governed objective/planning/Core handoff.
 */
export class IntakeOrchestrator {
  constructor(private readonly options: IntakeOrchestratorOptions) {
    validateIntakePrincipal(options.principal);
  }

  async start(input: { message: string; idempotencyKey: string }): Promise<IntakeOrchestrationResult> {
    requireMessage(input.message);
    if (typeof input.idempotencyKey !== "string" || !input.idempotencyKey.trim() || input.idempotencyKey.length > 256) {
      throw new Error("A valid idempotencyKey is required.");
    }
    const startRequestHash = createHash("sha256").update(canonicalJson({ message: input.message })).digest("hex");
    const conversationId = stableTurnId(
      `start:${this.options.principal.tenantId}:${this.options.principal.principalId}:${input.idempotencyKey}`,
    );
    const conversation = await this.options.store.createConversation(this.options.principal, {
      conversationId,
      startRequestHash,
    });
    return this.sendMessage({ conversationId: conversation.id, ...input });
  }

  private async persistClarificationTurn(input: {
    conversationId: string;
    conversationRevision: number;
    snapshot: IntakeSnapshot;
    founderIdempotencyKey: string;
  }): Promise<{ revision: number } | { blocked: string }> {
    const interpretation = input.snapshot.interpretation;
    if (!interpretation || interpretation.status !== "needs_clarification") return { revision: input.conversationRevision };
    const assistantKey = `clarification-${createHash("sha256").update(input.founderIdempotencyKey).digest("hex").slice(0, 40)}`;
    const content = [
      interpretation.understoodGoal,
      ...interpretation.questions.map((question, index) => `${index + 1}. ${question.question} ${question.required ? "(required)" : "(optional)"} — ${question.reason}`),
    ].join("\n");
    const nextSnapshot: IntakeSnapshot = { ...input.snapshot, revision: input.conversationRevision + 1 };
    const result = await this.options.store.applyCommand({
      principal: this.options.principal,
      conversationId: input.conversationId,
      command: {
        idempotencyKey: assistantKey,
        expectedRevision: input.conversationRevision,
        type: "update_interpretation",
        payload: { questionIds: interpretation.questions.map((question) => question.id) },
      },
      nextStatus: "collecting",
      snapshot: nextSnapshot,
      turn: {
        id: stableTurnId(`assistant:${input.founderIdempotencyKey}`),
        actor: "assistant",
        kind: "clarification",
        content,
      },
    });
    if (result.outcome === "conflict") return { blocked: `Conversation changed concurrently; current revision is ${result.currentRevision}. Reload before continuing.` };
    if (result.outcome === "not_found") return { blocked: "Conversation disappeared while saving clarification questions." };
    return { revision: result.result.conversation.revision };
  }

  async sendMessage(input: {
    conversationId: string;
    message: string;
    idempotencyKey: string;
  }): Promise<IntakeOrchestrationResult> {
    requireMessage(input.message);
    if (typeof input.conversationId !== "string" || !input.conversationId.trim() || input.conversationId.length > 256) {
      throw new Error("A valid conversationId is required.");
    }
    if (typeof input.idempotencyKey !== "string" || !input.idempotencyKey.trim() || input.idempotencyKey.length > 256) {
      throw new Error("A valid idempotencyKey is required.");
    }

    const { store, principal, intelligence } = this.options;
    const conversation = await store.getConversation(principal, input.conversationId);
    if (!conversation) return { status: "blocked", conversationId: input.conversationId, reason: "Conversation was not found for this founder." };
    if (conversation.status !== "collecting") {
      return { status: "blocked", conversationId: input.conversationId, reason: `Conversation cannot accept messages while status is ${conversation.status}.` };
    }

    const [snapshot, turns] = await Promise.all([
      store.getSnapshot(principal, input.conversationId),
      store.listTurns(principal, input.conversationId),
    ]);
    if (!snapshot) return { status: "blocked", conversationId: input.conversationId, reason: "Conversation snapshot is unavailable." };

    // A completed command is replayed from durable state before any model call.
    const priorTurn = turns.find((turn) => turn.idempotencyKey === input.idempotencyKey);
    if (priorTurn) {
      if (priorTurn.actor !== "founder" || priorTurn.kind !== "message" || priorTurn.content !== input.message) {
        throw new Error("Intake idempotency key was reused with a different message.");
      }
      if (snapshot.interpretation?.status === "needs_clarification") {
        const assistantKey = `clarification-${createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 40)}`;
        const hasClarificationTurn = turns.some((turn) => turn.idempotencyKey === assistantKey);
        const persisted = hasClarificationTurn
          ? { revision: conversation.revision }
          : await this.persistClarificationTurn({
              conversationId: input.conversationId,
              conversationRevision: conversation.revision,
              snapshot,
              founderIdempotencyKey: input.idempotencyKey,
            });
        if ("blocked" in persisted) return { status: "blocked", conversationId: input.conversationId, reason: persisted.blocked };
        return {
          status: "needs_clarification",
          conversationId: input.conversationId,
          revision: persisted.revision,
          interpretation: snapshot.interpretation,
          blockers: evaluateIntakeReadiness(snapshot.interpretation, snapshot.answers, snapshot.unresolvedConflicts).blockers,
        };
      }
      if (snapshot.interpretation?.status === "ready_for_objective" && snapshot.review) {
        return { status: "ready_for_review", conversationId: input.conversationId, revision: conversation.revision, interpretation: snapshot.interpretation, review: snapshot.review };
      }
      return { status: "blocked", conversationId: input.conversationId, reason: "A prior turn exists but its interpretation checkpoint is unavailable." };
    }

    const history = historyFromTurns(turns);
    const interpreted = await intelligence.interpretTurn({
      request: { message: input.message, conversationId: input.conversationId },
      idempotencyKey: input.idempotencyKey,
      history,
    });
    if (interpreted.status === "blocked") {
      return { status: "blocked", conversationId: input.conversationId, reason: interpreted.reason };
    }

    const nextRevision = conversation.revision + 1;
    const interpretation = interpreted.interpretation;
    const conflicts = interpretation.status === "needs_clarification"
      ? interpretation.conflicts.map((conflict) => ({ id: conflict.id, description: conflict.description, factIds: [...conflict.factIds] }))
      : [];
    const currentFounderTurn: IntakeTurn = {
      id: stableTurnId(input.idempotencyKey),
      conversationId: input.conversationId,
      sequence: turns.length + 1,
      actor: "founder",
      kind: "message",
      content: input.message,
      idempotencyKey: input.idempotencyKey,
      createdAt: new Date().toISOString(),
    };
    const review = makeReview(interpretation, turns, currentFounderTurn);
    const nextSnapshot: IntakeSnapshot = {
      schemaVersion: INTAKE_SCHEMA_VERSION,
      revision: nextRevision,
      interpretation,
      activeQuestionIds: interpretation.status === "needs_clarification" ? interpretation.questions.map((question) => question.id) : [],
      answeredQuestionIds: snapshot.answeredQuestionIds,
      unresolvedConflicts: conflicts,
      answers: snapshot.answers,
      ...(review ? { review } : {}),
    };
    const readiness = evaluateIntakeReadiness(interpretation, nextSnapshot.answers, nextSnapshot.unresolvedConflicts);
    const nextStatus = readiness.ready ? "awaiting_confirmation" as const : "collecting" as const;
    const applied = await store.applyCommand({
      principal,
      conversationId: input.conversationId,
      command: {
        idempotencyKey: input.idempotencyKey,
        expectedRevision: conversation.revision,
        type: "append_message",
        payload: { message: input.message },
      },
      nextStatus,
      snapshot: nextSnapshot,
      turn: { id: stableTurnId(input.idempotencyKey), actor: "founder", kind: "message", content: input.message },
    });
    if (applied.outcome === "not_found") {
      return { status: "blocked", conversationId: input.conversationId, reason: "Conversation disappeared before the turn could be saved." };
    }
    if (applied.outcome === "conflict") {
      return { status: "blocked", conversationId: input.conversationId, reason: `Conversation changed concurrently; current revision is ${applied.currentRevision}. Reload before continuing.` };
    }
    if (interpretation.status === "needs_clarification") {
      const persisted = await this.persistClarificationTurn({
        conversationId: input.conversationId,
        conversationRevision: applied.result.conversation.revision,
        snapshot: nextSnapshot,
        founderIdempotencyKey: input.idempotencyKey,
      });
      if ("blocked" in persisted) return { status: "blocked", conversationId: input.conversationId, reason: persisted.blocked };
      return { status: "needs_clarification", conversationId: input.conversationId, revision: persisted.revision, interpretation, blockers: readiness.blockers };
    }
    return { status: "ready_for_review", conversationId: input.conversationId, revision: applied.result.conversation.revision, interpretation, review: review! };
  }
}
