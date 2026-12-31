# GAP-015F — End-to-end runtime acceptance

## Goal

Validate the connected runtime contract across governed objective submission, capability execution, PostgreSQL-backed run/event persistence, host reconstruction, and safe operational visibility. This milestone adds an acceptance layer over earlier GAP-015 modules; it does not introduce a new execution authority.

## Acceptance scenarios

1. Governed objective execution: a verified tenant/principal submits an objective; Core validates the plan and policy; the capability executes; the evaluator records the outcome.
2. Identity integrity: persisted objective tenant and principal are injected from verified host identity, not caller-controlled submission fields.
3. In-memory composition: a second host instance starts against the same in-memory adapter and can read the previously completed run and journal.
4. PostgreSQL-backed execution: a governed host executes against the real PostgreSQL execution adapter; a newly constructed store and host read the persisted completed run and journal.
5. Tenant isolation: a separate PostgreSQL store/monitor bound to another tenant cannot read the persisted run or event history.
6. Operational visibility: monitoring reports persisted status, progress, and safe event metadata; it does not expose capability input/output payloads or authorize retry.
7. Cursor integrity: a monitor cursor beyond the journal checkpoint is rejected.
8. Worker lifecycle: the production worker starts and stops cleanly against a started host without reporting false errors.
9. Tenant boundary: a host cannot be constructed for a tenant absent from verified identity membership.

## Test locations

- `test/production-runtime-acceptance.test.ts`: deterministic cross-module composition and lifecycle coverage using the in-memory adapter.
- `test/postgres-execution-store.integration.test.ts`: PostgreSQL-backed governed execution, durable journal readback after host/store reconstruction, monitor projection, payload redaction, and cross-tenant read isolation. It runs when `TEST_DATABASE_URL` is configured; CI provisions PostgreSQL 16 and sets this variable.

## Evidence boundary

The PostgreSQL integration test proves database-backed execution and readback through a newly constructed host/store in the same test process and database instance. It does not simulate an operating-system process crash/restart, independently running worker processes, production network/TLS configuration, deployed migration orchestration, the complete model-backed founder-intake workflow, or real external provider side effects.

Production sign-off must additionally verify a real deployment with provisioned migrations, database role and secrets, model gateway, trusted application adapters, and independently running worker processes. Do not infer exactly-once external side effects from these tests.

## Non-goals

- No external provider calls or claims of exactly-once side effects.
- No automatic retry or reconciliation of uncertain effects.
- No model-provider credentials or production secrets in tests.
- No tenant enumeration, global scheduler, hosted dashboard, or deployment provisioning.

## Acceptance command

Run:

- `pnpm typecheck`
- `pnpm test`
- `pnpm build`

The suite must pass without weakening existing tenant, approval, idempotency, receipt, lease, or recovery invariants.
