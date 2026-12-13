# GAP-011D — Idempotency Ledger Terminal Retention Contract

**Status:** Approved implementation constraint  
**Applies to:** `ordinatio_operator_action_idempotency`  
**Parent specifications:** [Technical design](./GAP-011D-TECHNICAL-DESIGN.md), [Migration 016](./GAP-011D-MIGRATION-016-SPEC.md)

## 1. Retention is not a TTL

The ledger has no request-path TTL, automatic expiry, or key reuse. This does not mean records are retained without a lifecycle definition. A record becomes eligible for a future, explicit retention process only after its consequential action is terminal and the configured retention interval has elapsed.

The retention interval is a policy value that must be explicitly configured by deployment/operator policy. No default duration is inferred here. Until a policy is configured and a retention worker is implemented, records remain retained.

## 2. Terminal closure conditions

A consequential action is terminal only when authoritative domain state proves that no further execution, recovery, reconciliation, or compensation work remains active.

- **Forward reconciliation:** the target run and affected step have a durable terminal outcome. Retry authorization is not terminal because it deliberately reopens execution.
- **Compensation reconciliation:** the compensation receipt has a durable terminal outcome. Retry authorization is not terminal.
- **Saga resume:** the saga lifecycle is terminal (`completed`, `failed`, or `rejected`) and no compensation step, receipt, worker lease, or recoverable saga attempt remains pending, started, uncertain, interrupted, or otherwise unresolved. A `failed` state is terminal only when it is a final settled outcome, not when eligible for another recovery attempt.
- **Recovery case:** the underlying run is terminal, every recovery item is resolved, and every associated escalation is resolved. Closing an escalation alone does not close a recovery case while authoritative execution state remains unresolved.

A transport response, operator acknowledgement, elapsed grace period, or projection-only status is not sufficient evidence of terminal closure.

## 3. Terminal timestamp

The terminal timestamp is recorded only after the authoritative terminal transition commits. For actions whose terminal state is established by a run/saga transition, use the committed event's database-recorded timestamp. For a recovery case, use the committed timestamp at which the final required recovery item/escalation is resolved and the authoritative run is already terminal.

The implementation must not infer terminal time from client clocks or from an earlier accepted/in-progress response.

## 4. Future prune eligibility

A record is *eligible for review*, not automatically deletable, when all of the following hold:

1. The action meets the terminal closure condition above.
2. A trusted `terminal_at` is persisted.
3. An explicit retention policy exists for the action class and its associated audit record.
4. `now() >= terminal_at + retention_interval`.
5. The required audit record and any legal/operational hold have been checked.

This contract does not implement pruning. A future retention worker must be separately designed, authorized, observable, and tested.

## 5. Non-reusable tombstone invariant

Pruning must never make an old `(tenant_id, idempotency_key)` available for a new action. The key identity, request hash, action identity, terminal outcome, terminal timestamp, and audit-event references must remain as a compact tombstone for as long as key reuse could cause a duplicate consequential action. The runtime role must not delete ledger rows. Response payload redaction may be considered under explicit policy, but replay after redaction must return a typed `IDEMPOTENCY_RESPONSE_EXPIRED` result and must never re-execute the action.

## 6. Implementation requirements

- Add an explicit terminal timestamp (or equivalent immutable terminal marker) to the ledger lifecycle.
- Terminal transitions must be derived from authoritative state and committed with the relevant journal/outbox transition.
- Accepted/in-progress actions, retry-authorized reconciliations, active sagas, unresolved receipts, quarantined slots, and open recovery items are never prune-eligible.
- The first implementation ships with no pruning worker and no default retention interval.
- Tests must prove that nonterminal records cannot be marked terminal, terminal eligibility is not reached before the configured interval, and response redaction cannot release a key for reuse.
