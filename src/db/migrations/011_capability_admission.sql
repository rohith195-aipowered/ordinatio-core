-- Atomic fixed-window capability admission counters shared by all workers.
CREATE TABLE IF NOT EXISTS ordinatio_capability_admission_buckets (
  tenant_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  window_start_ms BIGINT NOT NULL CHECK (window_start_ms >= 0),
  window_ms INTEGER NOT NULL CHECK (window_ms BETWEEN 1 AND 86400000),
  max_calls INTEGER NOT NULL CHECK (max_calls >= 1),
  admitted_calls INTEGER NOT NULL DEFAULT 0 CHECK (admitted_calls >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, capability_id, capability_version, window_start_ms),
  CHECK (admitted_calls <= max_calls)
);
ALTER TABLE ordinatio_capability_admission_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_capability_admission_buckets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ordinatio_tenant_isolation ON ordinatio_capability_admission_buckets;
CREATE POLICY ordinatio_tenant_isolation ON ordinatio_capability_admission_buckets
  USING (tenant_id = current_setting('ordinatio.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('ordinatio.tenant_id', true));
CREATE INDEX IF NOT EXISTS ordinatio_capability_admission_updated_idx
  ON ordinatio_capability_admission_buckets (updated_at);
