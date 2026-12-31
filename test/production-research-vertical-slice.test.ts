import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import { createReferenceHost } from "../src/examples/reference-host.js";
import { createProductionIntakeWorkflow } from "../src/host/production-intake-workflow.js";
import type { IntakeConversation, IntakePrincipal, IntakeSessionStore, IntakeSnapshot, IntakeTurn } from "../src/intelligence/intake-contracts.js";
import { createResearchCapability, RESEARCH_CAPABILITY_ID, RESEARCH_CAPABILITY_VERSION } from "../src/intelligence/research-specialist.js";
import type { ResearchProvider } from "../src/intelligence/research-specialist.js";
import { RESEARCH_SPECIALIST_CONTRACT, ResearchIntelligenceEmployee, synthesizeResearchIntelligence } from "../src/intelligence/research-employee.js";
import { RESEARCH_SPECIALIST_DEFINITION } from "../src/intelligence/research-specialist.js";
import { SpecialistCatalogue } from "../src/intelligence/specialist-catalogue.js";

class TestIntakeStore implements IntakeSessionStore {\n  constructor(readonly tenantId: string) {}
  private readonly conversations = new Map<string, IntakeConversation>();
  private readonly snapshots = new Map<string, IntakeSnapshot>();
  private readonly turns = new Map<string, IntakeTurn[]>();
  private readonly commandKeys = new Set<string>();

  async createConversation(principal: IntakePrincipal, options: { conversationId?: string } = {}): Promise<IntakeConversation> {
    const id = options.conversationId ?? randomUUID();
    const existing = this.conversations.get(id);
    if (existing) return structuredClone(existing);
    const now = new Date().toISOString();
    const conversation: IntakeConversation = {
      id, schemaVersion: 1, tenantId: principal.tenantId, principalId: principal.principalId,
      status: "collecting", revision: 0, createdAt: now, updatedAt: now,
    };
    this.conversations.set(id, conversation);
    this.snapshots.set(id, {
      schemaVersion: 1, revision: 0, activeQuestionIds: [], answeredQuestionIds: [],
      unresolvedConflicts: [], answers: [],
    });
    this.turns.set(id, []);
    return structuredClone(conversation);
  }

  async getConversation(principal: IntakePrincipal, id: string): Promise<IntakeConversation | null> {
    const value = this.conversations.get(id);
    return value && value.tenantId === principal.tenantId && value.principalId === principal.principalId
      ? structuredClone(value) : null;
  }

  async getSnapshot(principal: IntakePrincipal, id: string): Promise<IntakeSnapshot | null> {
    return await this.getConversation(principal, id) ? structuredClone(this.snapshots.get(id)!) : null;
  }

  async listTurns(principal: IntakePrincipal, id: string): Promise<IntakeTurn[]> {
    return await this.getConversation(principal, id) ? structuredClone(this.turns.get(id) ?? []) : [];
  }

  async applyCommand(input: {
    principal: IntakePrincipal; conversationId: string;
    command: { idempotencyKey: string; expectedRevision: number; type: string; payload: Record<string, unknown> };
    nextStatus: IntakeConversation["status"]; snapshot: IntakeSnapshot;
    turn?: Omit<IntakeTurn, "id" | "conversationId" | "sequence" | "createdAt" | "idempotencyKey"> & { id?: string };
    submittedRunId?: string; submittedObjectiveId?: string;
  }): Promise<any> {
    const conversation = await this.getConversation(input.principal, input.conversationId);
    if (!conversation) return { outcome: "not_found" };
    const key = input.conversationId + ":" + input.command.idempotencyKey;
    if (this.commandKeys.has(key)) return { outcome: "replayed", result: { conversation } };
    if (conversation.revision !== input.command.expectedRevision) return { outcome: "conflict", currentRevision: conversation.revision };
    this.commandKeys.add(key);
    const updated: IntakeConversation = {
      ...conversation, status: input.nextStatus, revision: conversation.revision + 1,
      updatedAt: new Date().toISOString(),
      ...(input.submittedRunId ? { submittedRunId: input.submittedRunId } : {}),
      ...(input.submittedObjectiveId ? { submittedObjectiveId: input.submittedObjectiveId } : {}),
    };
    this.conversations.set(updated.id, updated);
    this.snapshots.set(updated.id, structuredClone({ ...input.snapshot, revision: updated.revision }));
    if (input.turn) {
      const list = this.turns.get(updated.id) ?? [];
      list.push({
        ...input.turn, id: input.turn.id ?? randomUUID(), conversationId: updated.id,
        sequence: list.length + 1, createdAt: new Date().toISOString(),
        idempotencyKey: input.command.idempotencyKey,
      });
      this.turns.set(updated.id, list);
    }
    return { outcome: "applied", result: { conversation: structuredClone(updated) } };
  }

  async deleteConversation(principal: IntakePrincipal, id: string): Promise<boolean> {
    const conversation = await this.getConversation(principal, id);
    if (!conversation) return false;
    this.conversations.delete(id); this.snapshots.delete(id); this.turns.delete(id);
    return true;
  }
}

describe("GAP-018 production-composed founder-to-research vertical slice", () => {
  it("takes a founder request through durable intake, confirmation, registered Research capability, Core execution and evidence-linked synthesis", async () => {
    const tenantId = "gap018-vertical-tenant";
    const principalId = "gap018-founder";
    const principal = { tenantId, principalId };
    const execution = new MemoryExecutionStore(tenantId);
    const intake = new TestIntakeStore(tenantId);
    const researchRequest = {
      query: "Premium home services market in Hyderabad",
      questions: ["What customer needs are emphasized by available sources?"],
      geography: "Hyderabad, India",
      targetCustomer: "Premium apartment households",
      maxSources: 2,
    };
    const source = {
      id: "source-hyd-1", title: "Residential services market overview",
      url: "https://research.example.com/hyderabad-services",
      domain: "research.example.com", retrievedAt: "2026-12-31T06:00:00.000Z",
      excerpt: "Providers emphasize reliability and convenience for residential customers.",
    };
    const providerResearch = vi.fn(async () => ({
      summary: "Available provider material emphasizes reliability and convenience.",
      findings: [{
        question: researchRequest.questions[0]!,
        claim: "Reliability and convenience are recurring themes in provider descriptions.",
        supportingSourceIds: [source.id],
      }],
      sources: [source], unansweredQuestions: [],
      limitations: ["Provider-authored material does not independently establish customer demand."],
      completedAt: "2026-12-31T06:00:01.000Z", usage: { costMicros: 0 },
    }));
    const researchProvider: ResearchProvider = { providerId: "gap018-test-research", research: providerResearch };
    const researchCapability = createResearchCapability(researchProvider, { maxCostMicros: 0 });
    const host = createReferenceHost({
      identity: { subject: principalId, tenantIds: [tenantId] },
      tenantId, workerId: "gap018-vertical-worker",
      createStore: () => execution,
      capabilities: [researchCapability],
      specialistCatalogue: new SpecialistCatalogue("1.0.0", [RESEARCH_SPECIALIST_DEFINITION]),
      enabledSpecialists: [{ specialistId: "research", specialistVersion: "1.1.0" }],
      specialistContracts: [RESEARCH_SPECIALIST_CONTRACT],
      planner: {
        async createPlan(objective) {
          return { objectiveId: objective.id, rationale: "The governed model proposal supplies the bounded research plan.", steps: [] };
        },
      },
      evaluator: {
        async evaluate(_objective, _plan, results) {
          const output = results.get("research-market-brief")?.output;
          const passed = !!output && Array.isArray(output.sources) && output.sources.length > 0;
          return {
            passed,
            satisfiedCriteria: passed ? ["Source-backed research returned."] : [],
            unmetCriteria: passed ? [] : ["Source-backed research returned."],
            explanation: passed ? "Core observed source-linked research output." : "No source-linked research output.",
          };
        },
      },
      policyEngine: new StaticPolicyEngine([{
        id: "gap018-research-grant", principal: principalId, capability: RESEARCH_CAPABILITY_ID,
        permissions: ["research.external_sources"], maxRisk: "low", allowedSideEffects: ["read_only"],
        allowUnsupportedIdempotency: true,
      }]),
      approvalGate: { async requestApproval() { return { approved: true, approverId: "gap018-test-operator" }; } },
      authorizeOperator: async () => true,
    });

    const gatewayCalls: string[] = [];
    const gateway = {
      async invoke(_context: unknown, operation: string, payload: any) {
        gatewayCalls.push(operation);
        if (operation === "interpret_intent") return {
          output: {
            schemaVersion: 1, status: "ready_for_objective",
            goal: "Prepare an evidence-backed brief on premium home services in Hyderabad.",
            desiredOutcomes: ["Deliver a source-linked market brief."],
            extractedFacts: [], assumptions: [], unresolvedRisks: [],
          },
          provider: "gap018-model", model: "test-model", requestHash: "a".repeat(64), resultHash: "b".repeat(64),
        };
        if (operation === "compose_objective") return {
          output: {
            description: "Prepare an evidence-backed brief on premium home services in Hyderabad.",
            successCriteria: ["Source-backed research returned."],
          },
          provider: "gap018-model", model: "test-model", requestHash: "c".repeat(64), resultHash: "d".repeat(64),
        };
        if (operation === "propose_plan") return {
          output: {
            schemaVersion: 1, objectiveId: payload.objectiveId,
            rationale: "Use the registered Research specialist to answer the founder's question.",
            tasks: [{
              id: "research-market-brief", specialistId: "research", specialistVersion: "1.1.0",
              description: "Gather source-linked research for the founder's objective.",
              capabilityId: RESEARCH_CAPABILITY_ID, capabilityVersion: RESEARCH_CAPABILITY_VERSION,
              input: researchRequest, dependsOn: [],
              expectedEvidence: ["Source-linked findings", "Limitations and unanswered questions"],
              coversCriteria: ["Source-backed research returned."],
            }],
            assumptions: [], unresolvedRisks: [],
          },
          provider: "gap018-model", model: "test-model", requestHash: "e".repeat(64), resultHash: "f".repeat(64),
        };
        throw new Error("Unexpected model operation: " + operation);
      },
    };

    const production = {
      host, stores: {
        execution, intake, intakeReconciliation: { tenantId, async listDue() { return []; } },
      },
      config: { workerId: "gap018-vertical-worker" },
    };
    const workflow = createProductionIntakeWorkflow({
      production: production as never, principal, gateway: gateway as never,
    });
    await host.start();

    const started = await workflow.intake.start({
      message: "Research premium home services in Hyderabad and deliver a source-backed brief.",
      idempotencyKey: "gap018-founder-request-1",
    });
    expect(started.status).toBe("ready_for_review");
    if (started.status !== "ready_for_review") throw new Error("Founder request did not reach review.");

    const confirmed = await workflow.review.confirm({
      conversationId: started.conversationId,
      expectedRevision: started.revision,
      draftHash: started.review.draftHash,
      idempotencyKey: "gap018-founder-confirm-1",
    });
    expect(confirmed.status).toBe("submitted");
    if (confirmed.status !== "submitted") throw new Error("Founder confirmation did not submit a Core objective.");
    expect(confirmed.conversation.status).toBe("submitted");
    expect(confirmed.result.run.status).toBe("succeeded");
    expect(confirmed.result.assignments).toMatchObject([{
      specialistId: "research", specialistVersion: "1.1.0",
      capabilityId: RESEARCH_CAPABILITY_ID, capabilityVersion: RESEARCH_CAPABILITY_VERSION,
    }]);
    expect(gatewayCalls).toEqual(["interpret_intent", "compose_objective", "propose_plan"]);
    expect(providerResearch).toHaveBeenCalledOnce();

    const raw = confirmed.result.run.steps.find((step) => step.step.id === "research-market-brief")?.result?.output;
    expect(raw).toBeTruthy();
    const delivery = synthesizeResearchIntelligence(raw as Record<string, unknown>);
    expect(delivery.findings).toMatchObject([{
      claim: "Reliability and convenience are recurring themes in provider descriptions.",
      sourceIds: [source.id], domains: [source.domain],
    }]);
    expect(delivery.sourceRegister).toMatchObject([{
      id: source.id, url: source.url, domain: source.domain,
    }]);
    expect(delivery.limitations).toContain("Provider-authored material does not independently establish customer demand.");
    expect(delivery.interpretation).toContain("not proof of claim truth");
  });
});
