import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresResourceBudgetStore } from "../src/db/postgres-resource-budget-store.js";
import type { ResourceBudgetPolicy } from "../src/core/resource-budget.js";

const connectionString = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connectionString);

integration("PostgresResourceBudgetStore integration", () => {
  const adminPool = new Pool({ connectionString });
  let appPool: Pool;
  let store: PostgresResourceBudgetStore;
  const tenantId = "budget-integration-tenant";
  const policy: ResourceBudgetPolicy = {
    tenantBudgetId: "integration-window",
    tenantMaxCostMicros: 100,
    runMaxCostMicros: 100,
    tenantMaxCapabilityCalls: 10,
    runMaxCapabilityCalls: 5,
    tenantMaxSteps: 20,
    runMaxSteps: 10,
    maxRunDurationMs: 60_000,
  };

  beforeAll(async () => {
    await adminPool.query(await readFile("src/db/migrations/009_resource_budgets.sql", "utf8"));
    await adminPool.query(await readFile("src/db/migrations/018_provider_usage_budgets.sql", "utf8"));
    // Integration suites share this role; tolerate another suite creating it first.
    try {
      await adminPool.query("CREATE ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    } catch (error) {
      if ((error as { code?: string }).code !== "42710") throw error;
    }
    await adminPool.query("GRANT USAGE ON SCHEMA public TO ordinatio_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ordinatio_resource_budgets, ordinatio_resource_budget_reservations TO ordinatio_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE ON ordinatio_resource_budget_usage_units, ordinatio_resource_budget_reservation_units TO ordinatio_app");
    const appUrl = new URL(connectionString!);
    appUrl.username = "ordinatio_app";
    appUrl.password = "ordinatio_app";
    appPool = new Pool({ connectionString: appUrl.toString() });
    store = new PostgresResourceBudgetStore(appPool, tenantId);
  });

  afterAll(async () => {
    if (appPool) await appPool.end();
    await adminPool.end();
  });

  it("atomically reserves tenant-wide budget across concurrent runs", async () => {
    const runA = `budget-run-a-${crypto.randomUUID()}`;
    const runB = `budget-run-b-${crypto.randomUUID()}`;
    await store.initializeRun(tenantId, runA, new Date().toISOString(), 1, policy);
    await store.initializeRun(tenantId, runB, new Date().toISOString(), 1, policy);
    const results = await Promise.allSettled([
      store.reserveCapability(tenantId, runA, "step-a", 1, 70),
      store.reserveCapability(tenantId, runB, "step-b", 1, 70),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("persists provider-unit reservations across store instances and charges omitted usage at the reserved maximum", async () => {
    const windowId = "integration-units-" + crypto.randomUUID();
    const runId = "budget-run-units-" + crypto.randomUUID();
    const unitPolicy: ResourceBudgetPolicy = {
      ...policy,
      tenantBudgetId: windowId,
      tenantMaxUsageUnits: [{ unit: "input_tokens", quantity: 100 }],
      runMaxUsageUnits: [{ unit: "input_tokens", quantity: 80 }],
    };
    await store.initializeRun(tenantId, runId, new Date().toISOString(), 1, unitPolicy);
    const restartedStore = new PostgresResourceBudgetStore(appPool, tenantId);
    const reservation = await restartedStore.reserveCapability(tenantId, runId, "unit-step", 1, 10, [{ unit: "input_tokens", quantity: 50 }]);
    expect(reservation.reservedUsageUnits).toEqual([{ unit: "input_tokens", quantity: 50 }]);
    const replay = await store.reserveCapability(tenantId, runId, "unit-step", 1, 10, [{ unit: "input_tokens", quantity: 50 }]);
    expect(replay.reservedUsageUnits).toEqual([{ unit: "input_tokens", quantity: 50 }]);
    await expect(store.reserveCapability(tenantId, runId, "unit-step", 1, 10, [{ unit: "input_tokens", quantity: 49 }])).rejects.toThrow(/changed/);
    const settled = await restartedStore.settleCapability(tenantId, runId, "unit-step", 1, 8);
    expect(settled.actualUsageUnits).toEqual([{ unit: "input_tokens", quantity: 50 }]);
    const settlementReplay = await store.settleCapability(tenantId, runId, "unit-step", 1, 8);
    expect(settlementReplay.actualUsageUnits).toEqual([{ unit: "input_tokens", quantity: 50 }]);
    await expect(store.settleCapability(tenantId, runId, "unit-step", 1, 7)).rejects.toThrow(/immutable/);
  });

  it("pins empty usage policies and rejects later policy changes on resume", async () => {
    const runId = "budget-run-empty-policy-" + crypto.randomUUID();
    const windowId = "integration-empty-" + crypto.randomUUID();
    const emptyPolicy = { ...policy, tenantBudgetId: windowId, tenantMaxUsageUnits: [], runMaxUsageUnits: [] };
    const createdAt = new Date().toISOString();
    await store.initializeRun(tenantId, runId, createdAt, 1, emptyPolicy);
    await expect(store.initializeRun(tenantId, runId, createdAt, 1, {
      ...emptyPolicy,
      tenantMaxUsageUnits: [{ unit: "input_tokens", quantity: 100 }],
      runMaxUsageUnits: [{ unit: "input_tokens", quantity: 80 }],
    })).rejects.toThrow(/usage policy changed|does not match/i);
  });

  it("prevents a pinned usage policy from being unpinned through direct SQL", async () => {
    const runId = "budget-run-pin-guard-" + crypto.randomUUID();
    const windowId = "integration-pin-guard-" + crypto.randomUUID();
    await store.initializeRun(tenantId, runId, new Date().toISOString(), 1, {
      ...policy,
      tenantBudgetId: windowId,
      tenantMaxUsageUnits: [],
      runMaxUsageUnits: [],
    });
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('ordinatio.tenant_id', $1, true)", [tenantId]);
      await expect(client.query(
        "UPDATE ordinatio_resource_budgets SET usage_policy_pinned=FALSE WHERE tenant_id=$1 AND scope_type='tenant' AND scope_id=$2",
        [tenantId, windowId],
      )).rejects.toThrow(/pin is permanent/i);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("prevents concurrent runs from exceeding a shared provider-unit ceiling", async () => {
    const windowId = "integration-unit-race-" + crypto.randomUUID();
    const unitPolicy: ResourceBudgetPolicy = {
      ...policy,
      tenantBudgetId: windowId,
      tenantMaxUsageUnits: [{ unit: "input_tokens", quantity: 100 }],
      runMaxUsageUnits: [{ unit: "input_tokens", quantity: 100 }],
    };
    const runA = "budget-unit-race-a-" + crypto.randomUUID();
    const runB = "budget-unit-race-b-" + crypto.randomUUID();
    await store.initializeRun(tenantId, runA, new Date().toISOString(), 1, unitPolicy);
    await store.initializeRun(tenantId, runB, new Date().toISOString(), 1, unitPolicy);
    const results = await Promise.allSettled([
      store.reserveCapability(tenantId, runA, "step-a", 1, 1, [{ unit: "input_tokens", quantity: 70 }]),
      store.reserveCapability(tenantId, runB, "step-b", 1, 1, [{ unit: "input_tokens", quantity: 70 }]),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("rejects unknown and over-reserved provider usage without settling", async () => {
    const runId = "budget-run-invalid-units-" + crypto.randomUUID();
    const unitPolicy: ResourceBudgetPolicy = {
      ...policy,
      tenantBudgetId: "integration-invalid-" + crypto.randomUUID(),
      tenantMaxUsageUnits: [{ unit: "input_tokens", quantity: 100 }],
      runMaxUsageUnits: [{ unit: "input_tokens", quantity: 80 }],
    };
    await store.initializeRun(tenantId, runId, new Date().toISOString(), 1, unitPolicy);
    await store.reserveCapability(tenantId, runId, "invalid-step", 1, 1, [{ unit: "input_tokens", quantity: 40 }]);
    await expect(store.settleCapability(tenantId, runId, "invalid-step", 1, 1, [{ unit: "output_tokens", quantity: 1 }])).rejects.toThrow(/not reserved/);
    await expect(store.settleCapability(tenantId, runId, "invalid-step", 1, 1, [{ unit: "input_tokens", quantity: 41 }])).rejects.toThrow(/exceeds/);
    const settled = await store.settleCapability(tenantId, runId, "invalid-step", 1, 1, [{ unit: "input_tokens", quantity: 30 }]);
    expect(settled.actualUsageUnits).toEqual([{ unit: "input_tokens", quantity: 30 }]);
  });

  it("settles once and prevents cross-tenant access", async () => {
    const runId = `budget-run-settle-${crypto.randomUUID()}`;
    const settlePolicy = { ...policy, tenantBudgetId: "integration-window-settlement" };
    await store.initializeRun(tenantId, runId, new Date().toISOString(), 1, settlePolicy);
    const reservation = await store.reserveCapability(tenantId, runId, "step", 1, 40);
    const settled = await store.settleCapability(tenantId, runId, "step", 1, 35);
    expect(settled).toMatchObject({ status: "settled", actualCostMicros: 35 });
    await expect(store.settleCapability(tenantId, runId, "step", 1, 36)).rejects.toThrow(/immutable/);
    const otherTenant = new PostgresResourceBudgetStore(appPool, "budget-integration-other");
    await expect(otherTenant.reserveCapability("budget-integration-other", runId, "step", 1, 1)).rejects.toThrow(/not been initialized/);
    expect(reservation.status).toBe("reserved");
  });

  it("rejects direct SQL insertion of a unit after its scope policy is pinned", async () => {
    const runId = "budget-run-pinned-insert-" + crypto.randomUUID();
    const windowId = "integration-pinned-insert-" + crypto.randomUUID();
    await store.initializeRun(tenantId, runId, new Date().toISOString(), 1, {
      ...policy,
      tenantBudgetId: windowId,
      tenantMaxUsageUnits: [{ unit: "input_tokens", quantity: 100 }],
      runMaxUsageUnits: [{ unit: "input_tokens", quantity: 80 }],
    });
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('ordinatio.tenant_id', $1, true)", [tenantId]);
      await expect(client.query(
        `INSERT INTO ordinatio_resource_budget_usage_units
         (tenant_id, scope_type, scope_id, unit, limit_quantity)
         VALUES ($1, 'tenant', $2, 'output_tokens', 100)`,
        [tenantId, windowId],
      )).rejects.toThrow(/already pinned/i);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("rejects direct SQL counter corruption at commit and preserves the ledger", async () => {
    const runId = "budget-run-counter-guard-" + crypto.randomUUID();
    const windowId = "integration-counter-guard-" + crypto.randomUUID();
    await store.initializeRun(tenantId, runId, new Date().toISOString(), 1, {
      ...policy,
      tenantBudgetId: windowId,
      tenantMaxUsageUnits: [{ unit: "input_tokens", quantity: 100 }],
      runMaxUsageUnits: [{ unit: "input_tokens", quantity: 80 }],
    });
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('ordinatio.tenant_id', $1, true)", [tenantId]);
      await client.query(
        `UPDATE ordinatio_resource_budget_usage_units
         SET reserved_quantity=reserved_quantity+1
         WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2 AND unit='input_tokens'`,
        [tenantId, runId],
      );
      await expect(client.query("COMMIT")).rejects.toThrow(/do not match reservation journal/i);
      await client.query("ROLLBACK").catch(() => undefined);
      // ROLLBACK clears transaction-local tenant context; restore it before
      // reading through the tenant-scoped RLS policy.
      await client.query("SELECT set_config('ordinatio.tenant_id', $1, false)", [tenantId]);
      const row = await client.query<{ reserved_quantity: string }>(
        `SELECT reserved_quantity FROM ordinatio_resource_budget_usage_units
         WHERE tenant_id=$1 AND scope_type='run' AND scope_id=$2 AND unit='input_tokens'`,
        [tenantId, runId],
      );
      expect(row.rows[0]?.reserved_quantity).toBe("0");
    } finally {
      client.release();
    }
  });

  it("applies RLS to both provider usage tables", async () => {
    const otherTenant = "budget-integration-rls-other-" + crypto.randomUUID();
    const otherRun = "budget-run-rls-other-" + crypto.randomUUID();
    const otherStore = new PostgresResourceBudgetStore(appPool, otherTenant);
    await otherStore.initializeRun(otherTenant, otherRun, new Date().toISOString(), 1, {
      ...policy,
      tenantBudgetId: "integration-rls-window-" + crypto.randomUUID(),
      tenantMaxUsageUnits: [{ unit: "input_tokens", quantity: 100 }],
      runMaxUsageUnits: [{ unit: "input_tokens", quantity: 80 }],
    });
    await otherStore.reserveCapability(otherTenant, otherRun, "rls-step", 1, 1, [{ unit: "input_tokens", quantity: 10 }]);

    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('ordinatio.tenant_id', $1, true)", [tenantId]);
      const usage = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM ordinatio_resource_budget_usage_units WHERE tenant_id=$1",
        [otherTenant],
      );
      const reservations = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM ordinatio_resource_budget_reservation_units WHERE tenant_id=$1",
        [otherTenant],
      );
      expect(usage.rows[0]?.count).toBe("0");
      expect(reservations.rows[0]?.count).toBe("0");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

});
