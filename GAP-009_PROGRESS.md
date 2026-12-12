# GAP-009 Progress Handoff

Last updated: 2026-12-12

## Final repository state

- Repository: https://github.com/rohith195-aipowered/ordinatio-core
- Base branch: `main`
- Status: **Merged and complete**
- PR: [#15](https://github.com/rohith195-aipowered/ordinatio-core/pull/15)
- Merge commit: `10b92e312cc42adad324e093faa9972922fcea42`
- Squash merge title: `Add capability availability and rate admission governance (GAP-009)`
- Working branch `feat/gap-009-capability-governance` is historical; it is not the active working branch.
- No open pull requests were present when this handoff was refreshed.

## Implemented

1. Trusted capability availability states: `enabled`, `degraded`, `disabled`, `unavailable`. Degraded remains executable; disabled/unavailable fail closed.
2. Immutable, versioned capability registrations can declare bounded fixed-window `rateLimit` metadata.
3. Durable tenant/capability/version/window-scoped admission counters:
   - deterministic in-memory adapter for tests/local development;
   - PostgreSQL adapter using atomic upsert and tenant RLS;
   - migration `011_capability_admission.sql`.
4. Admission is checked before provider invocation and before a new capability receipt is started. Rate denial does not create a false uncertain external-effect receipt.
5. The reference host requires a tenant-bound durable admission store when rate-limited capabilities are registered.
6. The same availability and rate governance applies to forward and compensation execution, including automatic saga compensation, startup recovery and operator-authorized resumption.
7. Admission-only compensation denials durably record `admissionBlocked: true` and `providerInvoked: false`, create no new compensation receipt, and support audited operator resumption without fabricating provider reconciliation.
8. Completed compensation receipts are reused without consuming admission again. Uncertain or mismatched receipts still require operator reconciliation.

## Main implementation areas

- `src/core/capability-admission.ts`
- `src/core/capability-registry.ts`
- `src/core/orchestrator.ts`
- `src/core/saga.ts`
- `src/core/recovery.ts`
- `src/core/control-plane.ts`
- `src/core/worker-runtime.ts`
- `src/examples/reference-host.ts`
- `src/db/postgres-capability-admission-store.ts`
- `src/db/migrations/011_capability_admission.sql`
- Related unit, PostgreSQL and integration tests
- `README.md` and `PRODUCT_SPEC.md`

## Validation

- CI run **#397** passed on PR head `c1b53d827748c2780c22c114bb29443471348cbb`.
- Checks: TypeScript typecheck, full unit/integration suite including PostgreSQL 16 integration tests, and production build.
- The PR was squash-merged into `main` at `10b92e312cc42adad324e093faa9972922fcea42`.
- No local test execution is claimed by this handoff.

## Boundaries

- The implemented algorithm is fixed-window rate limiting, not token bucket or rolling-window limiting.
- Availability telemetry and automatic degradation decisions remain host responsibilities.
- Availability and rate policy are trusted host configuration, never planner-provided input.
- The in-memory admission adapter is not suitable for multi-process production enforcement; use PostgreSQL.
- A reset rate window never authorizes replay of an uncertain provider receipt.

## Next architectural gap

The implementation audit identified **GAP-010 — Distributed Capability Concurrency Governance**.

Current run-level worker leases prevent two workers from owning the same run, while GAP-009 rate admission limits calls per time window. Neither limits simultaneously active invocations of one capability version across independent runs and workers.

The current reviewed design is in [`GAP-010_DESIGN.md`](GAP-010_DESIGN.md). It is a design-only artifact at this stage; no GAP-010 implementation code or migration has been added.

Key safety decisions:
- Atomic acquisition must serialize on the trusted per-tenant/capability/version policy row; aggregate `COUNT(*) FOR UPDATE` is not a safe semaphore.
- Both active and quarantined slots consume capacity.
- Lease expiry or elapsed grace time does not prove an external provider operation stopped.
- Receipt transitions and slot transitions require a shared transaction boundary.
- Local fencing cannot stop an already-running external request unless the provider/intermediary enforces fencing or cancellation.
- Tenant-scoped limits are not global provider-wide limits.

## Working protocol

- Preserve tenant isolation, idempotency, receipt semantics, policy/approval, budgets, evidence and saga invariants.
- Do not automatically replay uncertain external effects.
- Do not claim CI or local test results without exact evidence.
- Do not merge a future PR without explicit user approval.

## GAP-010 independent review update (2026-12-12)

- Independent review confirmed that the existing PostgreSQL execution store checks out a separate connection per operation; sequential calls cannot provide atomic receipt/slot transitions.
- The design now distinguishes `reserved` from `active`, so crash recovery can safely release a reservation only when the exact receipt is absent. Active/uncertain provider work remains capacity-consuming.
- Receipt start + slot activation, receipt completion + slot release, and receipt uncertainty + slot quarantine must each be atomic PostgreSQL transactions.
- A tenant-scoped transaction runner is the infrastructure seam; invocation-level atomic operations are the core contract.
- Capability cancellation/status is an optional trusted recovery interface. Abort, timeout, cancellation-request acceptance, and grace expiry alone do not prove termination.
- A declared concurrency policy with no matching durable tenant/version policy row fails closed.
- Contention does not receive a guaranteed retry-after and is never automatically retried.
- The reviewed decisions and updated acceptance gates are in section 15 of `GAP-010_DESIGN.md`.
- This remains documentation-only. PR #16 is still unmerged; GAP-010 runtime implementation and migration 012 have not started.

