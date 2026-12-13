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

## 6. Concurrency, stale state, and idempotency

- Reconciliation continues to use optimistic run snapshot timestamps plus database row locks, active-lease checks, exact receipt attempt checks, and quarantined-slot checks.
- A stale operator view must not authorize a mutation. The mutation re-reads authoritative state and fails if the run/step/attempt changed.
- The API should accept a caller-generated `actionId` for tracing and request correlation. Before implementation, decide whether to add a durable tenant-scoped idempotency ledger in migration 016 or to rely on domain-state conflict rejection for this first slice. Do not claim exactly-once API semantics without a durable deduplication contract.
- Repeated requests must never trigger provider invocation twice. Saga resumption relies on existing receipt identities and completed compensation receipt reuse.

## 7. Persistence and migration plan

Expected changes (subject to design approval):

- Add `src/core/operator-recovery.ts` with context, authorization, DTO, cursor, and service contracts.
- Extend `ExecutionStore` with bounded per-run event paging and implement it in memory and PostgreSQL adapters.
- Extend `RecoveryProjectionStore` with bounded cursor-based open-escalation paging and implement it in memory and PostgreSQL adapters.
- Add a small migration only if the approved idempotency decision requires durable action deduplication. Do not add a second audit table.
- Update saga-resume event attribution so an operator-triggered `saga.started` records the operator actor; preserve worker attribution for automatic recovery.
- Export the new service from the core and package entrypoints.
- Add tests for tenant isolation, authorization denial, bounded pagination/cursor stability, payload redaction, audit append-only behavior, stale-state races, active-lease rejection, retry confirmation, operator actor attribution, and no provider replay.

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

## 10. Open design decision before implementation

**Action idempotency:** Should GAP-011D include a durable tenant-scoped operator-action idempotency ledger (migration 016), storing action ID, request hash, principal, target run, outcome, and resulting event sequence so network retries return the original result? Or should this milestone provide conflict-safe state transitions and correlation IDs, explicitly without exactly-once request semantics?

Recommendation: include the durable idempotency ledger for mutation APIs. Operator actions can be consequential and network retries are normal; the ledger should be committed in the same transaction as the associated journal events and state changes. It is an idempotency/control record, not a second audit log; the journal remains the audit source.
