CREATE TABLE IF NOT EXISTS ordinatio_runs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  objective_id TEXT NOT NULL,
  snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS ordinatio_runs_recovery_idx
  ON ordinatio_runs (status, updated_at)
  WHERE status IN ('running', 'awaiting_approval');

CREATE TABLE IF NOT EXISTS ordinatio_execution_events (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES ordinatio_runs(id) ON DELETE CASCADE,
  sequence BIGINT NOT NULL,
  event_type TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  step_id TEXT,
  payload JSONB,
  UNIQUE (run_id, sequence)
);

CREATE INDEX IF NOT EXISTS ordinatio_events_run_sequence_idx
  ON ordinatio_execution_events (run_id, sequence);
