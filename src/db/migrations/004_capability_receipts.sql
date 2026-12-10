CREATE TABLE IF NOT EXISTS ordinatio_capability_receipts (
  logical_key TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  run_id TEXT NOT NULL REFERENCES ordinatio_runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('started', 'completed', 'uncertain', 'failed')),
  result JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (logical_key, attempt)
);

CREATE INDEX IF NOT EXISTS ordinatio_capability_receipts_run_step_idx
  ON ordinatio_capability_receipts (run_id, step_id, attempt DESC);

DROP INDEX IF EXISTS ordinatio_runs_recovery_idx;
CREATE INDEX IF NOT EXISTS ordinatio_runs_recovery_idx
  ON ordinatio_runs (status, updated_at)
  WHERE status IN ('running', 'awaiting_approval', 'interrupted');
