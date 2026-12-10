CREATE TABLE IF NOT EXISTS ordinatio_approval_decisions (
  run_id TEXT PRIMARY KEY REFERENCES ordinatio_runs(id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  decided_at TIMESTAMPTZ NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS ordinatio_approval_decisions_time_idx
  ON ordinatio_approval_decisions (decided_at DESC);
