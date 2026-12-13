-- GAP-011A: extend the existing per-run event journal; do not create a second event log.
ALTER TABLE ordinatio_execution_events
  ADD COLUMN IF NOT EXISTS schema_version SMALLINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS correlation_id TEXT,
  ADD COLUMN IF NOT EXISTS causation_id TEXT,
  ADD COLUMN IF NOT EXISTS actor_type TEXT NOT NULL DEFAULT 'runtime',
  ADD COLUMN IF NOT EXISTS actor_id TEXT,
  ADD COLUMN IF NOT EXISTS subject_type TEXT NOT NULL DEFAULT 'run',
  ADD COLUMN IF NOT EXISTS subject_id TEXT,
  ADD COLUMN IF NOT EXISTS fencing_context JSONB;

UPDATE ordinatio_execution_events
SET recorded_at = occurred_at,
    subject_id = run_id
WHERE recorded_at IS NULL OR subject_id IS NULL;

ALTER TABLE ordinatio_execution_events
  ALTER COLUMN recorded_at SET DEFAULT clock_timestamp(),
  ALTER COLUMN recorded_at SET NOT NULL,
  ALTER COLUMN subject_id SET NOT NULL;

ALTER TABLE ordinatio_execution_events
  ADD CONSTRAINT ordinatio_events_schema_version_check CHECK (schema_version = 1),
  ADD CONSTRAINT ordinatio_events_actor_type_check
    CHECK (actor_type IN ('runtime', 'worker', 'provider_adapter', 'operator', 'application')),
  ADD CONSTRAINT ordinatio_events_subject_type_check
    CHECK (subject_type IN ('run', 'step', 'receipt', 'slot', 'saga'));

CREATE INDEX IF NOT EXISTS ordinatio_events_tenant_correlation_idx
  ON ordinatio_execution_events (tenant_id, correlation_id, sequence)
  WHERE correlation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ordinatio_events_tenant_type_time_idx
  ON ordinatio_execution_events (tenant_id, event_type, recorded_at DESC);

-- Runtime may append/read history but cannot rewrite it or delete a run and cascade-delete it.
-- The owning migration/admin role retains controlled maintenance and retention capability.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ordinatio_app') THEN
    REVOKE UPDATE, DELETE ON ordinatio_execution_events FROM ordinatio_app;
    GRANT SELECT, INSERT ON ordinatio_execution_events TO ordinatio_app;
    REVOKE DELETE ON ordinatio_runs FROM ordinatio_app;
  END IF;
END $$;
