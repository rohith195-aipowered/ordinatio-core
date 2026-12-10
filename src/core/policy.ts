import type { Capability, RiskLevel } from "./types.js";

export interface PolicyRequest {
  principal: string;
  capability: string;
  requiredPermissions: string[];
  risk: RiskLevel;
}
export interface PolicyDecision {
  effect: "allow" | "deny";
  requiresApproval: boolean;
  reason: string;
  policyId: string;
}
export interface PolicyEngine {
  evaluate(request: PolicyRequest): Promise<PolicyDecision>;
}
export interface PolicyGrant {
  id: string;
  principal: string;
  capability: string;
  permissions: string[];
  /** Maximum declared capability risk this grant permits. */
  maxRisk: RiskLevel;
  /** Approval can be required even for low-risk actions. */
  requiresApproval?: boolean;
}
export interface PolicyDeny {
  id: string;
  principal?: string;
  capability?: string;
  reason: string;
}

/** Explicit grants with deny precedence. Missing grants and permissions are denied. */
export class StaticPolicyEngine implements PolicyEngine {
  constructor(
    private readonly grants: PolicyGrant[],
    private readonly denies: PolicyDeny[] = [],
  ) {}

  async evaluate(request: PolicyRequest): Promise<PolicyDecision> {
    const denied = this.denies.find((rule) =>
      (!rule.principal || rule.principal === request.principal) &&
      (!rule.capability || rule.capability === request.capability),
    );
    if (denied) return { effect: "deny", requiresApproval: false, reason: denied.reason, policyId: denied.id };

    const grant = this.grants.find((rule) =>
      rule.principal === request.principal && rule.capability === request.capability,
    );
    if (!grant) return {
      effect: "deny", requiresApproval: false,
      reason: "No policy grant matches this principal and capability.",
      policyId: "default-deny",
    };
    const missing = request.requiredPermissions.filter((permission) => !grant.permissions.includes(permission));
    if (missing.length) return {
      effect: "deny", requiresApproval: false,
      reason: `Missing required permissions: ${missing.join(", ")}.`,
      policyId: grant.id,
    };
    const levels: RiskLevel[] = ["low", "medium", "high"];
    if (levels.indexOf(request.risk) > levels.indexOf(grant.maxRisk)) return {
      effect: "deny", requiresApproval: false,
      reason: `Capability risk ${request.risk} exceeds grant maximum ${grant.maxRisk}.`,
      policyId: grant.id,
    };
    return {
      effect: "allow",
      requiresApproval: grant.requiresApproval === true || request.risk === "high",
      reason: "Explicit policy grant matched.",
      policyId: grant.id,
    };
  }
}

/** Safe default for runtimes that have not been configured with explicit grants. */
export class DenyByDefaultPolicyEngine implements PolicyEngine {
  async evaluate(): Promise<PolicyDecision> {
    return {
      effect: "deny", requiresApproval: false,
      reason: "No policy engine or explicit grant is configured.",
      policyId: "default-deny",
    };
  }
}

export function capabilityPolicyRequest(
  principal: string,
  capability: Capability,
): PolicyRequest {
  return {
    principal,
    capability: capability.id,
    requiredPermissions: capability.requiredPermissions ?? [],
    // Capability metadata, not planner-supplied step risk, is authoritative.
    risk: capability.risk ?? "high",
  };
}
