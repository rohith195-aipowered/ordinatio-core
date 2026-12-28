import type { PoolConfig } from "pg";

export type ProductionDatabaseTlsMode = "verify-full" | "disable";

export interface ProductionHostConfig {
  databaseUrl: string;
  workerId: string;
  poolMax: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  databaseTlsMode: ProductionDatabaseTlsMode;
}

export type Environment = Readonly<Record<string, string | undefined>>;

function requiredString(env: Environment, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${key}`);
  return value;
}

function boundedInteger(
  env: Environment,
  key: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^(0|[1-9][0-9]*)$/.test(raw.trim())) {
    throw new Error(`${key} must be an integer between ${minimum} and ${maximum}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${key} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

/** Parse and validate production host settings without logging or exposing secrets. */
export function loadProductionHostConfig(env: Environment = process.env): ProductionHostConfig {
  const databaseUrl = requiredString(env, "ORDINATIO_DATABASE_URL");
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error("ORDINATIO_DATABASE_URL must be a valid PostgreSQL connection URL.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("ORDINATIO_DATABASE_URL must use the postgres or postgresql protocol.");
  }
  if (!parsed.hostname || !parsed.pathname || parsed.pathname === "/") {
    throw new Error("ORDINATIO_DATABASE_URL must include a database host and database name.");
  }

  const workerId = requiredString(env, "ORDINATIO_WORKER_ID");
  if (workerId.length > 200) throw new Error("ORDINATIO_WORKER_ID must be at most 200 characters.");

  const tlsRaw = (env.ORDINATIO_DATABASE_TLS ?? "verify-full").trim().toLowerCase();
  if (tlsRaw !== "verify-full" && tlsRaw !== "disable") {
    throw new Error("ORDINATIO_DATABASE_TLS must be verify-full or disable.");
  }

  return {
    databaseUrl,
    workerId,
    poolMax: boundedInteger(env, "ORDINATIO_PG_POOL_MAX", 10, 1, 100),
    idleTimeoutMillis: boundedInteger(env, "ORDINATIO_PG_IDLE_TIMEOUT_MS", 30_000, 1_000, 600_000),
    connectionTimeoutMillis: boundedInteger(env, "ORDINATIO_PG_CONNECTION_TIMEOUT_MS", 10_000, 1_000, 120_000),
    databaseTlsMode: tlsRaw,
  };
}

/** Build pg.Pool options; TLS verification is enabled unless explicitly disabled for local development. */
export function toPostgresPoolConfig(config: ProductionHostConfig): PoolConfig {
  return {
    connectionString: config.databaseUrl,
    max: config.poolMax,
    idleTimeoutMillis: config.idleTimeoutMillis,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    ssl: config.databaseTlsMode === "disable" ? false : { rejectUnauthorized: true },
    application_name: "ordinatio-production-host",
  };
}
