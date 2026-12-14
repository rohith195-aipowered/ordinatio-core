# GAP-011D Migration 016 — Operator Action Idempotency Ledger Specification

**Status:** Implemented; PostgreSQL 16 integration, RLS/privilege checks, typecheck, tests, and production build passed in CI run #676  
**Parent design:** [GAP-011D Technical Design](./GAP-011D-TECHNICAL-DESIGN.md)

## 1. Purpose and boundary

Migration 016 adds durable deduplication state for consequential operator mutations. It is not an audit log. The existing append-only execution journal remains the audit-of-record and the transactional outbox remains its publication mechanism.

The ledger prevents a transport retry from executing a second reconciliation or saga-resume action. It does not guarantee exactly-once provider execution; capability receipts, slot fencing, and existing execution invariants remain responsible for provider-side replay safety.

## 2. Identity and uniqueness

Primary key: `(tenant_id, idempotency_key)`.

- `tenant_id` is derived from verified operator context and enforced by forced RLS.
- `idempotency_key` is a client-generated UUID represented as text/UUID consistently across TypeScript and PostgreSQL.
- A client creates one key per logical operator action and reuses it for all retries.
- The same key may be used by another tenant without collision; it may not be reused within the same tenant.
- No time-based expiry, automatic cleanup, or key reuse is permitted.

The key is deliberately not derived from operator/action/run because the same operator can legitimately issue multiple distinct actions against one run.

## 3. Implemented schema

`ordinatio_operator_action_idempotency`:

| Column | Contract |
|---|---|
| `tenant_id` | NOT NULL; tenant ownership and RLS key |
| `idempotency_key` | NOT NULL; client UUID; composite primary key with tenant |
| `action_type` | NOT NULL; allowlisted mutation name (`reconcile_forward_step`, `reconcile_compensation`, `resume_saga`) |
| `principal_id` | NOT NULL; authenticated operator principal |
| `target_run_id` | NOT NULL; run identity |
| `target_subject_id` | nullable; step/case identity when relevant |
| `request_schema_version` | NOT NULL; positive integer |
| `request_hash` | NOT NULL; SHA-256 of canonical normalized request |
| `state` | NOT NULL; `accepted`, `in_progress`, `completed`, `rejected`, or `failed` |
| `operation_id` | nullable unique tenant-scoped handle for long-running saga resume |
| `response_status` | nullable; stable transport-neutral status code |
| `response_payload` | nullable JSONB; immutable original API response envelope (for saga resume, the accepted operation handle) until explicit policy-approved redaction |
| `operation_result_status`, `operation_result_payload` | nullable terminal result for a long-running saga operation; separate from and never overwrites the original accepted response |
| `result_event_ids` | NOT NULL JSONB/text array; references existing journal event IDs, never copied event bodies |
| `terminal_at` | nullable authoritative terminal-closure timestamp; set only after the action is durably settled |
| `response_redacted_at` | nullable timestamp; marks same-row tombstone after explicit response-payload redaction |
| `claim_generation` | NOT NULL non-negative fencing generation |
| `lease_owner`, `lease_expires_at` | nullable paired fields for fenced long-running operation ownership |
| `available_at` | nullable dispatch/recovery time; null parks an operation pending explicit operator reconciliation; an expired lease remains reclaimable |
| `blocked_after_event_sequence` | journal checkpoint captured when a worker parks an operation; only a later operator resume request or compensation reconciliation may wake it |
| `created_at`, `updated_at`, `completed_at` | database timestamps |

Constraints and indexes:

- Primary key on `(tenant_id, idempotency_key)`.
- Composite foreign key `(target_run_id, tenant_id)` to `ordinatio_runs(id, tenant_id)`, with no cascade that would silently erase deduplication history. This may require a matching unique index if the current schema does not already provide it.
- Unique partial index on `(tenant_id, operation_id)` where operation_id is not null.
- Check that lease owner and expiry are either both null or both non-null.
- Check that terminal states have a terminal response and completion timestamp; nonterminal states cannot claim completion.
- `terminal_at` is the authoritative closure timestamp, set by the database lifecycle trigger only when a saga operation transitions to terminal with a persisted operation result. Reconciliation request completion stamps `completed_at` but leaves `terminal_at` unset until the associated run/recovery work is actually settled.
- `response_redacted_at` is nullable and records explicit response-payload redaction. It does not clear the key, request hash, principal, action, target, terminal outcome, terminal timestamp, or journal event references.
- The row itself is the tombstone after redaction; do not move identity into a deletable side table or change the primary key.
- Immutable identity trigger for tenant/key/action/principal/target/schema-version/request-hash/created-at.
- Runtime role receives SELECT, identity-column-only INSERT, and lifecycle-column UPDATE privileges; no DELETE. New rows are forced to begin as empty `accepted` claims by a `BEFORE INSERT` guard. The runtime cannot directly set `terminal_at`, `completed_at`, response-redaction markers, or the initial operation/result payload.
- ENABLE and FORCE ROW LEVEL SECURITY with tenant predicate using `current_setting('ordinatio.tenant_id', true)`.
- No TTL index or expiry-driven deletion.

Migration 016 retains the tenant-scoped composite foreign key to `ordinatio_runs`; the PostgreSQL integration suite exercises the migration and its tenant/privilege boundaries. Do not weaken this foreign key to make future schema changes fit.

## 4. Canonical request hash

The hash input is a versioned canonical JSON object containing:

- request schema version;
- verified tenant ID;
- authenticated principal ID;
- action type;
- target run and optional subject/case identity;
- all validated, normalized, semantically meaningful action parameters.

Exclude request headers, transport retry count, client timestamps, server-generated timestamps/IDs, and presentation-only fields. Normalize equivalent representations before hashing. Reject non-JSON values, unknown mutation fields, duplicate/ambiguous parameters, and invalid action-specific payloads before attempting a ledger claim.

A key lookup must not be available until authentication, tenant resolution, and authorization have succeeded. The hash comparison includes principal identity: a different principal reusing a key within the tenant receives the same typed conflict and cannot inherit the original action.

## 5. State machine

`accepted → in_progress → completed | rejected | failed`

- Reconciliation claims and completes in one database transaction. An intermediate state is not externally visible: claim, authoritative validation, receipt/slot/run mutation, journal/outbox writes, and safe response persistence commit together. Rollback removes the claim.
- Saga resume is long-running. The service commits a stable `operation_id` and accepted response before dispatch/continuation. A worker claims the operation with a monotonically increasing generation and expiring lease; every state update is fenced by tenant, key, owner, and generation.
- A repeated request with the same key and request hash returns the stored response. For an in-progress saga, it returns the same stable operation receipt/handle and does not dispatch a second saga attempt.
- Operation status is queried separately by operation ID under the same tenant and authorization checks. The initial accepted response is not rewritten on replay; the status resource reflects later progress.
- Terminal response payloads are safe DTOs. Do not persist raw provider outputs, credentials, or arbitrary exception messages.
- A terminal domain rejection can be persisted and replayed if it occurred after the authorized key claim. Authentication/authorization and cross-tenant denials happen before claim and are not recorded.
- Stale worker generations cannot complete, fail, or renew an operation after a newer claim has fenced them out.

## 6. Replay semantics

| Existing key | Request hash | Result |
|---|---|---|
| absent | n/a | Claim and execute/accept |
| present, terminal | equal | Return original response status and full stored safe payload |
| present, saga in progress | equal | Return original stable operation receipt; never start a second saga |
| present | different | Reject with `IDEMPOTENCY_KEY_CONFLICT`; HTTP adapter maps to 409; no mutation |
| present, response redacted | any | Return `IDEMPOTENCY_RESPONSE_EXPIRED` before hash comparison; never return a success-shaped replay and never rerun the action |
| present, response intact | equal | Return the complete stored safe response and original status |
| present, other principal | necessarily different | Same conflict behavior; do not disclose original principal or payload |

**Required lookup precedence:** key lookup → if absent, claim; if present and `response_redacted_at` is set (or the response payload is absent due to recorded redaction), return `IDEMPOTENCY_RESPONSE_EXPIRED` immediately, regardless of the supplied request hash; otherwise compare the canonical request hash and return `IDEMPOTENCY_KEY_CONFLICT` on mismatch; replay the stored response only when the response is intact and the hash matches. A redacted row is never treated as a cache miss.

A client correcting a mistaken action must generate a new key and submit a new independently authorized action. The API must not allow mutation of an existing ledger request or reinterpretation of its original key.

## 7. Transaction boundaries

### Reconciliation actions

Within one transaction:

1. Lock/claim the tenant/key record (or insert the key under its unique constraint).
2. Verify the canonical request hash and principal identity.
3. Lock and validate the run, worker lease, relevant policy, slot, and receipt in the established lock order.
4. Apply the authoritative reconciliation.
5. Append journal events and outbox rows.
6. Persist the complete safe response and references to the resulting journal events.
7. Commit.

Any failure rolls back all seven steps. A unique-key race must reread the winner and apply the same hash/replay/conflict rules.

### Saga resume

Do not hold a database transaction open across provider calls.

1. Authenticate and authorize; canonicalize and claim the key.
2. Atomically create a stable operation handle and accepted response.
3. Dispatch or continue saga work through the existing fenced worker/runtime path.
4. Persist operation progress/terminal response and journal references using claim-generation fencing.
5. A retry returns the same operation handle and never starts another saga attempt.

Crash recovery must reclaim an expired operation lease without changing the idempotency key or creating a new logical operator action. Before resumption, the worker rechecks the authoritative run/saga state and existing receipts.

## 8. Retention and privacy

- No automatic TTL and no key reuse.
- Keep the key, request hash, principal, action, target, state, and audit event references for at least the lifetime of the associated audit record.
- A future explicit retention process may redact the response payload only when policy permits. The same ledger row becomes the tombstone: set `response_payload = NULL` and `response_redacted_at`, while preserving `(tenant_id, idempotency_key)`, request hash, principal, action, target, terminal state, `terminal_at`, response status, operation ID, and journal event references. This avoids a key-release race or a second tombstone store.
- A replay after redaction returns typed `IDEMPOTENCY_RESPONSE_EXPIRED`; it must never rerun the action. The row remains permanently non-reusable.
- Do not store raw provider result data in response payloads. Responses should contain safe identifiers, state, bounded reason codes, and event references.
- Ledger deletion is not granted to the runtime role.

## 9. Verification coverage

- Two tenants can use the same UUID independently; cross-tenant lookup/update is blocked by forced RLS.
- Same tenant/key/hash/principal returns the complete original response and original response status without repeating writes.
- Same key with changed body, changed target, changed action, changed schema version, or changed principal rejects with `IDEMPOTENCY_KEY_CONFLICT`.
- Authorization denial and cross-tenant access do not disclose key existence and do not create ledger rows.
- Concurrent same-key requests yield one logical action; the loser replays or receives in-progress handle.
- Reconciliation transaction fault injection proves ledger claim, receipt/slot/run changes, journal, outbox, and response all roll back together.
- Saga resume retry returns the same operation handle; duplicate workers are fenced; crash/lease reclaim cannot start a second saga attempt.
- No TTL or cleanup path permits key reuse; response redaction preserves a tombstone.
- Runtime cannot delete ledger rows or mutate immutable identity.
- Full PostgreSQL 16 integration, RLS, least-privilege, typecheck, unit tests, and production build pass.

## 10. Implementation and verification disposition

Migration 016 and the API/worker lifecycle implementation are complete. CI run #676 passed PostgreSQL-backed integration tests, forced-RLS and least-privilege coverage, typecheck, the full test suite, and the production build. In particular, the implementation does not add a status-only side table, a 24–72 hour TTL, or acceptance of a mismatched request body under an existing key.


## 11. Terminal closure and tombstone shape

The ledger uses a **same-row tombstone**, not a separate tombstone table. A redacted row keeps its primary key and all immutable request identity and audit linkage. Only the safe response payload is nulled; `response_redacted_at` records the redaction, and replay returns `IDEMPOTENCY_RESPONSE_EXPIRED` without dispatching or mutating execution.

`terminal_at` is set only after authoritative state confirms the action is settled. For reconciliation, terminality requires the durable receipt/run transition to commit and no retry authorization. For saga resume, terminality requires a settled saga lifecycle with no pending, started, uncertain, interrupted, or recoverable compensation work. A recovery case is terminal only when its run is terminal and every recovery item and escalation is resolved. Projection-only state, elapsed grace periods, and accepted responses are insufficient.

Migration 016 reserves these columns now. The first implementation does not ship a pruning worker or default retention interval. A future policy-controlled process may redact the payload after `terminal_at + configured_retention_interval`; it may not delete the row or permit key reuse. The exact interval remains an explicit policy decision.
