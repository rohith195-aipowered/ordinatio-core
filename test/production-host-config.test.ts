import { describe, expect, it } from "vitest";
import { loadProductionHostConfig, toPostgresPoolConfig } from "../src/host/production-host-config.js";

const validEnv = {
  ORDINATIO_DATABASE_URL: "postgresql://ordinatio:secret@db.example.com:5432/ordinatio",
  ORDINATIO_WORKER_ID: "worker-a",
};

describe("production host configuration", () => {
  it("loads secure defaults without exposing transformed credentials", () => {
    const config = loadProductionHostConfig(validEnv);
    expect(config).toEqual({
      databaseUrl: validEnv.ORDINATIO_DATABASE_URL,
      workerId: "worker-a",
      poolMax: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      databaseTlsMode: "verify-full",
    });
    expect(toPostgresPoolConfig(config)).toMatchObject({
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ssl: { rejectUnauthorized: true },
      application_name: "ordinatio-production-host",
    });
  });

  it("requires explicit worker identity and a PostgreSQL URL", () => {
    expect(() => loadProductionHostConfig({ ORDINATIO_DATABASE_URL: validEnv.ORDINATIO_DATABASE_URL }))
      .toThrow("ORDINATIO_WORKER_ID");
    expect(() => loadProductionHostConfig({ ...validEnv, ORDINATIO_DATABASE_URL: "https://db.example.com" }))
      .toThrow("postgres or postgresql");
  });

  it("rejects missing database names and malformed pool limits", () => {
    expect(() => loadProductionHostConfig({ ...validEnv, ORDINATIO_DATABASE_URL: "postgres://db.example.com/" }))
      .toThrow("database host and database name");
    expect(() => loadProductionHostConfig({ ...validEnv, ORDINATIO_PG_POOL_MAX: "0" }))
      .toThrow("ORDINATIO_PG_POOL_MAX");
    expect(() => loadProductionHostConfig({ ...validEnv, ORDINATIO_PG_CONNECTION_TIMEOUT_MS: "1.5" }))
      .toThrow("ORDINATIO_PG_CONNECTION_TIMEOUT_MS");
  });

  it("allows TLS disable only as an explicit local-development choice", () => {
    const config = loadProductionHostConfig({ ...validEnv, ORDINATIO_DATABASE_TLS: "disable" });
    expect(toPostgresPoolConfig(config).ssl).toBe(false);
    expect(() => loadProductionHostConfig({ ...validEnv, ORDINATIO_DATABASE_TLS: "require" }))
      .toThrow("verify-full or disable");
  });

  it("bounds worker identity and numeric pool settings", () => {
    expect(() => loadProductionHostConfig({ ...validEnv, ORDINATIO_WORKER_ID: "w".repeat(201) }))
      .toThrow("at most 200");
    expect(() => loadProductionHostConfig({ ...validEnv, ORDINATIO_PG_POOL_MAX: "101" }))
      .toThrow("between 1 and 100");
  });
});
