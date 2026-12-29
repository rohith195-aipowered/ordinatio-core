# GAP-015C — Durable production execution worker

## Goal

Keep eligible Core execution moving while the founder's application session is closed, using a deployment-owned worker process. This milestone adds the long-running worker lifecycle; it does not introduce a second queue or execution authority.

## Design

`ProductionExecutionWorker` polls a started, tenant-scoped production host through `host.executeNext()`:

- One in-flight poll/execution path per worker instance; no overlapping ticks.
- Bounded batch size (default 5, maximum 100) and bounded polling interval (default 1 second, 100 ms–60 seconds).
- Empty queues and transient failures return to the polling loop.
- Errors are surfaced through a required host callback; callback failures do not terminate the durable worker.
- Graceful stop prevents new claims, wakes an idle poller, and waits for the current `executeNext` call.
- No in-memory work is treated as durable. PostgreSQL run state, capability receipts, worker leases, fencing, and Core recovery remain authoritative after process restart.

## Deployment contract

1. Apply the repository migrations separately.
2. Start the verified tenant's production host and await its startup recovery.
3. Construct one worker per process using that host, its configured worker identity, and an operational error handler.
4. Call `start()` after host startup; call and await `stop()` during graceful shutdown.
5. Run multiple replicas only with distinct worker IDs. Core leases and store fencing arbitrate concurrent claims.

The worker is tenant-scoped because its host is tenant-scoped. It does not enumerate tenants, create authentication identities, bypass Core policy, or start an untrusted global scheduler. The deployment remains responsible for trusted identity provisioning, process supervision, secrets, migrations, and health monitoring.

## Deliberate boundaries

- This worker processes resumable forward runs exposed by `host.executeNext()`; it does not replace the separate intake-submission reconciliation scheduler or operator saga-resume worker.
- It does not force-abort an in-flight capability during shutdown. Core lease expiry and startup/poll-cycle recovery govern interrupted work.
- It does not claim exactly-once external side effects. Capability receipts, idempotency, reconciliation, and provider-specific guarantees remain necessary.
- It is a library worker loop, not a hosted cron service or deployment.

## Acceptance

- Polling is sequential and batch-bounded.
- Empty polls wait; failures are reported and do not permanently stop polling.
- Stop prevents new work and waits for in-flight execution.
- Duplicate starts and invalid configuration fail closed.
- Typecheck, complete test suite, and production build pass.
