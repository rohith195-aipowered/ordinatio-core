CREATE TABLE IF NOT EXISTS ordinatio_worker_leases (
  run_id TEXT PRIMARY KEY REFERENCES ordinatio_runs(id) ON DELETE CASCADE,
  worker_id TEXT NOT NULL,
  lease_token UUID NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ordinatio_worker_leases_expiry_idx ON ordinatio_worker_leases (expires_at);
