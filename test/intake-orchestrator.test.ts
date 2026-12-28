import { describe, expect, it, vi } from "vitest";
import { IntakeOrchestrator } from "../src/intelligence/intake-orchestrator.js";
import type { GovernedObjectiveIntelligence } from "../src/intelligence/governed-objective-intelligence.js";
import { BudgetedIntelligenceModelGateway, deriveIntelligenceRequestId, MemoryIntelligenceUsageStore } from "../src/intelligence/model-gateway.js";
import type { IntakeConversation, IntakePrincipal, IntakeSessionStore, IntakeSnapshot, IntakeTurn } from "../src/intelligence/intake-contracts.js";

const principal: IntakePrincipal = { tenantId: "tenant-a", principalId: "founder-a" };
const needsClarification = {
  schemaVersion: 1 as const,
  status: "needs_clarification" as const,
  understoodGoal: "Launch a premium cleaning business",
  questions: [{ id: "q-city", question: "Which city?", reason: "Location affects feasibility.", required: true, answerType: "text" as const }],
  knownFacts: [],
  missingInformation: ["city"],
  conflicts: [],
};
const ready = {
  schemaVersion: 1 as const,
  status: "ready_for_objective" as const,
  goal: "Launch a premium cleaning business in Hyderabad",
  desiredOutcomes: ["Launch the service"],
  extractedFacts: [{ id: "f-city", key: "city", value: "Hyderabad", origin: "user_stated" as const, supportingText: "Hyderabad" }],
  assumptions: [],
  unresolvedRisks: [],
};

function harness() {
  let conversation: IntakeConversation | null = null;
  let snapshot: IntakeSnapshot | null = null;
  const turns: IntakeTurn[] = [];
  const store = {
    async createConversation() {
      const now = new Date().toISOString();
      conversation = { id: "conversation-1", schemaVersion: 1, tenantId: principal.tenantId, principalId: principal.principalId, status: "collecting", revision: 1, createdAt: now, updatedAt: now };
      snapshot = { schemaVersion: 1, revision: 1, activeQuestionIds: [], answeredQuestionIds: [], unresolvedConflicts: [], answers: [] };
      return conversation;
    },
    async getConversation(_principal: IntakePrincipal, id: string) { return id === conversation?.id ? conversation : null; },
    async getSnapshot() { return snapshot; },
    async listTurns() { return [...turns]; },
    async applyCommand(input: any) {
      if (!conversation) return { outcome: "not_found" as const };
      const replay = turns.find((turn) => turn.idempotencyKey === input.command.idempotencyKey);
      if (replay) return { outcome: "replayed" as const, result: { conversation, turn: replay } };
      if (conversation.revision !== input.command.expectedRevision) return { outcome: "conflict" as const, currentRevision: conversation.revision };
      conversation = { ...conversation, revision: conversation.revision + 1, status: input.nextStatus, updatedAt: new Date().toISOString() };
      snapshot = input.snapshot;
      if (input.turn) turns.push({ ...input.turn, id: input.turn.id, conversationId: conversation.id, sequence: turns.length + 1, idempotencyKey: input.command.idempotencyKey, createdAt: new Date().toISOString() });
      return { outcome: "applied" as const, result: { conversation, turn: turns.at(-1) } };
    },
    async deleteConversation() { return true; },
  } as unknown as IntakeSessionStore;
  const interpretTurn = vi.fn()
    .mockResolvedValueOnce({ status: "interpreted", correlationId: "conversation-1", interpretation: needsClarification, audit: [] })
    .mockResolvedValueOnce({ status: "interpreted", correlationId: "conversation-1", interpretation: ready, audit: [] });
  const intelligence = { interpretTurn } as unknown as GovernedObjectiveIntelligence;
  return { store, intelligence, interpretTurn, orchestrator: new IntakeOrchestrator({ store, principal, intelligence }), turns: () => turns };
}

describe("IntakeOrchestrator", () => {
  it("persists a founder turn, carries history forward, and reaches review without submitting to Core", async () => {
    const h = harness();
    const first = await h.orchestrator.start({ message: "I want to launch a premium cleaning business.", idempotencyKey: "turn-1" });
    expect(first.status).toBe("needs_clarification");
    expect(h.turns()).toHaveLength(2);
    expect(h.turns()[1]).toMatchObject({ actor: "assistant", kind: "clarification" });

    const second = await h.orchestrator.sendMessage({ conversationId: "conversation-1", message: "The city is Hyderabad.", idempotencyKey: "turn-2" });
    expect(second.status).toBe("ready_for_review");
    expect(h.turns()).toHaveLength(3);
    expect(h.interpretTurn).toHaveBeenCalledTimes(2);
    expect(h.interpretTurn.mock.calls[1]?.[0].history).toHaveLength(2);
    expect(h.interpretTurn.mock.calls[1]?.[0].history[0]).toEqual({ role: "user", content: "I want to launch a premium cleaning business." });
    expect(h.interpretTurn.mock.calls[1]?.[0].history[1]?.role).toBe("assistant");
    if (second.status === "ready_for_review") {
      expect(second.review.goal).toContain("Hyderabad");
      expect(second.review.userStatedFacts[0]?.sourceTurnIds).toHaveLength(1);
      expect(h.turns()[1]?.content).toContain("\n");
    }
  });

  it("replays a completed turn from durable state without invoking the model again", async () => {
    const h = harness();
    const first = await h.orchestrator.start({ message: "I want a cleaning business.", idempotencyKey: "same-key" });
    expect(first.status).toBe("needs_clarification");
    const replay = await h.orchestrator.sendMessage({ conversationId: "conversation-1", message: "I want a cleaning business.", idempotencyKey: "same-key" });
    expect(replay.status).toBe("needs_clarification");
    expect(h.interpretTurn).toHaveBeenCalledTimes(1);
    expect(h.turns()).toHaveLength(2);
  });


  it("recovers interpretation after intake persistence fails without a second provider call", async () => {
    let conversation: IntakeConversation | null = null;
    let snapshot: IntakeSnapshot | null = null;
    const turns: IntakeTurn[] = [];
    let failNextCommand = true;
    const store = {
      async createConversation() {
        const now = new Date().toISOString();
        conversation = {
          id: "recovery-conversation", schemaVersion: 1, tenantId: principal.tenantId,
          principalId: principal.principalId, status: "collecting", revision: 1,
          createdAt: now, updatedAt: now,
        };
        snapshot = { schemaVersion: 1, revision: 1, activeQuestionIds: [], answeredQuestionIds: [], unresolvedConflicts: [], answers: [] };
        return conversation;
      },
      async getConversation(_principal: IntakePrincipal, id: string) {
        return id === conversation?.id ? conversation : null;
      },
      async getSnapshot() { return snapshot; },
      async listTurns() { return [...turns]; },
      async applyCommand(input: any) {
        if (failNextCommand) {
          failNextCommand = false;
          throw new Error("simulated intake persistence failure");
        }
        if (!conversation) return { outcome: "not_found" as const };
        if (conversation.revision !== input.command.expectedRevision) {
          return { outcome: "conflict" as const, currentRevision: conversation.revision };
        }
        conversation = { ...conversation, revision: conversation.revision + 1, status: input.nextStatus, updatedAt: new Date().toISOString() };
        snapshot = input.snapshot;
        if (input.turn) turns.push({
          ...input.turn, id: input.turn.id, conversationId: conversation.id,
          sequence: turns.length + 1, idempotencyKey: input.command.idempotencyKey,
          createdAt: new Date().toISOString(),
        });
        return { outcome: "applied" as const, result: { conversation, turn: turns.at(-1) } };
      },
    } as unknown as IntakeSessionStore;

    const usageStore = new MemoryIntelligenceUsageStore();
    const generate = vi.fn(async () => ({
      output: needsClarification,
      usage: { costMicros: 3, inputTokens: 9, outputTokens: 14 },
    }));
    const gateway = new BudgetedIntelligenceModelGateway(
      { providerId: "recovery-test-provider", generate },
      usageStore,
      async () => ({
        policyId: "test-policy", policyVersion: "1", windowId: "test-window",
        allowedModels: ["test-model"],
        modelByOperation: { interpret_intent: "test-model", compose_objective: "test-model", propose_plan: "test-model" },
        promptVersionByOperation: { interpret_intent: "interpret-v1", compose_objective: "compose-v1", propose_plan: "plan-v1" },
        maxRequests: 10, maxCostMicros: 100, tenantMaxRequests: 20, tenantMaxCostMicros: 200,
        maxRequestCostMicros: 20, maxInputBytes: 64 * 1024, maxOutputBytes: 64 * 1024,
        maxOutputTokens: 2_000, timeoutMs: 1_000,
      }),
    );
    const intelligence = {
      async interpretTurn(input: any) {
        const requestId = deriveIntelligenceRequestId(principal.tenantId, principal.principalId, input.idempotencyKey, "interpret_intent");
        const result = await gateway.invoke({
          tenantId: principal.tenantId, principalId: principal.principalId,
          correlationId: input.request.conversationId, requestId,
        }, "interpret_intent", { request: input.request, history: input.history ?? [] });
        return { status: "interpreted" as const, correlationId: input.request.conversationId, interpretation: result.output, audit: [] };
      },
    } as unknown as GovernedObjectiveIntelligence;
    const orchestrator = new IntakeOrchestrator({ store, principal, intelligence });

    await expect(orchestrator.start({
      message: "I want to launch a premium cleaning business.",
      idempotencyKey: "crash-recovery-key",
    })).rejects.toThrow(/simulated intake persistence failure/);

    const recovered = await orchestrator.sendMessage({
      conversationId: "recovery-conversation",
      message: "I want to launch a premium cleaning business.",
      idempotencyKey: "crash-recovery-key",
    });
    expect(recovered.status).toBe("needs_clarification");
    expect(generate).toHaveBeenCalledOnce();
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ actor: "founder", kind: "message" });
    expect(turns[1]).toMatchObject({ actor: "assistant", kind: "clarification" });
  });

  it("rejects idempotency-key reuse with a different message", async () => {
    const h = harness();
    await h.orchestrator.start({ message: "First message", idempotencyKey: "same-key" });
    await expect(h.orchestrator.sendMessage({ conversationId: "conversation-1", message: "Changed message", idempotencyKey: "same-key" }))
      .rejects.toThrow(/different message/);
  });
});
