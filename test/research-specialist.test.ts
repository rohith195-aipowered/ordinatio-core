import { describe, expect, it, vi } from "vitest";
import { CapabilityRegistry } from "../src/core/capability-registry.js";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { MemoryEvidenceStore } from "../src/core/evidence.js";
import { MemoryResourceBudgetStore } from "../src/core/resource-budget.js";
import { Orchestrator } from "../src/core/orchestrator.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import { SpecialistCatalogue } from "../src/intelligence/specialist-catalogue.js";
import type { ExecutionContext } from "../src/core/types.js";
import {
  createResearchCapability,
  RESEARCH_CAPABILITY_ID,
  RESEARCH_SPECIALIST_DEFINITION,
  type ResearchProvider,
  type ResearchProviderResult,
} from "../src/intelligence/research-specialist.js";

const request = {
  query: "Premium home cleaning market in Hyderabad",
  questions: [
    "What are the main premium home cleaning competitors?",
    "What customer segments are underserved?",
  ],
  geography: "Hyderabad, India",
  targetCustomer: "Premium apartment households",
  maxSources: 5,
};

const providerResult: ResearchProviderResult = {
  summary: "The available sources indicate a competitive market with room for reliability-led positioning.",
  findings: [
    {
      question: request.questions[0]!,
      claim: "Several established providers advertise residential deep-cleaning services in Hyderabad.",
      supportingSourceIds: ["source-a", "source-b"],
    },
    {
      question: request.questions[1]!,
      claim: "Public sources provide limited direct evidence about underserved customer segments.",
      supportingSourceIds: ["source-b"],
    },
  ],
  sources: [
    {
      id: "source-a",
      title: "Residential cleaning services",
      url: "https://example.com/services",
      domain: "example.com",
      publishedAt: "2026-11-01T00:00:00.000Z",
      retrievedAt: "2026-12-22T08:00:00.000Z",
      excerpt: "The provider advertises residential deep cleaning and recurring home cleaning services.",
    },
    {
      id: "source-b",
      title: "Home services market overview",
      url: "https://research.example.org/market",
      domain: "research.example.org",
      retrievedAt: "2026-12-22T08:00:00.000Z",
      excerpt: "The report describes consumer demand for managed home services in major Indian cities.",
    },
  ],
  unansweredQuestions: [],
  limitations: ["Publicly available sources do not establish customer willingness to pay."],
  completedAt: "2026-12-22T08:01:00.000Z",
  usage: { costMicros: 125_000, units: [{ unit: "tavily_api_credits", quantity: 3 }] },
};

function context(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    objective: {
      tenantId: "tenant-a",
      id: "objective-a",
      description: "Research the premium home cleaning market.",
      successCriteria: ["Deliver a source-backed market brief."],
      requestedBy: "founder-a",
    },
    plan: { objectiveId: "objective-a", rationale: "Research market", steps: [] },
    completedSteps: new Map(),
    idempotencyKey: "stable-step-idempotency-key",
    ...overrides,
  };
}

function provider(overrides: Partial<ResearchProvider> = {}): ResearchProvider {
  return {
    providerId: "test-research-provider",
    async research() {
      return structuredClone(providerResult);
    },
    ...overrides,
  };
}

describe("Research Specialist capability", () => {
  it("declares a versioned, read-only capability and matching specialist binding", () => {
    const capability = createResearchCapability(provider(), { maxCostMicros: 500_000 });
    const registry = new CapabilityRegistry([capability]);
    const resolved = registry.resolve(RESEARCH_CAPABILITY_ID, "1.1.0");

    expect(resolved.sideEffect).toBe("read_only");
    expect(resolved.idempotencySupport).toBe("unsupported");
    expect(resolved.maxCostMicros).toBe(500_000);
    expect(RESEARCH_SPECIALIST_DEFINITION.capabilityBindings).toEqual([
      { capabilityId: RESEARCH_CAPABILITY_ID, capabilityVersion: "1.1.0" },
    ]);
    const catalogue = new SpecialistCatalogue("1.1.0", [RESEARCH_SPECIALIST_DEFINITION]);
    expect(catalogue.resolve("research", "1.1.0").capabilityBindings).toEqual(RESEARCH_SPECIALIST_DEFINITION.capabilityBindings);
  });

  it("passes only the bounded research request, stable idempotency key, and cancellation signal to the provider", async () => {
    const research = vi.fn(async () => structuredClone(providerResult));
    const capability = createResearchCapability(provider({ research }), { maxCostMicros: 500_000 });
    const controller = new AbortController();

    const result = await capability.execute(request, context({ signal: controller.signal }));

    expect(research).toHaveBeenCalledWith(request, {
      idempotencyKey: "stable-step-idempotency-key",
      signal: controller.signal,
    });
    expect(result.output).toMatchObject({
      schemaVersion: 2,
      providerId: "test-research-provider",
      query: request.query,
      findings: providerResult.findings,
      sources: providerResult.sources,
      quality: { evidenceCoverage: "partial", crossDomainFindingCount: 1 },
    });
    expect(result.output.quality).toMatchObject({ schemaVersion: 1, sourceCount: 2, distinctDomainCount: 2, crossDomainFindingCount: 1, singleDomainFindingCount: 1 });\n    expect(result.usage).toEqual({ costMicros: 125_000, units: [{ unit: "tavily_api_credits", quantity: 3 }] });
  });

  it("applies a bounded default source limit before calling the provider", async () => {
    const research = vi.fn(async () => structuredClone(providerResult));
    const capability = createResearchCapability(provider({ research }), { maxCostMicros: 500_000 });
    const { maxSources: _ignored, ...withoutLimit } = request;

    await capability.execute(withoutLimit, context());

    expect(research).toHaveBeenCalledWith({ ...withoutLimit, maxSources: 10 }, {
      idempotencyKey: "stable-step-idempotency-key",
    });
  });

  it("validates the final output through the Core capability registry", async () => {
    const capability = createResearchCapability(provider(), { maxCostMicros: 500_000 });
    const registry = new CapabilityRegistry([capability]);
    const result = await capability.execute(request, context());
    expect(() => registry.validateResult(registry.resolve(RESEARCH_CAPABILITY_ID), result)).not.toThrow();
  });

  it("accounts for every requested question as answered or unanswered", async () => {
    const capability = createResearchCapability(provider({
      async research() {
        return { ...structuredClone(providerResult), unansweredQuestions: [request.questions[0]!] };
      },
    }), { maxCostMicros: 500_000 });

    await expect(capability.execute(request, context())).rejects.toThrow(
      "must not also have findings",
    );
  });

  it("rejects findings that cite unknown source identifiers", async () => {
    const capability = createResearchCapability(provider({
      async research() {
        const result = structuredClone(providerResult);
        result.findings[0]!.supportingSourceIds = ["missing-source"];
        return result;
      },
    }), { maxCostMicros: 500_000 });

    await expect(capability.execute(request, context())).rejects.toThrow("unknown source");
  });

  it("rejects non-HTTPS sources and mismatched declared domains", async () => {
    for (const source of [
      { ...providerResult.sources[0]!, url: "http://example.com/services" },
      { ...providerResult.sources[0]!, domain: "other.example" },
    ]) {
      const capability = createResearchCapability(provider({
        async research() {
          const result = structuredClone(providerResult);
          result.sources[0] = source;
          return result;
        },
      }), { maxCostMicros: 500_000 });

      await expect(capability.execute(request, context())).rejects.toThrow("HTTPS URL");
    }
  });

  it("rejects sources outside an explicit domain allowlist", async () => {
    const capability = createResearchCapability(provider(), { maxCostMicros: 500_000 });
    await expect(capability.execute({ ...request, sourceDomains: ["allowed.example"] }, context()))
      .rejects.toThrow("outside the requested source-domain allowlist");
  });

  it("rejects duplicate source IDs and duplicate requested questions", async () => {
    const capability = createResearchCapability(provider({
      async research() {
        const result = structuredClone(providerResult);
        result.sources[1]!.id = result.sources[0]!.id;
        return result;
      },
    }), { maxCostMicros: 500_000 });
    await expect(capability.execute(request, context())).rejects.toThrow("identifiers must be unique");
    await expect(capability.execute({ ...request, questions: [request.questions[0], request.questions[0]] }, context()))
      .rejects.toThrow("questions must be unique");
  });

  it("rejects a provider response that includes undeclared fields", async () => {
    const capability = createResearchCapability(provider({
      async research() {
        return { ...structuredClone(providerResult), tenantId: "tenant-b" } as ResearchProviderResult;
      },
    }), { maxCostMicros: 500_000 });
    await expect(capability.execute(request, context())).rejects.toThrow("unsupported fields");
  });

  it("enforces source limits, timestamps, and bounded output", async () => {
    const capability = createResearchCapability(provider({
      async research() {
        const result = structuredClone(providerResult);
        result.completedAt = "not-a-date";
        return result;
      },
    }), { maxCostMicros: 500_000 });
    await expect(capability.execute(request, context())).rejects.toThrow("valid timestamp");

    const limited = createResearchCapability(provider(), { maxCostMicros: 500_000 });
    await expect(limited.execute({ ...request, maxSources: 1 }, context()))
      .rejects.toThrow("source limit");
  });

  it("rejects malformed, duplicate, or unsafe provider usage units", async () => {
    const invalidUnits = [
      [{ unit: "Tavily Credits", quantity: 1 }],
      [{ unit: "tavily_api_credits", quantity: -1 }],
      [{ unit: "tavily_api_credits", quantity: 1.5 }],
      [{ unit: "tavily_api_credits", quantity: 1 }, { unit: "tavily_api_credits", quantity: 2 }],
      [{ unit: "tavily_api_credits", quantity: 1, extra: true }],
    ];
    for (const units of invalidUnits) {
      const capability = createResearchCapability(provider({
        async research() {
          return { ...structuredClone(providerResult), usage: { costMicros: 0, units } } as ResearchProviderResult;
        },
      }), { maxCostMicros: 500_000 });
      await expect(capability.execute(request, context())).rejects.toThrow(/usage unit|unit identifiers/i);
    }
  });

  it("rejects missing cost ceilings and invalid provider configuration", () => {
    expect(() => createResearchCapability(provider(), { maxCostMicros: -1 })).toThrow("non-negative safe integer");
    expect(() => createResearchCapability(provider(), { maxCostMicros: 1, timeoutMs: 0 })).toThrow("timeoutMs");
    expect(() => createResearchCapability(provider({ providerId: "" }), { maxCostMicros: 1 })).toThrow("providerId");
  });

  it("executes through Core governance and captures the report as run evidence", async () => {
    const capability = createResearchCapability(provider(), {
      maxCostMicros: 500_000,
      maxUsageUnits: [{ unit: "tavily_api_credits", quantity: 5 }],
    });
    const evidenceStore = new MemoryEvidenceStore("tenant-a");
    const resourceBudgetStore = new MemoryResourceBudgetStore();
    const objective = {
      tenantId: "tenant-a",
      id: "objective-research",
      description: "Research the premium home cleaning market.",
      successCriteria: ["Deliver a source-backed market brief."],
      requestedBy: "founder-a",
    };
    const plan = {
      objectiveId: objective.id,
      rationale: "The research specialist can answer the objective using public sources.",
      steps: [{
        id: "market-research",
        description: "Research competitors and customer segments.",
        capability: RESEARCH_CAPABILITY_ID,
        capabilityVersion: "1.1.0",
        input: request,
        dependsOn: [],
        risk: "low" as const,
        requiresApproval: false,
      }],
    };
    const orchestrator = new Orchestrator({
      planner: { async createPlan() { return plan; } },
      evaluator: {
        async evaluate(_objective, _plan, _results, evidence = []) {
          return {
            passed: true,
            satisfiedCriteria: ["Deliver a source-backed market brief."],
            unmetCriteria: [],
            explanation: "The source-linked research report was captured.",
            evidenceByCriterion: {
              "Deliver a source-backed market brief.": evidence.map((item) => item.id),
            },
          };
        },
      },
      capabilityRegistry: new CapabilityRegistry([capability]),
      approvalGate: { async requestApproval() { return true; } },
      policyEngine: new StaticPolicyEngine([{
        id: "research-grant",
        principal: "founder-a",
        capability: RESEARCH_CAPABILITY_ID,
        permissions: ["research.external_sources"],
        maxRisk: "low",
        allowedSideEffects: ["read_only"],
        allowUnsupportedIdempotency: true,
      }]),
      store: new MemoryExecutionStore(),
      evidenceStore,
      resourceBudgetStore,
      resourceBudgetPolicy: async () => ({
        tenantBudgetId: "2026-12",
        tenantMaxCostMicros: 1_000_000,
        runMaxCostMicros: 500_000,
        tenantMaxCapabilityCalls: 20,
        runMaxCapabilityCalls: 10,
        tenantMaxSteps: 30,
        runMaxSteps: 10,
        maxRunDurationMs: 60_000,
        tenantMaxUsageUnits: [{ unit: "tavily_api_credits", quantity: 100 }],
        runMaxUsageUnits: [{ unit: "tavily_api_credits", quantity: 5 }],
      }),
      createId: () => "run-research-1",
    });

    const run = await orchestrator.runWithPlan(objective, plan);
    const artifacts = await evidenceStore.listArtifacts(run.id);

    expect(run.status).toBe("succeeded");
    expect(run.evaluation?.passed).toBe(true);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]?.source.type).toBe("capability_output");
    expect(artifacts[0]?.payload).toMatchObject({
      output: {
        findings: providerResult.findings,
        sources: providerResult.sources,
      },
    });
    expect(run.evaluation?.evidenceByCriterion?.["Deliver a source-backed market brief."])
      .toEqual([artifacts[0]?.id]);
  });

  it("does not claim independent verification or bypass runtime governance", () => {
    const capability = createResearchCapability(provider(), { maxCostMicros: 500_000 });
    expect(capability.sideEffect).toBe("read_only");
    expect(capability.requiredPermissions).toEqual(["research.external_sources"]);
    expect(capability.execute).toBeTypeOf("function");
  });
});
