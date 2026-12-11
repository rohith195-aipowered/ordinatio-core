-- An operator-confirmed reconciliation closes an uncertain attempt without pretending it executed successfully.
ALTER TABLE ordinatio_capability_receipts
  DROP CONSTRAINT IF EXISTS ordinatio_capability_receipts_status_check;

ALTER TABLE ordinatio_capability_receipts
  ADD CONSTRAINT ordinatio_capability_receipts_status_check
  CHECK (status IN ('started', 'completed', 'uncertain', 'failed', 'reconciled'));
