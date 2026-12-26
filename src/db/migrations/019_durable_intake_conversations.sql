-- GAP-014B: durable, tenant/principal-scoped founder intake sessions.
CREATE TABLE IF NOT EXISTS ordinatio_intake_conversations (
  tenant_id TEXT NOT NULL CHECK (length(btrim(tenant_id)) > 0),
  principal_id TEXT NOT NULL CHECK (length(btrim(principal_id)) > 0),
  conversation_id UUID NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  status TEXT NOT NULL CHECK (status IN ('collecting','awaiting_confirmation','submission_pending','submitted','blocked','abandoned')),
  revision BIGINT NOT NULL CHECK (revision >= 1),
  next_turn_sequence BIGINT NOT NULL DEFAULT 1 CHECK (next_turn_sequence >= 1),
  turn_count INTEGER NOT NULL DEFAULT 0 CHECK (turn_count BETWEEN 0 AND 500),
  content_bytes INTEGER NOT NULL DEFAULT 0 CHECK (content_bytes BETWEEN 0 AND 1048576),
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot)='object'),
  submitted_run_id TEXT,
  submitted_objective_id TEXT,
  blocked_code TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, conversation_id),
  UNIQUE (tenant_id, conversation_id),
  CHECK ((status <> 'submitted') OR (submitted_run_id IS NOT NULL AND length(btrim(submitted_run_id)) > 0)),
  CHECK ((status <> 'blocked') OR (blocked_code IS NOT NULL AND length(btrim(blocked_code)) > 0))
);

ALTER TABLE ordinatio_intake_conversations ADD COLUMN IF NOT EXISTS turn_count INTEGER NOT NULL DEFAULT 0 CHECK (turn_count BETWEEN 0 AND 500);
ALTER TABLE ordinatio_intake_conversations ADD COLUMN IF NOT EXISTS content_bytes INTEGER NOT NULL DEFAULT 0 CHECK (content_bytes BETWEEN 0 AND 1048576);

CREATE TABLE IF NOT EXISTS ordinatio_intake_turns (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  conversation_id UUID NOT NULL,
  turn_id UUID NOT NULL,
  sequence BIGINT NOT NULL CHECK (sequence >= 1),
  actor TEXT NOT NULL CHECK (actor IN ('founder','assistant','system')),
  kind TEXT NOT NULL CHECK (kind IN ('message','answer','correction','clarification','review','system')),
  content TEXT,
  question_id TEXT,
  answer JSONB,
  supersedes_turn_id UUID,
  idempotency_key TEXT NOT NULL CHECK (length(btrim(idempotency_key)) > 0),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, conversation_id, turn_id),
  UNIQUE (tenant_id, principal_id, conversation_id, sequence),
  FOREIGN KEY (tenant_id, principal_id, conversation_id)
    REFERENCES ordinatio_intake_conversations(tenant_id, principal_id, conversation_id) ON DELETE CASCADE,
  CHECK ((kind NOT IN ('answer','correction')) OR
    (actor='founder' AND question_id IS NOT NULL AND answer IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS ordinatio_intake_commands (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  conversation_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (length(btrim(idempotency_key)) > 0),
  payload_hash TEXT NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  result JSONB NOT NULL CHECK (jsonb_typeof(result)='object'),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, conversation_id, idempotency_key),
  FOREIGN KEY (tenant_id, principal_id, conversation_id)
    REFERENCES ordinatio_intake_conversations(tenant_id, principal_id, conversation_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ordinatio_intake_conversations_owner_updated_idx
  ON ordinatio_intake_conversations(tenant_id,principal_id,updated_at DESC);
CREATE INDEX IF NOT EXISTS ordinatio_intake_turns_history_idx
  ON ordinatio_intake_turns(tenant_id,principal_id,conversation_id,sequence);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['ordinatio_intake_conversations','ordinatio_intake_turns','ordinatio_intake_commands'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS ordinatio_intake_tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY ordinatio_intake_tenant_isolation ON %I USING (tenant_id=current_setting(''ordinatio.tenant_id'',true) AND principal_id=current_setting(''ordinatio.principal_id'',true)) WITH CHECK (tenant_id=current_setting(''ordinatio.tenant_id'',true) AND principal_id=current_setting(''ordinatio.principal_id'',true))',
      t
    );
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ordinatio_intake_turn_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN RAISE EXCEPTION 'Intake turns are append-only'; END IF;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_intake_turn_immutable_trigger ON ordinatio_intake_turns;
CREATE TRIGGER ordinatio_intake_turn_immutable_trigger
BEFORE UPDATE ON ordinatio_intake_turns FOR EACH ROW EXECUTE FUNCTION ordinatio_intake_turn_immutable();

CREATE OR REPLACE FUNCTION ordinatio_intake_command_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN RAISE EXCEPTION 'Intake command receipts are immutable'; END IF;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_intake_command_immutable_trigger ON ordinatio_intake_commands;
CREATE TRIGGER ordinatio_intake_command_immutable_trigger
BEFORE UPDATE ON ordinatio_intake_commands FOR EACH ROW EXECUTE FUNCTION ordinatio_intake_command_immutable();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ordinatio_app') THEN
    GRANT SELECT, INSERT, DELETE ON ordinatio_intake_conversations TO ordinatio_app;
    REVOKE UPDATE ON ordinatio_intake_conversations FROM ordinatio_app;
    GRANT UPDATE (status,revision,next_turn_sequence,turn_count,content_bytes,snapshot,submitted_run_id,submitted_objective_id,blocked_code,updated_at) ON ordinatio_intake_conversations TO ordinatio_app;
    REVOKE UPDATE, DELETE ON ordinatio_intake_turns FROM ordinatio_app;
    GRANT SELECT, INSERT ON ordinatio_intake_turns TO ordinatio_app;
    REVOKE UPDATE, DELETE ON ordinatio_intake_commands FROM ordinatio_app;
    GRANT SELECT, INSERT ON ordinatio_intake_commands TO ordinatio_app;
  END IF;
END $$;
