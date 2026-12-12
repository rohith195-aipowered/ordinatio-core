# GAP-010 — Distributed Capability Concurrency Governance

**Status:** Design decisions approved; implementation in progress in [PR #17](https://github.com/rohith195-aipowered/ordinatio-core/pull/17)  
**Date:** 2026-12-12  
**Base commit:** `10b92e312cc42adad324e093faa9972922fcea42` (GAP-009 merged)

## 1. Problem and boundary

GAP-009 provides trusted capability availability and tenant/capability/version-scoped fixed-window rate admission. The runtime also has per-run worker leases. Neither bounds the number of simultaneous in-flight invocations of one capability version across independent runs and workers.

GAP-010 introduces a durable capability execution-slot primitive for forward and compensation invocations. It is independent of rate admission and per-run leases.

**In scope**
- Trusted per-tenant, capability-version concurrency policy.
- Atomic slot acquisition and idempotent reservation.
- Lease renewal and fencing.
- Release on confirmed terminal outcomes.
- Quarantine and safe recovery for uncertain invocations.
- Forward, automatic compensation, startup recovery and operator-resume integration.
- PostgreSQL concurrency, crash and tenant-isolation tests.

**Out of scope**
- Global provider-wide limits across tenants.
- Token-bucket/rolling-window rate limiting.
- General-purpose scheduling or queue orchestration.
- AI-driven concurrency tuning and provider health monitoring.

The first version enforces a tenant allocation, not a provider-global quota. Tenants with limits of five each can collectively exceed five provider calls. A future global/provider scope must be designed explicitly rather than implied by this tenant-scoped primitive.

## 2. Existing architecture constraints verified on base

- `CapabilityAdmissionStore` currently handles fixed-window rate consumption; `assertCapabilityInvocationAdmitted` checks availability and rate admission.
- `CapabilityRegistration` is immutable/versioned and currently carries optional `rateLimit` metadata.
- `ExecutionStore` owns durable capability receipts and per-run worker leases.
- `PostgresExecutionStore` binds a tenant to a pooled connection, uses RLS context, and performs receipt/run mutations through its own database operations.
- Worker leases are run-scoped and token-fenced. They do not provide capability-level capacity control.
- GAP-009 governance is threaded through forward execution and the automatic, startup-recovery and operator-resume saga paths.

GAP-010 must extend these seams without weakening tenant isolation, receipt/idempotency semantics, approvals, budgets, evidence or saga recovery.

## 3. Trusted concurrency policy

Add optional immutable capability metadata:

```ts
interface CapabilityConcurrencyLimit {
  maxConcurrent: number;
  leaseDurationMs: number;
  recoveryGracePeriodMs: number;
}
```

The exact public type and bounds are implementation decisions to validate against existing timeout and configuration conventions.

Policy is trusted host/registry configuration, never planner input. A policy is scoped to:

`(tenant_id, capability_id, capability_version)`

No policy means no concurrency ceiling and preserves existing behavior. Each capability version has an independent policy and slot population.

Policy changes must serialize with acquisitions on the same policy key. Lowering a limit below current capacity-consuming slots does not revoke existing work: new acquisitions are denied until usage falls below the new limit. Raising a limit takes effect after the policy update commits. Policy deletion/disable semantics must be explicit; the safe default is to stop new reservations while preserving and tracking existing slots, rather than deleting live ownership records.

## 4. Durable data model

Migration `012_capability_concurrency.sql` should follow the repository's actual storage conventions: tenant and run identifiers are `TEXT` in the current admission/execution schema, not assumed UUIDs.

Conceptual tables:

### `ordinatio_capability_concurrency_policies`
- `tenant_id TEXT`
- `capability_id TEXT`
- `capability_version TEXT`
- `max_concurrent INTEGER CHECK (max_concurrent >= 1)`
- trusted lease/recovery configuration
- timestamps
- primary key on tenant, capability and version
- RLS enabled and forced, using `ordinatio.tenant_id`

### `ordinatio_execution_slots`
- stable slot ID
- tenant, capability and version
- run ID and step ID
- attempt number and invocation kind (forward or compensation)
- monotonically increasing fencing token
- state: `active`, `quarantined`, or `released`
- acquisition, lease-expiry, quarantine and release timestamps
- terminal/recovery reason and relevant reconciliation reference

Add a unique idempotency constraint for the logical invocation identity, including tenant, capability/version, run, step, attempt and invocation kind. A repeated acquisition for the same attempt must return its existing valid reservation or its existing non-reusable state; it must never create a second slot.

Use `BIGINT` in PostgreSQL for fencing tokens and represent them as decimal strings in TypeScript/JSON to avoid JavaScript integer precision loss.

Both `active` and `quarantined` slots consume capacity. Only a `released` slot frees capacity. Keep terminal slot records for auditability; do not delete them as the normal release mechanism.

## 5. Atomic acquisition protocol

A `SELECT COUNT(*) ... FOR UPDATE` aggregate is not a safe semaphore: it does not serialize the absence/count of matching slot rows.

Use the existing policy row as the per-key serialization point. Every acquisition and policy mutation for a configured key must lock that same row.

Within one database transaction:

1. Establish and verify the trusted tenant context.
2. Select the exact policy row `FOR UPDATE`. No policy row means no configured ceiling; return an explicit ungoverned result without creating a slot.
3. Look up the logical invocation identity. If a reservation already exists, return it only if it remains valid for this attempt; do not allocate another.
4. Count slots in `active` or `quarantined` state for this tenant/capability/version.
5. If the count is at or above `max_concurrent`, deny with a bounded retry hint. Do not invoke the provider.
6. Allocate the next per-key fencing token atomically while holding the policy lock (for example, a counter on the policy row).
7. Insert the active slot with the attempt identity and lease expiry.
8. Commit and return the slot ID/token.

The policy-row lock serializes all contenders for the same key, including when no slot rows exist. RLS and explicit tenant predicates both apply. All code paths that update policy or slot state must use the same lock order to avoid deadlocks.

## 6. Admission ordering and failure windows

For a governed invocation:

`availability → reserve concurrency slot → consume rate admission → begin durable receipt → invoke provider`

Rationale:
- Availability fails closed before reserving capacity.
- Slot reservation bounds the number of admitted in-flight attempts.
- If rate admission denies, release the reservation because no receipt/provider invocation has begun.
- If receipt creation fails before provider invocation, release the slot.
- Only after both governance checks and durable receipt start may the provider be invoked.

A rate counter may conservatively consume quota if a later receipt-start operation fails; this is safe but can waste quota. Do not refund rate admission unless a separate atomic/idempotent refund protocol is designed.

For capabilities without a concurrency policy, preserve the existing GAP-009 behavior.

## 7. Lease renewal and fencing

Renewal is conditional on slot ID, tenant, attempt identity, fencing token, `active` state and an unexpired lease. Use database time, not worker clocks.

A failed renewal means the worker has lost local slot ownership. It must:
- abort/cancel the provider operation where the adapter supports cancellation;
- stop attempting to publish a successful current result;
- persist/retain an uncertain receipt and quarantine the slot when possible;
- never let a stale token renew, release, or finalize a newer reservation.

Fencing guarantees are bounded by the enforcement point. ORDINATIO can fence its own database writes. It cannot stop an already-running external request unless the provider or a trusted intermediary validates the fencing token or supports cancellation. Most external APIs do not accept arbitrary fencing tokens; therefore the runtime must not claim universal provider-side fencing.

## 8. Release and receipt consistency

A slot is released only after a definite terminal outcome:
- provider success durably recorded;
- definite provider failure durably recorded; or
- authoritative cancellation/termination or reconciliation establishes that the operation is no longer in flight.

A timeout, lost worker, lost response, expired lease or elapsed grace period is not proof of termination.

Receipt completion and slot release must share one transaction boundary. Likewise, marking a receipt uncertain and moving its slot to quarantine must be atomic. The current `ExecutionStore` and Postgres adapter own receipt persistence; the implementation must introduce a transaction-sharing seam (for example, a scoped PostgreSQL transaction unit-of-work passed to receipt and slot operations) rather than performing two independent commits and claiming atomicity.

The same principle applies to journal events. Persist the slot transition and its audit event atomically where possible. If events are published outside the database transaction, use a transactional outbox; do not make an uncoordinated second write and call it durable audit.

## 9. Recovery and quarantine

Use the state machine:

```
active
  └─ lease expires / ownership is lost
       ↓
quarantined (still consumes capacity)
  ├─ authoritative completion/cancellation/reconciliation
  │    ↓
  │  released
  └─ still uncertain
       └─ remains quarantined; escalate for reconciliation
```

A reaper may mark an expired active slot `quarantined` and record the transition. It must not release capacity merely because a grace period elapsed.

The grace period is an escalation threshold: after it, surface the slot for reconciliation/alerting. It is not proof that the provider stopped. Safe release requires one of:
- provider-authoritative status confirms terminal completion/failure;
- provider cancellation is acknowledged and its contract guarantees termination;
- an adapter-enforced hard execution bound has elapsed and its semantics are demonstrably authoritative;
- an authenticated operator reconciles the external outcome with an auditable reason.

If none is available, quarantine may persist indefinitely and capacity may remain unavailable. This is an intentional safety trade-off, not a leaked slot to reclaim blindly. Recovery must never automatically replay an uncertain provider operation.

A race between completion and reaper must serialize on the slot row and receipt/transaction boundary. Whichever terminal transition wins must leave one consistent receipt/slot state; stale transitions are rejected.

## 10. Forward and compensation integration

Expose one shared capability-invocation governance path that composes:
- trusted availability;
- optional concurrency reservation;
- existing fixed-window rate admission.

Use it for:
- normal forward invocation and resumed forward execution;
- automatic compensation after forward failure;
- startup saga recovery;
- operator-authorized compensation resumption.

Completed receipts are reused without acquiring a new slot or consuming rate admission again. An admission-only denial must occur before a new provider receipt is started and must retain the existing safe-resumption semantics from GAP-009.

Do not put separate, subtly different semaphore implementations in the orchestrator and saga code.

## 11. Observability

Record durable transitions for reservation, denial, renewal, quarantine, release and reconciliation, including tenant, capability/version, run/step/attempt, invocation kind, slot ID, fencing token, reason and timestamps.

Expose at minimum:
- active and quarantined capacity versus configured limit;
- acquisition denials/contention;
- lease renewal failures;
- expired-to-quarantined counts;
- quarantine age and reconciliation backlog;
- release/reconciliation reasons.

Avoid unbounded-cardinality metric labels such as run IDs or slot IDs; keep those in structured logs/events.

## 12. Acceptance criteria

1. Independent PostgreSQL workers racing for a key never exceed its capacity-consuming slot limit.
2. A configured limit is tenant-isolated and capability-version-specific.
3. Repeated acquisition for the same invocation attempt is idempotent.
4. Concurrent policy changes and acquisitions serialize correctly.
5. Both active and quarantined slots consume capacity.
6. Expiry alone never frees capacity.
7. Stale tokens cannot renew, release or finalize slots.
8. Receipt completion/release and uncertain/quarantine transitions are transactionally consistent.
9. Forward and every compensation path use the same governance mechanism.
10. Rate and concurrency limits bind independently; rate denial releases a pre-provider reservation.
11. A worker crash cannot silently authorize overlap or automatically replay an uncertain provider operation.
12. Tests cover the completion/reaper race, provider cancellation/status semantics, tenant isolation, version isolation, and real PostgreSQL 16 contention.
13. Existing GAP-007/008/009 tests and invariants remain green.

## 13. Implementation sequence

1. Finalize the storage transaction seam and slot/policy contracts.
2. Add migration 012 with RLS, indexes, constraints and per-key token counter.
3. Implement a deterministic in-memory adapter for unit tests and a PostgreSQL adapter for production.
4. Prove atomic acquisition/idempotency/policy-update behavior under real PostgreSQL contention.
5. Implement renewal, terminal release, quarantine and reconciliation transitions.
6. Integrate atomic receipt/slot finalization through a shared transaction boundary.
7. Wire the shared admission path into forward and all compensation/recovery paths.
8. Add reaper, observability and operator reconciliation surfaces.
9. Run full typecheck, unit/integration suite, PostgreSQL 16 integration and production build.
10. Update `PRODUCT_SPEC.md`, README and a GAP-010 progress handoff with exact CI evidence.

## 14. Explicit unresolved decisions before implementation

These are design gates, not details to guess during coding:

- The exact transaction abstraction shared by `PostgresExecutionStore`, receipt persistence and the slot adapter.
- Whether cancellation/status lookup is part of the base capability adapter contract or an optional recovery interface.
- Which provider adapters can establish authoritative termination, and which may remain quarantined pending operator action.
- Whether a configured policy row is sufficient feature activation (recommended) or an additional feature flag is required.
- The public retry-hint semantics for contention and quarantined capacity.
- The exact bounded policy values and migration rollback/forward-compatibility strategy.

**Safety invariant:** A concurrency slot is reusable only when the prior invocation is known to be terminal. Lease expiry and elapsed time alone never establish that fact.

## 15. Independent architecture review — decisions required by implementation

The implementation review of `main` confirms that receipt persistence and slot governance cannot safely be composed by calling the current store methods one after another. `PostgresExecutionStore` checks out its own connection per operation, while rate admission is a separate atomic operation. The current `ExecutionContext` also exposes an optional abort signal, but the forward execution path does not currently pass a worker-owned signal into the capability call. These are concrete integration constraints, not merely adapter details.

The following decisions close the design gates for the first implementation.

### 15.1 Slot lifecycle distinguishes reservation from provider execution

Use four states:

- `reserved`: capacity has been claimed, but no receipt exists and the provider has not been called.
- `active`: the started receipt and slot were committed atomically; the provider may have been invoked.
- `quarantined`: the provider outcome or termination is uncertain; capacity remains consumed.
- `released`: authoritative terminal outcome is recorded; capacity is free.

Both `reserved`, `active`, and `quarantined` consume capacity. Only `released` frees capacity.

This distinction closes the crash window between slot acquisition and receipt creation. The provider invocation contract is strict: no provider call may occur before the transaction that atomically changes the slot from `reserved` to `active` and inserts the `started` receipt commits. A reaper may release an expired `reserved` slot only after confirming that no receipt exists for its exact invocation identity. It must never apply this absence-based rule to an `active` or `quarantined` slot.

### 15.2 PostgreSQL transaction boundary

Use a tenant-scoped transaction runner that checks out one connection, sets `ordinatio.tenant_id` on that connection, begins a transaction, and passes a transaction-scoped query client to the operation. It must reset tenant context and release the connection only after commit/rollback and cleanup have completed.

The core persistence contract should expose invocation-level atomic operations rather than asking the orchestrator to coordinate separate store calls:

- reserve a slot idempotently;
- atomically activate that reservation and insert the started receipt;
- atomically complete the receipt and release the slot;
- atomically mark the receipt uncertain and quarantine the slot;
- atomically reconcile a receipt and release the slot only for an authoritative terminal outcome.

The PostgreSQL implementation must execute each paired transition in one transaction. A shared transaction runner is the infrastructure seam; receipt/slot atomicity is the domain contract. Do not introduce a generic cross-store distributed transaction abstraction.

Use one documented lock order for all mutations: policy row, slot row, receipt row, then run/event rows when required. Code paths must not acquire these in reverse order. Policy updates and slot acquisition serialize on the policy row.

### 15.3 Ordering with rate admission and budgets

For a governed invocation:

`availability → reserve slot → rate admission → budget reservation → atomic receipt/slot activation → provider invocation`

- A rate or budget denial releases a still-`reserved` slot; no receipt exists and the provider has not been called.
- If the process crashes after rate admission but before activation, the expired reservation can be released after exact receipt-absence verification. The rate unit may be conservatively consumed; no refund protocol is added in this milestone.
- The provider is invoked only after activation commits.
- If receipt/activation fails, no provider call is allowed and the reservation is released when safely possible.
- A completed receipt is reused without a new slot or rate admission.
- An existing started/uncertain receipt never starts another provider invocation.

### 15.4 Recovery adapter contract

Do not make cancellation/status methods mandatory on every capability implementation. Add an optional, trusted recovery interface for adapters that can establish provider state. It must return a typed result that distinguishes at least:

- authoritative terminal success;
- authoritative terminal failure;
- cancellation acknowledged with a documented guarantee that execution has stopped;
- still running;
- unknown/unavailable.

A generic HTTP 202, accepted cancellation request, timeout, local abort, or elapsed grace period is not terminal proof. Adapters without authoritative recovery support remain quarantined until authenticated operator reconciliation. The runtime must not automatically replay the uncertain operation.

Pass the worker-owned `AbortSignal` through `ExecutionContext` to the capability. Abort is a cooperative stop request, not proof of provider termination and not grounds to release a slot.

### 15.5 Policy activation and drift

A capability registration with `concurrencyLimit` requires a tenant-bound durable concurrency store and a matching persisted policy row for the exact capability version. Missing or mismatched policy is a configuration error and fails closed; it must not silently fall back to ungoverned execution.

A registration without `concurrencyLimit` retains current ungoverned behavior. Policy rows are provisioned/updated only by trusted host administration, never by planner input. Disabling/deleting a policy blocks new reservations while preserving existing slot records and recovery obligations.

### 15.6 Contention response

Return a distinct `concurrency_limited` execution error and do not automatically retry. Do not promise a `retryAfterMs`: active leases can expire into quarantine, so their expiry does not predict when capacity becomes reusable. A caller may retry a later objective attempt under existing authorization and idempotency rules; it must not cause automatic replay of an existing uncertain receipt.

### 15.7 Initial bounds and compatibility

Use bounded trusted configuration: `maxConcurrent` 1–1,000; `leaseDurationMs` 5,000–600,000; `recoveryGracePeriodMs` 0–86,400,000. Validate safe integers and reject invalid values at registration and persistence boundaries. These are operational guardrails, not promises that a lease or grace period ends provider execution.

Migration `012` is additive. Existing registrations without concurrency policy and existing receipt rows retain their current semantics. Rollback must not drop slot/policy data while any non-released slot exists; operational rollback is forward-compatible code rollback, not destructive schema reversal.

### 15.8 Revised acceptance gates

In addition to section 13:

- A `reserved` slot is released after crash only when its exact receipt is absent; an `active` slot is never released on receipt absence.
- Slot activation and receipt insertion are one transaction.
- Receipt completion and slot release are one transaction.
- Receipt uncertainty and slot quarantine are one transaction.
- Provider invocation is impossible before successful activation.
- Local abort and lease expiry never release capacity.
- Declared concurrency policy with missing/mismatched durable policy fails closed.
- Forward, compensation, startup recovery, and operator resume share the same invocation coordinator.
- PostgreSQL tests inject failures at every boundary between reservation, rate admission, budget reservation, activation, provider invocation, and finalization.

## 16. Implementation tracking

Implementation is proceeding on `feat/gap-010-concurrency-governance` in [PR #17](https://github.com/rohith195-aipowered/ordinatio-core/pull/17). The implementation handoff and validation state are tracked in `GAP-010_PROGRESS.md`. This design document remains the normative protocol; implementation must preserve its four-state lifecycle and atomic receipt/slot transitions.
