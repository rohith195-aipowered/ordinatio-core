# ORDINATIO Core

**Working company name:** ORDINATIO (provisional; the name can change without changing the architecture).

An objective-to-execution orchestration runtime. Applications express outcomes; the runtime plans work, validates dependencies, gates sensitive actions for approval, invokes capabilities, and evaluates whether the outcome was achieved.

## v0.1 engineering slice

- Structured objective and success-criteria contract
- Provider-independent planner and evaluator interfaces
- Execution-plan validation and dependency-cycle detection
- Capability registry and execution context
- Approval gate for high-risk or explicitly gated steps
- Deterministic execution with dependency-aware scheduling
- Unit tests for success, approval rejection, and invalid plans

## Architecture boundary

```text
Application -> Objective -> Planner -> Validated Plan
                                   -> Approval / Policy
                                   -> Capability Runtime
                                   -> Outcome Evaluation
```

The core does not depend on a specific model provider, database, UI, or customer workflow. Those are adapters around the execution contract.

## Run locally

```bash
pnpm install
pnpm test
pnpm build
pnpm dev
```

## Non-goals for this slice

- Unrestricted autonomous tool execution
- Model-provider lock-in
- Premature dashboard or multi-tenant product surface
- Business-specific workflows embedded in the core

## Next slice

Add durable run state and append-only execution events behind repository interfaces, then add a policy engine for permissions and approvals.
