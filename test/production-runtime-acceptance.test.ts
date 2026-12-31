import { describe, expect, it, vi } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { StaticPolicyEngine } from "../src/core/policy.js";
import { createReferenceHost } from "../src/examples/reference-host.js";
import { ProductionExecutionMonitor } from "../src/host/production-execution-monitor.js";
import { ProductionExecutionWorker } from "../src/host/production-execution-worker.js";
import type { CapabilityRegistration } from "../src/core/capability-registry.js";
import type { Evaluator, Planner } from "../src/core/types.js";

function acceptanceFixture(store: MemoryExecutionStore, workerId: string) {
  const capability: CapabilityRegistration = {
    id: "acceptance.publish", version: "1.0.0", description: "Publish an approved test artifact",
    risk: "low", requiredPermissions: ["artifact:publish"], sideEffect: "reversible",
    idempotencySupport: "native", timeoutMs: 2_000,
    inputSchema: { type: "object", properties: { artifact: { type: "string" } }, required: ["artifact"], additionalProperties: false },
    outputSchema: { type: "object", properties: { published: { type: "boolean" } }, required: ["published"], additionalProperties: false },
    async execute() { return { summary: "Artifact published", output: { published: true } }; },
  };
  const planner: Planner = {
    async createPlan(objective) {
      return { objectiveId: objective.id, rationale: "Deterministic acceptance plan.",
        steps: [{ id: "publish", description: "Publish artifact", capability: "acceptance.publish",
          capabilityVersion: "1.0.0", input: { artifact: "acceptance-artifact" }, dependsOn: [],
          risk: "low", requiresApproval: false }] };
    },
  };
  const evaluator: Evaluator = {
    async evaluate(_objective, _plan, results) {
      const passed = results.get("publish")?.output.published === true;
      return { passed, satisfiedCriteria: passed ? ["Artifact published"] : [],
        unmetCriteria: passed ? [] : ["Artifact published"], explanation: passed ? "Verified by acceptance evaluator." : "Not published." };
    },
  };
  return createReferenceHost({
    identity: { subject: "acceptance-founder", tenantIds: ["acceptance-tenant"] },
    tenantId: "acceptance-tenant", workerId, createStore: () => store,
    capabilities: [capability], planner, evaluator,
    policyEngine: new StaticPolicyEngine([{ id: "acceptance-grant", principal: "acceptance-founder",
      capability: "acceptance.publish", permissions: ["artifact:publish"], maxRisk: "low",
      allowedSideEffects: ["reversible"] }]),
    approvalGate: { async requestApproval() { return { approved: true, approverId: "acceptance-operator" }; } },
    authorizeOperator: async () => true,
  });
}

describe("GAP-015F production runtime acceptance", () => {
  it("executes a governed objective, persists the outcome, and exposes safe monitoring after host restart", async () => {
    const store = new MemoryExecutionStore("acceptance-tenant");
    const firstHost = acceptanceFixture(store, "acceptance-worker-1");
    await firstHost.start();
    const completed = await firstHost.submit({
      id: "acceptance-objective-1", description: "Publish the acceptance artifact",
      successCriteria: ["Artifact published"],
    });
    expect(completed.status).toBe("succeeded");
    expect(completed.steps).toMatchObject([{ status: "succeeded" }]);
    expect(completed.objective.tenantId).toBe("acceptance-tenant");
    expect(completed.objective.requestedBy).toBe("acceptance-founder");

    const restartedHost = acceptanceFixture(store, "acceptance-worker-2");
    const startup = await restartedHost.start();
    expect(startup.recoveredRuns).toEqual([]);
    const adapter = {
      tenantId: "acceptance-tenant",
      getRun: (runId: string) => store.getRun(runId),
      listEventsPage: (runId: string, after: number, limit: number) => store.listEventsPage(runId, after, limit),
      async getJournalCheckpoint(runId: string) {
        const events = await store.listEvents(runId);
        const last = events.at(-1);
        return { sequence: last?.sequence ?? 0, eventId: last?.id ?? null };
      },
    };
    const monitor = new ProductionExecutionMonitor(adapter, "acceptance-tenant");
    await expect(monitor.getRunProgress(completed.id)).resolves.toMatchObject({
      status: "succeeded", progressPercent: 100, steps: { total: 1, succeeded: 1 },
      recovery: { state: "not_required", automaticRetry: false },
    });
    const page = await monitor.getRunEvents(completed.id, 0, 100);
    expect(page?.events.map((event) => event.type)).toContain("run.succeeded");
    expect(JSON.stringify(page)).not.toContain("acceptance-artifact");
    await expect(monitor.getRunEvents(completed.id, page!.journalSequence + 1, 10))
      .rejects.toThrow(/ahead of the durable journal checkpoint/i);

    const onError = vi.fn();
    const worker = new ProductionExecutionWorker({
      production: { host: restartedHost, config: { workerId: "acceptance-worker-2" } } as never,
      workerId: "acceptance-worker-2", pollIntervalMs: 100, batchSize: 2, onError,
    });
    worker.start();
    await worker.stop();
    expect(onError).not.toHaveBeenCalled();
    expect(await store.getRun(completed.id)).toMatchObject({ status: "succeeded" });
  });

  it("does not allow a host to be composed for an unverified tenant", async () => {
    const store = new MemoryExecutionStore("acceptance-tenant");
    const host = createReferenceHost({
      identity: { subject: "acceptance-founder", tenantIds: ["acceptance-tenant"] },
      tenantId: "other-tenant", workerId: "acceptance-worker", createStore: () => store,
      capabilities: [], planner: { async createPlan() { throw new Error("planner should not run"); } },
      evaluator: { async evaluate() { throw new Error("evaluator should not run"); } },
      policyEngine: new StaticPolicyEngine([]),
      approvalGate: { async requestApproval() { return false; } },
      authorizeOperator: async () => true,
    });
    await expect(host.start()).rejects.toThrow(/not a member/i);
  });
});
