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
    const role = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname = 'ordinatio_app'");
    if (role.rows.length === 0) await adminPool.query("CREATE ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    else await adminPool.query("ALTER ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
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
});
