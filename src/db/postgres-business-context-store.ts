import { randomUUID } from "node:crypto";
import {
  canonicalFactValue, factIsVisible, validateBusinessFactInput, validateContextSnapshot,
  type BusinessContextStore, type BusinessFact, type BusinessFactInput,
  type BusinessFactQuery, type ContextSnapshot,
} from "../core/business-context.js";
import { canonicalJson } from "../core/plan-validator.js";

interface QueryResult<Row> { rows: Row[]; }
interface SqlClient {
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>;
  release(error?: Error): void;
}
interface SqlPool { connect(): Promise<SqlClient>; }
interface FactRow {
  fact_id: string; entity_type: string; entity_id: string; fact_key: string; version: number;
  value: unknown; source_type: BusinessFact["source"]["type"]; source_reference: string | null;
  status: Exclude<BusinessFact["status"], "superseded">; recorded_by: string;
  required_permissions: string[]; created_at: Date | string; current_version: number;
}

/** PostgreSQL adapter with tenant context bound to each checked-out connection. */
export class PostgresBusinessContextStore implements BusinessContextStore {
  constructor(private readonly pool: SqlPool, readonly tenantId: string) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for PostgreSQL business context storage.");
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

  private mapFact(row: FactRow): BusinessFact {
    return {
      tenantId: this.tenantId, id: row.fact_id, entityType: row.entity_type, entityId: row.entity_id,
      key: row.fact_key, version: Number(row.version), value: canonicalFactValue(row.value),
      source: { type: row.source_type, ...(row.source_reference ? { reference: row.source_reference } : {}) },
      status: Number(row.version) === Number(row.current_version) ? row.status : "superseded",
      recordedBy: row.recorded_by, requiredPermissions: [...row.required_permissions],
      createdAt: new Date(row.created_at).toISOString(), current: Number(row.version) === Number(row.current_version),
    };
  }

  private async readCurrent(client: SqlClient, factId: string, lock = false): Promise<FactRow | null> {
    const result = await client.query<FactRow>(
      `SELECT f.fact_id, f.entity_type, f.entity_id, f.fact_key, v.version, v.value,
              v.source_type, v.source_reference, v.status, v.recorded_by, v.required_permissions,
              v.created_at, f.current_version
       FROM ordinatio_business_facts f
       JOIN ordinatio_business_fact_versions v
         ON v.tenant_id = f.tenant_id AND v.fact_id = f.fact_id AND v.version = f.current_version
       WHERE f.fact_id = $1 ${lock ? "FOR UPDATE OF f" : ""}`,
      [factId],
    );
    return result.rows[0] ?? null;
  }

  async createFact(input: BusinessFactInput): Promise<BusinessFact> {
    validateBusinessFactInput(input);
    const id = randomUUID();
    const now = new Date().toISOString();
    const client = await this.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO ordinatio_business_facts
         (tenant_id, fact_id, entity_type, entity_id, fact_key, current_version, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 1, $6, $6)`,
        [this.tenantId, id, input.entityType, input.entityId, input.key, now],
      );
      await client.query(
        `INSERT INTO ordinatio_business_fact_versions
         (tenant_id, fact_id, version, value, source_type, source_reference, status, recorded_by, required_permissions, created_at)
         VALUES ($1, $2, 1, $3::jsonb, $4, $5, $6, $7, $8, $9)`,
        [this.tenantId, id, canonicalJson(input.value), input.source.type, input.source.reference ?? null,
          input.status, input.recordedBy, input.requiredPermissions ?? [], now],
      );
      await client.query("COMMIT");
      const row = await this.readFactAfterCommit(id);
      if (!row) throw new Error("Created business fact could not be read.");
      return row;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  private async readFactAfterCommit(id: string): Promise<BusinessFact | null> {
    const client = await this.connect();
    try {
      const row = await this.readCurrent(client, id);
      return row ? this.mapFact(row) : null;
    } finally { client.release(); }
  }

  async reviseFact(factId: string, expectedVersion: number, input: BusinessFactInput): Promise<BusinessFact> {
    validateBusinessFactInput(input);
    const client = await this.connect();
    try {
      await client.query("BEGIN");
      const current = await this.readCurrent(client, factId, true);
      if (!current) throw new Error("Business fact not found.");
      if (Number(current.version) !== expectedVersion) throw new Error("Business fact version conflict; reload before revising.");
      if (current.entity_type !== input.entityType || current.entity_id !== input.entityId || current.fact_key !== input.key) {
        throw new Error("A fact revision cannot change its entity identity or key.");
      }
      const nextVersion = expectedVersion + 1;
      const now = new Date().toISOString();
      await client.query(
        `INSERT INTO ordinatio_business_fact_versions
         (tenant_id, fact_id, version, value, source_type, source_reference, status, recorded_by, required_permissions, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10)`,
        [this.tenantId, factId, nextVersion, canonicalJson(input.value), input.source.type,
          input.source.reference ?? null, input.status, input.recordedBy, input.requiredPermissions ?? [], now],
      );
      await client.query(
        "UPDATE ordinatio_business_facts SET current_version = $3, updated_at = $4 WHERE tenant_id = $1 AND fact_id = $2",
        [this.tenantId, factId, nextVersion, now],
      );
      await client.query("COMMIT");
      const row = await this.readFactAfterCommit(factId);
      if (!row) throw new Error("Revised business fact could not be read.");
      return row;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async getFact(factId: string, permissions: string[] = []): Promise<BusinessFact | null> {
    const client = await this.connect();
    try {
      const row = await this.readCurrent(client, factId);
      if (!row) return null;
      const fact = this.mapFact(row);
      return fact.status === "rejected" || !factIsVisible(fact, permissions) ? null : fact;
    } finally { client.release(); }
  }

  async getFactHistory(factId: string, permissions: string[] = []): Promise<BusinessFact[]> {
    const client = await this.connect();
    try {
      const result = await client.query<FactRow>(
        `SELECT f.fact_id, f.entity_type, f.entity_id, f.fact_key, v.version, v.value,
                v.source_type, v.source_reference, v.status, v.recorded_by, v.required_permissions,
                v.created_at, f.current_version
         FROM ordinatio_business_facts f JOIN ordinatio_business_fact_versions v
           ON v.tenant_id = f.tenant_id AND v.fact_id = f.fact_id
         WHERE f.fact_id = $1 ORDER BY v.version ASC`,
        [factId],
      );
      const facts = result.rows.map((row) => this.mapFact(row));
      if (facts.some((fact) => !factIsVisible(fact, permissions))) return [];
      return facts;
    } finally { client.release(); }
  }

  async listFacts(query: BusinessFactQuery = {}): Promise<BusinessFact[]> {
    const client = await this.connect();
    try {
      const result = await client.query<FactRow>(
        `SELECT f.fact_id, f.entity_type, f.entity_id, f.fact_key, v.version, v.value,
                v.source_type, v.source_reference, v.status, v.recorded_by, v.required_permissions,
                v.created_at, f.current_version
         FROM ordinatio_business_facts f JOIN ordinatio_business_fact_versions v
           ON v.tenant_id = f.tenant_id AND v.fact_id = f.fact_id AND v.version = f.current_version
         WHERE ($1::text IS NULL OR f.entity_type = $1)
           AND ($2::text IS NULL OR f.entity_id = $2)
           AND ($3::text IS NULL OR f.fact_key = $3)
           AND ($4::text[] IS NULL OR f.fact_id = ANY($4))
           AND (v.status = 'verified' OR ($5::boolean AND v.status = 'proposed'))
         ORDER BY f.entity_type, f.entity_id, f.fact_key`,
        [query.entityType ?? null, query.entityId ?? null, query.key ?? null,
          query.factIds ?? null, query.includeProposed === true],
      );
      return result.rows.map((row) => this.mapFact(row))
        .filter((fact) => factIsVisible(fact, query.permissions ?? []));
    } finally { client.release(); }
  }

  async saveSnapshot(snapshot: ContextSnapshot): Promise<ContextSnapshot> {
    validateContextSnapshot(snapshot, this.tenantId);
    const client = await this.connect();
    try {
      for (const fact of snapshot.facts) {
        const result = await client.query<FactRow>(
          `SELECT f.fact_id, f.entity_type, f.entity_id, f.fact_key, v.version, v.value,
                  v.source_type, v.source_reference, v.status, v.recorded_by, v.required_permissions,
                  v.created_at, f.current_version
           FROM ordinatio_business_facts f JOIN ordinatio_business_fact_versions v
             ON v.tenant_id = f.tenant_id AND v.fact_id = f.fact_id AND v.version = $2
           WHERE f.fact_id = $1`,
          [fact.id, fact.version],
        );
        const row = result.rows[0];
        if (!row) throw new Error("Context snapshot references a fact version that does not exist in this tenant.");
        const persisted = this.mapFact(row);
        // The snapshot's current flag records what the resolver observed; a later revision
        // may supersede that version without invalidating the historical snapshot.
        const expected = { ...persisted, current: fact.current, status: fact.status };
        if (canonicalJson(expected) !== canonicalJson(fact)) {
          throw new Error("Context snapshot fact content does not match its persisted version.");
        }
      }
      await client.query(
        `INSERT INTO ordinatio_context_snapshots (tenant_id, snapshot_id, content_hash, snapshot, run_id, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
        [this.tenantId, snapshot.id, snapshot.contentHash, JSON.stringify(snapshot), snapshot.runId ?? null, snapshot.createdAt],
      );
      return structuredClone(snapshot);
    } finally { client.release(); }
  }

  async getSnapshot(snapshotId: string): Promise<ContextSnapshot | null> {
    const client = await this.connect();
    try {
      const result = await client.query<{ snapshot: ContextSnapshot }>(
        "SELECT snapshot FROM ordinatio_context_snapshots WHERE snapshot_id = $1", [snapshotId],
      );
      if (!result.rows[0]) return null;
      const snapshot = result.rows[0].snapshot;
      validateContextSnapshot(snapshot, this.tenantId);
      return structuredClone(snapshot);
    } finally { client.release(); }
  }
}
