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
