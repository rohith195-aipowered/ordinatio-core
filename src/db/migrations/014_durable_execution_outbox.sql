-- GAP-011B: transactional publication records for the existing append-only execution journal.
-- Historical journal rows are intentionally not backfilled: only transitions committed after
-- this migration are eligible for outbox delivery.
CREATE UNIQUE INDEX IF NOT EXISTS ordinatio_execution_events_id_tenant_uidx
  ON ordinatio_execution_events (id, tenant_id);

CREATE TABLE IF NOT EXISTS ordinatio_execution_outbox (
  event_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  event_sequence BIGINT NOT NULL CHECK (event_sequence > 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  claim_generation BIGINT NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  published_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (event_id, tenant_id) REFERENCES ordinatio_execution_events(id, tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (run_id, tenant_id) REFERENCES ordinatio_runs(id, tenant_id) ON DELETE CASCADE,
  UNIQUE (tenant_id, run_id, event_sequence),
  CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  CHECK (published_at IS NULL OR (lease_owner IS NULL AND lease_expires_at IS NULL))
);

CREATE INDEX IF NOT EXISTS ordinatio_execution_outbox_pending_idx
  ON ordinatio_execution_outbox (tenant_id, available_at, created_at)
  WHERE published_at IS NULL;

CREATE INDEX IF NOT EXISTS ordinatio_execution_outbox_run_order_idx
  ON ordinatio_execution_outbox (tenant_id, run_id, event_sequence)
  WHERE published_at IS NULL;

ALTER TABLE ordinatio_execution_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_execution_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ordinatio_tenant_isolation ON ordinatio_execution_outbox;
CREATE POLICY ordinatio_tenant_isolation ON ordinatio_execution_outbox
  USING (tenant_id = current_setting('ordinatio.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('ordinatio.tenant_id', true));

-- Event identity and ordering columns are immutable to the runtime role. Delivery fields
-- remain mutable only through fenced store operations. The owner role retains maintenance access.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ordinatio_app') THEN
    GRANT SELECT, INSERT, UPDATE ON ordinatio_execution_outbox TO ordinatio_app;
    REVOKE DELETE ON ordinatio_execution_outbox FROM ordinatio_app;
    REVOKE UPDATE (event_id, tenant_id, run_id, event_sequence, created_at)
      ON ordinatio_execution_outbox FROM ordinatio_app;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ordinatio_execution_outbox_immutable_identity()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.event_sequence IS DISTINCT FROM OLD.event_sequence
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Execution outbox event identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ordinatio_execution_outbox_immutable_identity_trigger
  ON ordinatio_execution_outbox;
CREATE TRIGGER ordinatio_execution_outbox_immutable_identity_trigger
BEFORE UPDATE ON ordinatio_execution_outbox
FOR EACH ROW EXECUTE FUNCTION ordinatio_execution_outbox_immutable_identity();
