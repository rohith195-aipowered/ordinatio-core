# GAP-010 Progress — Distributed Capability Concurrency Governance

**Status:** Implementation and hardening complete; final review handoff ready; not merged.  
**Implementation PR:** https://github.com/rohith195-aipowered/ordinatio-core/pull/17  
**Branch:** `feat/gap-010-concurrency-governance`  
**Base:** `main` at `10b92e312cc42adad324e093faa9972922fcea42` (GAP-009 merge).  
**Latest code head validated by CI:** `1bf60945df1e88cf199e504a4a716dc93dd66b8a` (reaper policy-lock ordering hardening).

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
- Policy-row locking serializes acquisition and policy updates. Mutations use the documented policy → slot → receipt lock order.
- Reaper releases expired reserved slots only when the exact receipt is absent; expired active slots become quarantined.
- Forward execution, resumed forward execution, automatic compensation, startup saga recovery, and operator saga resumption use concurrency governance.
- Reference host fails closed when a concurrency-limited capability lacks a tenant-bound durable store.
- PostgreSQL 16 coverage includes contention, expiry recovery, quarantine, operator reconciliation, tenant/version isolation, transaction rollback injection, and completion/reaper races.

## Hardening completed

### Heartbeat shutdown synchronization

- Forward execution tracks the in-flight renewal promise, stops scheduling renewals, awaits the last renewal, and rejects a provider result if lease loss was observed before finalization.
- Compensation uses the same shutdown discipline and stops/awaits the heartbeat before completing or quarantining the slot.
- Deterministic fake-timer regression tests hold renewal in flight while the provider completes and prove invocation finalization waits for renewal settlement.

### PostgreSQL tenant and version isolation

- Real PostgreSQL tests prove two tenants can independently reserve the same capability/version under separate max-concurrency policies.
- Cross-tenant store mismatch and receipt lookup are rejected.
- Capability versions `1.0.0` and `2.0.0` have independent capacity.

### Transaction-boundary failure injection

Database-trigger fault injection covers activation, completion, and quarantine transitions. Rollback assertions prove:
- Activation failure leaves no started receipt and retains reserved state.
- Completion failure leaves the started receipt and active slot intact.
- Quarantine failure leaves the started receipt and active slot intact.

### Completion versus reaper race

A concurrent PostgreSQL completion/recovery test for an expired active slot verifies that the race cannot produce a released slot paired with an uncertain receipt. The losing path cannot free capacity.

### Migration privileges and deployment assumptions

- Integration setup provisions `ordinatio_app` before migration 012, exercising its conditional grant path.
- Each required SELECT/INSERT/UPDATE/DELETE privilege is checked immediately after migration 012 and before broad integration-test grants.
- Both new tables are asserted to have RLS enabled and forced, with required runtime-role privileges.
- Production deployment must provision `ordinatio_app` before applying migration 012 for automatic grants. The migration intentionally does not create roles or credentials. If the role is provisioned later, an operator must apply the two table GRANT statements manually. Runtime tenant context and RLS remain required regardless of table privileges.

## CI evidence

- **CI #475** — run ID `49014367185`, commit `40e31b91b303b934840b5a56081cb197b383fd5d`: passed typecheck, full suite (27 files / 177 tests), PostgreSQL 16 integration, and production build.
- **CI #476** — run ID `49014395079`, commit `8c68672c523115e50aeeb0b9af6e966b986e47c7`: passed all workflow steps; 27 files / 177 tests; typecheck, PostgreSQL 16 integration, and production build. This is the full code-hardening validation.
- **CI #477** — run ID `49014563688`, commit `cf3945f7668d86b1d2935132ddddd4ecf6b4bd2f`: passed all workflow steps, including typecheck, tests, PostgreSQL service setup, and production build.
- **CI #480** — run ID `49083675477`, commit `1bf60945df1e88cf199e504a4a716dc93dd66b8a`: passed all workflow steps, including dependency installation, typecheck, full test suite, PostgreSQL 16 integration service, and production build. This validates the deterministic reaper policy-lock ordering fix.
- **CI #468** — run ID `48972495387`, commit `47b9f6f2e50c0e964a481cb9e0512325e1ef5e42`: pre-hardening baseline only; not relied on for the hardening sign-off.

## Final review findings and remaining follow-ups

The implementation review confirms the central safety contract: policy-row serialization, deterministic cross-policy reaper lock ordering, tenant-bound transactions, atomic receipt/slot transitions, conservative expiry handling, and the tested completion/reaper race.

The following are explicit follow-ups, not permission to weaken quarantine:

1. **Provider-specific authoritative recovery adapters:** add status/cancellation integrations only where provider contracts can establish terminal outcome or guaranteed termination. A cancellation request, timeout, local abort, or elapsed time alone is not proof.
2. **Quarantine escalation and observability:** implement durable slot transition history/outbox, metrics, quarantine-age escalation, and operator-facing backlog. The configured `recoveryGracePeriodMs` is persisted as policy/slot metadata, but this slice does not yet use it to emit escalation/alert signals. It must never trigger automatic release.
3. **Operational deployment validation:** apply migration 012 with the runtime role provisioned first, and verify RLS tenant context in the target deployment environment.

## Safety invariants

- Only `released` frees capacity.
- Provider invocation occurs only after successful atomic activation.
- Receipt completion/release and receipt uncertainty/quarantine are transactionally consistent.
- Expiry and grace-period expiry alone never prove provider termination.
- A started/uncertain receipt is never automatically replayed.
- Stale fencing tokens cannot renew or finalize a newer slot.
- Tenant and capability-version limits are independent.
- Per-tenant limits are not provider-global limits.

## Review and merge status

PR #17 is open and mergeable, with no submitted reviews or unresolved inline review threads at the latest check. CI #480 passed on code head `1bf60945df1e88cf199e504a4a716dc93dd66b8a`. No merge has been performed. Keep the PR open until the user completes the final review and explicitly approves merge.
