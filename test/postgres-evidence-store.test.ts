import { describe, expect, it } from "vitest";
import { PostgresEvidenceStore } from "../src/db/postgres-evidence-store.js";

function fakePool(options: { failTenantReset?: boolean; failTenantSetup?: boolean } = {}) {
  const statements: string[] = [];
  const released: Array<Error | undefined> = [];
  const client = {
    async query<Row = Record<string, unknown>>(sql: string) {
      statements.push(sql);
      if (options.failTenantSetup && sql.includes("ordinatio.tenant_id") && sql.includes("'ordinatio.tenant_id', $1")) {
        throw new Error("tenant setup failed");
      }
      if (options.failTenantReset && sql.includes("set_config('ordinatio.tenant_id', '', false)")) {
        throw new Error("tenant reset failed");
      }
      return { rows: [] as Row[] };
    },
    async release(error?: Error) { released.push(error); },
  };
  return { pool: { async connect() { return client; } }, statements, released };
}

describe("PostgresEvidenceStore connection lifecycle", () => {
  it("clears tenant session state before returning a connection to the pool", async () => {
    const fake = fakePool();
    const store = new PostgresEvidenceStore(fake.pool, "tenant-a");
    expect(await store.listArtifacts("run-a")).toEqual([]);
    expect(fake.statements[0]).toContain("set_config('ordinatio.tenant_id', $1, false)");
    expect(fake.statements[2]).toContain("set_config('ordinatio.tenant_id', '', false)");
    expect(fake.released).toEqual([undefined]);
  });

  it("destroys a connection when tenant context cannot be cleared", async () => {
    const fake = fakePool({ failTenantReset: true });
    const store = new PostgresEvidenceStore(fake.pool, "tenant-a");
    await expect(store.listArtifacts("run-a")).rejects.toThrow("tenant reset failed");
    expect(fake.released).toHaveLength(1);
    expect(fake.released[0]?.message).toBe("tenant reset failed");
  });

  it("destroys a connection when tenant context cannot be established", async () => {
    const fake = fakePool({ failTenantSetup: true });
    const store = new PostgresEvidenceStore(fake.pool, "tenant-a");
    await expect(store.listArtifacts("run-a")).rejects.toThrow("tenant setup failed");
    expect(fake.released).toHaveLength(1);
    expect(fake.released[0]?.message).toBe("tenant setup failed");
  });
});
