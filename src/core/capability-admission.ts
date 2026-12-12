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


import { CapabilityExecutionError } from "./capability-errors.js";
import type { CapabilityRegistration } from "./capability-registry.js";

export type GovernedCapability = CapabilityRegistration;

export interface CapabilityAdmissionDependencies {
  store?: CapabilityAdmissionStore;
  availability?: (tenantId: string, capability: GovernedCapability) => Promise<CapabilityAvailability>;
  now?: () => Date;
}

/**
 * Apply trusted operational availability and durable rate admission immediately
 * before a provider invocation. This function never invokes or retries a provider.
 */
export async function assertCapabilityInvocationAdmitted(
  tenantId: string,
  capability: GovernedCapability,
  dependencies: CapabilityAdmissionDependencies,
): Promise<void> {
  if (!tenantId.trim() || !capability.id.trim()) {
    throw new Error("A tenant and capability identity are required for admission.");
  }
  const availability = await (dependencies.availability?.(tenantId, capability) ?? Promise.resolve("enabled" as const));
  if (!["enabled", "degraded", "disabled", "unavailable"].includes(availability)) {
    throw new CapabilityExecutionError("Capability " + capability.id + " returned an invalid availability state.", { category: "configuration" });
  }
  if (availability === "disabled" || availability === "unavailable") {
    throw new CapabilityExecutionError("Capability " + capability.id + " is " + availability + ".", { category: "configuration" });
  }
  if (!capability.rateLimit) return;
  if (!capability.version?.trim()) throw new Error("Rate-limited capabilities require an immutable registered version.");
  validateCapabilityRateLimit(capability.rateLimit);
  if (!dependencies.store) {
    throw new Error("Capability " + capability.id + " declares a rate limit but no durable CapabilityAdmissionStore is configured.");
  }
  const nowMs = (dependencies.now ?? (() => new Date()))().getTime();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("Capability admission clock must return a valid non-negative timestamp.");
  const windowStartMs = Math.floor(nowMs / capability.rateLimit.windowMs) * capability.rateLimit.windowMs;
  const result = await dependencies.store.consume({
    tenantId,
    capabilityId: capability.id,
    capabilityVersion: capability.version,
    windowStartMs,
    policy: capability.rateLimit,
  });
  if (!result.admitted) {
    throw new CapabilityExecutionError("Capability " + capability.id + " rate limit exceeded.", {
      category: "rate_limited",
      retryAfterMs: windowStartMs + capability.rateLimit.windowMs - nowMs,
    });
  }
}
