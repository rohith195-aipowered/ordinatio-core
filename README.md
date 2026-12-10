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
- CI for typecheck, tests, and build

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

Apply `src/db/migrations/001_execution_store.sql` to a PostgreSQL database, then construct `PostgresExecutionStore` with a `pg.Pool` instance. The caller owns the pool lifecycle.

## Recovery safety

A process can crash after a capability performs an external side effect but before the runtime records success. ORDИNATIO therefore marks such a step `interrupted` and requires reconciliation. It does not automatically retry uncertain side effects.

## Next slice

Add an explicit operator reconciliation API for interrupted steps, then implement durable approval decisions and safe retry semantics using capability idempotency keys.
