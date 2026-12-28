-- GAP-014E-B: one durable Core run per tenant-scoped objective identity.
-- Fail closed if historical data already violates the identity boundary.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM ordinatio_runs
    GROUP BY tenant_id, objective_id HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Cannot enforce objective submission identity: duplicate tenant/objective runs exist';
  END IF;
  IF EXISTS (
    SELECT 1 FROM ordinatio_runs
    WHERE tenant_id IS NULL OR btrim(tenant_id) = ''
       OR objective_id IS NULL OR btrim(objective_id) = ''
       OR NULLIF(btrim(snapshot #>> '{objective,requestedBy}'), '') IS NULL
  ) THEN
    RAISE EXCEPTION 'Cannot enforce objective submission identity: run identity is incomplete';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ordinatio_runs_tenant_objective_uidx
  ON ordinatio_runs (tenant_id, objective_id);

CREATE INDEX IF NOT EXISTS ordinatio_runs_tenant_objective_lookup_idx
  ON ordinatio_runs (tenant_id, objective_id);
