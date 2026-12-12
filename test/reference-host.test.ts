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
});
