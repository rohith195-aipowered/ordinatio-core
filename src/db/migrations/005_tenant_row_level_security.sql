-- Database-enforced tenant isolation for every durable execution table.
-- Existing rows are backfilled from the immutable objective snapshot; migration fails closed
-- if any legacy run lacks a tenant identity.
ALTER TABLE ordinatio_runs ADD COLUMN IF NOT EXISTS tenant_id TEXT;
UPDATE ordinatio_runs
SET tenant_id = snapshot #>> '{objective,tenantId}'
WHERE tenant_id IS NULL;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM ordinatio_runs WHERE tenant_id IS NULL OR btrim(tenant_id) = '') THEN
    RAISE EXCEPTION 'Cannot enable tenant isolation: legacy runs are missing objective.tenantId';
  END IF;
END $$;
ALTER TABLE ordinatio_runs ALTER COLUMN tenant_id SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ordinatio_runs_id_tenant_uidx ON ordinatio_runs (id, tenant_id);

ALTER TABLE ordinatio_execution_events ADD COLUMN IF NOT EXISTS tenant_id TEXT;
UPDATE ordinatio_execution_events e SET tenant_id = r.tenant_id
FROM ordinatio_runs r WHERE r.id = e.run_id AND e.tenant_id IS NULL;
ALTER TABLE ordinatio_execution_events ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE ordinatio_execution_events
  ADD CONSTRAINT ordinatio_events_run_tenant_fk
  FOREIGN KEY (run_id, tenant_id) REFERENCES ordinatio_runs(id, tenant_id) ON DELETE CASCADE;

ALTER TABLE ordinatio_approval_decisions ADD COLUMN IF NOT EXISTS tenant_id TEXT;
UPDATE ordinatio_approval_decisions a SET tenant_id = r.tenant_id
FROM ordinatio_runs r WHERE r.id = a.run_id AND a.tenant_id IS NULL;
ALTER TABLE ordinatio_approval_decisions ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE ordinatio_approval_decisions
  ADD CONSTRAINT ordinatio_approvals_run_tenant_fk
  FOREIGN KEY (run_id, tenant_id) REFERENCES ordinatio_runs(id, tenant_id) ON DELETE CASCADE;

ALTER TABLE ordinatio_worker_leases ADD COLUMN IF NOT EXISTS tenant_id TEXT;
UPDATE ordinatio_worker_leases l SET tenant_id = r.tenant_id
FROM ordinatio_runs r WHERE r.id = l.run_id AND l.tenant_id IS NULL;
ALTER TABLE ordinatio_worker_leases ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE ordinatio_worker_leases
  ADD CONSTRAINT ordinatio_leases_run_tenant_fk
  FOREIGN KEY (run_id, tenant_id) REFERENCES ordinatio_runs(id, tenant_id) ON DELETE CASCADE;

ALTER TABLE ordinatio_capability_receipts ADD COLUMN IF NOT EXISTS tenant_id TEXT;
UPDATE ordinatio_capability_receipts c SET tenant_id = r.tenant_id
FROM ordinatio_runs r WHERE r.id = c.run_id AND c.tenant_id IS NULL;
ALTER TABLE ordinatio_capability_receipts ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE ordinatio_capability_receipts
  ADD CONSTRAINT ordinatio_receipts_run_tenant_fk
  FOREIGN KEY (run_id, tenant_id) REFERENCES ordinatio_runs(id, tenant_id) ON DELETE CASCADE;
ALTER TABLE ordinatio_capability_receipts DROP CONSTRAINT IF EXISTS ordinatio_capability_receipts_pkey;
ALTER TABLE ordinatio_capability_receipts
  ADD CONSTRAINT ordinatio_capability_receipts_pkey PRIMARY KEY (tenant_id, logical_key, attempt);

-- RLS is applied to reads and writes. The adapter sets this value on each checked-out
-- connection and resets it before returning that connection to the pool.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'ordinatio_runs', 'ordinatio_execution_events', 'ordinatio_approval_decisions',
    'ordinatio_worker_leases', 'ordinatio_capability_receipts'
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
