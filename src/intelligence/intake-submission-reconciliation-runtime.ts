import { createHash } from "node:crypto";
import type { RunRecord } from "../core/types.js";
import type { IntakeSessionStore, IntakePrincipal, IntakeSnapshot } from "./intake-contracts.js";
import type { ReadyForObjectiveInterpretation } from "./intent-contracts.js";
import type { GovernedObjectiveIntelligence, IntentConversationTurn } from "./governed-objective-intelligence.js";
import type {
  CoreObjectiveSubmissionLookup,
  IntakeSubmissionReconciliationIdentity,
  IntakeSubmissionReconciliationStore,
} from "./intake-submission-reconciliation-contracts.js";
import { IntakeSubmissionReconciliationWorker } from "./intake-submission-reconciliation-worker.js";

export interface IntakeSubmissionReconciliationRuntimeOptions {
  intakeStore: IntakeSessionStore;
  reconciliationStore: IntakeSubmissionReconciliationStore;
  intelligence: GovernedObjectiveIntelligence;
  lookup: CoreObjectiveSubmissionLookup;
  workerId: string;
  leaseMs?: number;
  retryDelayMs?: number;
  now?: () => Date;
}

function historyFromTurns(turns: Awaited<ReturnType<IntakeSessionStore["listTurns"]>>): IntentConversationTurn[] {
  return turns.flatMap((turn) => {
    if (!turn.content || (turn.actor !== "founder" && turn.actor !== "assistant")) return [];
    return [{ role: turn.actor === "founder" ? "user" as const : "assistant" as const, content: turn.content }];
  });
}

function completionKey(identity: IntakeSubmissionReconciliationIdentity): string {
  return `complete-${createHash("sha256").update(identity.confirmationIdempotencyKey).digest("hex").slice(0, 48)}`;
}

function exactRun(identity: IntakeSubmissionReconciliationIdentity, run: RunRecord): {runId:string;tenantId:string;principalId:string;objectiveId:string} {
  if (run.objective.tenantId !== identity.principal.tenantId ||
      run.objective.requestedBy !== identity.principal.principalId ||
      run.objective.id !== identity.objectiveId ||
      typeof run.id !== "string" || !run.id.trim()) {
    throw new Error("Governed Core run does not match the pending intake identity.");
  }
  return { runId: run.id, tenantId: run.objective.tenantId, principalId: run.objective.requestedBy, objectiveId: run.objective.id };
}

/**
 * Production composition for GAP-014E-D.
 * Rebuilds the exact reviewed handoff from durable intake state, reuses its
 * original idempotency/objective identity, and atomically records the verified
 * Core run on the intake conversation through the session store.
 */
export class IntakeSubmissionReconciliationRuntime {
  private readonly worker: IntakeSubmissionReconciliationWorker;

  constructor(private readonly options: IntakeSubmissionReconciliationRuntimeOptions) {
    const { intelligence } = options;
    if (!options.workerId.trim() || options.workerId.length > 200) throw new Error("A valid reconciliation workerId is required.");
    this.worker = new IntakeSubmissionReconciliationWorker({
      store: options.reconciliationStore,
      lookup: options.lookup,
      workerId: options.workerId,
      ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
      ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
      ...(options.now ? { now: options.now } : {}),
      resubmitAfterAuthoritativeAbsence: async (identity) => {
        const state = await this.loadPendingState(identity);
        const turns = await options.intakeStore.listTurns(identity.principal, identity.conversationId);
        const originalMessage = turns.find((turn) => turn.actor === "founder" && turn.kind === "message" && turn.content)?.content;
        if (!originalMessage) throw new Error("Original founder objective message is unavailable.");
        const result = await intelligence.process({
          request: { message: originalMessage, conversationId: identity.conversationId },
          idempotencyKey: identity.confirmationIdempotencyKey,
          history: historyFromTurns(turns),
          reviewedInterpretation: state.snapshot.interpretation as ReadyForObjectiveInterpretation,
          objectiveId: identity.objectiveId,
        });
        if (result.status !== "submitted") throw new Error(`Governed resubmission was not confirmed at ${result.status}.`);
        return exactRun(identity, result.run);
      },
      linkSubmittedRun: async (identity, runId) => this.linkSubmittedRun(identity, runId),
    });
  }

  private async loadPendingState(identity: IntakeSubmissionReconciliationIdentity): Promise<{conversation: Awaited<ReturnType<IntakeSessionStore["getConversation"]>>;snapshot:IntakeSnapshot}> {
    const { intakeStore } = this.options;
    const conversation = await intakeStore.getConversation(identity.principal, identity.conversationId);
    const snapshot = await intakeStore.getSnapshot(identity.principal, identity.conversationId);
    if (!conversation || !snapshot) throw new Error("Pending intake conversation or snapshot was not found.");
    if (conversation.status !== "submission_pending" ||
        conversation.revision !== identity.confirmedRevision ||
        conversation.submittedObjectiveId !== identity.objectiveId ||
        snapshot.revision !== identity.confirmedRevision ||
        snapshot.review?.draftHash !== identity.draftHash ||
        snapshot.interpretation?.status !== "ready_for_objective") {
      throw new Error("Durable intake checkpoint does not match the reconciliation identity.");
    }
    if (this.options.intelligence.tenantContext.tenantId !== identity.principal.tenantId ||
        this.options.intelligence.tenantContext.principalId !== identity.principal.principalId) {
      throw new Error("Governed intelligence host identity does not match the pending intake principal.");
    }
    return { conversation, snapshot };
  }

  private async linkSubmittedRun(identity: IntakeSubmissionReconciliationIdentity, runId: string): Promise<void> {
    const { intakeStore } = this.options;
    const state = await this.loadPendingState(identity).catch(async (error) => {
      const existing = await intakeStore.getConversation(identity.principal, identity.conversationId);
      if (existing?.status === "submitted" &&
          existing.submittedObjectiveId === identity.objectiveId &&
          existing.submittedRunId === runId) return null;
      throw error;
    });
    if (!state) return;
    const snapshot: IntakeSnapshot = { ...state.snapshot, revision: identity.confirmedRevision + 1 };
    const result = await intakeStore.applyCommand({
      principal: identity.principal,
      conversationId: identity.conversationId,
      command: {
        idempotencyKey: completionKey(identity),
        expectedRevision: identity.confirmedRevision,
        type: "confirm_submission",
        payload: { draftHash: identity.draftHash, runId },
      },
      nextStatus: "submitted",
      snapshot,
      submittedObjectiveId: identity.objectiveId,
      submittedRunId: runId,
    });
    if (result.outcome === "applied" || result.outcome === "replayed") {
      if (result.result.conversation.status !== "submitted" ||
          result.result.conversation.submittedObjectiveId !== identity.objectiveId ||
          result.result.conversation.submittedRunId !== runId) {
        throw new Error("Intake completion replay returned a conflicting submitted identity.");
      }
      return;
    }
    if (result.outcome === "conflict") {
      const current = await intakeStore.getConversation(identity.principal, identity.conversationId);
      if (current?.status === "submitted" && current.submittedObjectiveId === identity.objectiveId && current.submittedRunId === runId) return;
      throw new Error(`Intake completion revision conflict; current revision is ${result.currentRevision}.`);
    }
    throw new Error("Intake conversation disappeared before the verified Core run could be linked.");
  }

  /** Execute one bounded reconciliation attempt for a previously confirmed intake. */
  reconcile(identity: IntakeSubmissionReconciliationIdentity) {
    return this.worker.reconcile(identity);
  }
}
