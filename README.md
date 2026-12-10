# ORDINATIO Core

**Working company name:** ORDINATIO (provisional; the name can change without changing the architecture).

An objective-to-execution orchestration runtime. Applications express outcomes; the runtime plans work, validates dependencies, gates sensitive actions for approval, invokes capabilities, records execution history, and evaluates whether the outcome was achieved.

## Current engineering slice

- Structured objective and success-criteria contract
- Provider-independent planner and evaluator interfaces
- Execution-plan validation and dependency-cycle detection
- Capability registry and execution context
- Human approval gate for high-risk actions
- Dependency-aware deterministic execution
- Execution-store abstraction with in-memory and PostgreSQL adapters
- Atomic PostgreSQL run-snapshot + event writes
- Append-only, per-run ordered event history
- Crash recovery that marks in-flight capabilities interrupted instead of blindly retrying them
- Operator reconciliation for completed, failed, and explicitly retry-authorized uncertain steps
- Stable per-step idempotency keys exposed to capability adapters
- Resumable execution that restores persisted results, skips completed work, and reevaluates the original objective
- Expiring worker leases with exclusive claims, token-fenced heartbeats, and safe release
- PostgreSQL-backed worker lease coordination across processes
- CI with PostgreSQL 16 integration tests for concurrency, approvals, and leases

## Architecture boundary

```text
Application -> Objective -> Planner -> Validated Plan
                                   -> Approval / Policy
                                   -> Capability Runtime
                                   -> Outcome Evaluation
                                   -> Durable State + Event Journal
```

The core does not depend on a specific model provider, database, UI, or customer workflow. Those are adapters around the execution contract.

## Run locally

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm dev
```

## PostgreSQL setup

Apply migrations `001_execution_store.sql`, `002_approval_decisions.sql`, and `003_worker_leases.sql` in order, then construct `PostgresExecutionStore` with a `pg.Pool` instance. The caller owns the pool lifecycle.

## Recovery safety

A process can crash after a capability performs an external side effect but before the runtime records success. ORDINATIO marks such a step `interrupted` and requires operator reconciliation. A retry is only authorized after an operator confirms that no external effect occurred. The runtime exposes a stable `runId:stepId` idempotency key to capability adapters; adapters should pass it to providers that support idempotency.

After reconciliation, `Orchestrator.resume(runId)` restores persisted successful results, executes only pending steps, and evaluates the original objective. It refuses to resume while any step remains uncertain or unresolved.

## Current limitation

`WorkerRuntime.claimNext()` claims only interrupted runs whose uncertain steps have already been reconciled and whose remaining work is pending. `executeClaim()` hands the lease to `Orchestrator.resume()`, renews it while execution is active, and releases it on completion. The orchestrator validates the lease before resuming and before each capability step, fencing off workers whose lease was lost. Lease expiry permits another worker to claim abandoned work, but operators must still reconcile uncertain in-flight capability effects before retrying them.
