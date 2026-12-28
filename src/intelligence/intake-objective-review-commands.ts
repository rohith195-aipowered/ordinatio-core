import { createHash } from "node:crypto";
import { canonicalJson } from "../core/plan-validator.js";
import type { GovernedObjectiveIntelligence, GovernedObjectiveResult } from "./governed-objective-intelligence.js";
import type { IntakeConversation, IntakePrincipal, IntakeSessionStore, IntakeSnapshot, IntakeTurn } from "./intake-contracts.js";
import type { ReadyForObjectiveInterpretation } from "./intent-contracts.js";
import { validateIntakePrincipal } from "./intake-validation.js";

export type IntakeConfirmationResult =
  | { status: "submitted"; conversation: IntakeConversation; result: Extract<GovernedObjectiveResult, { status: "submitted" }> }
  | { status: "submission_pending"; conversation: IntakeConversation; reason: string }
  | { status: "blocked"; conversationId: string; reason: string }
  | { status: "conflict"; conversationId: string; currentRevision: number };

function stableObjectiveId(principal: IntakePrincipal, conversationId: string, revision: number, draftHash: string, key: string): string {
  const hex = createHash("sha256")
    .update(canonicalJson({ tenantId: principal.tenantId, principalId: principal.principalId, conversationId, revision, draftHash, key }))
    .digest("hex").slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function reviewedDraftHash(snapshot: IntakeSnapshot): string | undefined {
  const review = snapshot.review;
  if (!review) return undefined;
  const draft = {
    goal: review.goal,
    desiredOutcomes: review.desiredOutcomes,
    userStatedFacts: review.userStatedFacts,
    inferredAssumptions: review.inferredAssumptions,
    constraints: review.constraints,
    unresolvedRisks: review.unresolvedRisks,
  };
  return createHash("sha256").update(canonicalJson(draft)).digest("hex");
}

function historyFromTurns(turns: readonly IntakeTurn[]) {
  return turns.flatMap((turn) => {
    if (!turn.content || (turn.actor !== "founder" && turn.actor !== "assistant")) return [];
    return [{ role: turn.actor === "founder" ? "user" as const : "assistant" as const, content: turn.content }];
  });
}

/**
 * GAP-014D: exact review/hash-bound founder confirmation and durable governed handoff.
 * A pending submission is never automatically replayed; GAP-014E owns reconciliation.
 */
export class IntakeObjectiveReviewCommands {
  constructor(
    private readonly store: IntakeSessionStore,
    private readonly principal: IntakePrincipal,
    private readonly intelligence: GovernedObjectiveIntelligence,
  ) {
    validateIntakePrincipal(principal);
  }

  async confirm(input: {
    conversationId: string;
    expectedRevision: number;
    draftHash: string;
    idempotencyKey: string;
  }): Promise<IntakeConfirmationResult> {
    if (!input.conversationId.trim() || input.conversationId.length > 256) throw new Error("A valid conversationId is required.");
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw new Error("A valid expectedRevision is required.");
    if (!/^[0-9a-f]{64}$/.test(input.draftHash)) throw new Error("draftHash must be a lowercase SHA-256 digest.");
    if (!input.idempotencyKey.trim() || input.idempotencyKey.length > 256) throw new Error("A valid idempotencyKey is required.");

    const { store, principal, intelligence } = this;
    const conversation = await store.getConversation(principal, input.conversationId);
    const snapshot = await store.getSnapshot(principal, input.conversationId);
    if (!conversation || !snapshot) return { status: "blocked", conversationId: input.conversationId, reason: "Conversation or review snapshot was not found." };
    const isPendingRetry = conversation.status === "submission_pending" &&
      conversation.revision === input.expectedRevision + 1 &&
      snapshot.revision === conversation.revision;
    if (!isPendingRetry && (conversation.revision !== input.expectedRevision || snapshot.revision !== input.expectedRevision)) {
      return { status: "conflict", conversationId: input.conversationId, currentRevision: conversation.revision };
    }
    if (conversation.status !== "awaiting_confirmation" && !isPendingRetry) {
      return { status: "blocked", conversationId: input.conversationId, reason: conversation.status === "submitted"
        ? "This objective was already submitted; reload its Core run rather than confirming again."
        : "Conversation is not awaiting founder confirmation." };
    }
    if (snapshot.interpretation?.status !== "ready_for_objective" || !snapshot.review) {
      return { status: "blocked", conversationId: input.conversationId, reason: "A validated objective review is not available." };
    }
    const actualHash = reviewedDraftHash(snapshot);
    if (!actualHash || actualHash !== input.draftHash || snapshot.review.draftHash !== input.draftHash) {
      return { status: "conflict", conversationId: input.conversationId, currentRevision: conversation.revision };
    }

    const turns = await store.listTurns(principal, input.conversationId);
    const originalMessage = turns.find((turn) => turn.actor === "founder" && turn.content)?.content;
    if (!originalMessage) return { status: "blocked", conversationId: input.conversationId, reason: "Original founder objective message is unavailable." };

    const objectiveId = stableObjectiveId(principal, input.conversationId, input.expectedRevision, input.draftHash, input.idempotencyKey);
    const pendingSnapshot: IntakeSnapshot = { ...snapshot, revision: input.expectedRevision + 1 };
    const intent = await store.applyCommand({
      principal,
      conversationId: input.conversationId,
      command: {
        idempotencyKey: input.idempotencyKey,
        expectedRevision: input.expectedRevision,
        type: "confirm_submission",
        payload: { draftHash: input.draftHash },
      },
      nextStatus: "submission_pending",
      snapshot: pendingSnapshot,
      submittedObjectiveId: objectiveId,
      turn: {
        actor: "founder",
        kind: "review",
        content: `Founder confirmed objective review ${input.draftHash} at revision ${input.expectedRevision}.`,
      },
    });
    if (intent.outcome === "not_found") return { status: "blocked", conversationId: input.conversationId, reason: "Conversation disappeared before confirmation was recorded." };
    if (intent.outcome === "conflict") return { status: "conflict", conversationId: input.conversationId, currentRevision: intent.currentRevision };
    if (intent.outcome === "replayed") {
      const replayedConversation = intent.result.conversation.status === "submitted"
        ? intent.result.conversation
        : conversation;
      return {
        status: "submission_pending",
        conversation: replayedConversation,
        reason: replayedConversation.status === "submitted"
          ? "This confirmation was already completed; reload the submitted Core run."
          : "The durable submission intent already exists. Automatic replay is disabled until GAP-014E reconciliation is available.",
      };
    }

    const result = await intelligence.process({
      request: { message: originalMessage, conversationId: input.conversationId },
      idempotencyKey: input.idempotencyKey,
      history: historyFromTurns(turns),
      reviewedInterpretation: snapshot.interpretation as ReadyForObjectiveInterpretation,
      objectiveId,
    });
    if (result.status !== "submitted") {
      return {
        status: "submission_pending",
        conversation: intent.result.conversation,
        reason: result.status === "blocked"
          ? `Governed handoff remains pending at ${result.stage}; no successful Core submission is confirmed. ${result.reason}`
          : "Governed handoff did not produce a Core submission; reconciliation is required.",
      };
    }

    const completedSnapshot: IntakeSnapshot = { ...pendingSnapshot, revision: intent.result.conversation.revision + 1 };
    const completion = await store.applyCommand({
      principal,
      conversationId: input.conversationId,
      command: {
        idempotencyKey: `complete-${createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 48)}`,
        expectedRevision: intent.result.conversation.revision,
        type: "confirm_submission",
        payload: { draftHash: input.draftHash },
      },
      nextStatus: "submitted",
      snapshot: completedSnapshot,
      submittedObjectiveId: result.objectiveId,
      submittedRunId: result.run.id,
    });
    if (completion.outcome !== "applied" && completion.outcome !== "replayed") {
      return {
        status: "submission_pending",
        conversation: intent.result.conversation,
        reason: "Core returned a run identity, but durable intake completion could not be confirmed. Reconciliation is required.",
      };
    }
    return { status: "submitted", conversation: completion.result.conversation, result };
  }
}
