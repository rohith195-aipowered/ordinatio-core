-- GAP-014C: encrypted, immutable provider-result checkpoints for crash recovery.
-- Raw model outputs are encrypted by the application before they reach PostgreSQL.
CREATE TABLE IF NOT EXISTS ordinatio_intelligence_result_checkpoints (
  tenant_id TEXT NOT NULL,
  request_id UUID NOT NULL,
  principal_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('interpret_intent','compose_objective','propose_plan')),
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  provider TEXT NOT NULL CHECK (length(btrim(provider)) > 0),
  model TEXT NOT NULL CHECK (length(btrim(model)) > 0),
  result_hash TEXT NOT NULL CHECK (result_hash ~ '^[0-9a-f]{64}$'),
  output_bytes BIGINT NOT NULL CHECK (output_bytes >= 0),
  actual_cost_micros BIGINT NOT NULL CHECK (actual_cost_micros >= 0),
  input_tokens BIGINT CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens BIGINT CHECK (output_tokens IS NULL OR output_tokens >= 0),
  completed_at TIMESTAMPTZ NOT NULL,
  nonce BYTEA NOT NULL CHECK (octet_length(nonce)=12),
  ciphertext BYTEA NOT NULL CHECK (octet_length(ciphertext)>0),
  auth_tag BYTEA NOT NULL CHECK (octet_length(auth_tag)=16),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,request_id),
  FOREIGN KEY (tenant_id,request_id)
    REFERENCES ordinatio_intelligence_requests(tenant_id,request_id) ON DELETE RESTRICT
);

ALTER TABLE ordinatio_intelligence_result_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE ordinatio_intelligence_result_checkpoints FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ordinatio_tenant_isolation ON ordinatio_intelligence_result_checkpoints;
CREATE POLICY ordinatio_tenant_isolation ON ordinatio_intelligence_result_checkpoints
  USING (tenant_id=current_setting('ordinatio.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('ordinatio.tenant_id',true));

CREATE OR REPLACE FUNCTION ordinatio_intelligence_checkpoint_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Intelligence result checkpoints are immutable';
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_intelligence_checkpoint_immutable_trigger
  ON ordinatio_intelligence_result_checkpoints;
CREATE TRIGGER ordinatio_intelligence_checkpoint_immutable_trigger
BEFORE UPDATE OR DELETE ON ordinatio_intelligence_result_checkpoints
FOR EACH ROW EXECUTE FUNCTION ordinatio_intelligence_checkpoint_immutable();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ordinatio_app') THEN
    GRANT SELECT, INSERT ON ordinatio_intelligence_result_checkpoints TO ordinatio_app;
    REVOKE UPDATE, DELETE ON ordinatio_intelligence_result_checkpoints FROM ordinatio_app;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ordinatio_intelligence_checkpoint_reservation_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  reservation RECORD;
BEGIN
  SELECT principal_id,operation,request_hash,provider,model
    INTO reservation
  FROM ordinatio_intelligence_requests
  WHERE tenant_id=NEW.tenant_id AND request_id=NEW.request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Intelligence checkpoint request reservation does not exist';
  END IF;
  IF reservation.principal_id IS DISTINCT FROM NEW.principal_id
     OR reservation.operation IS DISTINCT FROM NEW.operation
     OR reservation.request_hash IS DISTINCT FROM NEW.request_hash
     OR reservation.provider IS DISTINCT FROM NEW.provider
     OR reservation.model IS DISTINCT FROM NEW.model THEN
    RAISE EXCEPTION 'Intelligence checkpoint must match its durable request reservation';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_intelligence_checkpoint_reservation_guard_trigger
  ON ordinatio_intelligence_result_checkpoints;
CREATE TRIGGER ordinatio_intelligence_checkpoint_reservation_guard_trigger
BEFORE INSERT ON ordinatio_intelligence_result_checkpoints
FOR EACH ROW EXECUTE FUNCTION ordinatio_intelligence_checkpoint_reservation_guard();
