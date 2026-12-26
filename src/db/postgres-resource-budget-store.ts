import type { ResourceBudgetBinding, ResourceBudgetReservation, ResourceBudgetStore } from "../core/resource-budget.js";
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
}
interface ReservationRow {
  tenant_id: string; run_id: string; step_id: string; attempt: number;
  reserved_cost_micros: string | number; actual_cost_micros: string | number | null;
  status: "reserved" | "settled"; created_at: Date | string; updated_at: Date | string;
}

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

  private mapReservation(row: ReservationRow): ResourceBudgetReservation {
    return {
      tenantId: row.tenant_id, runId: row.run_id, stepId: row.step_id, attempt: Number(row.attempt),
      reservedCostMicros: Number(row.reserved_cost_micros), reservedUsageUnits: [],
      ...(row.actual_cost_micros === null ? {} : { actualCostMicros: Number(row.actual_cost_micros) }),
      status: row.status, createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  async initializeRun(tenantId: string, runId: string, createdAt: string, plannedSteps: number, policy: ResourceBudgetBinding): Promise<void> {
    if (tenantId !== this.tenantId) throw new Error("Resource budget tenant mismatch.");
    validateResourceBudgetPolicy(policy);
    if ((policy.tenantMaxUsageUnits?.length ?? 0) > 0 || (policy.runMaxUsageUnits?.length ?? 0) > 0) throw new Error("PostgreSQL provider-unit budget enforcement is not available until GAP-013D3; refusing to initialize an unmetered run.");
    if (!runId.trim() || !Number.isSafeInteger(plannedSteps) || plannedSteps < 1) throw new Error("Valid run identity and planned step count are required.");
    if (plannedSteps > policy.runMaxSteps) throw new Error("Run resource budget exceeded: planned step limit.");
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
      if (Number(tenant.cost_limit_micros) !== policy.tenantMaxCostMicros ||
          tenant.max_capability_calls !== policy.tenantMaxCapabilityCalls || tenant.max_steps !== policy.tenantMaxSteps) {
        throw new Error("Tenant budget policy changed within an existing budget window.");
      }
      const existingRun = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2 FOR UPDATE",
        [tenantId, runId],
      );
      if (existingRun.rows[0]) {
        const row = existingRun.rows[0];
        if (new Date(row.created_at).toISOString() !== new Date(createdAt).toISOString() ||
            Number(row.cost_limit_micros) !== policy.runMaxCostMicros ||
            row.max_capability_calls !== policy.runMaxCapabilityCalls || row.max_steps !== policy.runMaxSteps ||
            Number(row.max_run_duration_ms) !== policy.maxRunDurationMs || row.planned_steps !== plannedSteps ||
            row.tenant_budget_id !== policy.tenantBudgetId ||
            (row.approval_threshold_micros === null ? undefined : Number(row.approval_threshold_micros)) !== policy.approvalThresholdMicros) {
          throw new Error("Persisted resource budget binding does not match the resumed run.");
        }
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
         (tenant_id, scope_type, scope_id, run_id, tenant_budget_id, approval_threshold_micros, cost_limit_micros, max_capability_calls, max_steps, max_run_duration_ms, planned_steps, created_at, updated_at)
         VALUES ($1, 'run', $2, $2, $9, $10, $3, $4, $5, $6, $7, $8, now())`,
        [tenantId, runId, policy.runMaxCostMicros, policy.runMaxCapabilityCalls, policy.runMaxSteps, policy.maxRunDurationMs, plannedSteps, createdAt, policy.tenantBudgetId, policy.approvalThresholdMicros ?? null],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async reserveCapability(tenantId: string, runId: string, stepId: string, attempt: number, amountMicros: number, usageUnits: import("../core/resource-budget.js").ResourceBudgetUsageUnit[] = []): Promise<ResourceBudgetReservation> {
    if (tenantId !== this.tenantId) throw new Error("Resource budget tenant mismatch.");
    if (usageUnits.length > 0) throw new Error("PostgreSQL provider-unit budget enforcement is not available until GAP-013D3; refusing unmetered execution.");
    if (!Number.isSafeInteger(amountMicros) || amountMicros < 0 || !Number.isSafeInteger(attempt) || attempt < 1 || !stepId.trim()) {
      throw new Error("Valid capability reservation identity and non-negative cost are required.");
    }
    const client = await this.connect();
    try {
      await client.query("BEGIN");
      const prior = await client.query<ReservationRow>(
        "SELECT * FROM ordinatio_resource_budget_reservations WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 FOR UPDATE",
        [tenantId, runId, stepId, attempt],
      );
      if (prior.rows[0]) {
        if (Number(prior.rows[0].reserved_cost_micros) !== amountMicros) throw new Error("Resource reservation amount changed for the same capability attempt.");
        await client.query("COMMIT");
        return this.mapReservation(prior.rows[0]);
      }
      const runPreview = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2",
        [tenantId, runId],
      );
      const preview = runPreview.rows[0];
      if (!preview || !preview.tenant_budget_id) throw new Error("Run resource budget has not been initialized.");
      const tenantScope = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='tenant' AND scope_id=$2 FOR UPDATE",
        [tenantId, preview.tenant_budget_id],
      );
      const tenant = tenantScope.rows[0];
      const runResult = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2 FOR UPDATE",
        [tenantId, runId],
      );
      const run = runResult.rows[0];
      const tenantBudgetId = preview.tenant_budget_id;
      if (!run || !tenant || !tenantBudgetId) throw new Error("Tenant or run resource budget scope is missing.");
      const racedReservation = await client.query<ReservationRow>(
        "SELECT * FROM ordinatio_resource_budget_reservations WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 FOR UPDATE",
        [tenantId, runId, stepId, attempt],
      );
      if (racedReservation.rows[0]) {
        if (Number(racedReservation.rows[0].reserved_cost_micros) !== amountMicros) throw new Error("Resource reservation amount changed for the same capability attempt.");
        await client.query("COMMIT");
        return this.mapReservation(racedReservation.rows[0]);
      }
      const elapsed = Date.now() - Date.parse(new Date(run.created_at).toISOString());
      if (!Number.isFinite(elapsed) || elapsed > Number(run.max_run_duration_ms)) throw new Error("Run resource budget exceeded: duration limit.");
      for (const [label, row] of [["Tenant", tenant], ["Run", run]] as const) {
        if (Number(row.spent_cost_micros) + Number(row.reserved_cost_micros) + amountMicros > Number(row.cost_limit_micros)) {
          throw new Error(`${label} resource budget exceeded: cost limit.`);
        }
        if (row.capability_calls >= row.max_capability_calls) throw new Error(`${label} resource budget exceeded: capability call limit.`);
      }
      await client.query(
        "UPDATE ordinatio_resource_budgets SET reserved_cost_micros=reserved_cost_micros+$3, capability_calls=capability_calls+1, updated_at=now() WHERE tenant_id=$1 AND scope_type='tenant' AND scope_id=$2",
        [tenantId, tenantBudgetId, amountMicros],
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
      await client.query("COMMIT");
      return this.mapReservation(inserted.rows[0]!);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async settleCapability(tenantId: string, runId: string, stepId: string, attempt: number, actualCostMicros: number, actualUsageUnits?: import("../core/resource-budget.js").ResourceBudgetUsageUnit[]): Promise<ResourceBudgetReservation> {
    if (tenantId !== this.tenantId) throw new Error("Resource budget tenant mismatch.");
    if (actualUsageUnits && actualUsageUnits.length > 0) throw new Error("PostgreSQL provider-unit budget enforcement is not available until GAP-013D3; refusing unmetered settlement.");
    if (!Number.isSafeInteger(actualCostMicros) || actualCostMicros < 0) throw new Error("actualCostMicros must be a non-negative safe integer.");
    const client = await this.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query<ReservationRow>(
        "SELECT * FROM ordinatio_resource_budget_reservations WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 FOR UPDATE",
        [tenantId, runId, stepId, attempt],
      );
      const row = found.rows[0];
      if (!row) throw new Error("A capability budget reservation is required before settlement.");
      if (row.status === "settled") {
        if (Number(row.actual_cost_micros) !== actualCostMicros) throw new Error("Capability budget settlement is immutable.");
        await client.query("COMMIT");
        return this.mapReservation(row);
      }
      const runPreview = await client.query<BudgetRow>(
        "SELECT * FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2",
        [tenantId, runId],
      );
      const tenantBudgetId = runPreview.rows[0]?.tenant_budget_id;
      if (!tenantBudgetId) throw new Error("Tenant budget window binding is missing for this run.");
      await client.query(
        "SELECT 1 FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='tenant' AND scope_id=$2 FOR UPDATE",
        [tenantId, tenantBudgetId],
      );
      await client.query(
        "SELECT 1 FROM ordinatio_resource_budgets WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2 FOR UPDATE",
        [tenantId, runId],
      );
      for (const [scopeType, scopeId] of [["tenant", tenantBudgetId], ["run", runId]] as const) {
        await client.query(
          `UPDATE ordinatio_resource_budgets
           SET reserved_cost_micros=reserved_cost_micros-$4,
               spent_cost_micros=spent_cost_micros+$5, updated_at=now()
           WHERE tenant_id=$1 AND scope_type=$2 AND scope_id=$3`,
          [tenantId, scopeType, scopeId, Number(row.reserved_cost_micros), actualCostMicros],
        );
      }
      const updated = await client.query<ReservationRow>(
        `UPDATE ordinatio_resource_budget_reservations
         SET status='settled', actual_cost_micros=$5, updated_at=now()
         WHERE tenant_id=$1 AND run_id=$2 AND step_id=$3 AND attempt=$4 RETURNING *`,
        [tenantId, runId, stepId, attempt, actualCostMicros],
      );
      await client.query("COMMIT");
      return this.mapReservation(updated.rows[0]!);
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
      if (!row || new Date(row.created_at).toISOString() !== new Date(createdAt).toISOString()) {
        throw new Error("Run resource budget binding is missing or inconsistent.");
      }
      const elapsed = Date.parse(now) - Date.parse(createdAt);
      if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > Number(row.max_run_duration_ms)) {
        throw new Error("Run resource budget exceeded: duration limit.");
      }
    } finally { client.release(); }
  }
}
