# GAP-015F — End-to-end runtime acceptance

## Goal

Validate the connected runtime contract across governed objective submission, capability execution, durable run/event state, worker lifecycle, restart composition, and safe operational visibility. This milestone adds an acceptance layer over earlier GAP-015 modules; it does not introduce a new execution authority.

## Acceptance scenarios

1. Governed objective execution: a verified tenant/principal submits an objective; Core validates the plan and policy; the capability executes; the evaluator records the outcome.
2. Identity integrity: persisted objective tenant and principal are injected from verified host identity, not caller-controlled submission fields.
3. Restart continuity: a second host instance starts against the same backing store and reads the previously completed run and journal.
4. Operational visibility: monitoring reports persisted status, progress, and safe event metadata; it does not expose capability input/output payloads or authorize retry.
5. Cursor integrity: a monitor cursor beyond the journal checkpoint is rejected.
6. Worker lifecycle: the production worker starts and stops cleanly against a started host without reporting false errors.
7. Tenant boundary: a host cannot start for a tenant absent from verified identity membership.

## Test boundary

The deterministic cross-module acceptance test uses the in-memory execution adapter. It verifies composition and API contracts across host, Core, worker, and monitor, including a host restart against the same adapter instance. It does not prove PostgreSQL process-restart durability, real pool/TLS behavior, migrations, multi-process lease arbitration, or the full model-backed founder-intake path.

Those database properties remain covered by the repository's PostgreSQL integration suites and must be treated as separate deployment acceptance evidence. Production sign-off must run CI with TEST_DATABASE_URL configured and separately verify the real host with provisioned migrations, database role, secrets, model gateway, and trusted application adapters.

## Non-goals

- No external provider calls or claims of exactly-once side effects.
- No automatic retry or reconciliation of uncertain effects.
- No model-provider credentials or production secrets in tests.
- No tenant enumeration, global scheduler, hosted dashboard, or deployment provisioning.

## Acceptance command

Run pnpm typecheck, pnpm test, and pnpm build. The suite must pass without weakening existing tenant, approval, idempotency, receipt, lease, or recovery invariants.
