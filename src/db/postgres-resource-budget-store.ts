import type { ResourceBudgetBinding, ResourceBudgetReservation, ResourceBudgetStore, ResourceBudgetUsageUnit } from "../core/resource-budget.js";
import { validateResourceBudgetPolicy } from "../core/resource-budget.js";

interface QueryResult<Row> { rows: Row[]; }
interface SqlClient {
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>;
  release(error?: Error): void;
}
interface SqlPool { connect(): Promise<SqlClient>; }
interface BudgetRow {
  scope_type: "tenant" | "run";
  scope_id: string;
  run_id: string | null;
  tenant_budget_id: string | null;
  approval_threshold_micros: string | number | null;
  cost_limit_micros: string | number;
  reserved_cost_micros: string | number;
  spent_cost_micros: string | number;
  max_capability_calls: number;
  capability_calls: number;
  max_steps: number;
  planned_steps: number;
  max_run_duration_ms: string | number;
  created_at: Date | string;
  usage_policy_pinned: boolean;
}
interface ReservationRow {
  tenant_id: string; run_id: string; step_id: string; attempt: number;
  reserved_cost_micros: string | number; actual_cost_micros: string | number | null;
  status: "reserved" | "settled"; created_at: Date | string; updated_at: Date | string;
}
interface UsageRow {
  unit: string;
  limit_quantity: string | number;
  reserved_quantity: string | number;
  spent_quantity: string | number;
}
interface ReservationUnitRow {
  unit: string;
  reserved_quantity: string | number;
  actual_quantity: string | number | null;
}
const unitPattern = /^[a-z][a-z0-9_.-]{0,63}$/;

function validateUnits(units: ResourceBudgetUsageUnit[] | undefined, label: string): ResourceBudgetUsageUnit[] {
  if (units === undefined) return [];
  if (!Array.isArray(units) || units.length > 20) throw new Error(label + " must contain at most 20 usage units.");
  const seen = new Set<string>();
  for (const [index, item] of units.entries()) {
    if (!item || typeof item.unit !== "string" || !unitPattern.test(item.unit)) throw new Error(label + "[" + index + "].unit must be a lowercase identifier.");
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 0) throw new Error(label + "[" + index + "].quantity must be a non-negative safe integer.");
    if (seen.has(item.unit)) throw new Error(label + " contains duplicate unit " + item.unit + ".");
    seen.add(item.unit);
  }
  return [...units].sort((a, b) => a.unit.localeCompare(b.unit));
}
function sameUnits(a: ResourceBudgetUsageUnit[], b: ResourceBudgetUsageUnit[]): boolean {
  const left = validateUnits(a, "left units"), right = validateUnits(b, "right units");
  return left.length === right.length && left.every((item, i) => item.unit === right[i]!.unit && item.quantity === right[i]!.quantity);
}
function safeNumber(value: string | number, label: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(label + " is outside the safe integer range.");
  return number;
}
function timestamp(value: Date | string): string { return new Date(value).toISOString(); }

/** PostgreSQL resource budget ledger. Every transaction is tenant-bound and RLS-protected. */
export class PostgresResourceBudgetStore implements ResourceBudgetStore {
  constructor(private readonly pool: SqlPool, readonly tenantId: string) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for resource budget storage.");
  }

  private async connect(): Promise<SqlClient> {
    const client = await this.pool.connect();
    try {
      await client.query("SELECT set_config('ordinatio.tenant_id', $1, false)", [this.tenantId]);
    } catch (error) {
      client.release(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    return {
      query: (sql, values) => client.query(sql, values),
      release: (error) => {
        void client.query("SELECT set_config('ordinatio.tenant_id', '', false)")
          .then(() => client.release(error))
          .catch((resetError) => client.release(resetError instanceof Error ? resetError : new Error(String(resetError))));
      },
    };
  }

  private async mapReservation(client: SqlClient, row: ReservationRow): Promise<ResourceBudgetReservation> {
    const units = await client.query<ReservationUnitRow>(
      "SELECT unit, reserved_quantity, actual_quantity FROM ordinatio_resource_budget_reservation_units WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 ORDER BY unit",
      [row.tenant_id, row.run_id, row.step_id, row.attempt],
    );
    const reservedUsageUnits = units.rows.map((item) => ({ unit: item.unit, quantity: safeNumber(item.reserved_quantity, "reserved provider usage") }));
    const actualUsageUnits = units.rows.filter((item) => item.actual_quantity !== null)
      .map((item) => ({ unit: item.unit, quantity: safeNumber(item.actual_quantity!, "actual provider usage") }));
    return {
      tenantId: row.tenant_id, runId: row.run_id, stepId: row.step_id, attempt: Number(row.attempt),
      reservedCostMicros: safeNumber(row.reserved_cost_micros, "reserved cost"), reservedUsageUnits,
      ...(row.actual_cost_micros === null ? {} : { actualCostMicros: safeNumber(row.actual_cost_micros, "actual cost") }),
      ...(row.status === "settled" ? { actualUsageUnits } : {}),
      status: row.status, createdAt: timestamp(row.created_at), updatedAt: timestamp(row.updated_at),
    };
  }

  private async loadScopeUnits(client: SqlClient, scopeType: "tenant" | "run", scopeId: string, lock: boolean): Promise<UsageRow[]> {
    const result = await client.query<UsageRow>(
      `SELECT unit, limit_quantity, reserved_quantity, spent_quantity
       FROM ordinatio_resource_budget_usage_units
       WHERE tenant_id=$1 AND scope_type=$2 AND scope_id=$3 ORDER BY unit ${lock ? "FOR UPDATE" : ""}`,
      [this.tenantId, scopeType, scopeId],
    );
    return result.rows;
  }

  private async pinUsagePolicy(client: SqlClient, scopeType: "tenant" | "run", scopeId: string, configured: ResourceBudgetUsageUnit[]): Promise<void> {
    const current = await client.query<{ usage_policy_pinned: boolean }>(
      "SELECT usage_policy_pinned FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type=$2 AND scope_id=$3 FOR UPDATE",
      [this.tenantId, scopeType, scopeId],
    );
    if (!current.rows[0]) throw new Error("Resource budget scope is missing while pinning provider usage policy.");
    const rows = await this.loadScopeUnits(client, scopeType, scopeId, true);
    if (current.rows[0].usage_policy_pinned) {
      const persisted = rows.map((row) => ({ unit: row.unit, quantity: safeNumber(row.limit_quantity, "provider usage limit") }));
      if (!sameUnits(persisted, configured)) throw new Error(scopeType === "tenant"
        ? "Tenant usage policy changed within an existing budget window."
        : "Persisted run usage policy does not match the resumed run.");
      return;
    }
    if (rows.length > 0) throw new Error("Unpinned resource budget scope already contains provider usage rows; refusing ambiguous policy state.");
    for (const item of configured) {
      await client.query(
        `INSERT INTO ordinatio_resource_budget_usage_units
         (tenant_id, scope_type, scope_id, unit, limit_quantity, reserved_quantity, spent_quantity, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,0,0,now(),now())`,
        [this.tenantId, scopeType, scopeId, item.unit, item.quantity],
      );
    }
    await client.query(
      "UPDATE ordinatio_resource_budgets SET usage_policy_pinned=TRUE, updated_at=now() WHERE tenant_id=$1 AND scope_type=$2 AND scope_id=$3",
      [this.tenantId, scopeType, scopeId],
    );
  }

  async initializeRun(tenantId: string, runId: string, createdAt: string, plannedSteps: number, policy: ResourceBudgetBinding): Promise<void> {
    if (tenantId !== this.tenantId) throw new Error("Resource budget tenant mismatch.");
    validateResourceBudgetPolicy(policy);
    if (!runId.trim() || !Number.isSafeInteger(plannedSteps) || plannedSteps < 1) throw new Error("Valid run identity and planned step count are required.");
    if (plannedSteps > policy.runMaxSteps) throw new Error("Run resource budget exceeded: planned step limit.");
    const tenantUnits = validateUnits(policy.tenantMaxUsageUnits, "tenantMaxUsageUnits");
    const runUnits = validateUnits(policy.runMaxUsageUnits, "runMaxUsageUnits");
    const client = await this.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO ordinatio_resource_budgets
         (tenant_id, scope_type, scope_id, run_id, cost_limit_micros, max_capability_calls, max_steps, max_run_duration_ms, created_at, updated_at)
         VALUES ($1, 'tenant', $2, NULL, $3, $4, $5, $6, now(), now())
         ON CONFLICT (tenant_id, scope_type, scope_id) DO NOTHING`,
        [tenantId, policy.tenantBudgetId, policy.tenantMaxCostMicros, policy.tenantMaxCapabilityCalls, policy.tenantMaxSteps, policy.maxRunDurationMs],
      );
      const tenantResult = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='tenant' AND scope_id=$2 FOR UPDATE",
        [tenantId, policy.tenantBudgetId],
      );
      const tenant = tenantResult.rows[0];
      if (!tenant) throw new Error("Tenant resource budget scope could not be initialized.");
      if (safeNumber(tenant.cost_limit_micros, "tenant cost limit") !== policy.tenantMaxCostMicros ||
          tenant.max_capability_calls !== policy.tenantMaxCapabilityCalls || tenant.max_steps !== policy.tenantMaxSteps) {
        throw new Error("Tenant budget policy changed within an existing budget window.");
      }
      await this.pinUsagePolicy(client, "tenant", policy.tenantBudgetId, tenantUnits);

      const existingRun = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2 FOR UPDATE",
        [tenantId, runId],
      );
      if (existingRun.rows[0]) {
        const row = existingRun.rows[0];
        if (timestamp(row.created_at) !== timestamp(createdAt) ||
            safeNumber(row.cost_limit_micros, "run cost limit") !== policy.runMaxCostMicros ||
            row.max_capability_calls !== policy.runMaxCapabilityCalls || row.max_steps !== policy.runMaxSteps ||
            safeNumber(row.max_run_duration_ms, "max run duration") !== policy.maxRunDurationMs || row.planned_steps !== plannedSteps ||
            row.tenant_budget_id !== policy.tenantBudgetId ||
            (row.approval_threshold_micros === null ? undefined : safeNumber(row.approval_threshold_micros, "approval threshold")) !== policy.approvalThresholdMicros) {
          throw new Error("Persisted resource budget binding does not match the resumed run.");
        }
        await this.pinUsagePolicy(client, "run", runId, runUnits);
        await client.query("COMMIT");
        return;
      }
      if (tenant.planned_steps + plannedSteps > tenant.max_steps) throw new Error("Tenant resource budget exceeded: planned step limit.");
      await client.query(
        "UPDATE ordinatio_resource_budgets SET planned_steps=planned_steps+$3, updated_at=now() WHERE tenant_id=$1 AND scope_type='tenant' AND scope_id=$2",
        [tenantId, policy.tenantBudgetId, plannedSteps],
      );
      await client.query(
        `INSERT INTO ordinatio_resource_budgets
         (tenant_id, scope_type, scope_id, run_id, tenant_budget_id, approval_threshold_micros, cost_limit_micros, max_capability_calls, max_steps, max_run_duration_ms, planned_steps, usage_policy_pinned, created_at, updated_at)
         VALUES ($1, 'run', $2, $2, $9, $10, $3, $4, $5, $6, $7, FALSE, $8, now())`,
        [tenantId, runId, policy.runMaxCostMicros, policy.runMaxCapabilityCalls, policy.runMaxSteps, policy.maxRunDurationMs, plannedSteps, createdAt, policy.tenantBudgetId, policy.approvalThresholdMicros ?? null],
      );
      await this.pinUsagePolicy(client, "run", runId, runUnits);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async reserveCapability(tenantId: string, runId: string, stepId: string, attempt: number, amountMicros: number, usageUnits: ResourceBudgetUsageUnit[] = []): Promise<ResourceBudgetReservation> {
    if (tenantId !== this.tenantId) throw new Error("Resource budget tenant mismatch.");
    const requestedUnits = validateUnits(usageUnits, "usageUnits");
    if (!Number.isSafeInteger(amountMicros) || amountMicros < 0 || !Number.isSafeInteger(attempt) || attempt < 1 || !stepId.trim()) {
      throw new Error("Valid capability reservation identity and non-negative cost are required.");
    }
    const client = await this.connect();
    try {
      await client.query("BEGIN");
      const preview = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2",
        [tenantId, runId],
      );
      const runPreview = preview.rows[0];
      if (!runPreview?.tenant_budget_id) throw new Error("Run resource budget has not been initialized.");
      // Stable lock order: tenant scope, run scope, then unit rows and reservation.
      const tenantResult = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='tenant' AND scope_id=$2 FOR UPDATE",
        [tenantId, runPreview.tenant_budget_id],
      );
      const runResult = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2 FOR UPDATE",
        [tenantId, runId],
      );
      const tenant = tenantResult.rows[0], run = runResult.rows[0];
      if (!tenant || !run || run.tenant_budget_id !== tenant.scope_id) throw new Error("Tenant or run resource budget scope is missing or inconsistent.");
      const prior = await client.query<ReservationRow>(
        "SELECT * FROM ordinatio_resource_budget_reservations WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 FOR UPDATE",
        [tenantId, runId, stepId, attempt],
      );
      if (prior.rows[0]) {
        const mapped = await this.mapReservation(client, prior.rows[0]);
        if (mapped.reservedCostMicros !== amountMicros || !sameUnits(mapped.reservedUsageUnits, requestedUnits)) {
          throw new Error("Resource reservation amount or provider usage changed for the same capability attempt.");
        }
        await client.query("COMMIT");
        return mapped;
      }
      const elapsed = Date.now() - Date.parse(timestamp(run.created_at));
      if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > safeNumber(run.max_run_duration_ms, "max run duration")) throw new Error("Run resource budget exceeded: duration limit.");
      for (const [label, row] of [["Tenant", tenant], ["Run", run]] as const) {
        const total = safeNumber(row.spent_cost_micros, label + " spent cost") + safeNumber(row.reserved_cost_micros, label + " reserved cost") + amountMicros;
        if (!Number.isSafeInteger(total) || total > safeNumber(row.cost_limit_micros, label + " cost limit")) throw new Error(label + " resource budget exceeded: cost limit.");
        if (row.capability_calls >= row.max_capability_calls) throw new Error(label + " resource budget exceeded: capability call limit.");
      }
      const tenantLedger = await this.loadScopeUnits(client, "tenant", tenant.scope_id, true);
      const runLedger = await this.loadScopeUnits(client, "run", runId, true);
      const tenantMap = new Map(tenantLedger.map((row) => [row.unit, row]));
      const runMap = new Map(runLedger.map((row) => [row.unit, row]));
      for (const item of requestedUnits) {
        const t = tenantMap.get(item.unit), r = runMap.get(item.unit);
        if (!t || !r) throw new Error("No tenant and run usage ceilings are configured for " + item.unit + ".");
        const tenantTotal = safeNumber(t.spent_quantity, "tenant usage spent") + safeNumber(t.reserved_quantity, "tenant usage reserved") + item.quantity;
        const runTotal = safeNumber(r.spent_quantity, "run usage spent") + safeNumber(r.reserved_quantity, "run usage reserved") + item.quantity;
        if (!Number.isSafeInteger(tenantTotal) || tenantTotal > safeNumber(t.limit_quantity, "tenant usage limit")) throw new Error("Tenant resource budget exceeded: " + item.unit + " usage limit.");
        if (!Number.isSafeInteger(runTotal) || runTotal > safeNumber(r.limit_quantity, "run usage limit")) throw new Error("Run resource budget exceeded: " + item.unit + " usage limit.");
      }
      await client.query(
        "UPDATE ordinatio_resource_budgets SET reserved_cost_micros=reserved_cost_micros+$3, capability_calls=capability_calls+1, updated_at=now() WHERE tenant_id=$1 AND scope_type='tenant' AND scope_id=$2",
        [tenantId, tenant.scope_id, amountMicros],
      );
      await client.query(
        "UPDATE ordinatio_resource_budgets SET reserved_cost_micros=reserved_cost_micros+$3, capability_calls=capability_calls+1, updated_at=now() WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2",
        [tenantId, runId, amountMicros],
      );
      const inserted = await client.query<ReservationRow>(
        `INSERT INTO ordinatio_resource_budget_reservations
         (tenant_id, run_id, step_id, attempt, reserved_cost_micros, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,'reserved',now(),now()) RETURNING *`,
        [tenantId, runId, stepId, attempt, amountMicros],
      );
      for (const item of requestedUnits) {
        await client.query(
          `UPDATE ordinatio_resource_budget_usage_units
           SET reserved_quantity=reserved_quantity+$5, updated_at=now()
           WHERE tenant_id=$1 AND scope_type=$2 AND scope_id=$3 AND unit=$4`,
          [tenantId, "tenant", tenant.scope_id, item.unit, item.quantity],
        );
        await client.query(
          `UPDATE ordinatio_resource_budget_usage_units
           SET reserved_quantity=reserved_quantity+$5, updated_at=now()
           WHERE tenant_id=$1 AND scope_type=$2 AND scope_id=$3 AND unit=$4`,
          [tenantId, "run", runId, item.unit, item.quantity],
        );
        await client.query(
          `INSERT INTO ordinatio_resource_budget_reservation_units
           (tenant_id, run_id, step_id, attempt, unit, reserved_quantity, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,now(),now())`,
          [tenantId, runId, stepId, attempt, item.unit, item.quantity],
        );
      }
      await client.query("COMMIT");
      return await this.mapReservation(client, inserted.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async settleCapability(tenantId: string, runId: string, stepId: string, attempt: number, actualCostMicros: number, actualUsageUnits?: ResourceBudgetUsageUnit[]): Promise<ResourceBudgetReservation> {
    if (tenantId !== this.tenantId) throw new Error("Resource budget tenant mismatch.");
    if (!Number.isSafeInteger(actualCostMicros) || actualCostMicros < 0) throw new Error("actualCostMicros must be a non-negative safe integer.");
    const reportedUnits = actualUsageUnits === undefined ? undefined : validateUnits(actualUsageUnits, "actualUsageUnits");
    const client = await this.connect();
    try {
      await client.query("BEGIN");
      const preview = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2",
        [tenantId, runId],
      );
      const tenantBudgetId = preview.rows[0]?.tenant_budget_id;
      if (!tenantBudgetId) throw new Error("Tenant budget window binding is missing for this run.");
      await client.query("SELECT 1 FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='tenant' AND scope_id=$2 FOR UPDATE", [tenantId, tenantBudgetId]);
      await client.query("SELECT 1 FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2 FOR UPDATE", [tenantId, runId]);
      const found = await client.query<ReservationRow>(
        "SELECT * FROM ordinatio_resource_budget_reservations WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 FOR UPDATE",
        [tenantId, runId, stepId, attempt],
      );
      const row = found.rows[0];
      if (!row) throw new Error("A capability budget reservation is required before settlement.");
      const reservationUnitsResult = await client.query<ReservationUnitRow>(
        "SELECT unit, reserved_quantity, actual_quantity FROM ordinatio_resource_budget_reservation_units WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 ORDER BY unit FOR UPDATE",
        [tenantId, runId, stepId, attempt],
      );
      const reservedUnits = reservationUnitsResult.rows.map((item) => ({ unit: item.unit, quantity: safeNumber(item.reserved_quantity, "reserved provider usage") }));
      const effectiveActual = reservedUnits.map((reserved) => {
        const reported = reportedUnits?.find((item) => item.unit === reserved.unit);
        return { unit: reserved.unit, quantity: reported?.quantity ?? reserved.quantity };
      });
      if (reportedUnits?.some((item) => !reservedUnits.some((reserved) => reserved.unit === item.unit))) {
        throw new Error("Actual provider usage contains a unit that was not reserved.");
      }
      if (effectiveActual.some((item) => item.quantity > reservedUnits.find((reserved) => reserved.unit === item.unit)!.quantity)) {
        throw new Error("Actual provider usage exceeds its reserved unit ceiling.");
      }
      if (row.status === "settled") {
        const mapped = await this.mapReservation(client, row);
        if (mapped.actualCostMicros !== actualCostMicros || !sameUnits(mapped.actualUsageUnits ?? [], effectiveActual)) throw new Error("Capability budget settlement is immutable.");
        await client.query("COMMIT");
        return mapped;
      }
      const tenantResult = await client.query<BudgetRow>("SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='tenant' AND scope_id=$2", [tenantId, tenantBudgetId]);
      const runResult = await client.query<BudgetRow>("SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2", [tenantId, runId]);
      const tenant = tenantResult.rows[0], run = runResult.rows[0];
      if (!tenant || !run) throw new Error("Tenant or run resource budget scope is missing.");
      const reservedCost = safeNumber(row.reserved_cost_micros, "reserved cost");
      for (const [label, scope] of [["Tenant", tenant], ["Run", run]] as const) {
        const reserved = safeNumber(scope.reserved_cost_micros, label + " reserved cost");
        const spent = safeNumber(scope.spent_cost_micros, label + " spent cost");
        if (reserved < reservedCost || !Number.isSafeInteger(spent + actualCostMicros)) throw new Error(label + " cost settlement exceeds the safe integer range or reservation balance.");
      }
      const tenantLedger = await this.loadScopeUnits(client, "tenant", tenantBudgetId, true);
      const runLedger = await this.loadScopeUnits(client, "run", runId, true);
      const tenantMap = new Map(tenantLedger.map((item) => [item.unit, item]));
      const runMap = new Map(runLedger.map((item) => [item.unit, item]));
      for (let i = 0; i < reservedUnits.length; i++) {
        const reserved = reservedUnits[i]!, actual = effectiveActual[i]!;
        const t = tenantMap.get(reserved.unit), r = runMap.get(reserved.unit);
        if (!t || !r || safeNumber(t.reserved_quantity, "tenant reserved usage") < reserved.quantity ||
            safeNumber(r.reserved_quantity, "run reserved usage") < reserved.quantity ||
            !Number.isSafeInteger(safeNumber(t.spent_quantity, "tenant spent usage") + actual.quantity) ||
            !Number.isSafeInteger(safeNumber(r.spent_quantity, "run spent usage") + actual.quantity)) {
          throw new Error("Provider usage settlement exceeds the safe integer range or reservation balance.");
        }
      }
      for (const [scopeType, scopeId] of [["tenant", tenantBudgetId], ["run", runId]] as const) {
        await client.query(
          `UPDATE ordinatio_resource_budgets
           SET reserved_cost_micros=reserved_cost_micros-$4,
               spent_cost_micros=spent_cost_micros+$5, updated_at=now()
           WHERE tenant_id=$1 AND scope_type=$2 AND scope_id=$3`,
          [tenantId, scopeType, scopeId, reservedCost, actualCostMicros],
        );
      }
      for (let i = 0; i < reservedUnits.length; i++) {
        const reserved = reservedUnits[i]!, actual = effectiveActual[i]!;
        for (const [scopeType, scopeId] of [["tenant", tenantBudgetId], ["run", runId]] as const) {
          await client.query(
            `UPDATE ordinatio_resource_budget_usage_units
             SET reserved_quantity=reserved_quantity-$5, spent_quantity=spent_quantity+$6, updated_at=now()
             WHERE tenant_id=$1 AND scope_type=$2 AND scope_id=$3 AND unit=$4`,
            [tenantId, scopeType, scopeId, reserved.unit, reserved.quantity, actual.quantity],
          );
        }
        await client.query(
          `UPDATE ordinatio_resource_budget_reservation_units
           SET actual_quantity=$5, updated_at=now()
           WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 AND unit=$6`,
          [tenantId, runId, stepId, attempt, actual.quantity, reserved.unit],
        );
      }
      const updated = await client.query<ReservationRow>(
        `UPDATE ordinatio_resource_budget_reservations
         SET status='settled', actual_cost_micros=$5, updated_at=now()
         WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 RETURNING *`,
        [tenantId, runId, stepId, attempt, actualCostMicros],
      );
      await client.query("COMMIT");
      return await this.mapReservation(client, updated.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async assertWithinDuration(tenantId: string, runId: string, createdAt: string, now: string): Promise<void> {
    if (tenantId !== this.tenantId) throw new Error("Resource budget tenant mismatch.");
    const client = await this.connect();
    try {
      const result = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2",
        [tenantId, runId],
      );
      const row = result.rows[0];
      if (!row || timestamp(row.created_at) !== timestamp(createdAt)) throw new Error("Run resource budget binding is missing or inconsistent.");
      const elapsed = Date.parse(now) - Date.parse(createdAt);
      if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > safeNumber(row.max_run_duration_ms, "max run duration")) {
        throw new Error("Run resource budget exceeded: duration limit.");
      }
    } finally { client.release(); }
  }
}
