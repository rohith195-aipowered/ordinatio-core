export interface ResourceBudgetPolicy {
  /** Stable billing/usage window key, e.g. "2026-12". Must be supplied by the host. */
  tenantBudgetId: string;
  tenantMaxCostMicros: number;
  runMaxCostMicros: number;
  tenantMaxCapabilityCalls: number;
  runMaxCapabilityCalls: number;
  tenantMaxSteps: number;
  runMaxSteps: number;
  /** Require human approval when projected maximum run cost reaches this threshold. */
  approvalThresholdMicros?: number;
  maxRunDurationMs: number;
}

export type ResourceBudgetBinding = Readonly<ResourceBudgetPolicy>;

export interface ResourceBudgetReservation {
  tenantId: string;
  runId: string;
  stepId: string;
  attempt: number;
  reservedCostMicros: number;
  actualCostMicros?: number;
  status: "reserved" | "settled";
  createdAt: string;
  updatedAt: string;
}

export interface ResourceBudgetStore {
  initializeRun(
    tenantId: string,
    runId: string,
    createdAt: string,
    plannedSteps: number,
    policy: ResourceBudgetBinding,
  ): Promise<void>;
  reserveCapability(
    tenantId: string,
    runId: string,
    stepId: string,
    attempt: number,
    amountMicros: number,
  ): Promise<ResourceBudgetReservation>;
  settleCapability(
    tenantId: string,
    runId: string,
    stepId: string,
    attempt: number,
    actualCostMicros: number,
  ): Promise<ResourceBudgetReservation>;
  assertWithinDuration(
    tenantId: string,
    runId: string,
    createdAt: string,
    now: string,
  ): Promise<void>;
}

function requireInteger(value: number, label: string, minimum = 0): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${label} must be a safe integer greater than or equal to ${minimum}.`);
  }
}

export function validateResourceBudgetPolicy(policy: ResourceBudgetPolicy): void {
  if (!policy || typeof policy.tenantBudgetId !== "string" || !policy.tenantBudgetId.trim()) {
    throw new Error("A stable tenantBudgetId is required for resource budgets.");
  }
  requireInteger(policy.tenantMaxCostMicros, "tenantMaxCostMicros");
  requireInteger(policy.runMaxCostMicros, "runMaxCostMicros");
  requireInteger(policy.tenantMaxCapabilityCalls, "tenantMaxCapabilityCalls", 1);
  requireInteger(policy.runMaxCapabilityCalls, "runMaxCapabilityCalls", 1);
  requireInteger(policy.tenantMaxSteps, "tenantMaxSteps", 1);
  requireInteger(policy.runMaxSteps, "runMaxSteps", 1);
  requireInteger(policy.maxRunDurationMs, "maxRunDurationMs", 1);
  if (policy.approvalThresholdMicros !== undefined) {
    requireInteger(policy.approvalThresholdMicros, "approvalThresholdMicros");
    if (policy.approvalThresholdMicros > policy.runMaxCostMicros) {
      throw new Error("approvalThresholdMicros cannot exceed runMaxCostMicros.");
    }
  }
}

interface BudgetScope {
  limitMicros: number;
  reservedMicros: number;
  spentMicros: number;
  maxCalls: number;
  calls: number;
  maxSteps: number;
  steps: number;
  maxRunDurationMs: number;
}

function samePolicy(a: ResourceBudgetPolicy, b: ResourceBudgetPolicy): boolean {
  const left = Object.keys(a).sort() as Array<keyof ResourceBudgetPolicy>;
  const right = Object.keys(b).sort();
  return left.length === right.length && left.every((key, index) => key === right[index] && a[key] === b[key]);
}

/** Deterministic development/test adapter. Production workloads must use PostgreSQL. */
export class MemoryResourceBudgetStore implements ResourceBudgetStore {
  private readonly scopes = new Map<string, BudgetScope>();
  private readonly runPolicies = new Map<string, { createdAt: string; plannedSteps: number; policy: ResourceBudgetBinding }>();
  private readonly reservations = new Map<string, ResourceBudgetReservation>();

  private scopeKey(tenantId: string, type: "tenant" | "run", id: string): string {
    return `${tenantId}:${type}:${id}`;
  }
  private reservationKey(tenantId: string, runId: string, stepId: string, attempt: number): string {
    return `${tenantId}:${runId}:${stepId}:${attempt}`;
  }
  private scope(policy: ResourceBudgetBinding, tenantId: string, type: "tenant" | "run", runId: string): BudgetScope {
    const key = this.scopeKey(tenantId, type, type === "tenant" ? policy.tenantBudgetId : runId);
    const value = this.scopes.get(key);
    if (!value) throw new Error("Resource budget scope has not been initialized.");
    return value;
  }

  async initializeRun(tenantId: string, runId: string, createdAt: string, plannedSteps: number, policy: ResourceBudgetBinding): Promise<void> {
    validateResourceBudgetPolicy(policy);
    if (!tenantId.trim() || !runId.trim()) throw new Error("Tenant and run identity are required for resource budgets.");
    requireInteger(plannedSteps, "plannedSteps", 1);
    const runKey = this.scopeKey(tenantId, "run", runId);
    const prior = this.runPolicies.get(runKey);
    if (prior) {
      if (prior.createdAt !== createdAt || prior.plannedSteps !== plannedSteps || !samePolicy(prior.policy, policy)) {
        throw new Error("Persisted resource budget binding does not match the resumed run.");
      }
      return;
    }
    if (plannedSteps > policy.runMaxSteps) throw new Error("Run resource budget exceeded: planned step limit.");
    const tenantKey = this.scopeKey(tenantId, "tenant", policy.tenantBudgetId);
    const tenant = this.scopes.get(tenantKey) ?? {
      limitMicros: policy.tenantMaxCostMicros, reservedMicros: 0, spentMicros: 0,
      maxCalls: policy.tenantMaxCapabilityCalls, calls: 0,
      maxSteps: policy.tenantMaxSteps, steps: 0, maxRunDurationMs: policy.maxRunDurationMs,
    };
    if (tenant.limitMicros !== policy.tenantMaxCostMicros || tenant.maxCalls !== policy.tenantMaxCapabilityCalls ||
        tenant.maxSteps !== policy.tenantMaxSteps) {
      throw new Error("Tenant budget policy changed within an existing budget window.");
    }
    if (tenant.steps + plannedSteps > tenant.maxSteps) throw new Error("Tenant resource budget exceeded: planned step limit.");
    tenant.steps += plannedSteps;
    this.scopes.set(tenantKey, tenant);
    this.scopes.set(runKey, {
      limitMicros: policy.runMaxCostMicros, reservedMicros: 0, spentMicros: 0,
      maxCalls: policy.runMaxCapabilityCalls, calls: 0,
      maxSteps: policy.runMaxSteps, steps: plannedSteps, maxRunDurationMs: policy.maxRunDurationMs,
    });
    this.runPolicies.set(runKey, { createdAt, plannedSteps, policy: structuredClone(policy) });
  }

  async reserveCapability(tenantId: string, runId: string, stepId: string, attempt: number, amountMicros: number): Promise<ResourceBudgetReservation> {
    requireInteger(amountMicros, "amountMicros");
    requireInteger(attempt, "attempt", 1);
    if (!stepId.trim()) throw new Error("stepId is required for a budget reservation.");
    const key = this.reservationKey(tenantId, runId, stepId, attempt);
    const existing = this.reservations.get(key);
    if (existing) {
      if (existing.reservedCostMicros !== amountMicros) throw new Error("Resource reservation amount changed for the same capability attempt.");
      return structuredClone(existing);
    }
    const runPolicy = this.runPolicies.get(this.scopeKey(tenantId, "run", runId));
    if (!runPolicy) throw new Error("Run resource budget has not been initialized.");
    await this.assertWithinDuration(tenantId, runId, runPolicy.createdAt, new Date().toISOString());
    const tenant = this.scope(runPolicy.policy, tenantId, "tenant", runId);
    const run = this.scope(runPolicy.policy, tenantId, "run", runId);
    if (tenant.spentMicros + tenant.reservedMicros + amountMicros > tenant.limitMicros) throw new Error("Tenant resource budget exceeded: cost limit.");
    if (run.spentMicros + run.reservedMicros + amountMicros > run.limitMicros) throw new Error("Run resource budget exceeded: cost limit.");
    if (tenant.calls >= tenant.maxCalls) throw new Error("Tenant resource budget exceeded: capability call limit.");
    if (run.calls >= run.maxCalls) throw new Error("Run resource budget exceeded: capability call limit.");
    tenant.calls += 1; run.calls += 1;
    tenant.reservedMicros += amountMicros; run.reservedMicros += amountMicros;
    const timestamp = new Date().toISOString();
    const reservation: ResourceBudgetReservation = {
      tenantId, runId, stepId, attempt, reservedCostMicros: amountMicros,
      status: "reserved", createdAt: timestamp, updatedAt: timestamp,
    };
    this.reservations.set(key, reservation);
    return structuredClone(reservation);
  }

  async settleCapability(tenantId: string, runId: string, stepId: string, attempt: number, actualCostMicros: number): Promise<ResourceBudgetReservation> {
    requireInteger(actualCostMicros, "actualCostMicros");
    const key = this.reservationKey(tenantId, runId, stepId, attempt);
    const reservation = this.reservations.get(key);
    if (!reservation) throw new Error("A capability budget reservation is required before settlement.");
    if (reservation.status === "settled") {
      if (reservation.actualCostMicros !== actualCostMicros) throw new Error("Capability budget settlement is immutable.");
      return structuredClone(reservation);
    }
    const runPolicy = this.runPolicies.get(this.scopeKey(tenantId, "run", runId));
    if (!runPolicy) throw new Error("Run resource budget has not been initialized.");
    const tenant = this.scope(runPolicy.policy, tenantId, "tenant", runId);
    const run = this.scope(runPolicy.policy, tenantId, "run", runId);
    tenant.reservedMicros -= reservation.reservedCostMicros;
    run.reservedMicros -= reservation.reservedCostMicros;
    tenant.spentMicros += actualCostMicros;
    run.spentMicros += actualCostMicros;
    reservation.actualCostMicros = actualCostMicros;
    reservation.status = "settled";
    reservation.updatedAt = new Date().toISOString();
    return structuredClone(reservation);
  }

  async assertWithinDuration(tenantId: string, runId: string, createdAt: string, now: string): Promise<void> {
    const runPolicy = this.runPolicies.get(this.scopeKey(tenantId, "run", runId));
    if (!runPolicy || runPolicy.createdAt !== createdAt) throw new Error("Run resource budget binding is missing or inconsistent.");
    const elapsed = Date.parse(now) - Date.parse(createdAt);
    if (!Number.isFinite(elapsed) || elapsed < 0) throw new Error("Invalid resource budget execution timestamps.");
    if (elapsed > runPolicy.policy.maxRunDurationMs) throw new Error("Run resource budget exceeded: duration limit.");
  }
}
