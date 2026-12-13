-- Durable tenant/capability/version concurrency governance.
-- Reserved, active and quarantined slots all consume capacity; only released frees it.

CREATE TABLE IF NOT EXISTS ordinatio_capability_concurrency_policies (
  tenant_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  max_concurrent INTEGER NOT NULL CHECK (max_concurrent BETWEEN 1 AND 1000),
  lease_duration_ms INTEGER NOT NULL CHECK (lease_duration_ms BETWEEN 5000 AND 600000),
  recovery_grace_period_ms INTEGER NOT NULL CHECK (recovery_grace_period_ms BETWEEN 0 AND 86400000),
  next_fencing_token BIGINT NOT NULL DEFAULT 0 CHECK (next_fencing_token >= 0),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, capability_id, capability_version)
);

CREATE TABLE IF NOT EXISTS ordinatio_execution_slots (
  slot_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  invocation_kind TEXT NOT NULL CHECK (invocation_kind IN ('forward', 'compensation')),
  receipt_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  fencing_token BIGINT NOT NULL CHECK (fencing_token > 0),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'active', 'quarantined', 'released')),
  lease_expires_at TIMESTAMPTZ NOT NULL,
  recovery_grace_period_ms INTEGER NOT NULL CHECK (recovery_grace_period_ms BETWEEN 0 AND 86400000),
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ,
  quarantined_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  terminal_reason TEXT,
  reconciled_by TEXT,
  reconciled_at TIMESTAMPTZ,
  FOREIGN KEY (tenant_id, capability_id, capability_version)
    REFERENCES ordinatio_capability_concurrency_policies (tenant_id, capability_id, capability_version)
    ON DELETE RESTRICT,
  FOREIGN KEY (run_id, tenant_id)
    REFERENCES ordinatio_runs (id, tenant_id)
    ON DELETE CASCADE,
  UNIQUE (tenant_id, capability_id, capability_version, run_id, step_id, attempt, invocation_kind)
);

CREATE INDEX IF NOT EXISTS ordinatio_execution_slots_capacity_idx
  ON ordinatio_execution_slots (tenant_id, capability_id, capability_version, state)
  WHERE state IN ('reserved', 'active', 'quarantined');

CREATE INDEX IF NOT EXISTS ordinatio_execution_slots_recovery_idx
  ON ordinatio_execution_slots (state, lease_expires_at)
  WHERE state IN ('reserved', 'active');

ALTER TABLE ordinatio_capability_concurrency_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_capability_concurrency_policies FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ordinatio_tenant_isolation ON ordinatio_capability_concurrency_policies;
CREATE POLICY ordinatio_tenant_isolation ON ordinatio_capability_concurrency_policies
  USING (tenant_id = current_setting('ordinatio.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('ordinatio.tenant_id', true));

ALTER TABLE ordinatio_execution_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_execution_slots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ordinatio_tenant_isolation ON ordinatio_execution_slots;
CREATE POLICY ordinatio_tenant_isolation ON ordinatio_execution_slots
  USING (tenant_id = current_setting('ordinatio.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('ordinatio.tenant_id', true));

-- Deployment contract: provision ordinatio_app before applying this migration for automatic grants.
-- If the role is created later, an operator must apply these two GRANT statements manually.
-- The migration deliberately does not create database roles or credentials.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ordinatio_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ordinatio_capability_concurrency_policies TO ordinatio_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ordinatio_execution_slots TO ordinatio_app';
  END IF;
END
$$;
