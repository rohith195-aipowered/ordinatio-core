-- GAP-014C hardening: bind a deterministic start identity to its canonical request.
ALTER TABLE ordinatio_intake_conversations
  ADD COLUMN IF NOT EXISTS start_request_hash TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ordinatio_intake_start_request_hash_check'
      AND conrelid = 'ordinatio_intake_conversations'::regclass
  ) THEN
    ALTER TABLE ordinatio_intake_conversations
      ADD CONSTRAINT ordinatio_intake_start_request_hash_check
      CHECK (start_request_hash IS NULL OR start_request_hash ~ '^[0-9a-f]{64}$');
  END IF;
END $$;
