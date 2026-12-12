export type CapabilityAvailability = "enabled" | "degraded" | "disabled" | "unavailable";

export interface CapabilityRateLimit {
  /** Maximum admitted invocations in one fixed window. */
  maxCalls: number;
  /** Fixed-window duration in milliseconds. */
  windowMs: number;
}

export interface CapabilityAdmissionDecision {
  admitted: boolean;
  availability: CapabilityAvailability;
  remaining?: number;
  retryAfterMs?: number;
}

export interface CapabilityAdmissionStore {
  consume(input: {
    tenantId: string;
    capabilityId: string;
    capabilityVersion: string;
    windowStartMs: number;
    policy: CapabilityRateLimit;
  }): Promise<{ admitted: boolean; remaining: number }>;
}

export function validateCapabilityRateLimit(policy: CapabilityRateLimit): void {
  if (!policy || !Number.isSafeInteger(policy.maxCalls) || policy.maxCalls < 1 || policy.maxCalls > 2_147_483_647 ||
      !Number.isSafeInteger(policy.windowMs) || policy.windowMs < 1 || policy.windowMs > 86_400_000) {
    throw new Error("Capability rate limits require maxCalls >= 1 and windowMs between 1 and 86400000.");
  }
}

/** Deterministic single-process adapter for tests and local development only. */
export class MemoryCapabilityAdmissionStore implements CapabilityAdmissionStore {
  private readonly buckets = new Map<string, { calls: number; maxCalls: number; windowMs: number }>();

  async consume(input: {
    tenantId: string; capabilityId: string; capabilityVersion: string;
    windowStartMs: number; policy: CapabilityRateLimit;
  }): Promise<{ admitted: boolean; remaining: number }> {
    if (!input.tenantId.trim() || !input.capabilityId.trim() || !input.capabilityVersion.trim() ||
        !Number.isSafeInteger(input.windowStartMs) || input.windowStartMs < 0) {
      throw new Error("A valid tenant, capability version, and fixed-window start are required.");
    }
    validateCapabilityRateLimit(input.policy);
    const key = JSON.stringify([input.tenantId, input.capabilityId, input.capabilityVersion, input.windowStartMs]);
    const current = this.buckets.get(key) ?? { calls: 0, ...input.policy };
    if (current.maxCalls !== input.policy.maxCalls || current.windowMs !== input.policy.windowMs) {
      throw new Error("Capability rate-limit policy changed within an active window.");
    }
    if (current.calls >= current.maxCalls) return { admitted: false, remaining: 0 };
    current.calls += 1;
    this.buckets.set(key, current);
    return { admitted: true, remaining: current.maxCalls - current.calls };
  }
}
