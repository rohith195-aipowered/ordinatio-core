# GAP-019 — Production Recovery & Operator Operations

## Objective

Connect the existing tenant-scoped recovery projections, transactional outbox, escalation evaluator and operator recovery service to the production host lifecycle. This milestone composes existing Core authorities; it does not add another execution state machine, journal, retry authority or planner.

## 019A — Production projection composition

- Compose `PostgresExecutionOutboxStore`, `PostgresRecoveryProjectionStore` and `PostgresOperatorActionLedger` from the same production PostgreSQL pool and verified tenant identity.
- Expose these adapters through `ProductionHost.stores`.
- Keep the existing execution store and event journal authoritative.
- Reuse the existing migrations; do not create duplicate projection/outbox tables.

## 019B — Outbox projection worker

- Claim bounded, per-run ordered outbox batches using the existing durable claim-generation lease.
- Apply each event through `RecoveryProjectionStore.applyOutboxClaim`.
- Acknowledge only after the projection transaction commits.
- On projection failure, schedule an outbox retry with a bounded safe reason code. Never acknowledge a failed projection.
- Preserve idempotent duplicate delivery and journal-prefix bootstrap for pre-outbox history.
- Keep the worker single-flight within a process; PostgreSQL claims coordinate multiple processes.

## 019C — Escalation evaluation

- Supervise bounded escalation evaluation in the production runtime.
- Use tenant-configured thresholds only. Missing policy means no escalation.
- Escalation signals are read-model output only: they do not execute, retry, reconcile, release slots or authorize compensation.
- Keep evaluation independent of outbox application transactions and report failures without terminating the runtime.

## 019D — Operator recovery integration

- Expose a production factory for `OperatorRecoveryService` using the production execution store, operator action ledger and recovery projection store.
- Require an application-owned `OperatorAuthorizer`; never manufacture permissions in Core or accept operator identity from request payloads.
- Continue to require branded `OperatorContext` values created from verified identity and tenant membership.
- Preserve existing action idempotency, atomic journal/receipt reconciliation and saga resume worker semantics.

## 019E — Production acceptance

Acceptance must cover:
- host composition and same-tenant store wiring;
- projection reconstruction and pre-outbox journal bootstrap;
- duplicate delivery and stale/conflicting event rejection;
- sequence-gap rebuild behavior;
- competing outbox workers and claim-generation fencing;
- tenant isolation for projections, outbox and operator actions;
- escalation opening and resolution;
- operator authorization, idempotent replay and no implicit uncertain-effect retry;
- runtime worker error supervision and graceful shutdown.

## Operational limits

- Projection worker batch size: 1–500; claim lease: 1–600 seconds.
- Escalation evaluation batch size: 1–1000; interval: 1–300 seconds.
- Projection commit always precedes outbox acknowledgement.
- No raw provider payloads or unrestricted provider errors are copied into recovery projections.
- The operator service remains transport-agnostic; HTTP/RPC authentication middleware is application-owned.

## Validation

Run `pnpm typecheck`, `pnpm test`, and `pnpm build`. PostgreSQL integration tests must run with `TEST_DATABASE_URL`; skipped integration tests must be reported. Repository CI does not establish live provider or production deployment validation.
