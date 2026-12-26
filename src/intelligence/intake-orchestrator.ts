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

function stableTurnId(key: string): string {\n  const hex = createHash("sha256").update(key).digest("hex").slice(0, 32).split("");\n  hex[12] = "5"; hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);\n  const value = hex.join("");\n  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;\n}\n\nfunction makeReview(interpretation: Extract<GovernedInterpretationResult, { status: "interpreted" }>["interpretation"], sourceTurnIds: string[]): NonNullable<IntakeSnapshot["review"]> | undefined {
  if (interpretation.status !== "ready_for_objective") return undefined;
  const draft = {
    goal: interpretation.goal,
    desiredOutcomes: interpretation.desiredOutcomes,
    userStatedFacts: interpretation.extractedFacts
      .filter((fact) => fact.origin === "user_stated")
      .map((fact) => ({ id: fact.id, key: fact.key, value: fact.value, sourceTurnIds })),
    inferredAssumptions: interpretation.assumptions,
    constraints: [] as string[],
    unresolvedRisks: interpretation.unresolvedRisks,
  };
  return { ...draft, draftHash: createHash("sha256").update(canonicalJson(draft)).digest("hex") };
}

/**
 * Multi-turn, durable founder-intake adapter.
 *
 * This slice deliberately stops at a reviewable interpretation. It never composes
 * an objective, proposes a plan, or submits to Core; GAP-014D owns confirmation
 * and the governed handoff.
 */
export class IntakeOrchestrator {
  constructor(private readonly options: IntakeOrchestratorOptions) {
    validateIntakePrincipal(options.principal);
  }

  async start(input: { message: string; idempotencyKey: string }): Promise<IntakeOrchestrationResult> {
    requireMessage(input.message);
    const conversation = await this.options.store.createConversation(this.options.principal);
    return this.sendMessage({ conversationId: conversation.id, ...input });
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

    const history = historyFromTurns(turns);
    history.push({ role: "user", content: input.message });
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
      ? interpretation.conflicts.map((conflict) => ({
          id: conflict.id,
          description: conflict.description,
          factIds: [...conflict.factIds],
        }))
      : [];
    const nextSnapshot: IntakeSnapshot = {
      schemaVersion: INTAKE_SCHEMA_VERSION,
      revision: nextRevision,
      interpretation,
      activeQuestionIds: interpretation.status === "needs_clarification"
        ? interpretation.questions.map((question) => question.id)
        : [],
      answeredQuestionIds: snapshot.answeredQuestionIds,
      unresolvedConflicts: conflicts,
      answers: snapshot.answers,
      ...(makeReview(interpretation, [...turns.filter((turn) => turn.actor === "founder").map((turn) => turn.id), stableTurnId(input.idempotencyKey)]) ? { review: makeReview(interpretation, [...turns.filter((turn) => turn.actor === "founder").map((turn) => turn.id), stableTurnId(input.idempotencyKey)])! } : {}),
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
      return {
        status: "needs_clarification",
        conversationId: input.conversationId,
        revision: applied.result.conversation.revision,
        interpretation,
        blockers: readiness.blockers,
      };
    }
    return {
      status: "ready_for_review",
      conversationId: input.conversationId,
      revision: applied.result.conversation.revision,
      interpretation,
      review: nextSnapshot.review!,
    };
  }
}
