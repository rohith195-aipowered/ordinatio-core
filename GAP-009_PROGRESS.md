# GAP-009 Progress Handoff

Last updated: 2026-12-12

## Repository state
- Repository: https://github.com/rohith195-aipowered/ordinatio-core
- Base: `main` (GAP-008 merged at `2c1b45e448cdbe5b2d098e0ee7a859ae07d76f03`).
- Working branch: `feat/gap-009-capability-governance`.
- Scope: trusted capability availability and tenant-scoped fixed-window rate admission.
- Keep the PR open until the user explicitly approves merge.

## Implemented in this slice

1. `src/core/capability-admission.ts`
   - Availability states: enabled, degraded, disabled, unavailable.
   - Bounded fixed-window rate-limit contract.
   - Deterministic memory admission adapter for tests/local development.
2. `src/core/capability-registry.ts`
   - Optional trusted `rateLimit` metadata on immutable versioned capability registrations.
   - Validates limits and freezes the stored policy metadata.
3. `src/core/orchestrator.ts`
   - Checks trusted availability and consumes a rate-limit admission before provider invocation.
   - Degraded capabilities remain usable; disabled/unavailable fail closed.
   - Throttling is classified as `rate_limited` with a retry-after duration.
   - Admission occurs before a new capability receipt is started, so a denied admission cannot leave a false uncertain external-effect receipt.
4. `src/db/migrations/011_capability_admission.sql`
   - Tenant-RLS-protected fixed-window counters, keyed by tenant, capability, version, and window.
5. `src/db/postgres-capability-admission-store.ts`
   - Atomic PostgreSQL upsert shared across workers/processes.
   - Rejects tenant mismatch and rate-policy mutation within an active window.
   - Awaits tenant-context reset before releasing a pooled connection.
6. `src/examples/reference-host.ts`
   - Accepts trusted availability resolver and tenant-bound durable admission store.
   - Requires a durable store when any registered capability declares a rate limit.
7. Tests:
   - Memory admission window, tenant/version/window isolation, policy mutation, and validation.
   - Orchestrator availability, degraded mode, and provider non-invocation after rate rejection.
   - PostgreSQL concurrent quota, policy mutation, and tenant isolation coverage.
8. README and PRODUCT_SPEC updated.

## Explicit boundaries / follow-up review
- Fixed-window rate limiting is the implemented algorithm; it is not a token bucket or rolling-window limiter.
- Capability admission now governs both forward and compensation invocations. The saga path applies the trusted availability resolver and durable rate ledger after policy/approval but before starting a new compensation receipt. Completed receipts are reused without another quota consume.
- Admission-only denials append `saga.compensation.interrupted` with `admissionBlocked: true` and `providerInvoked: false`, create no compensation receipt, and are surfaced in the saga lifecycle. The control plane permits explicit operator resumption from this state without inventing a provider reconciliation; uncertain provider receipts still require the existing operator reconciliation flow.
- The same dependencies are threaded through automatic orchestrator compensation, startup saga recovery, operator resume, and the reference host/worker composition root.
- Degraded is an allowed execution state; availability telemetry/automatic degradation decisions remain host responsibilities.
- Availability is supplied by a trusted host callback, never by planner output.
- Memory admission is not suitable for multi-process production enforcement; use PostgreSQL.
- Do not automatically replay uncertain receipts because a rate-limit window has reset.

## Validation
- CI #396 passed on code/test head `c23404993aed28bd3210d7f6620bc3e1ef30ef1f`: typecheck, full unit/integration suite including PostgreSQL 16 integration, and production build.
- Tests cover disabled/unavailable compensation, quota exhaustion before receipt creation, safe operator resumption after a fixed-window reset, completed-receipt reuse without a second quota consume, automatic orchestrator compensation wiring, startup saga recovery, rejection without an authenticated operator identity, and rejection of lifecycle-only admission-block claims without the matching durable compensation event.
- Admission-only retries require the latest matching `saga.compensation.interrupted` event, `providerInvoked: false`, matching failed step, and a receipt that is absent or safely reconciled/completed with matching payload hash. Uncertain or mismatched receipts still require operator reconciliation.
- Admission-only retries record the authenticated operator identity in the control-plane event journal.
- Earlier CI attempts caught exact-optional-property/callback-variance type errors and an incomplete admission-block test fixture; these were corrected before CI #396 passed.
- No local test execution is claimed.

## Next architectural gap — GAP-010

The implementation audit identified **GAP-010 — Distributed Capability Concurrency Governance**. The reviewed protocol is documented in [PR #16](https://github.com/rohith195-aipowered/ordinatio-core/pull/16) and its [design document](https://github.com/rohith195-aipowered/ordinatio-core/blob/docs/gap-010-concurrency-design/GAP-010_DESIGN.md).

Implementation is underway in [PR #17](https://github.com/rohith195-aipowered/ordinatio-core/pull/17), with current status and validation evidence in [GAP-010_PROGRESS.md](https://github.com/rohith195-aipowered/ordinatio-core/blob/feat/gap-010-concurrency-governance/GAP-010_PROGRESS.md). The implementation branch contains the four-state slot lifecycle, durable tenant-scoped concurrency policy, atomic receipt/slot transitions, forward and compensation wiring, worker reaping, and PostgreSQL 16 integration coverage. It remains unmerged pending review and explicit user approval.

## Working protocol
- Preserve tenant isolation, idempotency, receipt semantics, policy/approval, budgets, evidence and saga invariants.
- Do not merge without explicit user approval.
