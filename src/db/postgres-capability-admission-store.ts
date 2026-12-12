import type { CapabilityAdmissionStore, CapabilityRateLimit } from "../core/capability-admission.js";
import { validateCapabilityRateLimit } from "../core/capability-admission.js";

interface QueryResult<Row> { rows: Row[]; }
interface SqlClient {
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>;
  release(error?: Error): void;
}
interface SqlPool { connect(): Promise<SqlClient>; }
interface AdmissionRow { admitted_calls: number; max_calls: number; window_ms: number; }

/** Tenant-bound, cross-process fixed-window admission using one atomic PostgreSQL upsert. */
export class PostgresCapabilityAdmissionStore implements CapabilityAdmissionStore {
  constructor(private readonly pool: SqlPool, readonly tenantId: string) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for capability admission storage.");
  }

  async consume(input: {
    tenantId: string; capabilityId: string; capabilityVersion: string;
    windowStartMs: number; policy: CapabilityRateLimit;
  }): Promise<{ admitted: boolean; remaining: number }> {
    if (input.tenantId !== this.tenantId) throw new Error("Capability admission tenant mismatch.");
    if (!input.capabilityId.trim() || !input.capabilityVersion.trim() ||
        !Number.isSafeInteger(input.windowStartMs) || input.windowStartMs < 0) {
      throw new Error("A valid capability version and fixed-window start are required.");
    }
    validateCapabilityRateLimit(input.policy);
    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query("SELECT set_config('ordinatio.tenant_id', $1, false)", [this.tenantId]);
      const result = await client.query<AdmissionRow>(
        `INSERT INTO ordinatio_capability_admission_buckets
          (tenant_id, capability_id, capability_version, window_start_ms, window_ms, max_calls, admitted_calls, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,1,now())
         ON CONFLICT (tenant_id, capability_id, capability_version, window_start_ms)
         DO UPDATE SET admitted_calls = ordinatio_capability_admission_buckets.admitted_calls + 1, updated_at = now()
         WHERE ordinatio_capability_admission_buckets.admitted_calls < ordinatio_capability_admission_buckets.max_calls
           AND ordinatio_capability_admission_buckets.max_calls = EXCLUDED.max_calls
           AND ordinatio_capability_admission_buckets.window_ms = EXCLUDED.window_ms
         RETURNING admitted_calls, max_calls, window_ms`,
        [this.tenantId, input.capabilityId, input.capabilityVersion, input.windowStartMs, input.policy.windowMs, input.policy.maxCalls],
      );
      const row = result.rows[0];
      if (row) return { admitted: true, remaining: row.max_calls - row.admitted_calls };
      const existing = await client.query<AdmissionRow>(
        `SELECT admitted_calls, max_calls, window_ms FROM ordinatio_capability_admission_buckets
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3 AND window_start_ms=$4`,
        [this.tenantId, input.capabilityId, input.capabilityVersion, input.windowStartMs],
      );
      const bucket = existing.rows[0];
      if (!bucket) throw new Error("Capability admission bucket disappeared during atomic admission.");
      if (bucket.max_calls !== input.policy.maxCalls || bucket.window_ms !== input.policy.windowMs) {
        throw new Error("Capability rate-limit policy changed within an active window.");
      }
      return { admitted: false, remaining: 0 };
    } catch (error) {
      releaseError = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      try {
        await client.query("SELECT set_config('ordinatio.tenant_id', '', false)");
        client.release(releaseError);
      } catch (resetError) {
        client.release(resetError instanceof Error ? resetError : new Error(String(resetError)));
        if (!releaseError) throw resetError;
      }
    }
  }
}
