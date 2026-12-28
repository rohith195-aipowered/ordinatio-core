-- GAP-014E-E: make pending confirmations discoverable by a recurring scheduler.
-- The confirmation review turn and pending conversation were committed atomically.
INSERT INTO ordinatio_intake_submission_reconciliations
  (tenant_id,principal_id,conversation_id,objective_id,confirmation_idempotency_key,
   confirmed_revision,draft_hash,status,attempt,created_at,updated_at)
SELECT c.tenant_id,c.principal_id,c.conversation_id,c.submitted_objective_id,
       t.idempotency_key,c.revision,c.snapshot #>> '{review,draftHash}',
       'not_started',0,c.created_at,c.updated_at
FROM ordinatio_intake_conversations c
JOIN LATERAL (
  SELECT idempotency_key
  FROM ordinatio_intake_turns
  WHERE tenant_id=c.tenant_id AND principal_id=c.principal_id
    AND conversation_id=c.conversation_id AND actor='founder' AND kind='review'
  ORDER BY sequence DESC
  LIMIT 1
) t ON true
WHERE c.status='submission_pending'
  AND c.submitted_objective_id IS NOT NULL
  AND c.snapshot #>> '{review,draftHash}' ~ '^[0-9a-f]{64}$'
ON CONFLICT (tenant_id,principal_id,conversation_id) DO NOTHING;

DROP INDEX IF EXISTS ordinatio_intake_reconciliation_due_idx;
CREATE INDEX ordinatio_intake_reconciliation_due_idx
  ON ordinatio_intake_submission_reconciliations(next_attempt_at,lease_expires_at,updated_at)
  WHERE status IN ('not_started','claimed','lookup_in_progress','confirmed_submitted','outcome_unknown','retry_scheduled');
