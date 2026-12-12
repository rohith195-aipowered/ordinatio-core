# GAP-010 Progress — Distributed Capability Concurrency Governance

**Status:** Implementation in progress; not merged.  
**Implementation PR:** https://github.com/rohith195-aipowered/ordinatio-core/pull/17  
**Branch:** `feat/gap-010-concurrency-governance`  
**Base:** `main` at `10b92e312cc42adad324e093faa9972922fcea42` (GAP-009 merge).

## Implemented in this slice

- `CapabilityConcurrencyLimit` and immutable per-version `concurrencyLimit` registry metadata with bounded validation.
- Four-state slot lifecycle: `reserved`, `active`, `quarantined`, `released`.
- Idempotent invocation identity includes tenant, capability/version, run, step, attempt, and forward/compensation kind.
- PostgreSQL migration `012_capability_concurrency.sql` with tenant RLS, policy-row serialization, durable slot rows, unique invocation identity, and BIGINT fencing tokens.
- Tenant transaction runner with transaction-local RLS context.
- PostgreSQL and in-memory adapters for reserve, activate + started receipt, renew, complete + release, quarantine + uncertain receipt, reconciliation, and expiry recovery.
- Reaper releases expired `reserved` slots only when the exact receipt is absent; expired `active` slots become `quarantined`. WorkerRuntime invokes it during startup recovery and before each claim cycle.
- Forward orchestrator and resumed forward execution reserve before rate/budget admission and atomically activate before provider invocation.
- Automatic compensation, startup saga recovery, and operator saga resumption receive the same concurrency store.
- Forward and compensation provider execution renews the slot lease; loss of renewal aborts local execution and quarantines the slot.
- PostgreSQL execution-store operator reconciliation updates the receipt and quarantined slot in one transaction.
- Reference host validates the tenant-bound concurrency store and fails closed if a registered capability declares concurrency but no store is configured.
- Unit tests and PostgreSQL 16 integration tests added.

## Safety invariants

- Only `released` frees capacity.
- Provider invocation occurs only after successful atomic activation.
- A started/uncertain receipt is never automatically replayed.
- Timeout, cancellation request, local abort, lease expiry, and grace expiry do not establish provider termination.
- Stale fencing tokens cannot renew or finalize a newer slot.
- Policy absence or disablement blocks new reservations; existing active work can continue renewing while its slot remains valid.
- Per-tenant limits are not provider-global limits.

## Validation

- CI run #415 and #423 exposed escaped-newline source errors; those were corrected.
- CI run #430 exposed lifecycle typing and test placement issues; those were corrected.
- CI run #438 exposed memory receipt typing; that was corrected.
- CI run #442 exposed receipt-attempt typing; that was corrected.
- CI run #444: TypeScript typecheck passed; tests exposed two issues — memory receipt lookups still used an unscoped legacy key, and migration grants assumed the application role already existed. Both were corrected: all memory receipt transitions now use tenant/key/attempt identity, and migration 012 conditionally grants privileges only when `ordinatio_app` already exists.
- CI run #450 passed: TypeScript typecheck, all 170 tests across 27 files (including PostgreSQL 16 integration), and production build. This run validated the reaper and initial atomic forward reconciliation tests.
- CI run #453 passed typecheck but found a test expectation mismatch on duplicate compensation reconciliation: the implementation correctly rejected a second reconciliation because the slot was already released; the test expected an earlier receipt-state error. The assertion was corrected to match the slot-state invariant; latest CI is pending.
- Do not claim full CI success until the current run completes. No local test execution is claimed.

## Remaining work / review gates

1. Complete and inspect CI #463, including PostgreSQL 16 integration tests and production build.
2. Add further fault-injection coverage for crashes between each admission boundary and policy-update contention; current coverage proves expired reservation recovery, active-slot quarantine, concurrent PostgreSQL acquisition, and atomic operator reconciliation.
3. Integrate provider-specific automated status/cancellation adapters; the initial implementation remains operator-reconciliation-only when termination cannot be authoritatively proven.
4. Add durable slot event journal/metrics and escalation reporting for quarantined slots; the current slot table preserves state/timestamps but not a separate append-only slot event stream.\n5. Review migration privileges and deployment/rollback notes against the production database role strategy.
6. Keep PRODUCT_SPEC/README and this handoff current as review work progresses.

Never merge without explicit user approval.
