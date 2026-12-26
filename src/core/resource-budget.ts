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
  tenantMaxUsageUnits?: ResourceBudgetUsageUnit[];
  runMaxUsageUnits?: ResourceBudgetUsageUnit[];
}

export interface ResourceBudgetUsageUnit { unit: string; quantity: number; }

export type ResourceBudgetBinding = Readonly<ResourceBudgetPolicy>;

export interface ResourceBudgetReservation {
  tenantId: string;
  runId: string;
  stepId: string;
  attempt: number;
  reservedCostMicros: number;
  actualCostMicros?: number;
  reservedUsageUnits: ResourceBudgetUsageUnit[];
  actualUsageUnits?: ResourceBudgetUsageUnit[];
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
    usageUnits?: ResourceBudgetUsageUnit[],
  ): Promise<ResourceBudgetReservation>;
  settleCapability(
    tenantId: string,
    runId: string,
    stepId: string,
    attempt: number,
    actualCostMicros: number,
    actualUsageUnits?: ResourceBudgetUsageUnit[],
  ): Promise<ResourceBudgetReservation>;
  assertWithinDuration(
    tenantId: string,
    runId: string,
    createdAt: string,
    now: string,
  ): Promise<void>;
}

function canonicalUnits(units: ResourceBudgetUsageUnit[]): string { return JSON.stringify([...units].sort((a, b) => a.unit.localeCompare(b.unit))); }

function validateUsageUnitLimits(units: ResourceBudgetUsageUnit[] | undefined, label: string): void {
  if (units === undefined) return;
  if (!Array.isArray(units) || units.length > 20) throw new Error(label + " must contain at most 20 usage units.");
  const seen = new Set<string>();
  for (const [index, item] of units.entries()) {
    if (!item || typeof item.unit !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(item.unit)) throw new Error(label + "[" + index + "].unit must be a lowercase identifier.");
    requireInteger(item.quantity, label + "[" + index + "].quantity");
    if (seen.has(item.unit)) throw new Error(label + " contains duplicate unit " + item.unit + ".");
    seen.add(item.unit);
  }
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
  validateUsageUnitLimits(policy.tenantMaxUsageUnits, "tenantMaxUsageUnits");
  validateUsageUnitLimits(policy.runMaxUsageUnits, "runMaxUsageUnits");
  const tenantLimits = new Map((policy.tenantMaxUsageUnits ?? []).map((item) => [item.unit, item.quantity]));
  for (const item of policy.runMaxUsageUnits ?? []) {
    const tenantLimit = tenantLimits.get(item.unit);
    if (tenantLimit === undefined) throw new Error("runMaxUsageUnits contains " + item.unit + " without a tenant ceiling.");
    if (item.quantity > tenantLimit) throw new Error("Run usage ceiling for " + item.unit + " cannot exceed its tenant ceiling.");
  }
  if (policy.approvalThresholdMicros !== undefined) {
    requireInteger(policy.approvalThresholdMicros, "approvalThresholdMicros");
    if (policy.approvalThresholdMicros > policy.runMaxCostMicros) {
      throw new Error("approvalThresholdMicros cannot exceed runMaxCostMicros.");
    }
  }
}

interface UsageLedger { limit: number; reserved: number; spent: number; }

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
  return left.length === right.length && left.every((key, index) => key === right[index] && JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

/** Deterministic development/test adapter. Production workloads must use PostgreSQL. */
export class MemoryResourceBudgetStore implements ResourceBudgetStore {
  private readonly scopes = new Map<string, BudgetScope>();
  private readonly runPolicies = new Map<string, { createdAt: string; plannedSteps: number; policy: ResourceBudgetBinding }>();
  private readonly reservations = new Map<string, ResourceBudgetReservation>();
  private readonly tenantUsage = new Map<string, Map<string, UsageLedger>>();
  private readonly runUsage = new Map<string, Map<string, UsageLedger>>();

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

    // Validate and stage usage policy changes before mutating any budget scope.
    // Compare unit identities as well as map size: replacing one unit with another
    // must not leave a stale ledger in the tenant billing window.
    const tenantUsageKey = this.scopeKey(tenantId, "tenant", policy.tenantBudgetId);
    const existingTenantUsage = this.tenantUsage.get(tenantUsageKey);
    const tenantUsage = existingTenantUsage ? new Map(existingTenantUsage) : new Map<string, UsageLedger>();
    const configuredTenantUnits = policy.tenantMaxUsageUnits ?? [];
    if (existingTenantUsage && tenantUsage.size !== configuredTenantUnits.length) throw new Error("Tenant usage policy changed within an existing budget window.");
    for (const limit of configuredTenantUnits) {
      const existing = tenantUsage.get(limit.unit);
      if (existing && existing.limit !== limit.quantity) throw new Error("Tenant usage policy changed for " + limit.unit + " within an existing budget window.");
      if (!existing && existingTenantUsage) throw new Error("Tenant usage policy changed within an existing budget window.");
      if (!existing) tenantUsage.set(limit.unit, { limit: limit.quantity, reserved: 0, spent: 0 });
    }
    if (existingTenantUsage && [...tenantUsage.keys()].some((unit) => !configuredTenantUnits.some((item) => item.unit === unit))) {
      throw new Error("Tenant usage policy changed within an existing budget window.");
    }

    tenant.steps += plannedSteps;
    this.scopes.set(tenantKey, tenant);
    this.scopes.set(runKey, {
      limitMicros: policy.runMaxCostMicros, reservedMicros: 0, spentMicros: 0,
      maxCalls: policy.runMaxCapabilityCalls, calls: 0,
      maxSteps: policy.runMaxSteps, steps: plannedSteps, maxRunDurationMs: policy.maxRunDurationMs,
    });
    this.tenantUsage.set(tenantUsageKey, tenantUsage);
    this.runUsage.set(runKey, new Map((policy.runMaxUsageUnits ?? []).map((item) => [item.unit, { limit: item.quantity, reserved: 0, spent: 0 }])));
    this.runPolicies.set(runKey, { createdAt, plannedSteps, policy: structuredClone(policy) });
  }

  async reserveCapability(tenantId: string, runId: string, stepId: string, attempt: number, amountMicros: number, usageUnits: ResourceBudgetUsageUnit[] = []): Promise<ResourceBudgetReservation> {
    requireInteger(amountMicros, "amountMicros");
    requireInteger(attempt, "attempt", 1);
    if (!stepId.trim()) throw new Error("stepId is required for a budget reservation.");
    const key = this.reservationKey(tenantId, runId, stepId, attempt);
    const existing = this.reservations.get(key);
    if (existing) {
      if (existing.reservedCostMicros !== amountMicros || canonicalUnits(existing.reservedUsageUnits) !== canonicalUnits(usageUnits)) throw new Error("Resource reservation amount changed for the same capability attempt.");
      return structuredClone(existing);
    }
    validateUsageUnitLimits(usageUnits, "usageUnits");
    const runPolicy = this.runPolicies.get(this.scopeKey(tenantId, "run", runId));
    if (!runPolicy) throw new Error("Run resource budget has not been initialized.");
    await this.assertWithinDuration(tenantId, runId, runPolicy.createdAt, new Date().toISOString());
    const tenant = this.scope(runPolicy.policy, tenantId, "tenant", runId);
    const run = this.scope(runPolicy.policy, tenantId, "run", runId);
    if (tenant.spentMicros + tenant.reservedMicros + amountMicros > tenant.limitMicros) throw new Error("Tenant resource budget exceeded: cost limit.");
    if (run.spentMicros + run.reservedMicros + amountMicros > run.limitMicros) throw new Error("Run resource budget exceeded: cost limit.");
    if (tenant.calls >= tenant.maxCalls) throw new Error("Tenant resource budget exceeded: capability call limit.");
    if (run.calls >= run.maxCalls) throw new Error("Run resource budget exceeded: capability call limit.");
    const tenantUnitLedger = this.tenantUsage.get(this.scopeKey(tenantId, "tenant", runPolicy.policy.tenantBudgetId)) ?? new Map<string, UsageLedger>();
    const runUnitLedger = this.runUsage.get(this.scopeKey(tenantId, "run", runId)) ?? new Map<string, UsageLedger>();
    for (const item of usageUnits) {
      const tenantUnit = tenantUnitLedger.get(item.unit);
      const runUnit = runUnitLedger.get(item.unit);
      if (!tenantUnit || !runUnit) throw new Error("No tenant and run usage ceilings are configured for " + item.unit + ".");
      if (!Number.isSafeInteger(tenantUnit.spent + tenantUnit.reserved + item.quantity) || tenantUnit.spent + tenantUnit.reserved + item.quantity > tenantUnit.limit) throw new Error("Tenant resource budget exceeded: " + item.unit + " usage limit.");
      if (!Number.isSafeInteger(runUnit.spent + runUnit.reserved + item.quantity) || runUnit.spent + runUnit.reserved + item.quantity > runUnit.limit) throw new Error("Run resource budget exceeded: " + item.unit + " usage limit.");
    }
    tenant.calls += 1; run.calls += 1;
    tenant.reservedMicros += amountMicros; run.reservedMicros += amountMicros;
    for (const item of usageUnits) { tenantUnitLedger.get(item.unit)!.reserved += item.quantity; runUnitLedger.get(item.unit)!.reserved += item.quantity; }
    const timestamp = new Date().toISOString();
    const reservation: ResourceBudgetReservation = {
      tenantId, runId, stepId, attempt, reservedCostMicros: amountMicros, reservedUsageUnits: structuredClone(usageUnits),
      status: "reserved", createdAt: timestamp, updatedAt: timestamp,
    };
    this.reservations.set(key, reservation);
    return structuredClone(reservation);
  }

  async settleCapability(tenantId: string, runId: string, stepId: string, attempt: number, actualCostMicros: number, actualUsageUnits?: ResourceBudgetUsageUnit[]): Promise<ResourceBudgetReservation> {
    requireInteger(actualCostMicros, "actualCostMicros");
    const key = this.reservationKey(tenantId, runId, stepId, attempt);
    const reservation = this.reservations.get(key);
    if (!reservation) throw new Error("A capability budget reservation is required before settlement.");
    const actualUnits = actualUsageUnits === undefined ? structuredClone(reservation.reservedUsageUnits) : structuredClone(actualUsageUnits);
    validateUsageUnitLimits(actualUnits, "actualUsageUnits");
    if (actualUnits.some((item) => !reservation.reservedUsageUnits.some((reserved) => reserved.unit === item.unit && item.quantity <= reserved.quantity))) throw new Error("Actual provider usage exceeds or does not match its reserved unit ceiling.");
    for (const reserved of reservation.reservedUsageUnits) if (!actualUnits.some((item) => item.unit === reserved.unit)) actualUnits.push({ unit: reserved.unit, quantity: reserved.quantity });
    if (reservation.status === "settled") {
      if (reservation.actualCostMicros !== actualCostMicros || canonicalUnits(reservation.actualUsageUnits ?? []) !== canonicalUnits(actualUnits)) throw new Error("Capability budget settlement is immutable.");
      return structuredClone(reservation);
    }
    const runPolicy = this.runPolicies.get(this.scopeKey(tenantId, "run", runId));
    if (!runPolicy) throw new Error("Run resource budget has not been initialized.");
    const tenant = this.scope(runPolicy.policy, tenantId, "tenant", runId);
    const run = this.scope(runPolicy.policy, tenantId, "run", runId);
    const tenantUnitLedger = this.tenantUsage.get(this.scopeKey(tenantId, "tenant", runPolicy.policy.tenantBudgetId)) ?? new Map<string, UsageLedger>();
    const runUnitLedger = this.runUsage.get(this.scopeKey(tenantId, "run", runId)) ?? new Map<string, UsageLedger>();
    if (tenant.reservedMicros < reservation.reservedCostMicros || run.reservedMicros < reservation.reservedCostMicros ||
        !Number.isSafeInteger(tenant.spentMicros + actualCostMicros) || !Number.isSafeInteger(run.spentMicros + actualCostMicros)) {
      throw new Error("Provider cost settlement exceeds the safe integer range or reservation balance.");
    }
    const settlement = reservation.reservedUsageUnits.map((reserved) => {
      const actual = actualUnits.find((item) => item.unit === reserved.unit)!;
      const tenantUnit = tenantUnitLedger.get(reserved.unit);
      const runUnit = runUnitLedger.get(reserved.unit);
      if (!tenantUnit || !runUnit || tenantUnit.reserved < reserved.quantity || runUnit.reserved < reserved.quantity ||
          !Number.isSafeInteger(tenantUnit.spent + actual.quantity) || !Number.isSafeInteger(runUnit.spent + actual.quantity)) {
        throw new Error("Provider usage settlement exceeds the safe integer range or reservation balance.");
      }
      return { reserved, actual, tenantUnit, runUnit };
    });
    // Validate every currency and usage ledger before mutating any of them.
    tenant.reservedMicros -= reservation.reservedCostMicros;
    run.reservedMicros -= reservation.reservedCostMicros;
    tenant.spentMicros += actualCostMicros;
    run.spentMicros += actualCostMicros;
    for (const { reserved, actual, tenantUnit, runUnit } of settlement) {
      tenantUnit.reserved -= reserved.quantity; tenantUnit.spent += actual.quantity;
      runUnit.reserved -= reserved.quantity; runUnit.spent += actual.quantity;
    }
    reservation.actualCostMicros = actualCostMicros;
    reservation.actualUsageUnits = actualUnits;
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
