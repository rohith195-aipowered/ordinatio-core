/**
 * Claims produced by a trusted authentication middleware after token verification.
 * Never construct this object directly from request body or planner-provided data.
 */
export interface VerifiedIdentity {
  subject: string;
  tenantIds: readonly string[];
}

export interface TenantContext {
  principalId: string;
  tenantId: string;
}

/**
 * Resolve an application tenant context only when the verified identity is a member.
 * Token signature, issuer, audience, and expiry validation belong to the auth adapter.
 */
export function resolveTenantContext(
  identity: VerifiedIdentity,
  tenantId: string,
): TenantContext {
  if (!identity.subject.trim()) throw new Error("Verified identity subject is required.");
  if (!tenantId.trim()) throw new Error("Requested tenantId is required.");
  if (!identity.tenantIds.includes(tenantId)) {
    throw new Error("Authenticated principal is not a member of the requested tenant.");
  }
  return { principalId: identity.subject, tenantId };
}
