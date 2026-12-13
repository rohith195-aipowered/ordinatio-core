-- GAP-011C: rebuildable operational projections and durable escalation signals.
CREATE TABLE IF NOT EXISTS ordinatio_recovery_escalation_policies (
  tenant_id TEXT PRIMARY KEY,
  started_receipt_after_ms BIGINT CHECK (started_receipt_after_ms IS NULL OR started_receipt_after_ms BETWEEN 1000 AND 2592000000),
  uncertain_receipt_after_ms BIGINT CHECK (uncertain_receipt_after_ms IS NULL OR uncertain_receipt_after_ms BETWEEN 1000 AND 2592000000),
  quarantined_slot_after_ms BIGINT CHECK (quarantined_slot_after_ms IS NULL OR quarantined_slot_after_ms BETWEEN 1000 AND 2592000000),
  incomplete_saga_after_ms BIGINT CHECK (incomplete_saga_after_ms IS NULL OR incomplete_saga_after_ms BETWEEN 1000 AND 2592000000),
  recovery_blocked_after_ms BIGINT CHECK (recovery_blocked_after_ms IS NULL OR recovery_blocked_after_ms BETWEEN 1000 AND 2592000000),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ordinatio_recovery_run_projections (
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  last_event_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_event_sequence >= 0),
  last_event_id TEXT,
  last_event_recorded_at TIMESTAMPTZ,
  run_status TEXT,
  saga_status TEXT,
  saga_attempt INTEGER NOT NULL DEFAULT 0 CHECK (saga_attempt >= 0),
  unresolved_steps INTEGER NOT NULL DEFAULT 0 CHECK (unresolved_steps >= 0),
  started_receipts INTEGER NOT NULL DEFAULT 0 CHECK (started_receipts >= 0),
  uncertain_receipts INTEGER NOT NULL DEFAULT 0 CHECK (uncertain_receipts >= 0),
  quarantined_slots INTEGER NOT NULL DEFAULT 0 CHECK (quarantined_slots >= 0),
  incomplete_sagas INTEGER NOT NULL DEFAULT 0 CHECK (incomplete_sagas >= 0),
  blocked_recoveries INTEGER NOT NULL DEFAULT 0 CHECK (blocked_recoveries >= 0),
  earliest_started_receipt_at TIMESTAMPTZ,
  earliest_uncertain_receipt_at TIMESTAMPTZ,
  earliest_quarantined_slot_at TIMESTAMPTZ,
  earliest_incomplete_saga_at TIMESTAMPTZ,
  earliest_recovery_blocked_at TIMESTAMPTZ,
  projection_version SMALLINT NOT NULL DEFAULT 1 CHECK (projection_version = 1),
  rebuilt_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id,run_id),
  FOREIGN KEY (run_id,tenant_id) REFERENCES ordinatio_runs(id,tenant_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ordinatio_recovery_items (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('step','receipt','slot','saga','recovery')),
  item_key TEXT NOT NULL, state TEXT NOT NULL,
  attempt INTEGER CHECK (attempt IS NULL OR attempt > 0),
  first_unresolved_at TIMESTAMPTZ,
  condition_since_at TIMESTAMPTZ,
  last_transition_at TIMESTAMPTZ NOT NULL,
  last_event_sequence BIGINT NOT NULL CHECK (last_event_sequence > 0),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata)='object'),
  resolved_at TIMESTAMPTZ,
  last_escalation_evaluated_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id,run_id,item_kind,item_key),
  FOREIGN KEY (tenant_id,run_id) REFERENCES ordinatio_recovery_run_projections(tenant_id,run_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ordinatio_recovery_items_unresolved_idx
 ON ordinatio_recovery_items(tenant_id,first_unresolved_at) WHERE first_unresolved_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS ordinatio_recovery_escalations (
  tenant_id TEXT NOT NULL, escalation_key TEXT NOT NULL, run_id TEXT NOT NULL,
  item_kind TEXT NOT NULL, item_key TEXT NOT NULL, signal_kind TEXT NOT NULL
    CHECK (signal_kind IN ('started_receipt','uncertain_receipt','quarantined_slot','incomplete_saga','recovery_blocked')),
  opened_at TIMESTAMPTZ NOT NULL, threshold_at TIMESTAMPTZ NOT NULL,
  observed_age_ms BIGINT NOT NULL CHECK (observed_age_ms >= 0),
  state TEXT NOT NULL CHECK (state IN ('open','resolved')),
  resolved_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id,escalation_key),
  FOREIGN KEY (tenant_id,run_id) REFERENCES ordinatio_recovery_run_projections(tenant_id,run_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ordinatio_recovery_escalations_open_idx
 ON ordinatio_recovery_escalations(tenant_id,opened_at) WHERE state='open';

DO $$
DECLARE table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'ordinatio_recovery_escalation_policies','ordinatio_recovery_run_projections',
    'ordinatio_recovery_items','ordinatio_recovery_escalations'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('DROP POLICY IF EXISTS ordinatio_tenant_isolation ON %I',table_name);
    EXECUTE format(
      'CREATE POLICY ordinatio_tenant_isolation ON %I USING (tenant_id=current_setting(''ordinatio.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''ordinatio.tenant_id'',true))',
      table_name
    );
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ordinatio_app') THEN
      EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I TO ordinatio_app',table_name);
      EXECUTE format('REVOKE DELETE ON %I FROM ordinatio_app',table_name);
    END IF;
  END LOOP;
END $$;

-- Projection and escalation identity is immutable; only derived state and delivery metadata change.
CREATE OR REPLACE FUNCTION ordinatio_recovery_projection_identity_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='ordinatio_recovery_escalation_policies' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN RAISE EXCEPTION 'Recovery policy tenant identity is immutable'; END IF;
  ELSIF TG_TABLE_NAME='ordinatio_recovery_run_projections' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.run_id IS DISTINCT FROM OLD.run_id THEN
      RAISE EXCEPTION 'Recovery run projection identity is immutable';
    END IF;
  ELSIF TG_TABLE_NAME='ordinatio_recovery_items' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.run_id IS DISTINCT FROM OLD.run_id
       OR NEW.item_kind IS DISTINCT FROM OLD.item_kind OR NEW.item_key IS DISTINCT FROM OLD.item_key THEN
      RAISE EXCEPTION 'Recovery item identity is immutable';
    END IF;
  ELSIF TG_TABLE_NAME='ordinatio_recovery_escalations' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.escalation_key IS DISTINCT FROM OLD.escalation_key
       OR NEW.run_id IS DISTINCT FROM OLD.run_id OR NEW.item_kind IS DISTINCT FROM OLD.item_kind
       OR NEW.item_key IS DISTINCT FROM OLD.item_key OR NEW.signal_kind IS DISTINCT FROM OLD.signal_kind THEN
      RAISE EXCEPTION 'Recovery escalation identity is immutable';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ordinatio_recovery_policy_identity_trigger ON ordinatio_recovery_escalation_policies;
CREATE TRIGGER ordinatio_recovery_policy_identity_trigger BEFORE UPDATE ON ordinatio_recovery_escalation_policies
FOR EACH ROW EXECUTE FUNCTION ordinatio_recovery_projection_identity_immutable();
DROP TRIGGER IF EXISTS ordinatio_recovery_run_projection_identity_trigger ON ordinatio_recovery_run_projections;
CREATE TRIGGER ordinatio_recovery_run_projection_identity_trigger BEFORE UPDATE ON ordinatio_recovery_run_projections
FOR EACH ROW EXECUTE FUNCTION ordinatio_recovery_projection_identity_immutable();
DROP TRIGGER IF EXISTS ordinatio_recovery_item_identity_trigger ON ordinatio_recovery_items;
CREATE TRIGGER ordinatio_recovery_item_identity_trigger BEFORE UPDATE ON ordinatio_recovery_items
FOR EACH ROW EXECUTE FUNCTION ordinatio_recovery_projection_identity_immutable();
DROP TRIGGER IF EXISTS ordinatio_recovery_escalation_identity_trigger ON ordinatio_recovery_escalations;
CREATE TRIGGER ordinatio_recovery_escalation_identity_trigger BEFORE UPDATE ON ordinatio_recovery_escalations
FOR EACH ROW EXECUTE FUNCTION ordinatio_recovery_projection_identity_immutable();
