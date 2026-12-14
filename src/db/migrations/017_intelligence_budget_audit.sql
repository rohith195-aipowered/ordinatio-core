-- GAP-012D: tenant/principal-scoped model inference budgets and append-only audit events.
CREATE TABLE IF NOT EXISTS ordinatio_intelligence_budget_windows (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL CHECK (length(btrim(principal_id)) > 0),
  window_id TEXT NOT NULL CHECK (length(btrim(window_id)) > 0),
  policy_id TEXT NOT NULL CHECK (length(btrim(policy_id)) > 0),
  policy_version TEXT NOT NULL CHECK (length(btrim(policy_version)) > 0),
  max_requests BIGINT NOT NULL CHECK (max_requests > 0),
  max_cost_micros BIGINT NOT NULL CHECK (max_cost_micros > 0),
  request_count BIGINT NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  reserved_cost_micros BIGINT NOT NULL DEFAULT 0 CHECK (reserved_cost_micros >= 0),
  settled_cost_micros BIGINT NOT NULL DEFAULT 0 CHECK (settled_cost_micros >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id,principal_id,window_id)
);

CREATE TABLE IF NOT EXISTS ordinatio_intelligence_tenant_budget_windows (
  tenant_id TEXT NOT NULL,
  window_id TEXT NOT NULL CHECK (length(btrim(window_id)) > 0),
  policy_id TEXT NOT NULL CHECK (length(btrim(policy_id)) > 0),
  policy_version TEXT NOT NULL CHECK (length(btrim(policy_version)) > 0),
  max_requests BIGINT NOT NULL CHECK (max_requests > 0),
  max_cost_micros BIGINT NOT NULL CHECK (max_cost_micros > 0),
  request_count BIGINT NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  reserved_cost_micros BIGINT NOT NULL DEFAULT 0 CHECK (reserved_cost_micros >= 0),
  settled_cost_micros BIGINT NOT NULL DEFAULT 0 CHECK (settled_cost_micros >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id,window_id)
);

CREATE TABLE IF NOT EXISTS ordinatio_intelligence_requests (
  tenant_id TEXT NOT NULL,
  request_id UUID NOT NULL,
  principal_id TEXT NOT NULL CHECK (length(btrim(principal_id)) > 0),
  correlation_id TEXT NOT NULL CHECK (length(btrim(correlation_id)) > 0),
  window_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('interpret_intent','compose_objective','propose_plan')),
  provider TEXT NOT NULL CHECK (length(btrim(provider)) > 0),
  model TEXT NOT NULL CHECK (length(btrim(model)) > 0),
  prompt_version TEXT NOT NULL CHECK (length(btrim(prompt_version)) > 0),
  policy_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  input_bytes INTEGER NOT NULL CHECK (input_bytes >= 0),
  reserved_cost_micros BIGINT NOT NULL CHECK (reserved_cost_micros > 0),
  state TEXT NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','settled')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('succeeded','provider_error','timed_out','invalid_output','budget_overrun')),
  actual_cost_micros BIGINT CHECK (actual_cost_micros IS NULL OR actual_cost_micros >= 0),
  output_hash TEXT CHECK (output_hash IS NULL OR output_hash ~ '^[0-9a-f]{64}$'),
  output_bytes INTEGER CHECK (output_bytes IS NULL OR output_bytes >= 0),
  input_tokens BIGINT CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens BIGINT CHECK (output_tokens IS NULL OR output_tokens >= 0),
  created_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id,request_id),
  FOREIGN KEY (tenant_id,principal_id,window_id)
    REFERENCES ordinatio_intelligence_budget_windows(tenant_id,principal_id,window_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,window_id)
    REFERENCES ordinatio_intelligence_tenant_budget_windows(tenant_id,window_id) ON DELETE RESTRICT,
  CHECK ((state='reserved' AND outcome IS NULL AND actual_cost_micros IS NULL AND completed_at IS NULL)
      OR (state='settled' AND outcome IS NOT NULL AND actual_cost_micros IS NOT NULL AND completed_at IS NOT NULL))
);

CREATE OR REPLACE FUNCTION ordinatio_intelligence_budget_window_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  expected_requests BIGINT;
  expected_reserved BIGINT;
  expected_settled BIGINT;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.principal_id IS DISTINCT FROM OLD.principal_id
     OR NEW.window_id IS DISTINCT FROM OLD.window_id
     OR NEW.policy_id IS DISTINCT FROM OLD.policy_id
     OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
     OR NEW.max_requests IS DISTINCT FROM OLD.max_requests
     OR NEW.max_cost_micros IS DISTINCT FROM OLD.max_cost_micros
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Intelligence budget window policy identity is immutable';
  END IF;
  SELECT COUNT(*),
         COALESCE(SUM(CASE WHEN state='reserved' THEN reserved_cost_micros ELSE 0 END),0),
         COALESCE(SUM(CASE WHEN state='settled' THEN actual_cost_micros ELSE 0 END),0)
    INTO expected_requests,expected_reserved,expected_settled
    FROM ordinatio_intelligence_requests
   WHERE tenant_id=NEW.tenant_id AND principal_id=NEW.principal_id AND window_id=NEW.window_id;
  IF NEW.request_count <> expected_requests
     OR NEW.reserved_cost_micros <> expected_reserved
     OR NEW.settled_cost_micros <> expected_settled THEN
    RAISE EXCEPTION 'Intelligence budget counters must equal the durable request ledger';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_intelligence_budget_window_guard_trigger
  ON ordinatio_intelligence_budget_windows;
CREATE TRIGGER ordinatio_intelligence_budget_window_guard_trigger
BEFORE UPDATE ON ordinatio_intelligence_budget_windows
FOR EACH ROW EXECUTE FUNCTION ordinatio_intelligence_budget_window_guard();


CREATE INDEX IF NOT EXISTS ordinatio_intelligence_requests_window_idx
  ON ordinatio_intelligence_requests(tenant_id,principal_id,window_id,created_at);
CREATE INDEX IF NOT EXISTS ordinatio_intelligence_requests_tenant_window_idx
  ON ordinatio_intelligence_requests(tenant_id,window_id,created_at);

CREATE OR REPLACE FUNCTION ordinatio_intelligence_tenant_budget_window_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  expected_requests BIGINT;
  expected_reserved BIGINT;
  expected_settled BIGINT;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.window_id IS DISTINCT FROM OLD.window_id
     OR NEW.policy_id IS DISTINCT FROM OLD.policy_id
     OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
     OR NEW.max_requests IS DISTINCT FROM OLD.max_requests
     OR NEW.max_cost_micros IS DISTINCT FROM OLD.max_cost_micros
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Tenant intelligence budget window policy identity is immutable';
  END IF;
  SELECT COUNT(*),
         COALESCE(SUM(CASE WHEN state='reserved' THEN reserved_cost_micros ELSE 0 END),0),
         COALESCE(SUM(CASE WHEN state='settled' THEN actual_cost_micros ELSE 0 END),0)
    INTO expected_requests,expected_reserved,expected_settled
    FROM ordinatio_intelligence_requests
   WHERE tenant_id=NEW.tenant_id AND window_id=NEW.window_id;
  IF NEW.request_count > NEW.max_requests THEN
    RAISE EXCEPTION 'Tenant intelligence request quota cannot be exceeded';
  END IF;
  IF NEW.reserved_cost_micros > OLD.reserved_cost_micros
     AND NEW.reserved_cost_micros + NEW.settled_cost_micros > NEW.max_cost_micros THEN
    RAISE EXCEPTION 'Tenant intelligence spend ceiling cannot be exceeded by a new reservation';
  END IF;
  IF NEW.request_count <> expected_requests
     OR NEW.reserved_cost_micros <> expected_reserved
     OR NEW.settled_cost_micros <> expected_settled THEN
    RAISE EXCEPTION 'Tenant intelligence budget counters must equal the durable request ledger';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_intelligence_tenant_budget_window_guard_trigger
  ON ordinatio_intelligence_tenant_budget_windows;
CREATE TRIGGER ordinatio_intelligence_tenant_budget_window_guard_trigger
BEFORE UPDATE ON ordinatio_intelligence_tenant_budget_windows
FOR EACH ROW EXECUTE FUNCTION ordinatio_intelligence_tenant_budget_window_guard();

CREATE TABLE IF NOT EXISTS ordinatio_intelligence_audit_events (
  tenant_id TEXT NOT NULL,
  request_id UUID NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence IN (1,2)),
  event_type TEXT NOT NULL CHECK (event_type IN ('request_reserved','request_settled')),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload)='object'),
  recorded_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id,request_id,sequence),
  FOREIGN KEY (tenant_id,request_id)
    REFERENCES ordinatio_intelligence_requests(tenant_id,request_id) ON DELETE RESTRICT,
  CHECK ((sequence=1 AND event_type='request_reserved') OR (sequence=2 AND event_type='request_settled'))
);

ALTER TABLE ordinatio_intelligence_tenant_budget_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_intelligence_tenant_budget_windows FORCE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_intelligence_budget_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_intelligence_budget_windows FORCE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_intelligence_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_intelligence_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_intelligence_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_intelligence_audit_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ordinatio_tenant_isolation ON ordinatio_intelligence_tenant_budget_windows;
CREATE POLICY ordinatio_tenant_isolation ON ordinatio_intelligence_tenant_budget_windows
  USING (tenant_id=current_setting('ordinatio.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('ordinatio.tenant_id',true));
DROP POLICY IF EXISTS ordinatio_tenant_isolation ON ordinatio_intelligence_budget_windows;
CREATE POLICY ordinatio_tenant_isolation ON ordinatio_intelligence_budget_windows
  USING (tenant_id=current_setting('ordinatio.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('ordinatio.tenant_id',true));
DROP POLICY IF EXISTS ordinatio_tenant_isolation ON ordinatio_intelligence_requests;
CREATE POLICY ordinatio_tenant_isolation ON ordinatio_intelligence_requests
  USING (tenant_id=current_setting('ordinatio.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('ordinatio.tenant_id',true));
DROP POLICY IF EXISTS ordinatio_tenant_isolation ON ordinatio_intelligence_audit_events;
CREATE POLICY ordinatio_tenant_isolation ON ordinatio_intelligence_audit_events
  USING (tenant_id=current_setting('ordinatio.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('ordinatio.tenant_id',true));

CREATE OR REPLACE FUNCTION ordinatio_intelligence_budget_window_insert_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.request_count <> 0 OR NEW.reserved_cost_micros <> 0 OR NEW.settled_cost_micros <> 0 THEN
    RAISE EXCEPTION 'Intelligence budget windows must begin with empty counters';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_intelligence_principal_budget_insert_guard
  ON ordinatio_intelligence_budget_windows;
CREATE TRIGGER ordinatio_intelligence_principal_budget_insert_guard
BEFORE INSERT ON ordinatio_intelligence_budget_windows
FOR EACH ROW EXECUTE FUNCTION ordinatio_intelligence_budget_window_insert_guard();
DROP TRIGGER IF EXISTS ordinatio_intelligence_tenant_budget_insert_guard
  ON ordinatio_intelligence_tenant_budget_windows;
CREATE TRIGGER ordinatio_intelligence_tenant_budget_insert_guard
BEFORE INSERT ON ordinatio_intelligence_tenant_budget_windows
FOR EACH ROW EXECUTE FUNCTION ordinatio_intelligence_budget_window_insert_guard();

CREATE OR REPLACE FUNCTION ordinatio_intelligence_request_insert_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state <> 'reserved' OR NEW.outcome IS NOT NULL
     OR NEW.actual_cost_micros IS NOT NULL OR NEW.output_hash IS NOT NULL
     OR NEW.output_bytes IS NOT NULL OR NEW.input_tokens IS NOT NULL
     OR NEW.output_tokens IS NOT NULL OR NEW.completed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Intelligence request must begin as an empty reservation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ordinatio_intelligence_budget_windows
     WHERE tenant_id=NEW.tenant_id AND principal_id=NEW.principal_id AND window_id=NEW.window_id
       AND policy_id=NEW.policy_id AND policy_version=NEW.policy_version
       AND NEW.reserved_cost_micros <= max_cost_micros
  ) THEN
    RAISE EXCEPTION 'Intelligence request does not match its pinned budget policy';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ordinatio_intelligence_tenant_budget_windows
     WHERE tenant_id=NEW.tenant_id AND window_id=NEW.window_id
       AND policy_id=NEW.policy_id AND policy_version=NEW.policy_version
       AND NEW.reserved_cost_micros <= max_cost_micros
  ) THEN
    RAISE EXCEPTION 'Intelligence request does not match its tenant budget policy';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_intelligence_request_insert_guard_trigger
  ON ordinatio_intelligence_requests;
CREATE TRIGGER ordinatio_intelligence_request_insert_guard_trigger
BEFORE INSERT ON ordinatio_intelligence_requests
FOR EACH ROW EXECUTE FUNCTION ordinatio_intelligence_request_insert_guard();

CREATE OR REPLACE FUNCTION ordinatio_intelligence_request_identity_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.request_id IS DISTINCT FROM OLD.request_id
     OR NEW.principal_id IS DISTINCT FROM OLD.principal_id
     OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id
     OR NEW.window_id IS DISTINCT FROM OLD.window_id
     OR NEW.operation IS DISTINCT FROM OLD.operation
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.model IS DISTINCT FROM OLD.model
     OR NEW.prompt_version IS DISTINCT FROM OLD.prompt_version
     OR NEW.policy_id IS DISTINCT FROM OLD.policy_id
     OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
     OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
     OR NEW.input_bytes IS DISTINCT FROM OLD.input_bytes
     OR NEW.reserved_cost_micros IS DISTINCT FROM OLD.reserved_cost_micros
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Intelligence request identity is immutable';
  END IF;
  IF OLD.state='settled' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'Settled intelligence request is immutable';
  END IF;
  IF OLD.state='reserved' AND NEW.state <> 'settled' THEN
    RAISE EXCEPTION 'Intelligence request may transition only from reserved to settled';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_intelligence_request_identity_trigger
  ON ordinatio_intelligence_requests;
CREATE TRIGGER ordinatio_intelligence_request_identity_trigger
BEFORE UPDATE ON ordinatio_intelligence_requests
FOR EACH ROW EXECUTE FUNCTION ordinatio_intelligence_request_identity_guard();

CREATE OR REPLACE FUNCTION ordinatio_intelligence_audit_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Intelligence audit events are append-only';
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_intelligence_audit_immutable_trigger
  ON ordinatio_intelligence_audit_events;
CREATE TRIGGER ordinatio_intelligence_audit_immutable_trigger
BEFORE UPDATE OR DELETE ON ordinatio_intelligence_audit_events
FOR EACH ROW EXECUTE FUNCTION ordinatio_intelligence_audit_immutable();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ordinatio_app') THEN
    GRANT SELECT, INSERT ON ordinatio_intelligence_tenant_budget_windows TO ordinatio_app;
    REVOKE DELETE ON ordinatio_intelligence_tenant_budget_windows FROM ordinatio_app;
    REVOKE UPDATE ON ordinatio_intelligence_tenant_budget_windows FROM ordinatio_app;
    GRANT UPDATE (request_count,reserved_cost_micros,settled_cost_micros,updated_at)
      ON ordinatio_intelligence_tenant_budget_windows TO ordinatio_app;
    GRANT SELECT, INSERT ON ordinatio_intelligence_budget_windows TO ordinatio_app;
    REVOKE DELETE ON ordinatio_intelligence_budget_windows FROM ordinatio_app;
    REVOKE UPDATE ON ordinatio_intelligence_budget_windows FROM ordinatio_app;
    GRANT UPDATE (request_count,reserved_cost_micros,settled_cost_micros,updated_at)
      ON ordinatio_intelligence_budget_windows TO ordinatio_app;
    GRANT SELECT ON ordinatio_intelligence_requests TO ordinatio_app;
    REVOKE INSERT, UPDATE, DELETE ON ordinatio_intelligence_requests FROM ordinatio_app;
    GRANT INSERT (
      tenant_id,request_id,principal_id,correlation_id,window_id,operation,provider,model,
      prompt_version,policy_id,policy_version,request_hash,input_bytes,reserved_cost_micros,created_at
    ) ON ordinatio_intelligence_requests TO ordinatio_app;
    GRANT UPDATE (
      state,outcome,actual_cost_micros,output_hash,output_bytes,input_tokens,output_tokens,completed_at
    ) ON ordinatio_intelligence_requests TO ordinatio_app;
    GRANT SELECT, INSERT ON ordinatio_intelligence_audit_events TO ordinatio_app;
    REVOKE UPDATE, DELETE ON ordinatio_intelligence_audit_events FROM ordinatio_app;
  END IF;
END $$;
