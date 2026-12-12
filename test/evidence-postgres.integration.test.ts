import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresEvidenceStore } from "../src/db/postgres-evidence-store.js";
import type { EvidenceArtifactInput } from "../src/core/evidence.js";

const connectionString = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connectionString);

integration("PostgresEvidenceStore integration", () => {
  const adminPool = new Pool({ connectionString });
  let appPool: Pool;
  let store: PostgresEvidenceStore;
  const tenantId = "evidence-integration-tenant";
  beforeAll(async () => {
    await adminPool.query(await readFile("src/db/migrations/010_evidence_verification.sql", "utf8"));
    const role = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname = 'ordinatio_app'");
    if (role.rows.length === 0) await adminPool.query("CREATE ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    else await adminPool.query("ALTER ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    await adminPool.query("GRANT USAGE ON SCHEMA public TO ordinatio_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ordinatio_evidence_artifacts, ordinatio_evidence_verifications TO ordinatio_app");
    const appUrl = new URL(connectionString!);
    appUrl.username = "ordinatio_app"; appUrl.password = "ordinatio_app";
    appPool = new Pool({ connectionString: appUrl.toString() });
    store = new PostgresEvidenceStore(appPool, tenantId);
  });
  afterAll(async () => { if (appPool) await appPool.end(); await adminPool.end(); });

  it("persists provenance and hash-bound verification under tenant RLS", async () => {
    const input: EvidenceArtifactInput = {
      id: crypto.randomUUID(), tenantId, runId: crypto.randomUUID(), stepId: "research", attempt: 1,
      source: { type: "external_observation", identity: "http-checker" },
      claim: "The referenced page is publicly reachable.", mediaType: "application/json",
      payload: { status: 200 }, observedAt: new Date().toISOString(),
    };
    const saved = await store.appendArtifact(input);
    const checked = await store.appendVerification({
      id: crypto.randomUUID(), tenantId, runId: input.runId, artifactId: input.id,
      artifactHash: saved.contentHash, verdict: "verified",
      verifier: { kind: "independent", identity: "http-checker-v2" },
      method: "http-get", rationale: "A fresh request returned the expected page.", checkedAt: new Date().toISOString(),
    });
    expect((await store.listArtifacts(input.runId))[0]).toEqual(saved);
    expect((await store.listVerifications(input.runId, input.id))[0]).toEqual(checked);
    const replay = await store.appendArtifact({ ...input, observedAt: new Date(Date.now() + 1000).toISOString() });
    expect(replay).toEqual(saved);
    await expect(store.appendArtifact({ ...input, payload: { status: 201 } })).rejects.toThrow(/different content/);
    await expect(adminPool.query(
      `INSERT INTO ordinatio_evidence_verifications
        (tenant_id, run_id, verification_id, evidence_id, artifact_hash, verdict, verifier_kind,
         verifier_identity, method, rationale, checked_at, recorded_at)
       VALUES ($1,$2,$3,$4,$5,'verified','independent','direct-sql','manual','bad hash',NOW(),NOW())`,
      [tenantId, input.runId, crypto.randomUUID(), input.id, "0".repeat(64)],
    )).rejects.toThrow(/foreign key/);
    const insertVerification = (verifierKind: string, verifierIdentity: string) => adminPool.query(
      `INSERT INTO ordinatio_evidence_verifications
        (tenant_id, run_id, verification_id, evidence_id, artifact_hash, verdict, verifier_kind,
         verifier_identity, method, rationale, checked_at, recorded_at)
       VALUES ($1,$2,$3,$4,$5,'verified',$6,$7,'manual','direct SQL test',NOW(),NOW())`,
      [tenantId, input.runId, crypto.randomUUID(), input.id, saved.contentHash, verifierKind, verifierIdentity],
    );
    await expect(insertVerification("provider", "provider-checker")).rejects.toThrow(/Only independent or human/);
    await expect(insertVerification("independent", "http-checker")).rejects.toThrow(/cannot verify its own/);
    const otherTenant = new PostgresEvidenceStore(appPool, "evidence-other-tenant");
    expect(await otherTenant.listArtifacts(input.runId)).toEqual([]);
    expect(await otherTenant.listVerifications(input.runId)).toEqual([]);
    const restartedStore = new PostgresEvidenceStore(appPool, tenantId);
    expect(await restartedStore.listVerifications(input.runId, input.id)).toEqual([checked]);
    await expect(otherTenant.appendVerification({
      ...checked, id: crypto.randomUUID(), tenantId: "evidence-other-tenant",
    })).rejects.toThrow(/requires an evidence artifact/);
  });


  it("persists verification decisions across a separate Node.js process restart", async () => {
    const input: EvidenceArtifactInput = {
      id: crypto.randomUUID(), tenantId, runId: crypto.randomUUID(), stepId: "restart-check", attempt: 1,
      source: { type: "external_observation", identity: "restart-fixture" },
      claim: "The external resource returned the expected response.", mediaType: "application/json",
      payload: { status: 200, body: { ready: true } }, observedAt: new Date().toISOString(),
    };
    const saved = await store.appendArtifact(input);
    const checked = await store.appendVerification({
      id: crypto.randomUUID(), tenantId, runId: input.runId, artifactId: input.id,
      artifactHash: saved.contentHash, verdict: "verified",
      verifier: { kind: "independent", identity: "separate-process-checker", version: "1" },
      method: "fresh-process-read", rationale: "Persisted decision must be visible after process restart.",
      checkedAt: new Date().toISOString(),
    });

    const script = [
      'import { Pool } from "pg";',
      'import { PostgresEvidenceStore } from "./src/db/postgres-evidence-store.ts";',
      'const url = new URL(process.env.TEST_DATABASE_URL); url.username = "ordinatio_app"; url.password = "ordinatio_app";',
      'const pool = new Pool({ connectionString: url.toString() });',
      'try {',
      '  const store = new PostgresEvidenceStore(pool, process.env.EVIDENCE_TENANT);',
      '  const rows = await store.listVerifications(process.env.EVIDENCE_RUN, process.env.EVIDENCE_ID);',
      '  if (rows.length !== 1 || rows[0].artifactHash !== process.env.EVIDENCE_HASH || rows[0].verdict !== "verified") throw new Error("Persisted verification decision was not recovered in the new process.");',
      '  process.stdout.write(JSON.stringify(rows[0]));',
      '} finally { await pool.end(); }',
    ].join("\\n");
    const child = spawnSync(process.execPath, ["--import", "tsx/esm", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        EVIDENCE_TENANT: tenantId,
        EVIDENCE_RUN: input.runId,
        EVIDENCE_ID: input.id,
        EVIDENCE_HASH: saved.contentHash,
      },
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(checked);
  });

  it("rejects direct mutation at the database boundary", async () => {
    const input: EvidenceArtifactInput = {
      id: crypto.randomUUID(), tenantId, runId: crypto.randomUUID(),
      source: { type: "provider_receipt", identity: "provider" }, claim: "Provider accepted request.",
      mediaType: "application/json", payload: { receipt: "r-1" }, observedAt: new Date().toISOString(),
    };
    const saved = await store.appendArtifact(input);
    await store.appendVerification({
      id: crypto.randomUUID(), tenantId, runId: input.runId, artifactId: input.id,
      artifactHash: saved.contentHash, verdict: "verified",
      verifier: { kind: "independent", identity: "independent-reviewer" },
      method: "fixture-check", rationale: "Persisted row for immutability test.", checkedAt: new Date().toISOString(),
    });
    await expect(adminPool.query(
      "UPDATE ordinatio_evidence_artifacts SET claim = 'rewritten' WHERE tenant_id = $1 AND run_id = $2 AND evidence_id = $3",
      [tenantId, input.runId, input.id],
    )).rejects.toThrow(/immutable/);
    await expect(adminPool.query(
      "UPDATE ordinatio_evidence_verifications SET rationale = 'rewritten' WHERE tenant_id = $1 AND run_id = $2",
      [tenantId, input.runId],
    )).rejects.toThrow(/immutable/);
  });
});
