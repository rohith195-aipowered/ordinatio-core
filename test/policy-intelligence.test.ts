import { describe, expect, it } from "vitest";
import { capabilityPolicyRequest, StaticPolicyEngine } from "../src/core/policy.js";
import type { PolicyGrant } from "../src/core/policy.js";
import type { CapabilityRegistration } from "../src/core/capability-registry.js";

const baseRequest = {
  principal: "operator",
  capability: "payments.refund",
  capabilityVersion: "1.0.0",
  requiredPermissions: ["payments.refund"],
  risk: "high" as const,
  sideEffect: "irreversible" as const,
  idempotencySupport: "native" as const,
  timeoutMs: 10_000,
};
const baseGrant: PolicyGrant = {
  id: "payments-refund-v1",
  principal: "operator",
  capability: "payments.refund",
  permissions: ["payments.refund"],
  maxRisk: "high",
  allowedSideEffects: ["irreversible"],
};

describe("capability-aware policy", () => {
  it("denies irreversible actions unless the grant explicitly authorizes them", async () => {
    const engine = new StaticPolicyEngine([{
      id: baseGrant.id, principal: baseGrant.principal, capability: baseGrant.capability,
      permissions: baseGrant.permissions, maxRisk: baseGrant.maxRisk,
    }]);
    const decision = await engine.evaluate(baseRequest);
    expect(decision.effect).toBe("deny");
    expect(decision.reason).toMatch(/side effect irreversible is not authorized/i);
  });

  it("requires approval for authorized irreversible operations", async () => {
    const decision = await new StaticPolicyEngine([baseGrant]).evaluate(baseRequest);
    expect(decision.effect).toBe("allow");
    expect(decision.requiresApproval).toBe(true);
  });

  it("denies unsupported idempotency unless the grant opts in", async () => {
    const request = { ...baseRequest, idempotencySupport: "unsupported" as const };
    const denied = await new StaticPolicyEngine([baseGrant]).evaluate(request);
    expect(denied.effect).toBe("deny");
    const allowed = await new StaticPolicyEngine([{ ...baseGrant, allowUnsupportedIdempotency: true }]).evaluate(request);
    expect(allowed.effect).toBe("allow");
    expect(allowed.requiresApproval).toBe(true);
  });

  it("enforces compensation requirements for irreversible operations", async () => {
    const grant = { ...baseGrant, requireCompensationForIrreversible: true };
    const denied = await new StaticPolicyEngine([grant]).evaluate(baseRequest);
    expect(denied.effect).toBe("deny");
    const allowed = await new StaticPolicyEngine([grant]).evaluate({
      ...baseRequest, compensationCapability: "payments.refund.compensate",
    });
    expect(allowed.effect).toBe("allow");
  });

  it("enforces the declared execution timeout ceiling", async () => {
    const grant = { ...baseGrant, maxTimeoutMs: 5_000 };
    const denied = await new StaticPolicyEngine([grant]).evaluate(baseRequest);
    expect(denied.effect).toBe("deny");
    const allowed = await new StaticPolicyEngine([grant]).evaluate({ ...baseRequest, timeoutMs: 4_000 });
    expect(allowed.effect).toBe("allow");
  });

  it("preserves deny precedence over a matching grant", async () => {
    const engine = new StaticPolicyEngine([baseGrant], [{
      id: "emergency-stop", principal: "operator", capability: "payments.refund", reason: "Emergency stop is active.",
    }]);
    const decision = await engine.evaluate(baseRequest);
    expect(decision.effect).toBe("deny");
    expect(decision.policyId).toBe("emergency-stop");
  });

  it("builds policy requests from trusted registered metadata, not planner risk", () => {
    const registration = {
      id: "payments.refund", version: "1.0.0", description: "Refund",
      risk: "high", requiredPermissions: ["payments.refund"],
      sideEffect: "irreversible", idempotencySupport: "native",
      timeoutMs: 10_000, compensationCapability: "payments.refund.compensate",
    } as CapabilityRegistration;
    const request = capabilityPolicyRequest("operator", registration);
    expect(request).toMatchObject({
      capabilityVersion: "1.0.0", risk: "high", sideEffect: "irreversible",
      idempotencySupport: "native", timeoutMs: 10_000,
      compensationCapability: "payments.refund.compensate",
    });
  });
});
