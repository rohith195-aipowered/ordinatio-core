import type { Capability, RiskLevel } from "./types.js";
import type { CapabilityIdempotency, CapabilitySideEffect, CapabilityRegistration } from "./capability-registry.js";

export interface PolicyRequest {
  principal: string;
  capability: string;
  capabilityVersion?: string;
  requiredPermissions: string[];
  risk: RiskLevel;
  sideEffect?: CapabilitySideEffect;
  idempotencySupport?: CapabilityIdempotency;
  compensationCapability?: string;
  timeoutMs?: number;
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
  /** Side-effect classes this grant explicitly authorizes. Defaults to read-only and reversible. */
  allowedSideEffects?: CapabilitySideEffect[];
  /** Unsupported idempotency is denied unless explicitly accepted by this grant. */
  allowUnsupportedIdempotency?: boolean;
  /** Require a registered compensation capability for irreversible operations. */
  requireCompensationForIrreversible?: boolean;
  /** Optional upper bound on the capability's declared execution timeout. */
  maxTimeoutMs?: number;
}
export interface PolicyDeny {
  id: string;
  principal?: string;
  capability?: string;
  reason: string;
}

const SIDE_EFFECTS: CapabilitySideEffect[] = ["read_only", "reversible", "irreversible"];

/** Explicit grants with deny precedence and conservative treatment of side effects. */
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

    const sideEffect = request.sideEffect ?? "irreversible";
    const allowedSideEffects = grant.allowedSideEffects ?? ["read_only", "reversible"];
    if (!SIDE_EFFECTS.includes(sideEffect) || !allowedSideEffects.includes(sideEffect)) return {
      effect: "deny", requiresApproval: false,
      reason: `Capability side effect ${sideEffect} is not authorized by this grant.`,
      policyId: grant.id,
    };
    if (request.idempotencySupport === "unsupported" && grant.allowUnsupportedIdempotency !== true) return {
      effect: "deny", requiresApproval: false,
      reason: "Capability does not support idempotency and this grant does not explicitly allow that risk.",
      policyId: grant.id,
    };
    if (sideEffect === "irreversible" && grant.requireCompensationForIrreversible === true && !request.compensationCapability) return {
      effect: "deny", requiresApproval: false,
      reason: "This grant requires a compensation capability for irreversible operations.",
      policyId: grant.id,
    };
    if (grant.maxTimeoutMs !== undefined && request.timeoutMs !== undefined && request.timeoutMs > grant.maxTimeoutMs) return {
      effect: "deny", requiresApproval: false,
      reason: `Capability timeout ${request.timeoutMs}ms exceeds grant maximum ${grant.maxTimeoutMs}ms.`,
      policyId: grant.id,
    };

    const requiresApproval = grant.requiresApproval === true || request.risk === "high" ||
      sideEffect === "irreversible" || request.idempotencySupport === "unsupported";
    return {
      effect: "allow",
      requiresApproval,
      reason: "Explicit policy grant matched capability permissions, risk, side-effect and idempotency constraints.",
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
  capability: Capability | CapabilityRegistration,
): PolicyRequest {
  const registered = capability as Capability & Partial<CapabilityRegistration>;
  return {
    principal,
    capability: capability.id,
    ...(registered.version ? { capabilityVersion: registered.version } : {}),
    requiredPermissions: capability.requiredPermissions ?? [],
    // Capability metadata, not planner-supplied step risk, is authoritative.
    risk: capability.risk ?? "high",
    ...(registered.sideEffect ? { sideEffect: registered.sideEffect } : {}),
    ...(registered.idempotencySupport ? { idempotencySupport: registered.idempotencySupport } : {}),
    ...(registered.compensationCapability ? { compensationCapability: registered.compensationCapability } : {}),
    ...(registered.timeoutMs !== undefined ? { timeoutMs: registered.timeoutMs } : {}),
  };
}
