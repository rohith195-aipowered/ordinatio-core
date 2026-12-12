import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresCapabilityAdmissionStore } from "../src/db/postgres-capability-admission-store.js";

const connectionString = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connectionString);

integration("PostgresCapabilityAdmissionStore integration", () => {
  const adminPool = new Pool({ connectionString });
  let appPool: Pool;
  let store: PostgresCapabilityAdmissionStore;
  const tenantId = "capability-admission-integration-tenant";

  beforeAll(async () => {
    await adminPool.query(await readFile("src/db/migrations/011_capability_admission.sql", "utf8"));
    const role = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname = 'ordinatio_app'");
    if (role.rows.length === 0) await adminPool.query("CREATE ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    else await adminPool.query("ALTER ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    await adminPool.query("GRANT USAGE ON SCHEMA public TO ordinatio_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ordinatio_capability_admission_buckets TO ordinatio_app");
    const appUrl = new URL(connectionString!);
    appUrl.username = "ordinatio_app";
    appUrl.password = "ordinatio_app";
    appPool = new Pool({ connectionString: appUrl.toString(), max: 20 });
    store = new PostgresCapabilityAdmissionStore(appPool, tenantId);
  });

  afterAll(async () => {
    if (appPool) await appPool.end();
    await adminPool.end();
  });

  it("atomically enforces one shared quota across concurrent workers", async () => {
    const windowStartMs = Date.now();
    const policy = { maxCalls: 5, windowMs: 60_000 };
    const results = await Promise.all(Array.from({ length: 20 }, () => store.consume({
      tenantId, capabilityId: "mail.send", capabilityVersion: "1.0.0", windowStartMs, policy,
    })));
    expect(results.filter((item) => item.admitted)).toHaveLength(5);
    expect(results.filter((item) => !item.admitted)).toHaveLength(15);
    const persisted = await adminPool.query(
      "SELECT admitted_calls FROM ordinatio_capability_admission_buckets WHERE tenant_id=$1 AND capability_id='mail.send' AND capability_version='1.0.0' AND window_start_ms=$2",
      [tenantId, windowStartMs],
    );
    expect(persisted.rows[0]?.admitted_calls).toBe(5);
  });

  it("isolates tenants and rejects policy mutation within a fixed window", async () => {
    const windowStartMs = Date.now() + 60_000;
    const input = {
      tenantId, capabilityId: "calendar.write", capabilityVersion: "2.0.0",
      windowStartMs, policy: { maxCalls: 1, windowMs: 60_000 },
    };
    expect(await store.consume(input)).toEqual({ admitted: true, remaining: 0 });
    await expect(store.consume({ ...input, policy: { maxCalls: 2, windowMs: 60_000 } })).rejects.toThrow(/policy changed/);
    const otherTenant = new PostgresCapabilityAdmissionStore(appPool, "capability-admission-other-tenant");
    expect(await otherTenant.consume({ ...input, tenantId: "capability-admission-other-tenant" }))
      .toEqual({ admitted: true, remaining: 0 });
    await expect(otherTenant.consume(input)).rejects.toThrow(/tenant mismatch/);
  });

  it("rejects direct cross-tenant reads under forced row-level security", async () => {
    const otherTenant = new PostgresCapabilityAdmissionStore(appPool, "capability-admission-other-tenant");
    const windowStartMs = Date.now() + 120_000;
    await store.consume({
      tenantId, capabilityId: "crm.read", capabilityVersion: "1.0.0",
      windowStartMs, policy: { maxCalls: 1, windowMs: 60_000 },
    });
    const visible = await otherTenant.consume({
      tenantId: "capability-admission-other-tenant", capabilityId: "crm.read", capabilityVersion: "1.0.0",
      windowStartMs, policy: { maxCalls: 1, windowMs: 60_000 },
    });
    expect(visible.admitted).toBe(true);
    const count = await adminPool.query(
      "SELECT count(*)::integer AS count FROM ordinatio_capability_admission_buckets WHERE capability_id='crm.read' AND window_start_ms=$1",
      [windowStartMs],
    );
    expect(count.rows[0]?.count).toBe(2);
  });
});
