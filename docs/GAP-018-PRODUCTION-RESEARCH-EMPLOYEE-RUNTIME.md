# GAP-018 — Production Research Employee Runtime

## Objective

Complete one production-wired, durable founder-to-research workflow using the existing Ordinatio Core runtime. This milestone composes existing infrastructure; it must not introduce a second orchestrator, run store, worker authority, planner, context resolver, or specialist registry.

## Scope

### GAP-018A — Production Intelligence Gateway

- Compose `PostgresIntelligenceUsageStore` into the production host using the same tenant-scoped PostgreSQL pool and verified tenant identity.
- Construct `BudgetedIntelligenceModelGateway` from a trusted model adapter and application-owned budget policy resolver.
- Keep model/provider selection, prompt versions, per-principal and tenant budgets, byte/token limits, request cost ceiling, and timeout under trusted configuration.
- Never accept budget policy, provider credentials, model allowlists, or tenant identity from founder request payloads.
- Expose the durable usage store and gateway through a narrow production composition API; do not leak secrets in public config or logs.

### GAP-018B — Secure checkpoint recovery

- Require a 32-byte AES-256-GCM checkpoint key from a trusted secret provider/environment injection. Do not generate an ephemeral key at process startup.
- Fail closed before accepting model-backed intake if the key is missing, malformed, or unavailable.
- Never log, persist in plaintext, return, or include the key in diagnostics.
- Prove encrypted checkpoint write/read across reconstructed store instances using the same provisioned key.
- Prove wrong-key/tampered-ciphertext recovery fails closed and does not invoke the model provider again.
- Document key rotation implications; do not silently rotate while unreadable checkpoints exist.

### GAP-018C — Supervised background runtime

- Compose the existing `ProductionExecutionWorker` and `IntakeSubmissionReconciliationScheduler` in one supervised process lifecycle.
- Use verified tenant/principal scope for scheduler ticks. Never derive principal authority from an untrusted request.
- Support bounded polling, configurable cadence, structured error reporting, graceful shutdown, and deterministic resource closure.
- Stop background loops before closing the PostgreSQL pool.
- Do not create a new execution state machine or bypass Core leases/fencing/recovery.

### GAP-018D — Research Employee vertical slice

- Exercise a real founder request through durable intake, interpretation, clarification/confirmation where required, objective planning, specialist selection, Core execution, research capability, synthesis, and delivery.
- Every finding must retain evidence/source references and limitations.
- External research calls occur only through registered Core capabilities.
- No publishing, outreach, purchasing, or other side effects are in scope.
- Tests must distinguish deterministic mocked provider coverage from any live provider smoke test. Never label mocked tests as live research.

### GAP-018E — Production acceptance

- Unit and integration coverage for trusted configuration, missing/invalid key fail-closed behavior, encrypted checkpoint recovery, tamper/wrong-key rejection, usage reservation/settlement, and tenant isolation.
- PostgreSQL-backed process reconstruction and concurrent worker/scheduler tests where infrastructure permits.
- End-to-end founder-intake-to-evidence-linked-research acceptance.
- Failure injection around provider response, checkpoint persistence, settlement, worker shutdown, and reconciliation.
- Verify uncertain external effects are not automatically replayed.
- Run `pnpm typecheck`, `pnpm test`, and `pnpm build`; report skipped integration tests and environment-dependent proof explicitly.

## Existing architecture constraints

- Core remains the sole authority for policy, approvals, objective validation, durable execution state, leases, receipts, recovery, and completion.
- PostgreSQL adapters remain tenant scoped and use transaction-local RLS context.
- The Research Employee remains bounded by its specialist contract and registered Core capability.
- Production model calls must use `BudgetedIntelligenceModelGateway`; raw model adapters are never injected into the governed workflow.
- Monitoring remains read-only and must not become a retry or execution authority.

## Required trusted configuration

At minimum, the implementation must define and validate:
- `ORDINATIO_INTELLIGENCE_CHECKPOINT_KEY`: base64-encoded 32-byte AES-256-GCM key, supplied by deployment secret injection.
- Trusted provider adapter/credentials supplied by the application host, not founder payloads.
- Trusted, versioned intelligence budget policy resolver.
- Existing database URL and worker identity settings.

The exact provider/model configuration shape must follow the repository's existing adapter and policy contracts. Do not invent a provider implementation if the repository does not already supply one.

## Exit criteria

GAP-018 is complete only when all five slices are implemented and the acceptance suite proves the contracts above. Green typecheck/build alone is insufficient. Live deployment and live provider execution must be reported separately from repository CI evidence.

## Implementation order

Implement the shared production composition first, then key validation/recovery, supervised lifecycle, the end-to-end Research Employee path, and the full acceptance matrix. These workstreams may be developed together, but merges must preserve dependency order and keep CI green.
