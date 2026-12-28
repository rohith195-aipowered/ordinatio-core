-- GAP-014E-C: durable, lease-fenced intake submission reconciliation.
CREATE TABLE IF NOT EXISTS ordinatio_intake_submission_reconciliations (
  tenant_id TEXT NOT NULL CHECK (length(btrim(tenant_id)) > 0),
  principal_id TEXT NOT NULL CHECK (length(btrim(principal_id)) > 0),
  conversation_id UUID NOT NULL,
  objective_id TEXT NOT NULL CHECK (length(btrim(objective_id)) > 0),
  confirmation_idempotency_key TEXT NOT NULL CHECK (length(btrim(confirmation_idempotency_key)) > 0),
  confirmed_revision BIGINT NOT NULL CHECK (confirmed_revision >= 1),
  draft_hash TEXT NOT NULL CHECK (draft_hash ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL CHECK (status IN ('not_started','claimed','lookup_in_progress','confirmed_submitted','confirmed_absent','outcome_unknown','retry_scheduled','integrity_conflict')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  next_attempt_at TIMESTAMPTZ,
  lease_owner_id TEXT,
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ,
  core_run_id TEXT,
  reason_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id, conversation_id),
  FOREIGN KEY (tenant_id, principal_id, conversation_id)
    REFERENCES ordinatio_intake_conversations(tenant_id, principal_id, conversation_id) ON DELETE CASCADE,
  CHECK ((lease_owner_id IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL)
      OR (lease_owner_id IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (status <> 'confirmed_submitted' OR (core_run_id IS NOT NULL AND length(btrim(core_run_id)) > 0))
);

CREATE INDEX IF NOT EXISTS ordinatio_intake_reconciliation_due_idx
  ON ordinatio_intake_submission_reconciliations(next_attempt_at, lease_expires_at, updated_at)
  WHERE status IN ('not_started','claimed','lookup_in_progress','outcome_unknown','retry_scheduled');

DO $$
BEGIN
  ALTER TABLE ordinatio_intake_submission_reconciliations ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ordinatio_intake_submission_reconciliations FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS ordinatio_intake_reconciliation_owner_isolation ON ordinatio_intake_submission_reconciliations;
  CREATE POLICY ordinatio_intake_reconciliation_owner_isolation
    ON ordinatio_intake_submission_reconciliations
    USING (tenant_id=current_setting('ordinatio.tenant_id',true)
       AND principal_id=current_setting('ordinatio.principal_id',true))
    WITH CHECK (tenant_id=current_setting('ordinatio.tenant_id',true)
       AND principal_id=current_setting('ordinatio.principal_id',true));
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ordinatio_app') THEN
    GRANT SELECT, INSERT, UPDATE ON ordinatio_intake_submission_reconciliations TO ordinatio_app;
  END IF;
END $$;
