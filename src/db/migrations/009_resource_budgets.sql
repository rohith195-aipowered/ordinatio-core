-- Durable tenant-window and per-run resource budgets with atomic capability reservations.
CREATE TABLE IF NOT EXISTS ordinatio_resource_budgets (
  tenant_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('tenant', 'run')),
  scope_id TEXT NOT NULL,
  run_id TEXT,
  tenant_budget_id TEXT,
  approval_threshold_micros BIGINT CHECK (approval_threshold_micros IS NULL OR approval_threshold_micros >= 0),
  cost_limit_micros BIGINT NOT NULL CHECK (cost_limit_micros >= 0),
  reserved_cost_micros BIGINT NOT NULL DEFAULT 0 CHECK (reserved_cost_micros >= 0),
  spent_cost_micros BIGINT NOT NULL DEFAULT 0 CHECK (spent_cost_micros >= 0),
  max_capability_calls INTEGER NOT NULL CHECK (max_capability_calls > 0),
  capability_calls INTEGER NOT NULL DEFAULT 0 CHECK (capability_calls >= 0),
  max_steps INTEGER NOT NULL CHECK (max_steps > 0),
  planned_steps INTEGER NOT NULL DEFAULT 0 CHECK (planned_steps >= 0),
  max_run_duration_ms BIGINT NOT NULL CHECK (max_run_duration_ms > 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, scope_type, scope_id),
  CHECK ((scope_type = 'tenant' AND run_id IS NULL AND tenant_budget_id IS NULL) OR (scope_type = 'run' AND run_id IS NOT NULL AND tenant_budget_id IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS ordinatio_resource_budget_reservations (
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  scope_type TEXT NOT NULL DEFAULT 'run' CHECK (scope_type = 'run'),
  step_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  reserved_cost_micros BIGINT NOT NULL CHECK (reserved_cost_micros >= 0),
  actual_cost_micros BIGINT CHECK (actual_cost_micros >= 0),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'settled')),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, run_id, step_id, attempt),
  FOREIGN KEY (tenant_id, scope_type, run_id)
    REFERENCES ordinatio_resource_budgets(tenant_id, scope_type, scope_id)
);

CREATE INDEX IF NOT EXISTS ordinatio_resource_budget_run_idx
  ON ordinatio_resource_budgets (tenant_id, run_id) WHERE run_id IS NOT NULL;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['ordinatio_resource_budgets', 'ordinatio_resource_budget_reservations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS ordinatio_tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY ordinatio_tenant_isolation ON %I USING (tenant_id = current_setting(''ordinatio.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''ordinatio.tenant_id'', true))',
      t
    );
  END LOOP;
END $$;
