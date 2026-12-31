import { describe, expect, it, vi } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { MemoryBusinessContextStore } from "../src/core/memory-business-context-store.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import { createReferenceHost } from "../src/examples/reference-host.js";
import {
  ResearchIntelligenceEmployee,
  RESEARCH_SPECIALIST_CONTRACT,
  synthesizeResearchIntelligence,
} from "../src/intelligence/research-employee.js";
import {
  createResearchCapability,
  RESEARCH_SPECIALIST_DEFINITION,
  type ResearchProvider,
  type ResearchRequest,
} from "../src/intelligence/research-specialist.js";
import { SpecialistCatalogue } from "../src/intelligence/specialist-catalogue.js";

const request = {
  query: "Premium home services market in Hyderabad",
  questions: [
    "What providers offer premium home services in Hyderabad?",
    "What customer needs are emphasized by available sources?",
  ],
  geography: "Hyderabad, India",
  targetCustomer: "Premium apartment households",
  maxSources: 3,
};

function createEmployee(enabled = true, failResearch = false) {
  const research = vi.fn(async (_request: ResearchRequest) => {
    if (failResearch) throw new Error("Provider timeout.");
    return ({
    summary: "Available sources describe premium residential service providers and recurring customer needs.",
    findings: [{
      question: request.questions[0]!,
      claim: "Several providers advertise managed residential home services.",
      supportingSourceIds: ["source-1"],
    }, {
      question: request.questions[1]!,
      claim: "Reliability and convenience are recurring themes in the available provider material.",
      supportingSourceIds: ["source-1"],
    }],
    sources: [{
      id: "source-1",
      title: "Residential services overview",
      url: "https://example.com/residential-services",
      domain: "example.com",
      retrievedAt: "2026-12-31T06:00:00.000Z",
      excerpt: "Providers describe managed residential services with an emphasis on reliability and convenience.",
    }],
    unansweredQuestions: [],
    limitations: ["The source is provider-authored and does not independently establish customer demand."],
    completedAt: "2026-12-31T06:00:01.000Z",
    usage: { costMicros: 0 },
  });
  });
  const provider: ResearchProvider = { providerId: "test-research", research };
  const capability = createResearchCapability(provider, { maxCostMicros: 0 });
  const store = new MemoryExecutionStore();
  const businessContextStore = new MemoryBusinessContextStore("tenant-1");
  const host = createReferenceHost({
    identity: { subject: "founder-1", tenantIds: ["tenant-1"] },
    tenantId: "tenant-1",
    workerId: "research-worker",
    createStore: () => store,
    businessContextStore,
    businessContextPermissions: async () => [],
    capabilities: [capability],
    specialistCatalogue: new SpecialistCatalogue("1.0.0", [RESEARCH_SPECIALIST_DEFINITION]),
    enabledSpecialists: enabled
      ? [{ specialistId: "research", specialistVersion: "1.1.0" }]
      : [],
    specialistContracts: [RESEARCH_SPECIALIST_CONTRACT],
    planner: {
      async createPlan(objective) {
        return { objectiveId: objective.id, rationale: "Not used by the explicit employee plan.", steps: [] };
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
      id: "research-grant",
      principal: "founder-1",
      capability: "research.market_brief",
      permissions: ["research.external_sources"],
      maxRisk: "low",
      allowedSideEffects: ["read_only"],
      allowUnsupportedIdempotency: true,
    }]),
    approvalGate: {
      async requestApproval() {
        return { approved: true, approverId: "operator-1" };
      },
    },
    authorizeOperator: async () => true,
  });
  return { employee: new ResearchIntelligenceEmployee(host), host, research, businessContextStore };
}

describe("GAP-017 Research and Intelligence Employee", () => {
  it("routes a bounded research objective through GAP-016 contracts and Core execution", async () => {
    const { employee, host, research } = createEmployee();
    await host.start();

    const result = await employee.run({
      objective: {
        id: "research-employee-run",
        description: "Prepare a source-backed brief on premium home services in Hyderabad.",
        successCriteria: ["Source-backed research returned."],
      },
      research: request,
    });

    expect(result.run.status).toBe("succeeded");
    expect(result.assignments).toMatchObject([{
      taskId: "research-market-brief",
      specialistId: "research",
      specialistVersion: "1.1.0",
      capabilityId: "research.market_brief",
      capabilityVersion: "1.1.0",
    }]);
    expect(result.catalogueVersion).toBe("1.0.0");
    expect(result.run.steps[0]?.result?.output.providerId).toBe("test-research");
    expect(result.intelligence?.findings).toHaveLength(2);
    expect(result.intelligence?.evidenceQuality.evidenceCoverage).toBe("thin");
    expect(result.intelligence?.findings[0]?.sourceIds).toEqual(["source-1"]);
    expect(result.businessContext).toBeNull();
    expect(result.failure).toBeNull();
    expect(research).toHaveBeenCalledOnce();
  });

  it("fails closed when the tenant has not enabled the Research specialist", async () => {
    const { employee, host, research } = createEmployee(false);
    await host.start();

    await expect(employee.run({
      objective: {
        id: "disabled-research-run",
        description: "Prepare research.",
        successCriteria: ["Source-backed research returned."],
      },
      research: request,
    })).rejects.toThrow(/not enabled for this tenant/);

    expect(research).not.toHaveBeenCalled();
  });


  it("binds verified tenant Business Context to the run and research query", async () => {
    const { employee, host, businessContextStore, research } = createEmployee();
    await host.start();
    const fact = await businessContextStore.createFact({
      entityType: "company",
      entityId: "ordinatio",
      key: "target_market",
      value: "B2B service businesses in India",
      source: { type: "user", reference: "founder-provided" },
      status: "verified",
      recordedBy: "founder-1",
    });

    const result = await employee.run({
      objective: {
        id: "context-aware-research",
        description: "Research the market relevant to the company context.",
        successCriteria: ["Source-backed research returned."],
      },
      research: request,
      businessContextSelection: { factIds: [fact.id] },
    });

    expect(result.businessContext?.factCount).toBe(1);
    expect(result.run.objective.businessContext?.facts[0]?.id).toBe(fact.id);
    expect(research.mock.calls[0]?.[0].query).toContain("B2B service businesses in India");
  });

  it("reports provider failure without inventing retries or completion", async () => {
    const { employee, host, research } = createEmployee(true, true);
    await host.start();

    const result = await employee.run({
      objective: {
        id: "provider-failure",
        description: "Research a market despite provider failure.",
        successCriteria: ["Source-backed research returned."],
      },
      research: request,
    });

    // An interrupted provider call is uncertain external execution, not a proven no-effect failure.
    expect(result.run.status).toBe("interrupted");
    expect(result.intelligence).toBeNull();
    expect(result.failure?.state).toBe("partially_completed");
    expect(result.failure?.requiresOperatorEscalation).toBe(true);
    expect(research).toHaveBeenCalledOnce();
  });

  it("synthesis rejects findings whose source register is incomplete", () => {
    expect(() => synthesizeResearchIntelligence({
      schemaVersion: 2,
      summary: "Summary",
      findings: [{ question: "Q?", claim: "Claim", supportingSourceIds: ["missing"] }],
      sources: [],
      unansweredQuestions: [],
      limitations: [],
      quality: { findingAssessments: [] },
    })).toThrow(/missing source/);
  });

  it("rejects objectives without explicit success criteria before planning", async () => {
    const { employee, host, research } = createEmployee();
    await host.start();

    await expect(employee.run({
      objective: { id: "missing-criteria", description: "Research a market.", successCriteria: [] },
      research: request,
    })).rejects.toThrow(/success criteria/);

    expect(research).not.toHaveBeenCalled();
  });
});
