-- Evidence artifacts and verification decisions are separate immutable records.
CREATE TABLE IF NOT EXISTS ordinatio_evidence_artifacts (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, evidence_id TEXT NOT NULL,
  step_id TEXT, attempt INTEGER CHECK (attempt IS NULL OR attempt > 0),
  source_type TEXT NOT NULL CHECK (source_type IN ('agent_assertion','capability_output','provider_receipt','external_observation','human_confirmation','runtime_event')),
  source_identity TEXT NOT NULL, source_version TEXT, source_reference TEXT,
  claim TEXT NOT NULL, media_type TEXT NOT NULL, payload JSONB NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL, recorded_at TIMESTAMPTZ NOT NULL,
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (tenant_id, run_id, evidence_id),
  UNIQUE (tenant_id, run_id, evidence_id, content_hash)
);
CREATE TABLE IF NOT EXISTS ordinatio_evidence_verifications (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, verification_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL, artifact_hash TEXT NOT NULL CHECK (artifact_hash ~ '^[a-f0-9]{64}$'),
  verdict TEXT NOT NULL CHECK (verdict IN ('verified','rejected','inconclusive')),
  verifier_kind TEXT NOT NULL CHECK (verifier_kind IN ('independent','human','provider','runtime','agent')),
  verifier_identity TEXT NOT NULL, verifier_version TEXT, method TEXT NOT NULL, rationale TEXT NOT NULL,
  checked_at TIMESTAMPTZ NOT NULL, recorded_at TIMESTAMPTZ NOT NULL,
  CHECK (verdict <> 'verified' OR verifier_kind IN ('independent','human')),
  PRIMARY KEY (tenant_id, run_id, verification_id),
  FOREIGN KEY (tenant_id, run_id, evidence_id, artifact_hash)
    REFERENCES ordinatio_evidence_artifacts(tenant_id, run_id, evidence_id, content_hash) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS ordinatio_evidence_run_idx
  ON ordinatio_evidence_artifacts (tenant_id, run_id, step_id, recorded_at);
CREATE INDEX IF NOT EXISTS ordinatio_evidence_verification_idx
  ON ordinatio_evidence_verifications (tenant_id, run_id, evidence_id, recorded_at);
CREATE OR REPLACE FUNCTION ordinatio_reject_evidence_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Evidence artifacts and verification decisions are immutable'; END;
$$;
DROP TRIGGER IF EXISTS ordinatio_evidence_artifacts_immutable ON ordinatio_evidence_artifacts;
CREATE TRIGGER ordinatio_evidence_artifacts_immutable BEFORE UPDATE OR DELETE ON ordinatio_evidence_artifacts
FOR EACH ROW EXECUTE FUNCTION ordinatio_reject_evidence_mutation();
DROP TRIGGER IF EXISTS ordinatio_evidence_verifications_immutable ON ordinatio_evidence_verifications;
CREATE TRIGGER ordinatio_evidence_verifications_immutable BEFORE UPDATE OR DELETE ON ordinatio_evidence_verifications
FOR EACH ROW EXECUTE FUNCTION ordinatio_reject_evidence_mutation();
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['ordinatio_evidence_artifacts','ordinatio_evidence_verifications'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS ordinatio_tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY ordinatio_tenant_isolation ON %I USING (tenant_id = current_setting(''ordinatio.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''ordinatio.tenant_id'', true))', t);
  END LOOP;
END $$;

-- Enforce trusted verifier class and source/verifier separation even for direct SQL writes.
CREATE OR REPLACE FUNCTION ordinatio_validate_evidence_verification()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE artifact_source_identity TEXT;
BEGIN
  IF NEW.verdict = 'verified' AND NEW.verifier_kind NOT IN ('independent','human') THEN
    RAISE EXCEPTION 'Only independent or human verifiers may mark evidence verified';
  END IF;
  SELECT source_identity INTO artifact_source_identity
    FROM ordinatio_evidence_artifacts
    WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id AND evidence_id = NEW.evidence_id;
  IF artifact_source_identity IS NULL THEN
    RAISE EXCEPTION 'Evidence artifact does not exist for verification';
  END IF;
  IF NEW.verdict = 'verified' AND NEW.verifier_identity = artifact_source_identity THEN
    RAISE EXCEPTION 'An evidence source cannot verify its own artifact';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_evidence_verification_trusted_verifier ON ordinatio_evidence_verifications;
CREATE TRIGGER ordinatio_evidence_verification_trusted_verifier
  BEFORE INSERT ON ordinatio_evidence_verifications
  FOR EACH ROW EXECUTE FUNCTION ordinatio_validate_evidence_verification();
