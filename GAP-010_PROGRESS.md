# GAP-010 Progress — Distributed Capability Concurrency Governance

**Status:** Hardening in progress; not merged.  
**Implementation PR:** https://github.com/rohith195-aipowered/ordinatio-core/pull/17  
**Branch:** `feat/gap-010-concurrency-governance`  
**Base:** `main` at `10b92e312cc42adad324e093faa9972922fcea42` (GAP-009 merge).  
**Hardening head:** `40e31b91b303b934840b5a56081cb197b383fd5d` (subject to CI).

## Approved design contract

The implementation preserves the approved four-state slot lifecycle:

- `reserved`: capacity claimed; provider invocation has not begun.
- `active`: the started receipt and slot activation committed atomically; provider invocation may have begun.
- `quarantined`: provider outcome/termination is uncertain; capacity remains consumed.
- `released`: authoritative terminal outcome recorded; capacity is free.

Reserved, active, and quarantined slots consume capacity. Only released slots free capacity. Provider invocation must not occur before the transaction atomically activates the reservation and inserts the started receipt.

The PostgreSQL transaction runner checks out one connection, establishes transaction-local tenant context, and passes one transaction-scoped client to paired persistence operations. Receipt/slot transitions remain invocation-level atomic operations; no conventional semaphore substitution is permitted.

## Implemented GAP-010 foundation

- Immutable trusted per-tenant, capability-version concurrency policy metadata with bounded validation.
- Idempotent invocation identity includes tenant, capability/version, run, step, attempt, and forward/compensation kind.
- Migration `012_capability_concurrency.sql` creates policy and slot tables, per-key fencing counter, unique invocation identity, capacity/recovery indexes, forced RLS policies, and conditional runtime-role grants.
- PostgreSQL and in-memory adapters implement reserve, activate + started receipt, renew, complete + release, quarantine + uncertain receipt, reconciliation, and expiry recovery.
- Reaper releases expired reserved slots only when the exact receipt is absent; expired active slots become quarantined.
- Forward execution, resumed forward execution, automatic compensation, startup saga recovery, and operator saga resumption use concurrency governance.
- Reference host fails closed when a concurrency-limited capability lacks a tenant-bound durable store.
- Existing PostgreSQL 16 contention, expiry recovery, quarantine, and operator reconciliation tests remain in the integration suite.

## Hardening changes in this pass

### Heartbeat shutdown synchronization

- Forward execution now tracks the in-flight renewal promise, stops scheduling renewals, awaits the last renewal, and rejects a provider result if lease loss was observed before finalization.
- Compensation uses the same shutdown discipline and stops/awaits the heartbeat before completing or quarantining the slot.
- Added deterministic fake-timer regression tests for both forward and compensation paths. Each test holds a renewal in flight while the provider completes and proves invocation finalization waits for that renewal.

### PostgreSQL tenant and version isolation

- Added real PostgreSQL tests proving two tenants can independently reserve the same capability/version under separate max-concurrency policies.
- Added cross-tenant store mismatch assertions.
- Added capability-version isolation tests proving version 1.0.0 and 2.0.0 have independent capacity.

### Transaction-boundary failure injection

- Added database-trigger fault injection at activation, completion, and quarantine slot transitions.
- Tests assert rollback leaves both sides of each receipt/slot pair unchanged:
  - activation failure leaves no started receipt and retains reserved state;
  - completion failure leaves the started receipt and active slot intact;
  - quarantine failure leaves the started receipt and active slot intact.

### Completion versus reaper race

- Added a concurrent PostgreSQL completion/recovery test for an expired active slot.
- The invariant under test is that the race cannot produce a released slot paired with an uncertain receipt; expiry must resolve to quarantine and preserve capacity.

### Migration privileges and deployment assumptions

- The PostgreSQL integration setup now provisions `ordinatio_app` before migration 012, exercising the migration's conditional grant path.
- Setup checks each required SELECT/INSERT/UPDATE/DELETE privilege immediately after migration 012 and before broad integration-test grants.
- A separate assertion verifies both new tables have RLS enabled and forced and that the runtime role has the required table privileges.
- Production deployment must provision `ordinatio_app` before applying migration 012 for automatic grants. The migration intentionally does not create roles or credentials. If the role is provisioned afterward, an operator must apply the two table GRANT statements manually. Runtime tenant context and RLS remain required regardless of table privileges.

## CI evidence

- CI #468 passed on the pre-hardening implementation head `47b9f6f2e50c0e964a481cb9e0512325e1ef5e42`: typecheck, complete test suite, and production build. PostgreSQL 16 service initialized in the workflow.
- CI #468 is baseline evidence only; it does not validate the hardening commits listed above.
- A new full CI run against the hardening head is required before sign-off. Do not claim the new tests pass until that run completes successfully.

## Remaining review gates

1. Inspect the latest full CI run against the current hardening head, including the PostgreSQL 16 integration suite, typecheck, and production build.
2. Fix any failures and rerun complete CI until green.
3. Review the final diff and test coverage against the accepted four-state lifecycle and invocation-level atomic persistence contract.
4. Keep provider-specific authoritative status/cancellation adapters as a follow-up where a provider can support them; elapsed time or cancellation request alone never proves termination.
5. Durable slot event stream, metrics, and quarantine-age escalation remain operational follow-up work; do not release quarantined capacity to improve availability.
6. Keep PR #17 open until explicit user approval. Never merge without that approval.

## Safety invariants

- Only `released` frees capacity.
- Provider invocation occurs only after successful atomic activation.
- Receipt completion/release and receipt uncertainty/quarantine are transactionally consistent.
- Expiry and grace-period expiry alone never prove provider termination.
- A started/uncertain receipt is never automatically replayed.
- Stale fencing tokens cannot renew or finalize a newer slot.
- Tenant and capability-version limits are independent.
- Per-tenant limits are not provider-global limits.
