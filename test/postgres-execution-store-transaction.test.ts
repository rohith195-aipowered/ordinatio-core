import { describe, expect, it, vi } from "vitest";
import { PostgresExecutionStore } from "../src/db/postgres-execution-store.js";

describe("PostgresExecutionStore caller-owned transaction", () => {
  it("runs operator work on one tenant-scoped transaction and commits only after the callback succeeds", async () => {
    const statements: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => { statements.push(sql); return { rows: [] }; }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn(async () => client) };
    const store = new PostgresExecutionStore(pool, "tenant-a");

    const result = await store.withTransaction(async (connection) => {
      await connection.query("SELECT 1");
      await connection.query("SELECT 2");
      return "committed";
    });

    expect(result).toBe("committed");
    expect(statements[0]).toBe("BEGIN");
    expect(statements[1]).toContain("set_config('ordinatio.tenant_id', $1, true)");
    expect(statements.slice(2)).toEqual(["SELECT 1", "SELECT 2", "COMMIT"]);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("rolls back and releases the connection when caller-owned operator work fails", async () => {
    const statements: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => { statements.push(sql); return { rows: [] }; }),
      release: vi.fn(),
    };
    const store = new PostgresExecutionStore({ connect: async () => client }, "tenant-a");

    await expect(store.withTransaction(async (connection) => {
      await connection.query("UPDATE operator_action");
      throw new Error("injected failure");
    })).rejects.toThrow("injected failure");

    expect(statements.slice(0, 3)).toEqual(["BEGIN", "SELECT set_config('ordinatio.tenant_id', $1, true)", "UPDATE operator_action"]);
    expect(statements.at(-1)).toBe("ROLLBACK");
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
