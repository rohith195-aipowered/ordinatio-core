-- Business context is separate from execution state. Fact versions and context snapshots are append-only.
CREATE TABLE IF NOT EXISTS ordinatio_business_facts (
  tenant_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  fact_key TEXT NOT NULL,
  current_version INTEGER NOT NULL CHECK (current_version > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, fact_id),
  UNIQUE (tenant_id, entity_type, entity_id, fact_key)
);

CREATE TABLE IF NOT EXISTS ordinatio_business_fact_versions (
  tenant_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  value JSONB NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('user', 'external', 'agent', 'system')),
  source_reference TEXT,
  status TEXT NOT NULL CHECK (status IN ('proposed', 'verified', 'rejected')),
  recorded_by TEXT NOT NULL,
  required_permissions TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, fact_id, version),
  FOREIGN KEY (tenant_id, fact_id) REFERENCES ordinatio_business_facts(tenant_id, fact_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ordinatio_business_fact_lookup_idx
  ON ordinatio_business_facts (tenant_id, entity_type, entity_id, fact_key);
CREATE INDEX IF NOT EXISTS ordinatio_business_fact_versions_status_idx
  ON ordinatio_business_fact_versions (tenant_id, status, fact_id, version DESC);

CREATE TABLE IF NOT EXISTS ordinatio_context_snapshots (
  tenant_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  snapshot JSONB NOT NULL,
  run_id TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, snapshot_id)
);
CREATE INDEX IF NOT EXISTS ordinatio_context_snapshots_run_idx
  ON ordinatio_context_snapshots (tenant_id, run_id) WHERE run_id IS NOT NULL;

-- Historical fact versions and snapshots are immutable at the database boundary.
CREATE OR REPLACE FUNCTION ordinatio_reject_immutable_context_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Business fact versions and context snapshots are immutable';
END;
$$;

DROP TRIGGER IF EXISTS ordinatio_fact_versions_immutable ON ordinatio_business_fact_versions;
CREATE TRIGGER ordinatio_fact_versions_immutable
  BEFORE UPDATE OR DELETE ON ordinatio_business_fact_versions
  FOR EACH ROW EXECUTE FUNCTION ordinatio_reject_immutable_context_mutation();

DROP TRIGGER IF EXISTS ordinatio_context_snapshots_immutable ON ordinatio_context_snapshots;
CREATE TRIGGER ordinatio_context_snapshots_immutable
  BEFORE UPDATE OR DELETE ON ordinatio_context_snapshots
  FOR EACH ROW EXECUTE FUNCTION ordinatio_reject_immutable_context_mutation();

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'ordinatio_business_facts',
    'ordinatio_business_fact_versions',
    'ordinatio_context_snapshots'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS ordinatio_tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY ordinatio_tenant_isolation ON %I USING (tenant_id = current_setting(''ordinatio.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''ordinatio.tenant_id'', true))',
      t
    );
  END LOOP;
END $$;
