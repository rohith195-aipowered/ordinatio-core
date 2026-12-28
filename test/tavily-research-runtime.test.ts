import { describe, expect, it, vi } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import { createReferenceHost } from "../src/examples/reference-host.js";
import { createResearchCapability, type ResearchProvider } from "../src/intelligence/research-specialist.js";

describe("GAP-013C Research Specialist runtime wiring", () => {
  it("executes a registered research provider through the tenant-bound reference host", async () => {
    const research = vi.fn(async () => ({
      summary: "Two source excerpts were retrieved.",
      findings: [{
        question: "What is the market trend?",
        claim: "Source excerpt: demand is growing.",
        supportingSourceIds: ["source-1"]
      }],
      sources: [{
        id: "source-1",
        title: "Market overview",
        url: "https://example.com/market",
        domain: "example.com",
        retrievedAt: "2026-12-22T08:00:00.000Z",
        excerpt: "Demand is growing."
      }],
      unansweredQuestions: [],
      limitations: ["Search excerpts are not independent verification."],
      completedAt: "2026-12-22T08:00:00.000Z",
      usage: { costMicros: 0 }
    }));
    const provider: ResearchProvider = { providerId: "fake-tavily", research };
    const capability = createResearchCapability(provider, { maxCostMicros: 0 });
    const store = new MemoryExecutionStore();

    const host = createReferenceHost({
      identity: { subject: "founder-1", tenantIds: ["tenant-1"] },
      tenantId: "tenant-1",
      workerId: "research-worker",
      createStore: () => store,
      capabilities: [capability],
      planner: {
        async createPlan(objective) {
          return {
            objectiveId: objective.id,
            rationale: "Execute a bounded market research request.",
            steps: [{
              id: "research",
              description: "Research the market",
              capability: "research.market_brief",
              capabilityVersion: "1.0.0",
              input: {
                query: "Premium home services market",
                questions: ["What is the market trend?"],
                maxSources: 3
              },
              dependsOn: [],
              risk: "low",
              requiresApproval: false
            }]
          };
        }
      },
      evaluator: {
        async evaluate(_objective, _plan, results) {
          const sources = results.get("research")?.output.sources;
          const passed = Array.isArray(sources) && sources.length === 1;
          return {
            passed,
            satisfiedCriteria: passed ? ["Source-linked research returned."] : [],
            unmetCriteria: passed ? [] : ["Source-linked research returned."],
            explanation: passed ? "Research returned." : "Research missing."
          };
        }
      },
      policyEngine: new StaticPolicyEngine([{
        id: "research-grant",
        principal: "founder-1",
        capability: "research.market_brief",
        permissions: ["research.external_sources"],
        maxRisk: "low",
        allowedSideEffects: ["read_only"],
        allowUnsupportedIdempotency: true
      }]),
      approvalGate: {
        async requestApproval() {
          return { approved: true, approverId: "local-operator" };
        }
      },
      authorizeOperator: async () => true
    });

    await host.start();
    const run = await host.submit({
      id: "research-runtime-test",
      description: "Research the market.",
      successCriteria: ["Source-linked research returned."]
    });

    expect(run.status).toBe("succeeded");
    expect(run.steps[0]?.status).toBe("succeeded");
    expect(run.steps[0]?.result?.output.providerId).toBe("fake-tavily");
    expect(research).toHaveBeenCalledOnce();
  });
});
