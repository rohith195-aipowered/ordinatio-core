import { describe, expect, it, vi } from "vitest";
import { CapabilityRegistry } from "../src/core/capability-registry.js";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import type { CapabilityRegistration } from "../src/core/capability-registry.js";
import type { Evaluator, Planner } from "../src/core/types.js";
import { createReferenceHost } from "../src/examples/reference-host.js";
import { MemoryBusinessContextStore } from "../src/core/memory-business-context-store.js";

function fixture(overrides: Partial<Parameters<typeof createReferenceHost>[0]> = {}) {
  const store = new MemoryExecutionStore();
  const capability: CapabilityRegistration = {
    id: "report.create",
    version: "1.0.0",
    description: "Create a report",
    risk: "high",
    requiredPermissions: ["reports:write"],
    sideEffect: "reversible",
    idempotencySupport: "native",
    timeoutMs: 2_000,
    inputSchema: {
      type: "object",
      properties: { title: { type: "string", minLength: 1 } },
      required: ["title"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { created: { type: "boolean" }, title: { type: "string" } },
      required: ["created", "title"],
      additionalProperties: false,
    },
    async execute(input) {
      return {
        summary: "Report created",
        output: { created: true, title: input.title as string },
      };
    },
  };
  const planner: Planner = {
    async createPlan(objective) {
      return {
        objectiveId: objective.id,
        rationale: "Create the requested report.",
        steps: [{
          id: "create",
          description: "Create report",
          capability: "report.create",
          capabilityVersion: "1.0.0",
          input: { title: "Tenant report" },
          dependsOn: [],
          risk: "low",
          requiresApproval: false,
        }],
      };
    },
  };
  const evaluator: Evaluator = {
    async evaluate(_objective, _plan, results) {
      const passed = results.get("create")?.output.created === true;
      return {
        passed,
        satisfiedCriteria: passed ? ["Report exists"] : [],
        unmetCriteria: passed ? [] : ["Report exists"],
        explanation: passed ? "Report exists." : "Report is missing.",
      };
    },
  };
  const host = createReferenceHost({
    identity: { subject: "user-1", tenantIds: ["tenant-a"] },
    tenantId: "tenant-a",
    workerId: "reference-worker",
    createStore: () => store,
    capabilities: [capability],
    planner,
    evaluator,
    policyEngine: new StaticPolicyEngine([{
      id: "reports-v1",
      principal: "user-1",
      capability: "report.create",
      permissions: ["reports:write"],
      maxRisk: "high",
      allowedSideEffects: ["reversible"],
      requiresApproval: true,
    }]),
    approvalGate: {
      async requestApproval() {
        return { approved: true, approverId: "operator-1" };
      },
    },
    authorizeOperator: async () => true,
    ...overrides,
  });
  return { host, store, capability };
}

describe("GAP-003 reference host", () => {
  it("requires startup recovery before accepting work", async () => {
    const { host } = fixture();
    await expect(host.submit({
      id: "objective-1",
      description: "Create a report",
      successCriteria: ["Report exists"],
    })).rejects.toThrow("Call start() first.");

    const startup = await host.start();
    expect(startup.recoveredRuns).toEqual([]);
    expect(startup.sagaRecovery).toEqual([]);
    await expect(host.start()).rejects.toThrow("already been started");
  });

  it("derives tenant and principal from verified identity and wires policy, approval, execution and events", async () => {
    const approval = vi.fn(async () => ({ approved: true, approverId: "operator-1" }));
    const { host } = fixture({
      approvalGate: { requestApproval: approval },
    });
    await host.start();

    const submission = {
      id: "objective-2",
      description: "Create a report",
      successCriteria: ["Report exists"],
      tenantId: "attacker-tenant",
      requestedBy: "attacker-principal",
    } as Parameters<typeof host.submit>[0];

    const completed = await host.submit(submission);
    expect(completed.status).toBe("succeeded");
    expect(completed.objective.tenantId).toBe("tenant-a");
    expect(completed.objective.requestedBy).toBe("user-1");
    expect(approval).toHaveBeenCalledOnce();

    const inspected = await host.inspect(completed.id);
    expect(inspected?.run.status).toBe("succeeded");
    expect(inspected?.events.map((event) => event.type)).toContain("policy.allowed");
    expect(inspected?.events.map((event) => event.type)).toContain("run.approved");
    expect(inspected?.events.at(-1)?.type).toBe("run.succeeded");
    await expect(host.executeNext()).resolves.toBeNull();
  });

  it("resolves one immutable tenant context before planning and carries it through execution", async () => {
    const contextStore = new MemoryBusinessContextStore("tenant-a");
    const fact = await contextStore.createFact({
      entityType: "business", entityId: "acme", key: "service_area", value: "Kokapet",
      source: { type: "user", reference: "onboarding:service-area" }, status: "verified", recordedBy: "user-1",
      requiredPermissions: ["business.profile.read"],
    });
    let plannerSnapshotId: string | undefined;
    let capabilitySnapshotId: string | undefined;
    const { host, store } = fixture({
      businessContextStore: contextStore,
      businessContextPermissions: async () => ["business.profile.read"],
      planner: {
        async createPlan(objective) {
          plannerSnapshotId = objective.businessContext?.id;
          expect(objective.businessContext?.facts).toHaveLength(1);
          expect(objective.businessContext?.facts[0]).toMatchObject({ id: fact.id, value: "Kokapet", version: 1 });
          return {
            objectiveId: objective.id, rationale: "Use verified service area.",
            steps: [{ id: "create", description: "Create report", capability: "report.create", capabilityVersion: "1.0.0", input: { title: "Tenant report" }, dependsOn: [], risk: "low", requiresApproval: false }],
          };
        },
      },
      capabilities: [{
        id: "report.create", version: "1.0.0", description: "Create a report", risk: "high", requiredPermissions: ["reports:write"],
        sideEffect: "reversible", idempotencySupport: "native", timeoutMs: 2_000,
        inputSchema: { type: "object", properties: { title: { type: "string", minLength: 1 } }, required: ["title"], additionalProperties: false },
        outputSchema: { type: "object", properties: { created: { type: "boolean" }, title: { type: "string" } }, required: ["created", "title"], additionalProperties: false },
        async execute(_input, execution) {
          capabilitySnapshotId = execution.objective.businessContext?.id;
          return { summary: "Report created", output: { created: true, title: "Tenant report" } };
        },
      }],
    });
    await host.start();
    const run = await host.submit({ id: "objective-context", description: "Create a report", successCriteria: ["Report exists"] });
    expect(run.status).toBe("succeeded");
    expect(plannerSnapshotId).toBeDefined();
    expect(capabilitySnapshotId).toBe(plannerSnapshotId);
    expect(run.objective.businessContext).toMatchObject({ id: plannerSnapshotId, runId: run.id, tenantId: "tenant-a" });
    expect((await contextStore.getSnapshot(plannerSnapshotId!))?.contentHash).toBe(run.objective.businessContext?.contentHash);
    const createdEvent = (await store.listEvents(run.id)).find((event) => event.type === "run.created");
    expect(createdEvent?.payload).toMatchObject({ businessContextSnapshotId: plannerSnapshotId, businessContextContentHash: run.objective.businessContext?.contentHash });
  });

  it("submits an exact prevalidated plan with trusted identity and model-selected context", async () => {
    const contextStore = new MemoryBusinessContextStore("tenant-a");
    const selected = await contextStore.createFact({
      entityType: "business", entityId: "acme", key: "service_area", value: "Kokapet",
      source: { type: "user", reference: "onboarding:service-area" }, status: "verified",
      recordedBy: "user-1", requiredPermissions: ["business.profile.read"],
    });
    const planner = { createPlan: vi.fn(async () => { throw new Error("default planner must not run"); }) };
    let observedContext: unknown;
    const { host, store } = fixture({
      planner,
      businessContextStore: contextStore,
      businessContextPermissions: async () => ["business.profile.read"],
      capabilities: [{
        id: "report.create", version: "1.0.0", description: "Create a report",
        risk: "high", requiredPermissions: ["reports:write"], sideEffect: "reversible",
        idempotencySupport: "native", timeoutMs: 2_000,
        inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false },
        outputSchema: { type: "object", properties: { created: { type: "boolean" }, title: { type: "string" } }, required: ["created", "title"], additionalProperties: false },
        async execute(_input, execution) {
          observedContext = execution.objective.businessContext?.facts;
          return { summary: "Report created", output: { created: true, title: "Governed report" } };
        },
      }],
    });
    await host.start();
    const suppliedPlan = {
      objectiveId: "objective-governed",
      rationale: "Validated by the application feasibility gate.",
      steps: [{
        id: "create", description: "Create report", capability: "report.create",
        capabilityVersion: "1.0.0", input: { title: "Governed report" },
        dependsOn: [], risk: "low" as const, requiresApproval: false,
      }],
    };
    const run = await host.submitPlanned({
      id: "objective-governed", description: "Create a report", successCriteria: ["Report exists"],
      tenantId: "attacker-tenant", requestedBy: "attacker-principal",
    } as never, suppliedPlan, { factIds: [selected.id] });
    expect(run.status).toBe("succeeded");
    expect(run.objective.tenantId).toBe("tenant-a");
    expect(run.objective.requestedBy).toBe("user-1");
    expect(run.objective.businessContext?.facts.map((fact) => fact.id)).toEqual([selected.id]);
    expect(observedContext).toMatchObject([{ id: selected.id, value: "Kokapet" }]);
    expect(planner.createPlan).not.toHaveBeenCalled();
    expect((await store.listEvents(run.id)).map((event) => event.type)).toContain("run.created");
  });

  it("rejects explicit context selection without an authoritative Business Context store", async () => {
    const { host } = fixture();
    await host.start();
    await expect(host.submitPlanned({
      id: "objective-no-context-store", description: "Create a report", successCriteria: ["Report exists"],
    }, {
      objectiveId: "objective-no-context-store", rationale: "No context required",
      steps: [{ id: "create", description: "Create report", capability: "report.create", capabilityVersion: "1.0.0", input: { title: "Tenant report" }, dependsOn: [], risk: "low", requiresApproval: false }],
    }, { factIds: [] })).rejects.toThrow(/Business Context resolver is required/);
  });

  it("captures a frozen tenant specialist enablement overlay at host construction", async () => {
    const catalogue = new (await import("../src/intelligence/specialist-catalogue.js")).SpecialistCatalogue("1.0.0", [{
      id: "reports.writer",
      version: "1.0.0",
      domain: "Reporting",
      description: "Creates bounded reports.",
      executionMode: "runtime_capability",
      capabilityBindings: [{ capabilityId: "report.create", capabilityVersion: "1.0.0" }],
    }]);
    const enabled = [{ specialistId: "reports.writer", specialistVersion: "1.0.0" }];
    const { host } = fixture({
      specialistCatalogue: catalogue,
      enabledSpecialists: enabled,
    });
    enabled.splice(0, 1);
    await host.start();
    const feasible = host.assessPlan({
      schemaVersion: 1,
      objectiveId: "objective-catalogue-snapshot",
      rationale: "Create the report.",
      tasks: [{
        id: "create",
        specialistId: "reports.writer",
        specialistVersion: "1.0.0",
        description: "Create report",
        capabilityId: "report.create",
        capabilityVersion: "1.0.0",
        input: { title: "Tenant report" },
        dependsOn: [],
        expectedEvidence: ["A created report"],
        coversCriteria: ["Report exists"],
      }],
      assumptions: [],
      unresolvedRisks: [],
    }, "objective-catalogue-snapshot", ["Report exists"]);
    expect(feasible.plan.steps[0]?.capability).toBe("report.create");
  });

  it("fails closed when the configured Business Context store belongs to another tenant", () => {
    const contextStore = new MemoryBusinessContextStore("tenant-b");
    expect(() => fixture({ businessContextStore: contextStore })).toThrow(/does not match/);
  });

  it("rejects identities that are not members of the requested tenant", () => {
    expect(() => fixture({
      identity: { subject: "user-1", tenantIds: ["tenant-b"] },
    })).toThrow("not a member of the requested tenant");
  });

  it("requires the application authorization adapter for operator reconciliation", async () => {
    const { host } = fixture({ authorizeOperator: async () => false });
    await host.start();
    await expect(host.reconcileStep({
      runId: "missing-run",
      stepId: "step",
      reason: "Investigate uncertain action",
      resolution: { outcome: "failed" },
    })).rejects.toThrow("not authorized for operator control-plane actions");
  });
  it("selects only exact trusted-context facts while identity and permissions remain host-owned", async () => {
    const contextStore = new MemoryBusinessContextStore("tenant-a");
    const selected = await contextStore.createFact({
      entityType: "business", entityId: "acme", key: "service_area", value: "Kokapet",
      source: { type: "user", reference: "onboarding:service-area" }, status: "verified",
      recordedBy: "user-1", requiredPermissions: ["business.profile.read"],
    });
    await contextStore.createFact({
      entityType: "business", entityId: "acme", key: "billing_currency", value: "INR",
      source: { type: "user", reference: "onboarding:billing" }, status: "verified",
      recordedBy: "user-1", requiredPermissions: ["business.finance.read"],
    });
    const selector = vi.fn(async (context: { tenantId: string; principalId: string }, objective: { tenantId: string; requestedBy: string }) => {
      expect(context).toMatchObject({ tenantId: "tenant-a", principalId: "user-1" });
      expect(objective).toMatchObject({ tenantId: "tenant-a", requestedBy: "user-1" });
      return { factIds: [selected.id] };
    });
    let plannerFacts: unknown;
    const { host } = fixture({
      businessContextStore: contextStore,
      businessContextPermissions: async () => ["business.profile.read"],
      businessContextSelection: selector,
      planner: {
        async createPlan(objective) {
          plannerFacts = objective.businessContext?.facts;
          return {
            objectiveId: objective.id, rationale: "Use only selected context.",
            steps: [{ id: "create", description: "Create report", capability: "report.create", capabilityVersion: "1.0.0", input: { title: "Tenant report" }, dependsOn: [], risk: "low", requiresApproval: false }],
          };
        },
      },
    });
    await host.start();
    const run = await host.submit({
      id: "objective-selective-context", description: "Create a report", successCriteria: ["Report exists"],
      tenantId: "attacker-tenant", requestedBy: "attacker-principal",
    } as Parameters<typeof host.submit>[0]);
    expect(run.status).toBe("succeeded");
    expect(selector).toHaveBeenCalledOnce();
    expect(plannerFacts).toMatchObject([{ id: selected.id, key: "service_area", value: "Kokapet" }]);
    expect((plannerFacts as unknown[]).length).toBe(1);
    expect(run.objective.businessContext?.permissions).toEqual(["business.profile.read"]);
  });

  it("fails closed when an explicitly selected fact is inaccessible", async () => {
    const contextStore = new MemoryBusinessContextStore("tenant-a");
    const restricted = await contextStore.createFact({
      entityType: "business", entityId: "acme", key: "bank_account", value: "secret",
      source: { type: "user" }, status: "verified", recordedBy: "user-1",
      requiredPermissions: ["business.finance.read"],
    });
    const planner = { createPlan: vi.fn(async () => ({
      objectiveId: "objective-fail-closed", rationale: "must not run",
      steps: [{ id: "create", description: "Create report", capability: "report.create", capabilityVersion: "1.0.0", input: { title: "Tenant report" }, dependsOn: [], risk: "low" as const, requiresApproval: false }],
    })) };
    const { host } = fixture({
      businessContextStore: contextStore,
      businessContextPermissions: async () => ["business.profile.read"],
      businessContextSelection: async () => ({ factIds: [restricted.id] }),
      planner,
    });
    await host.start();
    await expect(host.submit({
      id: "objective-fail-closed", description: "Create a report", successCriteria: ["Report exists"],
    })).rejects.toThrow(/missing, rejected, or inaccessible/);
    expect(planner.createPlan).not.toHaveBeenCalled();
  });

  it("rejects selector attempts to supply permissions, proposed-fact access, or broad filters", async () => {
    const contextStore = new MemoryBusinessContextStore("tenant-a");
    const planner = { createPlan: vi.fn(async () => ({
      objectiveId: "objective-invalid-selection", rationale: "must not run", steps: [],
    })) };
    for (const selection of [
      { factIds: ["fact-1"], permissions: ["business.finance.read"] },
      { factIds: ["fact-1"], includeProposed: true },
      {},
      { entityType: "business" },
    ]) {
      const { host } = fixture({
        businessContextStore: contextStore,
        businessContextPermissions: async () => [],
        businessContextSelection: async () => selection as never,
        planner,
      });
      await host.start();
      await expect(host.submit({
        id: "objective-invalid-selection", description: "Create a report", successCriteria: ["Report exists"],
      })).rejects.toThrow(/unsupported fields|requires exact factIds or an exact entityType/);
    }
    expect(planner.createPlan).not.toHaveBeenCalled();
  });

  it("requires an authoritative Business Context store when selection is configured", () => {
    expect(() => fixture({
      businessContextSelection: async () => ({ factIds: [] }),
    })).toThrow(/Business Context store is required/);
  });

  it("supports one exact structured entity/key selection without broad tenant retrieval", async () => {
    const contextStore = new MemoryBusinessContextStore("tenant-a");
    const selected = await contextStore.createFact({
      entityType: "business", entityId: "acme", key: "service_area", value: "Kokapet",
      source: { type: "user" }, status: "verified", recordedBy: "user-1",
    });
    await contextStore.createFact({
      entityType: "business", entityId: "other", key: "service_area", value: "Gachibowli",
      source: { type: "user" }, status: "verified", recordedBy: "user-1",
    });
    let observed: unknown;
    const { host } = fixture({
      businessContextStore: contextStore,
      businessContextSelection: async () => ({ entityType: "business", entityId: "acme", key: "service_area" }),
      planner: {
        async createPlan(objective) {
          observed = objective.businessContext?.facts;
          return {
            objectiveId: objective.id, rationale: "Exact structured selection.",
            steps: [{ id: "create", description: "Create report", capability: "report.create", capabilityVersion: "1.0.0", input: { title: "Tenant report" }, dependsOn: [], risk: "low", requiresApproval: false }],
          };
        },
      },
    });
    await host.start();
    const run = await host.submit({ id: "objective-structured-selection", description: "Create a report", successCriteria: ["Report exists"] });
    expect(run.status).toBe("succeeded");
    expect(observed).toMatchObject([{ id: selected.id, entityId: "acme", key: "service_area" }]);
    expect((observed as unknown[]).length).toBe(1);
  });

  it("never includes proposed facts even when their IDs are selected", async () => {
    const contextStore = new MemoryBusinessContextStore("tenant-a");
    const proposed = await contextStore.createFact({
      entityType: "business", entityId: "acme", key: "estimated_monthly_revenue", value: 50000,
      source: { type: "agent", reference: "research" }, status: "proposed", recordedBy: "agent-1",
    });
    const planner = { createPlan: vi.fn(async () => ({
      objectiveId: "objective-proposed-fact", rationale: "must not run",
      steps: [{ id: "create", description: "Create report", capability: "report.create", capabilityVersion: "1.0.0", input: { title: "Tenant report" }, dependsOn: [], risk: "low" as const, requiresApproval: false }],
    })) };
    const { host } = fixture({
      businessContextStore: contextStore,
      businessContextPermissions: async () => [],
      businessContextSelection: async () => ({ factIds: [proposed.id] }),
      planner,
    });
    await host.start();
    await expect(host.submit({
      id: "objective-proposed-fact", description: "Create a report", successCriteria: ["Report exists"],
    })).rejects.toThrow(/missing, rejected, or inaccessible/);
    expect(planner.createPlan).not.toHaveBeenCalled();
  });

  it("fails closed when an exact structured selector resolves no accessible fact", async () => {
    const contextStore = new MemoryBusinessContextStore("tenant-a");
    const planner = { createPlan: vi.fn(async () => ({
      objectiveId: "objective-missing-structured-fact", rationale: "must not run", steps: [],
    })) };
    const { host } = fixture({
      businessContextStore: contextStore,
      businessContextSelection: async () => ({ entityType: "business", entityId: "missing", key: "service_area" }),
      planner,
    });
    await host.start();
    await expect(host.submit({
      id: "objective-missing-structured-fact", description: "Create a report", successCriteria: ["Report exists"],
    })).rejects.toThrow(/did not resolve exactly one accessible verified fact/);
    expect(planner.createPlan).not.toHaveBeenCalled();
  });

});
