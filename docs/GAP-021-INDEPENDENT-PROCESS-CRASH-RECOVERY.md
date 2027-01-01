# GAP-021 — Independent-Process Crash Recovery Acceptance

## Objective

Prove that the existing ORDINATIO Core recovery protocol remains safe across real operating-system process termination and restart. GAP-021 adds acceptance evidence; it must not introduce a second execution state machine, a retry authority, or a provider-side exactly-once claim.

## 021A — Process interruption

A dedicated child Node process connects to PostgreSQL, acquires a run lease, and persists a started capability receipt. It then records one durable fake-provider acceptance and remains alive. The parent test sends SIGKILL to that process, waits for its lease to expire, constructs a fresh PostgreSQL execution adapter and worker, and invokes the existing startup recovery path.

Acceptance:
- The child is a distinct OS process, not a mocked worker or an in-process reconstruction.
- The test waits for the child's explicit ready signal before terminating it.
- The restarted worker reads durable PostgreSQL state rather than child memory.
- The recovered run is interrupted and is not automatically resumed across the uncertain effect boundary.

## 021B — Lease and fencing

After recovery, a replacement worker acquires a new run lease. The former process's token must be rejected for both journal mutation and capability receipt completion. The replacement token is distinct and remains the only valid lease.

Acceptance:
- Stale appendRunEvent is rejected by the store's lease fence.
- Stale completeCapability is rejected by the store's lease fence.
- A replacement lease can be acquired only after the previous lease expires/recovery releases its claim.

## 021C — Uncertain provider outcomes

The child writes a durable fake-provider acceptance before it is killed, while the Core capability receipt remains started. This models a provider accepting a side effect while the worker loses the response before recording completion.

Acceptance:
- The receipt remains started, not falsely completed or failed.
- Recovery marks the step interrupted and records automaticRetry: false.
- The provider acceptance count remains exactly one.
- The normal worker claim path does not select the interrupted step for automatic replay.
- Operator reconciliation remains the route to resolve the uncertainty.

The fake provider is a PostgreSQL acceptance table local to the integration test. It proves the runtime's handling of the lost-response window; it does not prove behaviour of any real provider.

## 021D — Recovery orchestration

The acceptance suite reuses existing Core recovery and compensation authorities. Existing PostgreSQL integration coverage exercises completed-receipt recovery, dependent objective restart, saga recovery under exclusive leases, durable compensation receipts, and uncertain compensation reconciliation. GAP-021 does not duplicate or replace those state machines.

## 021E — End-to-end repeatability

The test runs under the repository's PostgreSQL 16 CI service with TEST_DATABASE_URL, uses a separate child process, and cleans up its isolated run and provider fixture rows. The standard CI gates remain:
- pnpm typecheck
- pnpm test
- pnpm build

## Boundaries and non-claims

- This test proves a controlled SIGKILL and restart against PostgreSQL in CI.
- It does not prove host/kernel failure, network partition behaviour, multi-region failover, or production deployment configuration.
- It does not prove exactly-once external side effects. Provider idempotency and authoritative reconciliation remain required.
- It does not authorize automatic retries for started, uncertain, or otherwise ambiguous receipts.
- Core run state, leases, receipts, journal events, saga compensation, and recovery remain authoritative.
