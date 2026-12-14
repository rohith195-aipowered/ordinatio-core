-- GAP-011D: durable, tenant-scoped idempotency for consequential operator actions.
-- Reconciliation claims and execution writes share one transaction. Saga resume commits
-- an accepted operation handle before any worker/provider execution begins.
CREATE TABLE IF NOT EXISTS ordinatio_operator_action_idempotency (
  tenant_id TEXT NOT NULL,
  idempotency_key UUID NOT NULL,
  action_type TEXT NOT NULL CHECK (action_type IN ('reconcile_forward_step','reconcile_compensation','resume_saga')),
  principal_id TEXT NOT NULL CHECK (length(btrim(principal_id)) > 0),
  target_run_id TEXT NOT NULL,
  target_subject_id TEXT,
  request_schema_version INTEGER NOT NULL CHECK (request_schema_version > 0),
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  state TEXT NOT NULL DEFAULT 'accepted'
    CHECK (state IN ('accepted','in_progress','completed','rejected','failed')),
  operation_id UUID,
  response_status INTEGER CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
  response_payload JSONB CHECK (response_payload IS NULL OR jsonb_typeof(response_payload)='object'),
  operation_result_status INTEGER CHECK (operation_result_status IS NULL OR operation_result_status BETWEEN 100 AND 599),
  operation_result_payload JSONB CHECK (operation_result_payload IS NULL OR jsonb_typeof(operation_result_payload)='object'),
  result_event_ids JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(result_event_ids)='array'),
  terminal_at TIMESTAMPTZ,
  response_redacted_at TIMESTAMPTZ,
  claim_generation BIGINT NOT NULL DEFAULT 0 CHECK (claim_generation >= 0),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  available_at TIMESTAMPTZ DEFAULT NOW(),
  blocked_after_event_sequence BIGINT CHECK (blocked_after_event_sequence IS NULL OR blocked_after_event_sequence >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id,idempotency_key),
  FOREIGN KEY (target_run_id,tenant_id)
    REFERENCES ordinatio_runs(id,tenant_id) ON DELETE RESTRICT,
  CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  CHECK (operation_id IS NULL OR action_type='resume_saga'),
  CHECK ((operation_result_status IS NULL) = (operation_result_payload IS NULL)),
  CHECK (action_type <> 'resume_saga' OR state NOT IN ('completed','failed') OR
    (operation_id IS NOT NULL AND operation_result_status IS NOT NULL
      AND operation_result_payload IS NOT NULL AND terminal_at IS NOT NULL)),
  CHECK (action_type <> 'resume_saga' OR state <> 'rejected' OR operation_id IS NULL OR
    (operation_result_status IS NOT NULL AND operation_result_payload IS NOT NULL AND terminal_at IS NOT NULL)),
  CHECK (state <> 'in_progress' OR
    (action_type='resume_saga' AND operation_id IS NOT NULL AND response_status IS NOT NULL AND response_payload IS NOT NULL)),
  CHECK (state NOT IN ('completed','rejected','failed') OR
    (completed_at IS NOT NULL AND response_status IS NOT NULL
      AND (response_payload IS NOT NULL OR response_redacted_at IS NOT NULL))),
  CHECK (terminal_at IS NULL OR state IN ('completed','rejected','failed')),
  CHECK (response_redacted_at IS NULL OR (response_payload IS NULL AND state IN ('completed','rejected','failed')))
);

CREATE UNIQUE INDEX IF NOT EXISTS ordinatio_operator_action_operation_uidx
  ON ordinatio_operator_action_idempotency(tenant_id,operation_id)
  WHERE operation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ordinatio_operator_action_runnable_idx
  ON ordinatio_operator_action_idempotency(tenant_id,available_at,updated_at,operation_id)
  WHERE action_type='resume_saga' AND state='in_progress' AND available_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS ordinatio_operator_action_parked_idx
  ON ordinatio_operator_action_idempotency(tenant_id,target_run_id,operation_id)
  WHERE action_type='resume_saga' AND state='in_progress' AND available_at IS NULL AND lease_owner IS NULL;

ALTER TABLE ordinatio_operator_action_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_operator_action_idempotency FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ordinatio_tenant_isolation ON ordinatio_operator_action_idempotency;
CREATE POLICY ordinatio_tenant_isolation ON ordinatio_operator_action_idempotency
  USING (tenant_id=current_setting('ordinatio.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('ordinatio.tenant_id',true));

-- A runtime insert can create only an empty claim; lifecycle state is assigned by
-- the transaction-aware ledger methods after the request has been claimed.
CREATE OR REPLACE FUNCTION ordinatio_operator_action_insert_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state <> 'accepted' OR NEW.operation_id IS NOT NULL
     OR NEW.response_status IS NOT NULL OR NEW.response_payload IS NOT NULL
     OR NEW.operation_result_status IS NOT NULL OR NEW.operation_result_payload IS NOT NULL
     OR NEW.result_event_ids <> '[]'::jsonb OR NEW.claim_generation <> 0
     OR NEW.terminal_at IS NOT NULL OR NEW.response_redacted_at IS NOT NULL
     OR NEW.lease_owner IS NOT NULL OR NEW.lease_expires_at IS NOT NULL
     OR NEW.blocked_after_event_sequence IS NOT NULL OR NEW.completed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Operator action idempotency rows must begin as empty accepted claims';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_operator_action_insert_guard_trigger
  ON ordinatio_operator_action_idempotency;
CREATE TRIGGER ordinatio_operator_action_insert_guard_trigger
BEFORE INSERT ON ordinatio_operator_action_idempotency
FOR EACH ROW EXECUTE FUNCTION ordinatio_operator_action_insert_guard();

-- Immutable request identity and one-way response/tombstone transitions.
CREATE OR REPLACE FUNCTION ordinatio_operator_action_identity_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state NOT IN ('completed','rejected','failed') AND NEW.state IN ('completed','rejected','failed') THEN
    NEW.completed_at := COALESCE(NEW.completed_at,NOW());
    IF NEW.action_type='resume_saga' AND NEW.operation_result_status IS NOT NULL
       AND NEW.operation_result_payload IS NOT NULL THEN
      NEW.terminal_at := COALESCE(NEW.terminal_at,NOW());
    END IF;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.action_type IS DISTINCT FROM OLD.action_type
     OR NEW.principal_id IS DISTINCT FROM OLD.principal_id
     OR NEW.target_run_id IS DISTINCT FROM OLD.target_run_id
     OR NEW.target_subject_id IS DISTINCT FROM OLD.target_subject_id
     OR NEW.request_schema_version IS DISTINCT FROM OLD.request_schema_version
     OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Operator action idempotency identity is immutable';
  END IF;
  IF OLD.operation_id IS NOT NULL AND NEW.operation_id IS DISTINCT FROM OLD.operation_id THEN
    RAISE EXCEPTION 'Operator saga operation identity is immutable';
  END IF;
  IF OLD.state IN ('completed','rejected','failed') AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'Terminal operator action state is immutable';
  END IF;
  IF OLD.response_status IS NOT NULL AND NEW.response_status IS DISTINCT FROM OLD.response_status THEN
    RAISE EXCEPTION 'Original operator response status is immutable';
  END IF;
  IF OLD.operation_result_status IS NOT NULL
     AND NEW.operation_result_status IS DISTINCT FROM OLD.operation_result_status THEN
    RAISE EXCEPTION 'Operator saga result status is immutable';
  END IF;
  IF OLD.completed_at IS NOT NULL AND NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
    RAISE EXCEPTION 'Operator action completion timestamp is immutable';
  END IF;
  IF OLD.terminal_at IS NOT NULL AND NEW.terminal_at IS DISTINCT FROM OLD.terminal_at THEN
    RAISE EXCEPTION 'Operator action terminal timestamp is immutable';
  END IF;
  IF OLD.response_redacted_at IS NOT NULL AND NEW.response_redacted_at IS DISTINCT FROM OLD.response_redacted_at THEN
    RAISE EXCEPTION 'Operator response tombstone is immutable';
  END IF;
  IF OLD.response_payload IS NOT NULL AND NEW.response_payload IS DISTINCT FROM OLD.response_payload
     AND NOT (NEW.response_payload IS NULL AND NEW.response_redacted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Operator action response is immutable except for explicit redaction';
  END IF;
  IF OLD.operation_result_payload IS NOT NULL
     AND NEW.operation_result_payload IS DISTINCT FROM OLD.operation_result_payload THEN
    RAISE EXCEPTION 'Operator saga result payload is immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ordinatio_operator_action_identity_trigger
  ON ordinatio_operator_action_idempotency;
CREATE TRIGGER ordinatio_operator_action_identity_trigger
BEFORE UPDATE ON ordinatio_operator_action_idempotency
FOR EACH ROW EXECUTE FUNCTION ordinatio_operator_action_identity_immutable();

-- Runtime may create claims and update only lifecycle/response fields. It cannot delete
-- rows, rewrite immutable request identity, or perform retention redaction.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ordinatio_app') THEN
    GRANT SELECT ON ordinatio_operator_action_idempotency TO ordinatio_app;
    REVOKE INSERT,UPDATE,DELETE ON ordinatio_operator_action_idempotency FROM ordinatio_app;
    GRANT INSERT (
      tenant_id,idempotency_key,action_type,principal_id,target_run_id,target_subject_id,
      request_schema_version,request_hash
    ) ON ordinatio_operator_action_idempotency TO ordinatio_app;
    GRANT UPDATE (
      state,operation_id,response_status,response_payload,operation_result_status,
      operation_result_payload,result_event_ids,claim_generation,
      lease_owner,lease_expires_at,available_at,blocked_after_event_sequence,updated_at
    ) ON ordinatio_operator_action_idempotency TO ordinatio_app;
  END IF;
END $$;
