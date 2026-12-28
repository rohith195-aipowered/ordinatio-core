import { describe, expect, it, vi } from "vitest";
import { createProductionIntakeWorkflow } from "../src/host/production-intake-workflow.js";

function fixture() {
  const host = {
    context: { tenantId: "tenant-a", principalId: "founder-a" },
    catalogueVersion: "1.0.0",
  };
  const stores = {
    intake: { tenantId: "tenant-a" },
    intakeReconciliation: { tenantId: "tenant-a" },
    execution: { tenantId: "tenant-a" },
  };
  const production = {
    host,
    stores,
    config: { workerId: "production-worker" },
  };
  return { production, host, stores };
}

describe("GAP-015B production intake-to-specialist composition", () => {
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
      production: production as never,
      principal: { tenantId: "tenant-a", principalId: "founder-a" },
      gateway: {} as never,
    })).toThrow("specialist catalogue");
  });

  it("rejects tenant-mismatched durable intake stores before constructing workflow services", () => {
    const { production } = fixture();
    production.stores.intakeReconciliation.tenantId = "tenant-b";
    expect(() => createProductionIntakeWorkflow({
      production: production as never,
      principal: { tenantId: "tenant-a", principalId: "founder-a" },
      gateway: {} as never,
    })).toThrow("must all match");
  });

  it("rejects invalid reconciliation worker identities", () => {
    const { production } = fixture();
    expect(() => createProductionIntakeWorkflow({
      production: production as never,
      principal: { tenantId: "tenant-a", principalId: "founder-a" },
      gateway: {} as never,
      reconciliationWorkerId: " ",
    })).toThrow("worker identity");
  });
});
