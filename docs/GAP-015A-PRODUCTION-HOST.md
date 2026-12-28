# GAP-015A — Production host composition and configuration

## Scope

GAP-015A adds a production composition root around the existing governed Core reference host. It does not replace Core's policy, approval, plan validation, durable execution, leases, receipts, or recovery behavior.

## Runtime composition

`startProductionHost`:

1. Loads and validates explicit environment configuration.
2. Creates a bounded PostgreSQL connection pool with TLS certificate verification enabled by default.
3. Checks database connectivity before exposing the host.
4. Constructs tenant-bound PostgreSQL adapters for execution, resource budgets, capability admission, capability concurrency, evidence, durable intake, and intake submission reconciliation.
5. Enables Business Context persistence only when explicitly opted in and supplies its trusted permission/selection adapters.
6. Creates the existing reference host using verified application identity and supplied planner, evaluator, policy, approval, capability and operator-authorization adapters.
7. Runs forward-execution and saga startup recovery before returning the host.
8. Closes the pool if composition or startup recovery fails; exposes an idempotent `close()` for graceful shutdown.

The application must verify authentication claims before calling this API. Tenant membership is checked by `resolveTenantContext`; no identity is read from environment variables or caller payloads.

## Configuration

Required:

- `ORDINATIO_DATABASE_URL`: PostgreSQL connection URL.
- `ORDINATIO_WORKER_ID`: unique worker process identity (1–200 characters).

Optional:

- `ORDINATIO_DATABASE_TLS`: `verify-full` (default) or `disable` (local development only).
- `ORDINATIO_PG_POOL_MAX`: 1–100, default 10.
- `ORDINATIO_PG_IDLE_TIMEOUT_MS`: 1,000–600,000, default 30,000.
- `ORDINATIO_PG_CONNECTION_TIMEOUT_MS`: 1,000–120,000, default 10,000.

Secrets must be injected by the deployment environment/secret manager and must never be logged. The migration set must be applied separately before the host is started; this composition root intentionally does not run schema migrations at application startup.

## Deliberate boundaries

- The host is composed for one verified tenant per instance. Cross-tenant worker enumeration is not provided.
- Planner, evaluator, policy engine, approval gate, capability implementations, authentication, and operator authorization remain application-owned adapters.
- The durable intake and reconciliation stores are exposed for the next intelligence/runtime composition milestone; this module does not invent model-provider credentials or construct an LLM gateway.
- The intake reconciliation scheduler still needs a trusted principal registry and a host scheduler. It is not started globally by this Core host.
- PostgreSQL adapters use the existing tenant-scoped RLS conventions. The application database role and migrations must be provisioned independently.
- Business Context is opt-in because enabling it changes objective submission behavior and must be paired with an application permission model.

## Acceptance

- Invalid/missing configuration fails before a pool is created.
- Database connectivity and startup recovery must complete before the host is returned.
- Any startup failure closes the pool.
- Tenant identity is derived from verified claims and tenant membership is enforced by Core.
- TLS verification is on by default; disabling TLS is explicit.
- The caller receives all durable stores and an idempotent shutdown method.
