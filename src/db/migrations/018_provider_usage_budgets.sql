-- GAP-013D3: durable provider usage-unit ledgers and reservation details.
-- Currency remains in migration 009's monetary columns; provider units are independent.

-- A marker is required because an explicitly empty policy is still a pinned policy.
-- Existing monetary-only scopes start unpinned and are pinned transactionally on
-- their first D3 initializeRun call.
ALTER TABLE ordinatio_resource_budgets
  ADD COLUMN IF NOT EXISTS usage_policy_pinned BOOLEAN NOT NULL DEFAULT FALSE;

-- Once a scope's unit policy (including an empty policy) is pinned, application
-- credentials must never be able to reopen it for mutation.
CREATE OR REPLACE FUNCTION ordinatio_resource_budget_policy_pin_guard()
RETURNS trigger LANGUAGE plpgsql AS $guard$
BEGIN
  IF OLD.usage_policy_pinned AND NOT NEW.usage_policy_pinned THEN
    RAISE EXCEPTION 'Resource budget usage policy pin is permanent';
  END IF;
  RETURN NEW;
END;
$guard$;
DROP TRIGGER IF EXISTS ordinatio_resource_budget_policy_pin_guard_trigger
  ON ordinatio_resource_budgets;
CREATE TRIGGER ordinatio_resource_budget_policy_pin_guard_trigger
BEFORE UPDATE OF usage_policy_pinned ON ordinatio_resource_budgets
FOR EACH ROW EXECUTE FUNCTION ordinatio_resource_budget_policy_pin_guard();

CREATE TABLE IF NOT EXISTS ordinatio_resource_budget_usage_units (
  tenant_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('tenant', 'run')),
  scope_id TEXT NOT NULL,
  unit TEXT NOT NULL CHECK (unit ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  limit_quantity BIGINT NOT NULL CHECK (limit_quantity >= 0),
  reserved_quantity BIGINT NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0),
  spent_quantity BIGINT NOT NULL DEFAULT 0 CHECK (spent_quantity >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope_type, scope_id, unit),
  FOREIGN KEY (tenant_id, scope_type, scope_id)
    REFERENCES ordinatio_resource_budgets(tenant_id, scope_type, scope_id)
    ON DELETE RESTRICT,
  CHECK (reserved_quantity::NUMERIC + spent_quantity::NUMERIC <= 9223372036854775807::NUMERIC)
);

CREATE TABLE IF NOT EXISTS ordinatio_resource_budget_reservation_units (
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  unit TEXT NOT NULL CHECK (unit ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  reserved_quantity BIGINT NOT NULL CHECK (reserved_quantity >= 0),
  actual_quantity BIGINT CHECK (actual_quantity IS NULL OR actual_quantity >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id, step_id, attempt, unit),
  FOREIGN KEY (tenant_id, run_id, step_id, attempt)
    REFERENCES ordinatio_resource_budget_reservations(tenant_id, run_id, step_id, attempt)
    ON DELETE RESTRICT,
  CHECK (actual_quantity IS NULL OR actual_quantity <= reserved_quantity)
);

CREATE INDEX IF NOT EXISTS ordinatio_resource_budget_usage_scope_idx
  ON ordinatio_resource_budget_usage_units(tenant_id, scope_type, scope_id);
CREATE INDEX IF NOT EXISTS ordinatio_resource_budget_reservation_units_attempt_idx
  ON ordinatio_resource_budget_reservation_units(tenant_id, run_id, step_id, attempt);

CREATE OR REPLACE FUNCTION ordinatio_resource_budget_usage_unit_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.scope_type IS DISTINCT FROM OLD.scope_type
     OR NEW.scope_id IS DISTINCT FROM OLD.scope_id
     OR NEW.unit IS DISTINCT FROM OLD.unit
     OR NEW.limit_quantity IS DISTINCT FROM OLD.limit_quantity
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Resource budget usage-unit policy identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_resource_budget_usage_unit_guard_trigger
  ON ordinatio_resource_budget_usage_units;
CREATE TRIGGER ordinatio_resource_budget_usage_unit_guard_trigger
BEFORE UPDATE ON ordinatio_resource_budget_usage_units
FOR EACH ROW EXECUTE FUNCTION ordinatio_resource_budget_usage_unit_guard();

CREATE OR REPLACE FUNCTION ordinatio_resource_budget_reservation_unit_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Resource budget reservation usage units are immutable';
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.step_id IS DISTINCT FROM OLD.step_id
     OR NEW.attempt IS DISTINCT FROM OLD.attempt
     OR NEW.unit IS DISTINCT FROM OLD.unit
     OR NEW.reserved_quantity IS DISTINCT FROM OLD.reserved_quantity
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Resource budget reservation usage identity is immutable';
  END IF;
  IF OLD.actual_quantity IS NOT NULL AND NEW.actual_quantity IS DISTINCT FROM OLD.actual_quantity THEN
    RAISE EXCEPTION 'Resource budget usage settlement is immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS ordinatio_resource_budget_reservation_unit_guard_trigger
  ON ordinatio_resource_budget_reservation_units;
CREATE TRIGGER ordinatio_resource_budget_reservation_unit_guard_trigger
BEFORE UPDATE OR DELETE ON ordinatio_resource_budget_reservation_units
FOR EACH ROW EXECUTE FUNCTION ordinatio_resource_budget_reservation_unit_guard();

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'ordinatio_resource_budget_usage_units',
    'ordinatio_resource_budget_reservation_units'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS ordinatio_tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY ordinatio_tenant_isolation ON %I USING (tenant_id = current_setting(''ordinatio.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''ordinatio.tenant_id'', true))',
      t
    );
  END LOOP;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ordinatio_app') THEN
    GRANT SELECT, INSERT, UPDATE ON ordinatio_resource_budget_usage_units TO ordinatio_app;
    REVOKE DELETE ON ordinatio_resource_budget_usage_units FROM ordinatio_app;
    GRANT SELECT, INSERT, UPDATE ON ordinatio_resource_budget_reservation_units TO ordinatio_app;
    REVOKE DELETE ON ordinatio_resource_budget_reservation_units FROM ordinatio_app;
  END IF;
END $$;


-- A scope's policy is pinned after its complete unit set is inserted. Serialize
-- policy-row creation against pinning so a concurrent INSERT cannot race the pin.
CREATE OR REPLACE FUNCTION ordinatio_resource_budget_usage_unit_insert_guard()
RETURNS trigger LANGUAGE plpgsql AS $insert_guard$
DECLARE pinned BOOLEAN;
BEGIN
  SELECT usage_policy_pinned INTO pinned
  FROM ordinatio_resource_budgets
  WHERE tenant_id = NEW.tenant_id
    AND scope_type = NEW.scope_type
    AND scope_id = NEW.scope_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Resource budget scope does not exist for usage policy unit';
  END IF;
  IF pinned THEN
    RAISE EXCEPTION 'Resource budget usage policy is already pinned';
  END IF;
  RETURN NEW;
END;
$insert_guard$;
DROP TRIGGER IF EXISTS ordinatio_resource_budget_usage_unit_insert_guard_trigger
  ON ordinatio_resource_budget_usage_units;
CREATE TRIGGER ordinatio_resource_budget_usage_unit_insert_guard_trigger
BEFORE INSERT ON ordinatio_resource_budget_usage_units
FOR EACH ROW EXECUTE FUNCTION ordinatio_resource_budget_usage_unit_insert_guard();

CREATE OR REPLACE FUNCTION ordinatio_resource_budget_usage_unit_delete_guard()
RETURNS trigger LANGUAGE plpgsql AS $delete_guard$
BEGIN
  RAISE EXCEPTION 'Resource budget usage policy units are immutable';
END;
$delete_guard$;
DROP TRIGGER IF EXISTS ordinatio_resource_budget_usage_unit_delete_guard_trigger
  ON ordinatio_resource_budget_usage_units;
CREATE TRIGGER ordinatio_resource_budget_usage_unit_delete_guard_trigger
BEFORE DELETE ON ordinatio_resource_budget_usage_units
FOR EACH ROW EXECUTE FUNCTION ordinatio_resource_budget_usage_unit_delete_guard();

-- Counter columns are checked against the durable reservation journal at COMMIT.
-- This permits the adapter's multi-statement transaction while making arbitrary
-- direct SQL counter changes fail atomically, even if each individual value is
-- non-negative and within BIGINT range.
CREATE OR REPLACE FUNCTION ordinatio_assert_resource_usage_ledger_consistent(
  p_tenant_id TEXT, p_scope_type TEXT, p_scope_id TEXT, p_unit TEXT
) RETURNS VOID LANGUAGE plpgsql AS $consistency$
DECLARE
  expected_reserved NUMERIC;
  expected_spent NUMERIC;
  actual_reserved NUMERIC;
  actual_spent NUMERIC;
BEGIN
  SELECT COALESCE(SUM(CASE WHEN r.status = 'reserved' THEN ru.reserved_quantity ELSE 0 END), 0),
         COALESCE(SUM(CASE WHEN r.status = 'settled' THEN ru.actual_quantity ELSE 0 END), 0)
    INTO expected_reserved, expected_spent
  FROM ordinatio_resource_budget_reservation_units ru
  JOIN ordinatio_resource_budget_reservations r
    ON r.tenant_id=ru.tenant_id AND r.run_id=ru.run_id
   AND r.step_id=ru.step_id AND r.attempt=ru.attempt
  JOIN ordinatio_resource_budgets rb
    ON rb.tenant_id=r.tenant_id AND rb.scope_type='run' AND rb.scope_id=r.run_id
  WHERE ru.tenant_id=p_tenant_id AND ru.unit=p_unit
    AND (
      (p_scope_type='run' AND r.run_id=p_scope_id)
      OR (p_scope_type='tenant' AND rb.tenant_budget_id=p_scope_id)
    );

  SELECT reserved_quantity, spent_quantity
    INTO actual_reserved, actual_spent
  FROM ordinatio_resource_budget_usage_units
  WHERE tenant_id=p_tenant_id AND scope_type=p_scope_type
    AND scope_id=p_scope_id AND unit=p_unit;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Resource usage ledger row is missing for %/%/%', p_scope_type, p_scope_id, p_unit;
  END IF;
  IF actual_reserved IS DISTINCT FROM expected_reserved
     OR actual_spent IS DISTINCT FROM expected_spent THEN
    RAISE EXCEPTION 'Resource usage ledger counters do not match reservation journal for %/%/% (reserved %, expected %; spent %, expected %)',
      p_scope_type, p_scope_id, p_unit, actual_reserved, expected_reserved, actual_spent, expected_spent;
  END IF;
END;
$consistency$;

CREATE OR REPLACE FUNCTION ordinatio_check_resource_usage_ledger_row()
RETURNS trigger LANGUAGE plpgsql AS $check_ledger$
BEGIN
  PERFORM ordinatio_assert_resource_usage_ledger_consistent(
    NEW.tenant_id, NEW.scope_type, NEW.scope_id, NEW.unit
  );
  RETURN NULL;
END;
$check_ledger$;
DROP TRIGGER IF EXISTS ordinatio_resource_usage_ledger_consistency_trigger
  ON ordinatio_resource_budget_usage_units;
CREATE CONSTRAINT TRIGGER ordinatio_resource_usage_ledger_consistency_trigger
AFTER INSERT OR UPDATE ON ordinatio_resource_budget_usage_units
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION ordinatio_check_resource_usage_ledger_row();

CREATE OR REPLACE FUNCTION ordinatio_check_resource_usage_reservation_unit()
RETURNS trigger LANGUAGE plpgsql AS $check_reservation_unit$
DECLARE budget_id TEXT;
BEGIN
  SELECT tenant_budget_id INTO budget_id
  FROM ordinatio_resource_budgets
  WHERE tenant_id=NEW.tenant_id AND scope_type='run' AND scope_id=NEW.run_id;
  IF budget_id IS NULL THEN
    RAISE EXCEPTION 'Run budget binding missing for provider usage reservation';
  END IF;
  PERFORM ordinatio_assert_resource_usage_ledger_consistent(
    NEW.tenant_id, 'run', NEW.run_id, NEW.unit
  );
  PERFORM ordinatio_assert_resource_usage_ledger_consistent(
    NEW.tenant_id, 'tenant', budget_id, NEW.unit
  );
  RETURN NULL;
END;
$check_reservation_unit$;
DROP TRIGGER IF EXISTS ordinatio_resource_usage_reservation_unit_consistency_trigger
  ON ordinatio_resource_budget_reservation_units;
CREATE CONSTRAINT TRIGGER ordinatio_resource_usage_reservation_unit_consistency_trigger
AFTER INSERT OR UPDATE ON ordinatio_resource_budget_reservation_units
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION ordinatio_check_resource_usage_reservation_unit();

CREATE OR REPLACE FUNCTION ordinatio_check_resource_usage_reservation_status()
RETURNS trigger LANGUAGE plpgsql AS $check_reservation_status$
DECLARE
  budget_id TEXT;
  unit_row RECORD;
BEGIN
  SELECT tenant_budget_id INTO budget_id
  FROM ordinatio_resource_budgets
  WHERE tenant_id=NEW.tenant_id AND scope_type='run' AND scope_id=NEW.run_id;
  IF budget_id IS NULL THEN
    RAISE EXCEPTION 'Run budget binding missing for provider usage reservation';
  END IF;
  FOR unit_row IN
    SELECT unit FROM ordinatio_resource_budget_reservation_units
    WHERE tenant_id=NEW.tenant_id AND run_id=NEW.run_id
      AND step_id=NEW.step_id AND attempt=NEW.attempt
  LOOP
    PERFORM ordinatio_assert_resource_usage_ledger_consistent(
      NEW.tenant_id, 'run', NEW.run_id, unit_row.unit
    );
    PERFORM ordinatio_assert_resource_usage_ledger_consistent(
      NEW.tenant_id, 'tenant', budget_id, unit_row.unit
    );
  END LOOP;
  RETURN NULL;
END;
$check_reservation_status$;
DROP TRIGGER IF EXISTS ordinatio_resource_usage_reservation_status_consistency_trigger
  ON ordinatio_resource_budget_reservations;
CREATE CONSTRAINT TRIGGER ordinatio_resource_usage_reservation_status_consistency_trigger
AFTER INSERT OR UPDATE OF status ON ordinatio_resource_budget_reservations
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION ordinatio_check_resource_usage_reservation_status();
