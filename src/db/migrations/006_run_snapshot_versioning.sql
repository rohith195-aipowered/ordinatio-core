-- Establish an explicit version for durable run snapshots.
-- Historical snapshots had no version marker (v0); upgrade them to v1.
ALTER TABLE ordinatio_runs
  ADD COLUMN IF NOT EXISTS snapshot_version SMALLINT;

UPDATE ordinatio_runs
SET snapshot = jsonb_set(snapshot, '{schemaVersion}', '1'::jsonb, true),
    snapshot_version = 1
WHERE snapshot_version IS NULL;

ALTER TABLE ordinatio_runs
  ALTER COLUMN snapshot_version SET DEFAULT 1,
  ALTER COLUMN snapshot_version SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ordinatio_runs_snapshot_version_check'
      AND conrelid = 'ordinatio_runs'::regclass
  ) THEN
    ALTER TABLE ordinatio_runs
      ADD CONSTRAINT ordinatio_runs_snapshot_version_check
      CHECK (snapshot_version > 0 AND snapshot ->> 'schemaVersion' = snapshot_version::text);
  END IF;
END $$;
