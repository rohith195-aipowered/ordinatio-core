import { describe, expect, it, vi } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { MemoryBusinessContextStore } from "../src/core/memory-business-context-store.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import type { CapabilityRegistration } from "../src/core/capability-registry.js";
import type { Evaluator, Planner } from "../src/core/types.js";
import { createReferenceHost } from "../src/examples/reference-host.js";
import { SpecialistCatalogue } from "../src/intelligence/specialist-catalogue.js";
import { BudgetedIntelligenceModelGateway, MemoryIntelligenceUsageStore, type IntelligenceBudgetPolicy, type IntelligenceModelAdapter } from "../src/intelligence/model-gateway.js";
import { GovernedObjectiveIntelligence, classifyGovernedPlanningDiagnostic } from "../src/intelligence/governed-objective-intelligence.js";

const budgetPolicy: IntelligenceBudgetPolicy = {
  policyId: "intelligence-test-v1",
  policyVersion: "1",
  windowId: "test-window",
  allowedModels: ["test-model"],
  modelByOperation: {
    interpret_intent: "test-model",
    compose_objective: "test-model",
    propose_plan: "test-model",
  },
  promptVersionByOperation: {
    interpret_intent: "interpret-v1",
    compose_objective: "compose-v1",
    propose_plan: "plan-v1",
  },
  maxRequests: 10,
  maxCostMicros: 100,
  tenantMaxRequests: 30,
  tenantMaxCostMicros: 500,
  maxRequestCostMicros: 20,
  maxInputBytes: 32_000,
  maxOutputBytes: 32_000,
  maxOutputTokens: 4_000,
  timeoutMs: 1_000,
};

function setup(options: {
  clarification?: boolean;
  invalidProposal?: boolean;
  authorityInjection?: boolean;
  mutateContextDuringPlanning?: boolean;
  multiSpecialist?: boolean;
} = {}) {
  const store = new MemoryExecutionStore();
  const contextStore = new MemoryBusinessContextStore("tenant-a");
  const catalogue = new SpecialistCatalogue("1.1.0", [
    {
      id: "research.strategy",
      version: "1.0.0",
      domain: "Research & Strategy",
      description: "Coordinates bounded research work.",
      executionMode: "runtime_capability",
      capabilityBindings: [{ capabilityId: "research.brief", capabilityVersion: "1.2.0" }],
    },
    ...(options.multiSpecialist ? [{
      id: "business.operations",
      version: "1.0.0",
      domain: "Business Operations",
      description: "Prepares a bounded launch-readiness plan.",
      executionMode: "runtime_capability" as const,
      capabilityBindings: [{ capabilityId: "operations.launch_plan", capabilityVersion: "1.0.0" }],
    }] : []),
  ]);
  const factPromise = contextStore.createFact({
    entityType: "business", entityId: "acme", key: "service_area", value: "Kokapet",
    source: { type: "user", reference: "onboarding:service-area" }, status: "verified",
    recordedBy: "founder-a", requiredPermissions: ["business.profile.read"],
  });
  const capability: CapabilityRegistration = {
    id: "research.brief",
    version: "1.2.0",
    description: "Prepare a bounded market research brief.",
    risk: "low",
    requiredPermissions: ["research:read"],
    sideEffect: "read_only",
    idempotencySupport: "native",
    timeoutMs: 2_000,
    maxCostMicros: 5,
    inputSchema: {
      type: "object",
      properties: { topic: { type: "string", minLength: 3 } },
      required: ["topic"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { brief: { type: "string" } },
      required: ["brief"],
      additionalProperties: false,
    },
    execute: vi.fn(async (input: Record<string, unknown>) => ({
      summary: "Research brief produced",
      output: { brief: `Research for ${input.topic as string}` },
      usage: { costMicros: 1 },
    })),
  };
  const operationsExecute = vi.fn(async () => ({
    summary: "Launch-readiness plan prepared",
    output: { accepted: true },
    usage: { costMicros: 1 },
  }));
  const operationsCapability: CapabilityRegistration = {
    ...capability,
    id: "operations.launch_plan",
    version: "1.0.0",
    description: "Prepare a bounded launch-readiness plan.",
    inputSchema: {
      type: "object",
      properties: { researchTaskIds: { type: "array", items: { type: "string", minLength: 1 }, minItems: 2 } },
      required: ["researchTaskIds"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { accepted: { type: "boolean" } },
      required: ["accepted"],
      additionalProperties: false,
    },
    execute: operationsExecute,
  };
  const capabilities = options.multiSpecialist ? [capability, operationsCapability] : [capability];
  const planner: Planner = { createPlan: vi.fn(async () => { throw new Error("Default planner must not be invoked by governed submission."); }) };
  const evaluator: Evaluator = {
    async evaluate() {
      return options.multiSpecialist
        ? { passed: true, satisfiedCriteria: ["Market evidence assembled", "Customer needs assessed", "Launch-readiness plan prepared"], unmetCriteria: [], explanation: "Both specialist workstreams completed." }
        : { passed: true, satisfiedCriteria: ["Market brief delivered"], unmetCriteria: [], explanation: "The research capability returned a brief." };
    },
  };
  const host = createReferenceHost({
    identity: { subject: "founder-a", tenantIds: ["tenant-a"] },
    tenantId: "tenant-a",
    workerId: "governed-worker",
    createStore: () => store,
    businessContextStore: contextStore,
    businessContextPermissions: async () => ["business.profile.read"],
    capabilities,
    specialistCatalogue: catalogue,
    enabledSpecialists: [
      { specialistId: "research.strategy", specialistVersion: "1.0.0" },
      ...(options.multiSpecialist ? [{ specialistId: "business.operations", specialistVersion: "1.0.0" }] : []),
    ],
    planner,
    evaluator,
    policyEngine: new StaticPolicyEngine([
      {
        id: "research-grant",
        principal: "founder-a",
        capability: "research.brief",
        permissions: ["research:read"],
        maxRisk: "low",
        allowedSideEffects: ["read_only"],
      },
      ...(options.multiSpecialist ? [{
        id: "operations-grant",
        principal: "founder-a",
        capability: "operations.launch_plan",
        permissions: ["research:read"],
        maxRisk: "low" as const,
        allowedSideEffects: ["read_only" as const],
      }] : []),
    ]),
    approvalGate: { async requestApproval() { return { approved: true, approverId: "operator-a" }; } },
    authorizeOperator: async () => true,
  });

  const providerCalls: string[] = [];
  const observedContextFacts: unknown[][] = [];
  const adapter: IntelligenceModelAdapter = {
    providerId: "test-provider",
    async generate({ operation, payload }) {
      providerCalls.push(operation);
      if (operation === "compose_objective" || operation === "propose_plan") {
        const modelPayload = payload as { businessContextFacts?: unknown[] };
        observedContextFacts.push(modelPayload.businessContextFacts ?? []);
      }
      if (operation === "interpret_intent") {
        return { output: options.clarification ? {
          schemaVersion: 1,
          status: "needs_clarification",
          understoodGoal: "Start a cleaning business.",
          questions: [{ id: "geography", question: "Which area?", reason: "Launch geography changes feasibility.", required: true, answerType: "text" }],
          knownFacts: [],
          missingInformation: ["launch geography"],
          conflicts: [],
        } : {
          schemaVersion: 1,
          status: "ready_for_objective",
          goal: "Validate a local cleaning-service launch.",
          desiredOutcomes: ["Market brief delivered"],
          extractedFacts: [],
          assumptions: [],
          unresolvedRisks: [],
        }, usage: { costMicros: 2, inputTokens: 20, outputTokens: 30 } };
      }
      if (operation === "compose_objective") {
        return { output: {
          description: options.multiSpecialist
            ? "Assemble market evidence and prepare a launch-readiness plan for a cleaning-service launch."
            : "Prepare a verified market brief for a cleaning-service launch.",
          successCriteria: options.multiSpecialist
            ? ["Market evidence assembled", "Customer needs assessed", "Launch-readiness plan prepared"]
            : ["Market brief delivered"],
          constraints: ["Use synthetic business data"],
          context: { launchArea: "Hyderabad" },
          ...(options.authorityInjection ? { tenantId: "attacker-tenant", requestedBy: "attacker-principal" } : {}),
        }, usage: { costMicros: 3 } };
      }
      const request = payload as { objectiveId: string };
      if (options.mutateContextDuringPlanning) {
        const fact = await factPromise;
        await contextStore.reviseFact(fact.id, fact.version, {
          entityType: "business",
          entityId: "acme",
          key: "service_area",
          value: "Financial District",
          source: { type: "user", reference: "onboarding:service-area-revised" },
          status: "verified",
          recordedBy: "founder-a",
          requiredPermissions: ["business.profile.read"],
        });
      }
      return { output: options.invalidProposal ? {
        schemaVersion: 1,
        objectiveId: request.objectiveId,
        rationale: "Uses an unregistered capability.",
        tasks: [{
          id: "research",
          specialistId: "research.strategy",
          specialistVersion: "1.0.0",
          description: "Research the target market.",
          capabilityId: "research.missing",
          capabilityVersion: "1.0.0",
          input: { topic: "Hyderabad cleaning services" },
          dependsOn: [],
          expectedEvidence: ["A sourced market brief"],
          coversCriteria: ["Market brief delivered"],
        }],
        assumptions: [],
        unresolvedRisks: [],
      } : options.multiSpecialist ? {
        schemaVersion: 1,
        objectiveId: request.objectiveId,
        rationale: "Gather market evidence before preparing a launch-readiness plan.",
        tasks: [
          {
            id: "research",
            specialistId: "research.strategy",
            specialistVersion: "1.0.0",
            description: "Assemble source-backed market evidence.",
            capabilityId: "research.brief",
            capabilityVersion: "1.2.0",
            input: { topic: "Hyderabad cleaning services" },
            dependsOn: [],
            expectedEvidence: ["Source-linked market evidence"],
            coversCriteria: ["Market evidence assembled"],
          },
          {
            id: "pricing-scan",
            specialistId: "research.strategy",
            specialistVersion: "1.0.0",
            description: "Assess competitor pricing independently from the market overview.",
            capabilityId: "research.brief",
            capabilityVersion: "1.2.0",
            input: { topic: "Hyderabad home services pricing" },
            dependsOn: [],
            expectedEvidence: ["Competitor pricing evidence"],
            coversCriteria: ["Customer needs assessed"],
          },
          {
            id: "launch-plan",
            specialistId: "business.operations",
            specialistVersion: "1.0.0",
            description: "Prepare launch readiness from the completed research task.",
            capabilityId: "operations.launch_plan",
            capabilityVersion: "1.0.0",
            input: { researchTaskIds: ["research", "pricing-scan"] },
            dependsOn: ["research", "pricing-scan"],
            expectedEvidence: ["Bounded launch-readiness plan"],
            coversCriteria: ["Launch-readiness plan prepared"],
          },
        ],
        assumptions: [],
        unresolvedRisks: ["Worker availability may constrain launch capacity."],
      } : {
        schemaVersion: 1,
        objectiveId: request.objectiveId,
        rationale: "Prepare the bounded market brief.",
        tasks: [{
          id: "research",
          specialistId: "research.strategy",
          specialistVersion: "1.0.0",
          description: "Research the target market.",
          capabilityId: "research.brief",
          capabilityVersion: "1.2.0",
          input: { topic: "Hyderabad cleaning services" },
          dependsOn: [],
          expectedEvidence: ["A sourced market brief"],
          coversCriteria: ["Market brief delivered"],
        }],
        assumptions: [{
          id: "market-density",
          statement: "The target area has sufficient demand.",
          rationale: "To be validated by research.",
          requiresConfirmation: false,
        }],
        unresolvedRisks: ["Worker availability may constrain launch capacity."],
      }, usage: { costMicros: 4 } };
    },
  };
  const usageStore = new MemoryIntelligenceUsageStore();
  const gateway = new BudgetedIntelligenceModelGateway(adapter, usageStore, async () => budgetPolicy);
  const service = new GovernedObjectiveIntelligence({
    host,
    gateway,
    selectContext: async () => {
      const fact = await factPromise;
      return { factIds: [fact.id] };
    },
    createId: () => "objective-governed-1",
  });
  return { host, service, usageStore, providerCalls, observedContextFacts, planner, store, contextStore, factPromise, capabilityExecute: capability.execute, operationsExecute };
}

describe("GovernedObjectiveIntelligence", () => {
  it("clarifies without creating a run or calling later model stages", async () => {
    const state = setup({ clarification: true });
    await state.host.start();
    const result = await state.service.process({
      request: { message: "I want to start a cleaning startup.", conversationId: "conversation-1" },
      idempotencyKey: "turn-clarification-1",
    });
    expect(result.status).toBe("needs_clarification");
    if (result.status === "needs_clarification") {
      expect(result.interpretation.questions[0]?.id).toBe("geography");
    }
    expect(state.providerCalls).toEqual(["interpret_intent"]);
    expect(await state.store.listEvents("objective-governed-1")).toEqual([]);
  });

  it("submits a feasible exact plan with selected context through Core policy and execution", async () => {
    const state = setup();
    await state.host.start();
    const result = await state.service.process({
      request: { message: "I want to validate a cleaning startup in Hyderabad.", conversationId: "conversation-2" },
      idempotencyKey: "turn-submit-1",
      history: [{ role: "user", content: "I am exploring a service business." }],
    });
    expect(result.status).toBe("submitted");
    if (result.status !== "submitted") throw new Error("Expected governed submission.");
    expect(result.run.status).toBe("succeeded");
    expect(result.run.objective.tenantId).toBe("tenant-a");
    expect(result.run.objective.requestedBy).toBe("founder-a");
    expect(result.run.objective.businessContext?.facts.map((fact) => fact.key)).toEqual(["service_area"]);
    expect(state.observedContextFacts).toHaveLength(2);
    const modelFact = state.observedContextFacts[0]?.[0] as Record<string, unknown>;
    expect(modelFact.key).toBe("service_area");
    expect(modelFact.sourceType).toBe("user");
    expect(modelFact).not.toHaveProperty("recordedBy");
    expect(modelFact).not.toHaveProperty("requiredPermissions");
    expect(modelFact).not.toHaveProperty("source");
    expect((state.observedContextFacts[1]?.[0] as { key?: string })?.key).toBe("service_area");
    expect(result.contextFactsHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.run.objective.provenance).toMatchObject({
      source: "governed_intelligence",
      catalogueVersion: "1.1.0",
      assignments: [{ specialistId: "research.strategy", coversCriteria: ["Market brief delivered"] }],
      unresolvedRisks: ["Worker availability may constrain launch capacity."],
      businessContextFactsHash: result.contextFactsHash,
    });
    expect(result.assignments[0]).toMatchObject({
      specialistId: "research.strategy",
      capabilityId: "research.brief",
      coversCriteria: ["Market brief delivered"],
    });
    expect(result.assumptions).toHaveLength(1);
    expect(result.unresolvedRisks).toContain("Worker availability may constrain launch capacity.");
    expect(result.audit).toHaveLength(3);
    expect(state.providerCalls).toEqual(["interpret_intent", "compose_objective", "propose_plan"]);
    expect(state.planner.createPlan).not.toHaveBeenCalled();
    expect(state.usageStore.listAuditEvents().filter((event) => event.event === "request_reserved")).toHaveLength(3);
    const runEvents = await state.store.listEvents(result.run.id);
    expect(runEvents.map((event) => event.type)).toContain("policy.allowed");
    expect(runEvents.find((event) => event.type === "run.created")?.payload).toMatchObject({
      objectiveProvenanceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });


  it("blocks submission when Business Context changes after model planning but before Core snapshot persistence", async () => {
    const state = setup({ mutateContextDuringPlanning: true });
    const createRun = vi.spyOn(state.store, "saveRun");
    const saveSnapshot = vi.spyOn(state.contextStore, "saveSnapshot");
    await state.host.start();
    const result = await state.service.process({
      request: { message: "Prepare a market brief for my cleaning business.", conversationId: "conversation-stale-context" },
      idempotencyKey: "turn-stale-context",
    });
    expect(result).toMatchObject({
      status: "blocked",
      stage: "core_submission",
      reason: "Business Context changed between governed planning and execution submission.",
    });
    expect(createRun).not.toHaveBeenCalled();
    expect(saveSnapshot).not.toHaveBeenCalled();
  });

  it("blocks unsupported capability proposals before creating any execution run", async () => {
    const state = setup({ invalidProposal: true });
    await state.host.start();
    const result = await state.service.process({
      request: { message: "Prepare a cleaning market brief.", conversationId: "conversation-3" },
      idempotencyKey: "turn-invalid-plan",
    });
    expect(result).toMatchObject({ status: "blocked", stage: "feasibility" });
    expect(await state.store.listEvents("objective-governed-1")).toEqual([]);
    expect(state.providerCalls).toEqual(["interpret_intent", "compose_objective", "propose_plan"]);
  });

  it("rejects a repeated idempotency key before a duplicate provider call or Core submission", async () => {
    const state = setup();
    await state.host.start();
    const request = {
      request: { message: "Prepare a cleaning market brief.", conversationId: "conversation-4" },
      idempotencyKey: "turn-idempotent",
    };
    const first = await state.service.process(request);
    expect(first.status).toBe("submitted");
    if (first.status !== "submitted") throw new Error("Expected first governed submission.");
    const second = await state.service.process(request);
    expect(second).toMatchObject({ status: "blocked", stage: "objective_composition" });
    expect(state.providerCalls).toHaveLength(3);
    expect((await state.store.listEvents(first.run.id)).filter((event) => event.type === "run.created")).toHaveLength(1);
  });

  it("rejects model attempts to inject tenant or principal authority into objective composition", async () => {
    const state = setup({ authorityInjection: true });
    await state.host.start();
    const result = await state.service.process({
      request: { message: "Prepare a market brief.", conversationId: "conversation-5" },
      idempotencyKey: "turn-authority",
    });
    expect(result).toMatchObject({ status: "blocked", stage: "objective_composition" });
    expect(state.providerCalls).toEqual(["interpret_intent", "compose_objective"]);
    expect(await state.store.listEvents("objective-governed-1")).toEqual([]);
  });
  it("submits decomposed cross-specialist work for execution only through Core", async () => {
    const state = setup({ multiSpecialist: true });
    await state.host.start();
    const result = await state.service.process({
      request: { message: "Validate a cleaning-service launch and prepare its launch plan.", conversationId: "conversation-multi-specialist" },
      idempotencyKey: "turn-multi-specialist",
    });
    expect(result.status).toBe("submitted");
    if (result.status !== "submitted") throw new Error("Expected cross-specialist governed submission.");
    expect(result.assignments).toMatchObject([
      { taskId: "research", specialistId: "research.strategy", capabilityId: "research.brief", coversCriteria: ["Market evidence assembled"] },
      { taskId: "pricing-scan", specialistId: "research.strategy", capabilityId: "research.brief", coversCriteria: ["Customer needs assessed"] },
      { taskId: "launch-plan", specialistId: "business.operations", capabilityId: "operations.launch_plan", coversCriteria: ["Launch-readiness plan prepared"] },
    ]);
    expect(result.run.objective.provenance).toMatchObject({
      catalogueVersion: "1.1.0",
      assignments: [
        { specialistId: "research.strategy", specialistVersion: "1.0.0" },
        { specialistId: "research.strategy", specialistVersion: "1.0.0" },
        { specialistId: "business.operations", specialistVersion: "1.0.0" },
      ],
    });
    expect(result.run.steps.map((step) => ({ id: step.step.id, dependsOn: step.step.dependsOn }))).toEqual([
      { id: "research", dependsOn: [] },
      { id: "pricing-scan", dependsOn: [] },
      { id: "launch-plan", dependsOn: ["research", "pricing-scan"] },
    ]);
    expect(state.providerCalls).toEqual(["interpret_intent", "compose_objective", "propose_plan"]);
    expect(state.planner.createPlan).not.toHaveBeenCalled();
    expect(state.capabilityExecute).toHaveBeenCalledTimes(2);
    expect(state.operationsExecute).toHaveBeenCalledTimes(1);
    expect(result.audit).toHaveLength(3);
    expect((await state.store.listEvents(result.run.id)).map((event) => event.type)).toContain("policy.allowed");
  });

  it("returns a bounded safe diagnostic for an unsupported model assignment and creates no run", async () => {
    const state = setup({ invalidProposal: true });
    await state.host.start();
    const result = await state.service.process({
      request: { message: "Prepare a market brief.", conversationId: "conversation-safe-diagnostic" },
      idempotencyKey: "turn-safe-diagnostic",
    });
    expect(result.status).toBe("blocked");
    if (result.status !== "blocked") throw new Error("Expected rejected plan.");
    expect(result.stage).toBe("feasibility");
    expect(result.diagnostic).toEqual({
      code: "unsupported_assignment",
      message: "A proposed specialist or capability is unavailable or not enabled for this objective.",
    });
    expect(result.reason).not.toContain("research.missing");
    expect(await state.store.listEvents("objective-governed-1")).toEqual([]);
    expect(state.capabilityExecute).not.toHaveBeenCalled();
    expect(state.operationsExecute).not.toHaveBeenCalled();
  });

  it("classifies planning rejection causes into safe bounded diagnostics", () => {
    const cases = [
      ["Intelligence plan proposal must be a plain object.", "malformed_proposal"],
      ["Specialist research.strategy@1.0.0 is not enabled for this tenant.", "unsupported_assignment"],
      ["Task input does not match capability schema.", "capability_input_mismatch"],
      ["Task launch depends on unknown task research-2.", "missing_dependency"],
      ["Intelligence plan dependency cycle detected at task research.", "dependency_cycle"],
      ["expectedEvidence must contain at least one item.", "missing_evidence"],
      ["Plan tasks do not cover objective success criteria: launch.", "uncovered_success_criteria"],
      ["assumptions[0] requires confirmation and cannot enter a feasible ready plan.", "unconfirmed_assumption"],
    ] as const;
    for (const [detail, code] of cases) {
      const diagnostic = classifyGovernedPlanningDiagnostic(new Error(detail));
      expect(diagnostic.code).toBe(code);
      expect(diagnostic.message.length).toBeLessThan(180);
      expect(diagnostic.message).not.toContain(detail);
    }
  });

});
