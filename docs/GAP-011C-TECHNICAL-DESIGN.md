# GAP-011C: Recovery Projections and Escalation — Technical Design

Date: 2026-12-13  
Base: `main` at `0ada58d8942bb39478789ac7c1e3c6c4614ba779`  
Branch: `gap-011c-recovery-projections`

## 1. Objective and scope

Build tenant-scoped, rebuildable operational read models from the existing append-only execution journal, consume live transitions through the GAP-011B transactional outbox, and create durable escalation signals for unresolved operational conditions.

This slice answers:

- Which runs have unresolved execution effects?
- Which capability receipts remain started or uncertain?
- Which capability slots remain quarantined, and how long have they been quarantined?
- Which sagas have started but have not reached a terminal lifecycle event?
- Which recovery attempts were explicitly blocked or failed?
- Which configured escalation thresholds have been crossed?

This is an observability and operational-awareness layer. It does not become an execution authority.

## 2. Non-negotiable invariants

1. **Execution state remains authoritative.** Run snapshots, receipts, and capability slots continue to control execution and admission.
2. **Journal remains the historical source.** Projections are derived state and may be discarded and rebuilt from journal rows.
3. **Outbox remains delivery state only.** It is the live change feed; it is not the projection's source of truth during a rebuild.
4. **Tenant isolation is mandatory.** Every projection, escalation policy, and escalation signal is tenant-keyed, protected by forced RLS, and accessed through trusted tenant context.
5. **At-least-once consumption is expected.** Projection application must be idempotent by tenant, run, event ID, and sequence. A projection commit followed by a failed outbox acknowledgement must be safe to replay.
6. **Per-run ordering only.** Apply events in the journal's run sequence. Do not promise global ordering across runs or tenants.
7. **No automatic recovery.** A threshold crossing creates an escalation signal only. It must never call a provider, replay an invocation, release a quarantined slot, or authorize compensation.
8. **No age-based release.** Quarantine age is an escalation dimension, never evidence that provider execution stopped.
9. **Payload minimization.** Projection rows store allowlisted identifiers, lifecycle states, timestamps, and bounded counters. Do not copy raw provider outputs, secrets, arbitrary event payloads, or untrusted error strings into operational projections.
10. **No second event log.** Do not introduce another append-only event stream. Escalations are mutable derived signals with stable identity and explicit open/resolved state.

## 3. Existing implementation facts

- GAP-011A added versioned event envelopes and append-only journal metadata.
- GAP-011B added migration 014 and a transactional outbox row for newly appended journal events. Historical events were intentionally not backfilled.
- `PostgresExecutionOutboxStore.claimOutboxBatch` claims eligible events in per-run sequence order, uses `FOR UPDATE SKIP LOCKED`, and fences acknowledgements/retries with claim generations.
- `PostgresExecutionEventWriter` locks the run row before allocating a sequence and inserts journal plus outbox rows in the caller's transaction.
- The event taxonomy already includes receipt, slot, saga, step, run, and recovery event families.
- Existing recovery paths emit `run.recovered`, `saga.started`, `saga.interrupted`, and saga terminal events. The declared `recovery.started`, `recovery.blocked`, and `recovery.completed` event types are not yet consistently emitted.
- The outbox migration contains no historical backfill. Therefore a new projection cannot assume the first delivered outbox event has sequence 1.

## 4. Proposed data model — migration 015

### 4.1 Tenant recovery policy

Create `ordinatio_recovery_escalation_policies`:

- `tenant_id` primary/unique tenant key.
- Optional thresholds in milliseconds:
  - `started_receipt_after_ms`
  - `uncertain_receipt_after_ms`
  - `quarantined_slot_after_ms`
  - `incomplete_saga_after_ms`
  - `recovery_blocked_after_ms`
- `enabled`, `created_at`, `updated_at`.
- Thresholds are explicitly configured; NULL means that signal type is disabled. Do not invent a universal operational SLA.
- Validate bounds (minimum 1 second, maximum 30 days) and reject invalid values.
- Policy writes are trusted provisioning operations, not user objective input.

### 4.2 Per-run projection checkpoint and summary

Create `ordinatio_recovery_run_projections`, keyed by `(tenant_id, run_id)`:

- `last_event_sequence`, `last_event_id`, `last_event_recorded_at`
- Latest run status and latest saga lifecycle status/attempt
- Counts for unresolved steps, started receipts, uncertain receipts, quarantined slots, incomplete sagas, and blocked recovery attempts
- Earliest unresolved timestamps per condition family
- `projection_version`, `rebuilt_at`, `updated_at`

This row is a materialized operational summary only. It cannot authorize execution, alter a receipt, or change a slot.

### 4.3 Per-subject recovery items

Create `ordinatio_recovery_items`, keyed by `(tenant_id, run_id, item_kind, item_key)`:

- Item kinds: `step`, `receipt`, `slot`, `saga`, `recovery`.
- Current derived state, first unresolved timestamp, last transition timestamp, last event sequence, attempt where applicable, and a minimal allowlisted metadata JSON object.
- Resolved items remain represented or are deterministically removed during rebuild; choose one consistent strategy and test it. Preferred: retain the row with a resolved state/timestamp so the projection is auditable but remains rebuildable.
- No arbitrary event payload is copied into metadata.

### 4.4 Escalation signals

Create `ordinatio_recovery_escalations`:

- Stable deterministic `escalation_key`, tenant/run/item identity, signal kind, opened timestamp, threshold timestamp, observed age, state (`open` or `resolved`), and resolution timestamp.
- Unique constraint on `(tenant_id, escalation_key)`.
- Signal kinds correspond to the configured policy thresholds.
- A repeated evaluation updates the existing open signal; it does not create duplicate alerts.
- When the underlying item resolves, the signal becomes resolved. A later new attempt has a different item identity and may create a new signal.
- This is not an operator acknowledgement or audit record; those belong to GAP-011D.

All new tables use ENABLE + FORCE ROW LEVEL SECURITY and tenant policies. Runtime grants should be least-privilege: SELECT/INSERT/UPDATE for mutable projection and escalation rows, no runtime DELETE. Immutable identity columns are protected by column grants and/or triggers.

## 5. Projection reducer and lifecycle mapping

Implement a pure, deterministic reducer from `ExecutionEvent` to projection changes. It must be independently unit-testable and must ignore fields outside an explicit allowlist.

Minimum lifecycle mapping:

- `step.started` → step running/unresolved.
- `step.succeeded`, `step.failed`, `step.skipped`, `step.reconciled`, `step.retry_authorized` → update/resolve the matching step item according to the event outcome and attempt.
- `receipt.started` → started receipt item.
- `receipt.uncertain` → uncertain receipt item.
- `receipt.completed`, `receipt.reconciled` → resolve the matching receipt attempt.
- `slot.reserved`, `slot.activated`, `slot.quarantined`, `slot.released` → update slot item. Only `slot.released` resolves a slot item; no timer may infer release.
- `saga.started` → open/increment saga attempt.
- `saga.completed`, `saga.failed`, `saga.rejected`, `saga.interrupted` → update saga lifecycle. `saga.interrupted` is not terminal success and remains an unresolved operational condition.
- `recovery.started`, `recovery.blocked`, `recovery.completed` → track explicit recovery attempt state. A blocked recovery remains unresolved until a later completion or explicit policy-defined resolution.
- `run.recovered` updates the run-level recovery summary; it does not by itself clear uncertain receipts or quarantined slots.

Where an event payload is insufficient to disambiguate a terminal state, the reducer must preserve an unresolved/unknown state rather than infer success. Add explicit recovery lifecycle events at the existing recovery workflow boundaries so the projection does not need to guess from generic error text.

## 6. Live consumption and crash consistency

Add a tenant-bound `RecoveryProjectionStore` and PostgreSQL implementation.

Suggested operations:

- `applyOutboxClaim(claim)`: idempotently apply one claimed event.
- `rebuildRunProjection(runId)`: rebuild one run's projection from its complete journal history.
- `evaluateEscalations(now, batchSize)`: create/update/resolve signals using the tenant policy and current projection.
- Read methods for tenant-scoped run summaries, unresolved items, and open escalation signals.

### 6.1 Bootstrap for pre-outbox history

Because migration 014 intentionally does not backfill historical outbox rows, the first outbox event observed for a run may have a sequence much greater than 1.

When a projection checkpoint is absent, bootstrap by locking the run row, reading that run's journal in sequence order through the claimed event's sequence, folding the complete prefix, and committing the projection checkpoint. This must include pre-014 history. Never initialize an empty projection from only the first delivered event.

### 6.2 Idempotency and ordering

- Lock the run row before projection writes, matching the event writer's run-first lock order.
- If the event ID and sequence equal the stored checkpoint, treat it as an already-applied delivery.
- If the incoming sequence is older than the checkpoint, reject/ignore only when the stored event identity proves it is a duplicate; otherwise report projection corruption.
- If a sequence gap exists, rebuild the run projection from the journal rather than skipping events.
- Commit projection updates before acknowledging the outbox claim. If acknowledgement then fails or the process crashes, replay is a no-op because the checkpoint already contains the event.
- Do not hold the outbox claim transaction open while reducing or rebuilding a projection.
- Rebuild and live apply must serialize on the run row and converge to the same projection.

### 6.3 Memory adapter

Provide a deterministic tenant-scoped memory projection adapter for reducer and delivery tests. It must implement the same idempotency, sequence, and tenant-boundary semantics as PostgreSQL.

## 7. Escalation evaluation

Escalation evaluation is a separate scheduled/batch operation; it is not coupled to event append transactions.

- Use the current condition's entry timestamp as the escalation age origin; retain the first unresolved timestamp separately for continuous unresolved age. A receipt transition from started to uncertain resets condition age, while a saga's started-to-interrupted transition preserves the original saga lifecycle age.
- Compare against the tenant's explicit threshold.
- Upsert a stable escalation signal once the threshold is crossed.
- Resolve the signal only when the underlying item reaches an authoritative resolved state.
- A policy change must cause deterministic re-evaluation; lowering a threshold may open a signal immediately, while disabling a threshold may resolve/disable only that signal according to a documented rule.
- Keep age calculations monotonic and test clock-boundary behavior.
- Escalation evaluation never mutates execution state, receipts, slots, or the journal.

## 8. Recovery event instrumentation

Add explicit lifecycle events at existing recovery boundaries:

- `recovery.started` when a recovery attempt has acquired the run lease and begun authoritative inspection.
- `recovery.blocked` when recovery cannot safely proceed due to uncertain/mismatched receipts, unresolved forward effects, missing proof, or unavailable prerequisites.
- `recovery.completed` only after the recovery state transition is durably persisted.

Events must be appended through the existing execution store transaction path, with actor and subject metadata. Do not emit a completion event before the associated run snapshot/receipt state is committed. Do not record provider error bodies, secrets, or raw results.

## 9. APIs and boundaries

- The projection adapter is tenant-bound from verified application context, not tenant IDs supplied in query parameters.
- Read APIs return summaries/items/signals only; they do not return arbitrary event payloads or provider data.
- No operator acknowledge, dismiss, retry, reconcile, or manual close endpoint in GAP-011C. Those are GAP-011D.
- No notification vendor integration, message delivery, webhook, email, Slack, or external broker in this slice.
- No autonomous recovery, provider cancellation, compensation trigger, or capacity release.
- No global cross-tenant dashboard or global ordering.

## 10. Validation contract

Unit tests:
- Pure reducer mappings for every supported event family.
- Unknown/malformed payloads preserve unresolved state and do not infer success.
- Idempotent duplicate event delivery.
- Out-of-order and sequence-gap detection.
- Started → uncertain → reconciled/completed receipt lifecycle.
- Reserved → active → quarantined → released slot lifecycle.
- Incomplete and interrupted saga lifecycle.
- Recovery started/blocked/completed lifecycle.
- Escalation threshold boundary, policy disable/change, idempotent upsert, and resolution.
- Tenant isolation and no cross-tenant projection visibility.

PostgreSQL 16 integration:
- Migration 015, forced RLS, least-privilege grants, immutable identity.
- First live outbox event bootstraps pre-014 journal history correctly.
- Projection commit followed by failed/stale outbox acknowledgement is safe to replay.
- Concurrent projector workers cannot move a run checkpoint backwards or apply events out of order.
- Rebuild while live events arrive converges correctly.
- Escalation policy and signal rows are tenant-isolated.
- Quarantine escalation never changes slot state or receipt status.
- Rollback injection proves projection item, run summary, and escalation changes are atomic.

CI must pass typecheck, full unit suite, PostgreSQL 16 integration, and production build before merge.

## 11. Implementation sequence

1. Finalize the reducer's event-to-item mapping and recovery event payload contract.
2. Add migration 015 and tenant-scoped projection/escalation schema.
3. Implement pure reducer and memory adapter with tests.
4. Implement PostgreSQL bootstrap, idempotent apply, rebuild, and escalation evaluation.
5. Instrument recovery workflows with explicit recovery lifecycle events.
6. Add PostgreSQL race, replay, RLS, rollback, and threshold tests.
7. Update README and open PR for review.

**No implementation code is included in this design commit.** Begin coding only after the contract is reviewed and approved.
