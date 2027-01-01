# GAP-020 — Production Operator Recovery Runtime & PostgreSQL Acceptance

## Objective

Complete the production operator-recovery lifecycle by composing the existing durable saga-resume worker with trusted Core dependencies, supervising it in the production runtime, and adding PostgreSQL-backed acceptance for the recovery projection/outbox boundary. This milestone must reuse the existing execution store, operator ledger, event journal, receipts, leases, and Core saga compensation authority.

## 020A — Trusted production composition

- Expose the exact capability registry, policy engine, approval gate, lease policy, and optional admission/concurrency/availability dependencies already used by the reference host as a read-only trusted composition object.
- Compose `OperatorSagaResumeWorker` from the production execution store, tenant-scoped operator action ledger, those host-owned dependencies, and the verified host tenant.
- Reject mismatched execution/ledger/worker tenant identities.
- Do not accept registry, policy, approval, or tenant authority from founder/operator request payloads.
- Preserve the worker's operation lease and Core run lease/receipt fencing.

## 020B — Supervised runtime lifecycle

- Add a bounded, single-flight polling loop for accepted operator saga-resume operations.
- Use a host-configured worker identity with a dedicated suffix.
- Bound polling interval and batch size; report failures through the existing runtime error observer.
- Continue supervising after an individual tick failure.
- Stop scheduling new work, await the in-flight operator-resume tick, then close the production host/pool.
- Reject mismatched operator ledger tenant identity at runtime construction.

## 020C — PostgreSQL outbox/projection acceptance

- Prove competing PostgreSQL outbox workers cannot both claim the same live delivery.
- Prove claim-generation fencing rejects stale acknowledgements after a claim is reclaimed.
- Prove projection commit precedes acknowledgement and duplicate delivery is idempotent.
- Prove projection reconstruction from the durable journal.
- Prove sequence gaps are rejected rather than silently advancing the projection.
- Keep tests tenant-scoped and clean up test-owned runs.

## 020D — Operator saga-resume acceptance

- Exercise the durable accepted-operation lifecycle against PostgreSQL: admission, operation claim, operation lease, result persistence and replay/status visibility.
- Prove stale worker generations cannot complete a reclaimed operation.
- Prove interrupted or non-terminal compensation remains blocked for recovery and does not become a successful operation.
- Prove a completed operation requires an operation-correlated durable `saga.completed` event.
- Prove provider uncertainty remains governed by existing Core receipts/reconciliation; no new automatic retry authority is introduced.
- Keep operator authorization in the application-owned authorizer and use verified branded operator contexts.

## 020E — Full validation

Run:
- `pnpm typecheck`
- `pnpm test`
- `pnpm build`

PostgreSQL acceptance must execute with `TEST_DATABASE_URL`; report any skipped database tests. CI success is not live deployment validation. Do not claim independent-process crash recovery, live provider side-effect safety, or production deployment readiness unless those are separately exercised.

## Architecture boundaries

- Core remains the only authority for execution, compensation, policy, approvals, receipts, leases, recovery and terminal completion.
- The operator ledger stores idempotency and operation bookkeeping; it is not a second execution state machine.
- Recovery projections remain rebuildable read models.
- Outbox delivery remains at-least-once; consumers must remain idempotent.
- Operator identity and permissions remain application-owned.
- Uncertain external effects must be reconciled, never blindly replayed.

## Known limitations to report honestly

The PostgreSQL integration tests exercise real database transactions and concurrent claims within the test process. They do not by themselves prove separate operating-system process crash/restart, deployed infrastructure configuration, or live external provider behaviour.
