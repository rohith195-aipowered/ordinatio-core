# GAP-011D: Operator Audit and Recovery APIs — Technical Design

**Status:** Design proposal for approval  
**Base:** `main` at `ae5b85c78470afb419f0d19a2f7ef625d1184ee4` (GAP-011C merged)  
**Working branch:** `gap-011d-operator-audit-recovery-apis`

## 1. Objective

Expose a safe, tenant-scoped operator surface for understanding execution history and recovery state, and for performing explicitly authorized recovery actions.

GAP-011D is an operator control plane over the existing execution runtime. It is not a new execution engine, a second event log, or an HTTP server framework.

## 2. Repository findings

The current repository already provides most of the underlying primitives:

- `ExecutionStore` is authoritative for run snapshots, per-run journal reads, receipts, leases, and atomic forward/compensation receipt reconciliation.
- `PostgresExecutionEventWriter` writes journal events and transactional outbox rows together.
- `PostgresRecoveryProjectionStore` provides tenant-scoped, rebuildable recovery summaries, items, and escalation state.
- `control-plane.ts` already implements forward-step reconciliation, compensation reconciliation, and saga compensation resumption.
- `TenantExecutionStore` provides a tenant boundary for execution operations.
- Journal events already include actor, subject, correlation/causation, and fencing metadata. Existing operator event types include `operator.reconciliation_recorded` and `operator.action_rejected`.
- The PostgreSQL adapters enforce forced RLS and use the established run → worker lease → policy → slot → receipt → journal/outbox lock order where those resources are involved.

There is no HTTP/router framework in the package; its runtime dependencies are currently PostgreSQL-oriented. The first version should therefore be transport-agnostic TypeScript APIs. A REST, RPC, or UI adapter can be added later without moving authorization or recovery rules out of the core.

## 3. Non-negotiable invariants

1. **Execution authority stays put.** Run snapshots, receipts, leases, and capability slots remain authoritative. Projections are read models only.
2. **One audit history.** The existing append-only per-run execution journal remains the audit source. Do not create a second event log or duplicate audit database.
3. **Tenant isolation at every boundary.** Tenant identity comes from verified operator context, never request input. Stores are tenant-bound; PostgreSQL RLS remains mandatory.
4. **Authorization is server-side.** An operator ID supplied in a request body is not authentication. The service receives an identity produced by trusted authentication middleware and calls a host-provided authorization policy for each action/resource.
5. **No implicit provider replay.** An uncertain or quarantined invocation cannot be retried merely because an operator clicked a button, a timeout elapsed, or an escalation fired.
6. **Reconciliation is evidence-based.** A retry requires explicit confirmation that no external effect occurred. A completion claim must carry a validated result/evidence payload. Failure reconciliation records the operator's assertion; it does not pretend the provider was independently observed.
7. **Atomic audit for consequential mutations.** Receipt/slot reconciliation and its operator audit events remain in one database transaction. Saga resumption must durably record the initiating operator as the event actor.
8. **No manual capacity release endpoint.** A quarantined slot can only be released as part of authoritative receipt reconciliation through the existing atomic store path.
9. **Safe output.** Audit and recovery responses must not expose raw provider payloads, credentials, secrets, or unrestricted internal error strings. Return allowlisted event metadata and safe reason codes.
10. **Fail closed.** Missing tenant context, authorization, required durable stores, stale run state, active worker lease, or mismatched receipt/slot identity rejects the action.

## 4. Proposed API surface

Introduce a transport-neutral `OperatorRecoveryService` in `src/core/operator-recovery.ts`. It is constructed with tenant-scoped stores, trusted authorization, and the worker identity used for saga execution. The public methods accept an authenticated operator context separately from action data.

### 4.1 Trusted identity and authorization

Proposed contracts:

- `OperatorContext`: `tenantId`, `principalId`, and verified membership/identity metadata. It is created by the host from `VerifiedIdentity` and `resolveTenantContext`; callers cannot construct it from untrusted request JSON.
- `OperatorAction`: `run.read`, `audit.read`, `recovery.read`, `recovery.reconcile`, `saga.resume`.
- `OperatorAuthorizer.authorize(context, action, resource)`: host-provided asynchronous policy. Denial is the default.
- The service verifies the context tenant matches every injected tenant-bound store and the target run's tenant before returning details or mutating state.

Do not hard-code a universal role hierarchy in Core. The host maps its roles/permissions to the small action vocabulary above.

### 4.2 Read APIs

1. `getRecoveryCase(context, runId)`
   - Reads the authoritative run and its current recovery projection.
   - Returns the run status, projection checkpoint, unresolved items, and escalation signals.
   - Reports projection freshness explicitly. A stale projection is never silently treated as current; the caller can request an explicit rebuild.
2. `listRecoveryQueue(context, page)`
   - Lists open escalation/recovery cases for the current tenant.
   - Uses bounded page size and an opaque stable cursor; no cross-tenant or global queue.
   - Ordering is deterministic (opened time, then escalation key). No global event ordering is implied.
3. `getAuditTrail(context, runId, page)`
   - Reads the append-only journal for one authorized run.
   - Supports per-run sequence cursor pagination, bounded page size, and optional operator-only filtering.
   - Returns a safe `OperatorAuditEntry` DTO: event ID/sequence/type/timestamps, actor, subject, correlation/causation IDs, fencing context, and an allowlisted payload projection.
   - Raw event payloads are not returned by default.

The projection store currently exposes only `listOpenEscalations(limit)` and full per-run projection reads. GAP-011D should add cursor-based tenant-scoped paging rather than loading an unbounded tenant queue. The execution store should likewise expose a bounded per-run event page instead of making the API fetch the entire journal for every page.

### 4.3 Mutation APIs

1. `reconcileForwardStep(context, request)`
   - Wraps the existing `reconcileInterruptedStep` control-plane operation.
   - Requires `recovery.reconcile`, a non-empty reason, and a resolution of completed, failed, or retry.
   - Retry requires the literal confirmation `confirmNoExternalEffect: true`.
2. `reconcileCompensation(context, request)`
   - Wraps `reconcileInterruptedCompensation` with the same authorization and evidence requirements.
   - Does not mutate the forward run snapshot.
3. `resumeSaga(context, request)`
   - Wraps `resumeSagaCompensation`.
   - The caller supplies neither a worker ID nor an operator ID. The service derives the operator principal from trusted context and uses a host-configured worker identity.
   - Only existing durable reconciliation or a verified admission-only block may authorize resumption.
   - The saga-start event is attributed to the operator for operator-triggered resumption; worker execution remains separately identifiable in subsequent events.

The first version deliberately excludes generic arbitrary event append, direct receipt mutation, direct slot release, and caller-selected worker identities.

## 5. Audit semantics

- The existing journal is the durable audit source; the outbox publishes the same events for downstream consumers.
- Forward and compensation reconciliation already append receipt/slot transitions, `operator.reconciliation_recorded`, and the domain reconciliation event within the same transaction. Preserve this atomicity.
- The service must ensure operator actor identity comes from `OperatorContext`, not request fields. Store methods should reject missing or mismatched operator actor metadata.
- Operator-triggered saga resumption must append a `saga.started` event whose actor is the authenticated operator and whose payload contains a bounded reason and action trigger. Do not label ordinary worker recovery as an operator action.
- `operator.action_rejected` is reserved for authenticated, tenant-authorized requests rejected by a domain invariant. Do not append a run event for an unauthenticated or cross-tenant request, because doing so would disclose resource existence or create a cross-tenant write path.
- Audit DTO payloads use an explicit allowlist. Do not return raw `result`, provider response, receipt error, or arbitrary `reason` fields to broad audit readers.

## 6. Concurrency, stale state, and operator-action idempotency

### 6.1 Client key and canonical request identity

- Every consequential mutation requires a client-generated UUID `idempotencyKey`. The client creates one key per logical action and MUST reuse that key for transport retries of the same action. A genuinely new operator decision requires a new key.
- The key is not derived from operator/action/run. Those fields are part of the request identity, not the key: one operator may legitimately perform multiple distinct actions of the same type against the same run.
- The uniqueness scope is `(tenant_id, idempotency_key)`. The tenant comes exclusively from verified `OperatorContext`, never from request JSON.
- Compute `request_hash` from a canonical, validated representation containing API/request schema version, tenant ID, authenticated principal ID, action type, target run/case/step identity, and all semantically meaningful normalized action parameters. Exclude transport headers, retry counters, request timestamps, and server-generated values. Canonicalization must be deterministic; reject unsupported values and unknown mutation fields rather than hashing ambiguous input.
- Store the canonical request hash and the complete safe response envelope. The response is the public API DTO, not raw database rows, provider output, secrets, or unredacted errors. A replay of a completed request returns the stored response payload and original response status, not a newly reconstructed approximation.

### 6.2 Retention and key reuse

- The ledger is tenant-scoped and has no time-based TTL. A consequential action's key must never become reusable merely because 24, 72, or another number of hours elapsed.
- Use a same-row tombstone: after explicit policy-approved response redaction, null `response_payload` and set `response_redacted_at` while retaining the primary key, request hash, principal, action, target, terminal state, `terminal_at`, response status, operation ID, and journal references. Replay returns `IDEMPOTENCY_RESPONSE_EXPIRED`; the key never becomes reusable.
- Any future archival/deletion policy must be an explicit tenant-governed retention decision coordinated with audit retention, not an automatic TTL in the request path.

### 6.3 Replay and conflict semantics

For an authenticated and authorized request:

1. No existing `(tenant_id, idempotency_key)`: atomically claim the key and proceed.
2. Existing key with the same canonical request hash and a completed action: return the exact stored response status and payload; do not re-run the mutation or provider work.
3. Existing key with the same hash and an action still in progress: return the stable action/operation receipt and current state reference; do not start a second execution. Long-running saga resumption must expose a stable operation handle so callers can query its current state without resubmitting work.
4. Existing key with a different request hash: hard reject with a typed `IDEMPOTENCY_KEY_CONFLICT` (HTTP adapters should map this to 409 Conflict). Do not return the first response as if the changed request succeeded, and do not mutate either action.
5. Existing key whose response has been explicitly redacted: return `IDEMPOTENCY_RESPONSE_EXPIRED` (HTTP 410) immediately, before hash comparison or replay, regardless of the supplied request hash. A tombstone is never a cache miss and never authorizes re-execution.
6. Existing key with matching hash and intact response: replay the complete stored response and original status.
5. A terminal domain rejection may be replayed only if its safe response was durably recorded under the claimed key. Authentication/authorization failures and cross-tenant lookups are rejected before key disclosure or ledger lookup and must not create a ledger record.

The service must never interpret a key conflict as permission to override or amend the original action. Correcting a fat-fingered request requires a new key and a new explicit authorization decision.

### 6.4 Transaction and crash semantics

- For forward and compensation reconciliation, claiming the key, validating the authoritative run/receipt/slot state, changing receipt/slot/run state, appending journal/outbox events, and storing the completed response must commit in one database transaction. Any failure rolls back all of them, including the key claim.
- The idempotency ledger is a deduplication/control record, not a second audit history. The existing execution journal remains the audit-of-record; ledger rows reference the resulting event IDs/sequences.
- Saga resumption is long-running and must not hold a database transaction open across provider calls. Its key claim and stable operation receipt are committed before work is dispatched/continued. The operation is fenced and recoverable; retries return the same operation handle and never start another saga attempt. Completion/failure response state is persisted with the resulting journal references. The operation handle is the stable replay response; callers query operation status for evolving execution state.
- Reconciliation continues to use optimistic run snapshot timestamps plus database row locks, active-lease checks, exact receipt attempt checks, and quarantined-slot checks. A stale operator view never authorizes a mutation; the service re-reads authoritative state and fails if the run/step/attempt changed.
- Existing capability receipt identities and completed compensation receipt reuse remain the provider-side replay barrier. Operator idempotency must not weaken those controls or claim exactly-once provider execution.


## 7. Persistence and migration plan

Migration 016 is required for the approved durable idempotency contract. The proposed `ordinatio_operator_action_idempotency` table contains:

- `tenant_id`, `idempotency_key`: composite primary key; tenant identity is mandatory and RLS-forced.
- `action_type`, `principal_id`, `target_run_id` (and optional target subject/case identity): immutable action identity.
- `request_schema_version`, `request_hash`: canonical request identity used for strict conflict detection.
- `state`: bounded lifecycle such as `accepted`, `in_progress`, `completed`, `rejected`, or `failed`; transitions are validated and fenced.
- `response_status`, `response_payload`: complete safe response envelope for replay; no raw provider result, secret, or unrestricted error.
- `operation_id`: stable handle for long-running saga resumption.
- `result_event_ids` / event sequence references: pointers to the authoritative journal events, not a copied audit log.
- `created_at`, `updated_at`, and lifecycle/fencing metadata needed to recover a claimed long-running action safely.

The exact column constraints, indexes, foreign keys, state machine, and runtime grants must be finalized in the migration spec before migration 016 is written. Enforce forced tenant RLS and least-privilege runtime grants. Runtime code must not delete or rewrite immutable key/request identity. No automatic TTL or key reuse is permitted.

Other expected changes:

- Add `src/core/operator-recovery.ts` with context, authorization, DTO, cursor, and service contracts.
- Extend `ExecutionStore` with bounded per-run event paging and implement it in memory and PostgreSQL adapters.
- Extend `RecoveryProjectionStore` with bounded cursor-based open-escalation paging and implement it in memory and PostgreSQL adapters.
- Reuse `PostgresTenantTransactionRunner` as the transaction owner. `PostgresExecutionStore.withTransaction()` exposes its tenant-scoped unit of work, while `reconcileInterruptedStepInTransaction()` and `reconcileCompensationReceiptInTransaction()` accept the caller-owned `TenantSqlClient` and never commit/release it. The operator handler must use this same connection for ledger claim, reconciliation, journal/outbox writes, and response persistence.
- Add a fenced durable operation lifecycle for long-running saga resumption; never hold a DB transaction across provider execution.
- Update saga-resume event attribution so an operator-triggered `saga.started` records the operator actor; preserve worker attribution for automatic recovery.
- Export the new service from the core and package entrypoints.
- Add tests for tenant isolation, authorization denial, same-key/same-request replay returning the full original response, same-key/different-request conflict, cross-principal conflict, no TTL/key reuse, transaction rollback, crash/reclaim behavior for in-progress saga operations, bounded pagination/cursor stability, payload redaction, audit append-only behavior, stale-state races, active-lease rejection, retry confirmation, operator actor attribution, and no provider replay.

## 8. Explicitly out of scope

- HTTP routes, authentication provider integration, UI, dashboards, notifications, and external audit sinks.
- Generic admin access to arbitrary tenant data.
- Manual slot release, forced receipt status changes, automatic replay of uncertain invocations, or escalation-triggered execution.
- Global event ordering or cross-tenant operator search.
- A second event journal or a projection promoted to execution authority.

## 9. Acceptance criteria

- An operator can page through a tenant's open recovery queue and a run's audit history without unbounded reads.
- A read or mutation cannot cross tenant boundaries, even with guessed run/receipt IDs.
- Authorization is checked for every operation and cannot be satisfied by request-supplied operator IDs.
- Audit history is sourced from the existing append-only journal and excludes unsafe payload fields.
- Successful reconciliation and its audit events are transactionally atomic with receipt/slot changes.
- Operator saga resumption is auditable and uses a trusted worker identity.
- No API can release quarantined capacity without authoritative reconciliation.
- All pagination is bounded and deterministic.
- Typecheck, full unit tests, PostgreSQL 16 integration tests, and production build pass.

## 10. Approved design decisions

The user approved the GAP-011D design and durable operator-action idempotency ledger with the following binding refinements:

1. **Client-generated key:** each logical consequential action uses a client-generated UUID reused unchanged across retries. The ledger stores the canonical request hash and complete safe original response envelope so completed retries recover the original result.
2. **Tenant scope and retention:** key uniqueness is `(tenant_id, idempotency_key)`. There is no automatic TTL. The key/tombstone remains retained for at least the lifetime of the associated consequential action and its audit record; response payloads may only be shortened under an explicit retention policy while the key remains non-reusable.
3. **Strict mismatch rejection:** same key and same canonical request replays the stored result; same key with a different request hash returns `IDEMPOTENCY_KEY_CONFLICT` (HTTP mapping: 409) and performs no mutation. A corrected/new decision requires a new key.

The canonical request hash includes schema version, verified tenant, authenticated principal, action type, target identity, and all normalized semantically meaningful parameters. Authentication and authorization happen before ledger lookup. Unauthorized and cross-tenant requests do not reveal whether a key exists.

For long-running saga resumption, the replay response is a stable operation receipt/handle. Repeated requests return that same handle and never start a second saga attempt; evolving status is read through the operation-status API. Reconciliation operations persist the complete terminal response atomically with receipt/slot/run changes and journal/outbox events.

These decisions are part of the approved contract. They must be reflected in the migration 016 specification and tests before migration 016 is implemented. No TTL, key reuse, silent mismatch acceptance, or exactly-once provider-execution claim is permitted.


## 11. Transaction boundary and tombstone refinement

The implementation reuses the existing `PostgresTenantTransactionRunner` convention rather than introducing a second unit-of-work abstraction. `PostgresExecutionStore.withTransaction()` owns a transaction-scoped connection and transaction-local tenant RLS context. Its transaction-aware reconciliation methods accept the caller's `TenantSqlClient`; they do not begin/commit/rollback or release it. This lets a future operator handler claim the idempotency key, reconcile the authoritative run/receipt/slot state, append journal/outbox events, and persist the exact safe response in one commit.

The ledger's future tombstone is the **same row** with a redacted response payload, not a separate table. Migration 016 reserves `terminal_at` and `response_redacted_at`; the immutable key/request identity and event references survive response redaction. The first implementation has no pruning worker and no default retention interval. A future explicit policy can define the duration from terminal closure.


**Lock-order refinement:** Claim the current idempotency key, lock any parked saga operation rows for the target run, then acquire the established run → worker lease → policy → slot → receipt → journal/outbox locks. Reconciliation may wake only those pre-locked parked rows, avoiding a run/operation lock inversion with workers.
