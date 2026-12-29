import { describe, expect, it, vi } from "vitest";
import { createProductionIntakeWorkflow } from "../src/host/production-intake-workflow.js";

function fixture() {
  const host = {
    context: { tenantId: "tenant-a", principalId: "founder-a" },
    catalogueVersion: "1.0.0",
    businessContextEnabled: false,
  };
  const stores = {
    intake: { tenantId: "tenant-a" },
    intakeReconciliation: { tenantId: "tenant-a" },
    execution: { tenantId: "tenant-a" },
    businessContext: undefined as { tenantId: string } | undefined,
  };
  const production = {
    host,
    stores,
    config: { workerId: "production-worker" },
  };
  return { production, host, stores };
}

const principal = { tenantId: "tenant-a", principalId: "founder-a" };

describe("GAP-015D production Business Context integration", () => {
  it("rejects a principal that does not exactly match the verified host identity", () => {
    const { production } = fixture();
    expect(() => createProductionIntakeWorkflow({
      production: production as never,
      principal: { tenantId: "tenant-a", principalId: "attacker" },
      gateway: {} as never,
    })).toThrow("exactly match");
  });

  it("requires the trusted specialist catalogue and enablement overlay", () => {
    const { production } = fixture();
    production.host.catalogueVersion = undefined as never;
    expect(() => createProductionIntakeWorkflow({
      production: production as never, principal, gateway: {} as never,
    })).toThrow("specialist catalogue");
  });

  it("rejects tenant-mismatched durable intake stores", () => {
    const { production } = fixture();
    production.stores.intakeReconciliation.tenantId = "tenant-b";
    expect(() => createProductionIntakeWorkflow({
      production: production as never, principal, gateway: {} as never,
    })).toThrow("must all match");
  });

  it("rejects invalid reconciliation worker identities", () => {
    const { production } = fixture();
    expect(() => createProductionIntakeWorkflow({
      production: production as never, principal, gateway: {} as never, reconciliationWorkerId: " ",
    })).toThrow("worker identity");
  });

  it("requires a tenant-bound durable store and trusted selector when Business Context is enabled", () => {
    const { production } = fixture();
    production.host.businessContextEnabled = true;
    expect(() => createProductionIntakeWorkflow({
      production: production as never, principal, gateway: {} as never,
      selectContext: async () => ({ factIds: [] }),
    })).toThrow(/store must be enabled together/i);
    production.stores.businessContext = { tenantId: "tenant-a" } as never;
    expect(() => createProductionIntakeWorkflow({
      production: production as never, principal, gateway: {} as never,
    })).toThrow(/trusted selectContext/i);
  });

  it("rejects a selector when Business Context is disabled and rejects a mismatched context store", () => {
    const { production } = fixture();
    expect(() => createProductionIntakeWorkflow({
      production: production as never, principal, gateway: {} as never,
      selectContext: async () => ({ factIds: [] }),
    })).toThrow(/while Business Context is disabled/i);
    production.host.businessContextEnabled = true;
    production.stores.businessContext = { tenantId: "tenant-b" } as never;
    expect(() => createProductionIntakeWorkflow({
      production: production as never, principal, gateway: {} as never,
      selectContext: async () => ({ factIds: [] }),
    })).toThrow(/must match the verified host tenant/i);
  });

  it("forwards the trusted selection through permission-filtered preview into model planning", async () => {
    const { production, host, stores } = fixture();
    host.businessContextEnabled = true;
    stores.businessContext = { tenantId: "tenant-a" } as never;
    const snapshot = {
      tenantId: "tenant-a", id: "context-preview-1", contentHash: "a".repeat(64),
      facts: [{
        tenantId: "tenant-a", id: "fact-1", entityType: "business", entityId: "acme",
        key: "service_area", version: 2, value: "Kokapet",
        source: { type: "user" }, status: "verified", recordedBy: "founder-a",
        requiredPermissions: ["business.profile.read"], createdAt: "2026-12-29T00:00:00.000Z", current: true,
      }],
      permissions: ["business.profile.read"], createdAt: "2026-12-29T00:00:00.000Z",
    };
    const previewBusinessContext = vi.fn(async () => snapshot);
    const assessPlan = vi.fn(() => { throw new Error("stop after verifying context reaches planning"); });
    Object.assign(host, { previewBusinessContext, assessPlan });
    const interpretation = {
      schemaVersion: 1 as const, status: "ready_for_objective" as const,
      goal: "Launch a cleaning service in Hyderabad.", desiredOutcomes: ["Validate service area"],
      extractedFacts: [], assumptions: [], unresolvedRisks: [],
    };
    const selectContext = vi.fn(async ({ identity }: { identity: { tenantId: string; principalId: string } }) => {
      expect(identity).toEqual({ tenantId: "tenant-a", principalId: "founder-a" });
      return { factIds: ["fact-1"] };
    });
    const invoke = vi.fn(async (_identity: unknown, operation: string, _payload: unknown) => ({
      output: operation === "compose_objective"
        ? { description: "Validate a cleaning service launch.", successCriteria: ["Validate service area"] }
        : { schemaVersion: 1, objectiveId: "objective-1", rationale: "test", tasks: [] },
      provider: "test-provider", model: "test-model", requestHash: "b".repeat(64), resultHash: "c".repeat(64),
    }));
    const workflow = createProductionIntakeWorkflow({
      production: production as never, principal, gateway: { invoke } as never, selectContext,
    });
    const result = await workflow.intelligence.process({
      request: { message: "Launch a cleaning service.", conversationId: "conversation-1" },
      idempotencyKey: "confirm-1", reviewedInterpretation: interpretation, objectiveId: "objective-1",
    });
    expect(result).toMatchObject({ status: "blocked", stage: "feasibility" });
    expect(selectContext).toHaveBeenCalledWith({ identity: host.context, interpretation });
    expect(previewBusinessContext).toHaveBeenCalledWith({ factIds: ["fact-1"] });
    expect(invoke).toHaveBeenCalledTimes(2);
    const composePayload = invoke.mock.calls[0]?.[2] as { businessContextFacts?: Array<Record<string, unknown>> };
    expect(composePayload.businessContextFacts).toEqual([{
      id: "fact-1", entityType: "business", entityId: "acme", key: "service_area",
      version: 2, value: "Kokapet", sourceType: "user",
    }]);
    expect(composePayload.businessContextFacts?.[0]).not.toHaveProperty("recordedBy");
    expect(composePayload.businessContextFacts?.[0]).not.toHaveProperty("requiredPermissions");
    expect(assessPlan).toHaveBeenCalledTimes(1);
  });
});