import {
  validateEvidenceArtifact, validateEvidenceVerification, hashEvidenceContent,
  type EvidenceArtifact, type EvidenceArtifactInput, type EvidenceStore,
  type EvidenceVerification, type EvidenceVerificationInput,
} from "../core/evidence.js";

interface QueryResult<Row> { rows: Row[]; }
interface SqlClient {
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>;
  release(error?: Error): void | Promise<void>;
}
interface SqlPool { connect(): Promise<SqlClient>; }

type ArtifactRow = {
  evidence_id: string; tenant_id: string; run_id: string; step_id: string | null; attempt: number | null;
  source_type: EvidenceArtifact["source"]["type"]; source_identity: string; source_version: string | null;
  source_reference: string | null; claim: string; media_type: string; payload: Record<string, unknown>;
  observed_at: Date | string; recorded_at: Date | string; content_hash: string;
};
type VerificationRow = {
  verification_id: string; tenant_id: string; run_id: string; evidence_id: string; artifact_hash: string;
  verdict: EvidenceVerification["verdict"]; verifier_kind: EvidenceVerification["verifier"]["kind"];
  verifier_identity: string; verifier_version: string | null; method: string; rationale: string;
  checked_at: Date | string; recorded_at: Date | string;
};

function iso(value: Date | string): string { return value instanceof Date ? value.toISOString() : new Date(value).toISOString(); }
function mapArtifact(row: ArtifactRow): EvidenceArtifact {
  return {
    id: row.evidence_id, tenantId: row.tenant_id, runId: row.run_id,
    ...(row.step_id ? { stepId: row.step_id } : {}), ...(row.attempt === null ? {} : { attempt: row.attempt }),
    source: { type: row.source_type, identity: row.source_identity,
      ...(row.source_version ? { version: row.source_version } : {}),
      ...(row.source_reference ? { reference: row.source_reference } : {}) },
    claim: row.claim, mediaType: row.media_type, payload: row.payload,
    observedAt: iso(row.observed_at), recordedAt: iso(row.recorded_at), contentHash: row.content_hash,
  };
}
function mapVerification(row: VerificationRow): EvidenceVerification {
  return {
    id: row.verification_id, tenantId: row.tenant_id, runId: row.run_id,
    artifactId: row.evidence_id, artifactHash: row.artifact_hash, verdict: row.verdict,
    verifier: { kind: row.verifier_kind, identity: row.verifier_identity,
      ...(row.verifier_version ? { version: row.verifier_version } : {}) },
    method: row.method, rationale: row.rationale, checkedAt: iso(row.checked_at), recordedAt: iso(row.recorded_at),
  };
}

/** PostgreSQL adapter. Tenant context is bound on every connection; database triggers enforce immutability. */
export class PostgresEvidenceStore implements EvidenceStore {
  constructor(private readonly pool: SqlPool, private readonly tenantId: string, private readonly now: () => Date = () => new Date()) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for PostgreSQL evidence storage.");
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
      release: async (error) => {
        let releaseError = error;
        try {
          await client.query("SELECT set_config('ordinatio.tenant_id', '', false)");
        } catch (resetError) {
          releaseError = resetError instanceof Error ? resetError : new Error(String(resetError));
        }
        client.release(releaseError);
        if (!error && releaseError) throw releaseError;
      },
    };
  }

  async appendArtifact(input: EvidenceArtifactInput): Promise<EvidenceArtifact> {
    validateEvidenceArtifact(input);
    if (input.tenantId !== this.tenantId) throw new Error("Evidence tenantId does not match the PostgreSQL store tenant.");
    const contentHash = hashEvidenceContent(input);
    const recordedAt = this.now().toISOString();
    const client = await this.connect();
    try {
      await client.query(
        `INSERT INTO ordinatio_evidence_artifacts
          (tenant_id, run_id, evidence_id, step_id, attempt, source_type, source_identity, source_version,
           source_reference, claim, media_type, payload, observed_at, recorded_at, content_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15)
         ON CONFLICT (tenant_id, run_id, evidence_id) DO NOTHING`,
        [this.tenantId, input.runId, input.id, input.stepId ?? null, input.attempt ?? null,
          input.source.type, input.source.identity, input.source.version ?? null, input.source.reference ?? null,
          input.claim, input.mediaType, JSON.stringify(input.payload), input.observedAt, recordedAt, contentHash],
      );
      const persisted = await client.query<ArtifactRow>(
        `SELECT evidence_id, tenant_id, run_id, step_id, attempt, source_type, source_identity, source_version,
          source_reference, claim, media_type, payload, observed_at, recorded_at, content_hash
         FROM ordinatio_evidence_artifacts WHERE run_id = $1 AND evidence_id = $2`,
        [input.runId, input.id],
      );
      if (!persisted.rows[0]) throw new Error("Evidence insert did not produce a persisted artifact.");
      const artifact = mapArtifact(persisted.rows[0]);
      if (artifact.contentHash !== contentHash) throw new Error("Evidence artifact id already exists with different content.");
      return artifact;
    } finally { await client.release(); }
  }

  async appendVerification(input: EvidenceVerificationInput): Promise<EvidenceVerification> {
    if (input.tenantId !== this.tenantId) throw new Error("Verification tenantId does not match the PostgreSQL store tenant.");
    const client = await this.connect();
    try {
      const found = await client.query<ArtifactRow>(
        `SELECT evidence_id, tenant_id, run_id, step_id, attempt, source_type, source_identity, source_version,
          source_reference, claim, media_type, payload, observed_at, recorded_at, content_hash
         FROM ordinatio_evidence_artifacts WHERE run_id = $1 AND evidence_id = $2`,
        [input.runId, input.artifactId],
      );
      if (!found.rows[0]) throw new Error("Verification requires an evidence artifact in the same tenant and run.");
      validateEvidenceVerification(input, mapArtifact(found.rows[0]));
      const recordedAt = this.now().toISOString();
      await client.query(
        `INSERT INTO ordinatio_evidence_verifications
          (tenant_id, run_id, verification_id, evidence_id, artifact_hash, verdict, verifier_kind,
           verifier_identity, verifier_version, method, rationale, checked_at, recorded_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [this.tenantId, input.runId, input.id, input.artifactId, input.artifactHash, input.verdict,
          input.verifier.kind, input.verifier.identity, input.verifier.version ?? null,
          input.method, input.rationale, input.checkedAt, recordedAt],
      );
      return { ...structuredClone(input), recordedAt };
    } finally { await client.release(); }
  }

  async listArtifacts(runId: string, stepId?: string): Promise<EvidenceArtifact[]> {
    const client = await this.connect();
    try {
      const result = await client.query<ArtifactRow>(
        `SELECT evidence_id, tenant_id, run_id, step_id, attempt, source_type, source_identity, source_version,
          source_reference, claim, media_type, payload, observed_at, recorded_at, content_hash
         FROM ordinatio_evidence_artifacts WHERE run_id = $1 AND ($2::text IS NULL OR step_id = $2)
         ORDER BY recorded_at, evidence_id`, [runId, stepId ?? null],
      );
      return result.rows.map(mapArtifact);
    } finally { await client.release(); }
  }

  async listVerifications(runId: string, artifactId?: string): Promise<EvidenceVerification[]> {
    const client = await this.connect();
    try {
      const result = await client.query<VerificationRow>(
        `SELECT verification_id, tenant_id, run_id, evidence_id, artifact_hash, verdict, verifier_kind,
          verifier_identity, verifier_version, method, rationale, checked_at, recorded_at
         FROM ordinatio_evidence_verifications WHERE run_id = $1 AND ($2::text IS NULL OR evidence_id = $2)
         ORDER BY recorded_at, verification_id`, [runId, artifactId ?? null],
      );
      return result.rows.map(mapVerification);
    } finally { await client.release(); }
  }
}
