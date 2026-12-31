# GAP-019 — Proactive Objective Monitoring & Governed Response

## Objective

Add the first proactive operating layer to ORDINATIO: trusted business/runtime observations are evaluated against active objectives, meaningful changes become durable, explainable signals, and eligible signals can produce bounded proposals for the existing governed Core pipeline.

This milestone must not create a second orchestrator or execution authority. Core remains the only authority for objective validation, plans, permissions, approvals, durable run state, capability admission, execution, receipts, recovery, reconciliation, and completion.

## Repository baseline (main after GAP-018)

Existing capabilities confirmed in the repository:
- Durable, tenant-scoped Core run state, event journal, worker leases, recovery and execution receipts.
- Production execution worker and supervised host lifecycle.
- Business Context with trusted selection and immutable context binding.
- Read-only ProductionExecutionMonitor exposing safe run progress and journal event pages.
- GovernedObjectiveIntelligence for model-backed intent interpretation, planning/feasibility, and Core submission.
- Research Employee as a registered, bounded, read-only specialist.
- GAP-015E explicitly excludes scheduling, alert delivery, and automatic retry from the read-only monitor.

Missing proactive layer:
- No durable objective-monitoring lifecycle that consumes observations over time.
- No trusted observation contract for business changes outside a currently executing run.
- No durable deduplication/cursor/checkpoint and signal lifecycle for proactive findings.
- No decision boundary that turns an observation into an explainable proposal while preserving human approval and Core governance.
- No production acceptance proving a monitored signal can lead to a safely governed follow-up objective.

## Architectural rules

1. **Core remains authoritative.** Proactive components observe and propose; they do not mutate runs, invoke capabilities, bypass policy, grant permissions, approve actions, or mark objectives complete.
2. **Trusted observations only.** Observation source identity, tenant scope, timestamps, schema version, provenance, and content identity are supplied by trusted host adapters and validated at ingestion. Model output is never treated as an observation.
3. **No second workflow engine.** Reuse Core objective submission, plan feasibility, execution workers, approvals, receipts, and recovery. Proactive monitoring may own only its own observation/signal/cursor records.
4. **At-least-once delivery, idempotent processing.** Do not claim exactly-once delivery. Duplicate and out-of-order observations must be handled explicitly with stable source event identities and deterministic deduplication.
5. **Bounded operation.** Every poll, page, batch, model call, observation size, and evaluation has trusted limits, deadlines, and budget policy.
6. **Tenant isolation.** All observation, cursor, signal, and objective lookups are tenant/principal scoped and fail closed on mismatch.
7. **Evidence before action.** Every signal includes source references, observed time, detection rule/version, affected objective, and a concise reason. Missing or stale evidence cannot authorize an action.
8. **Human authority is preserved.** Low-risk internal analysis may be proposed automatically. External side effects, financial commitments, customer contact, publishing, or permission changes require the existing Core policy and approval mechanisms.
9. **Uncertainty is explicit.** Stale, conflicting, incomplete, or unavailable observations become inconclusive/attention-required signals, not invented facts.
10. **No silent retries.** Proactive processing never retries uncertain external capability effects. Core recovery and authorized reconciliation remain the only recovery authority.

## Proposed implementation slices

### GAP-019A — Observation contracts and durable intake
- Define versioned, tenant-scoped observation contracts with stable source/event identity, observed/received timestamps, source type, bounded payload, provenance references, and content hash.
- Add trusted host adapter interface; do not add arbitrary model-controlled URLs or credentials.
- Persist observations with idempotent duplicate handling and explicit conflict behaviour.
- Add tenant-scoped durable ingestion cursor/checkpoint and bounded polling/page contracts where a source supports cursors.
- Reject malformed, oversized, cross-tenant, future-dated beyond configured tolerance, or unverifiable observations.
- Tests: duplicate delivery, changed-content identity collision, out-of-order delivery, cursor recovery, tenant isolation, size/schema limits, source outage.

### GAP-019B — Objective monitoring and signal detection
- Define trusted monitoring policies bound to an active objective, selected observation sources, freshness windows, evaluation cadence, and signal thresholds.
- Evaluate observations against objective success criteria and constraints using deterministic rules first; use the existing budgeted intelligence gateway only for bounded interpretation where needed.
- Persist signal identity, lifecycle, evidence references, affected objective, severity, confidence/uncertainty, policy version, and deduplication key.
- Signal states distinguish new, acknowledged, dismissed, proposal_pending, action_submitted, resolved, expired, and inconclusive.
- Do not treat a signal as proof that an objective has failed or succeeded.
- Tests: threshold transitions, stale evidence, duplicate signal suppression, conflicting observations, policy version changes, no cross-objective leakage.

### GAP-019C — Proactive decision and proposal generation
- Convert eligible signals into a structured, bounded proposed response with rationale, supporting evidence, expected impact, risks, cost estimate where available, assumptions, and required permissions.
- Model-generated proposals are untrusted and must pass existing objective/plan/capability feasibility validation.
- Never allow a proposal to set tenant/principal identity, policy, permission grants, approval outcomes, budget policy, capability metadata, or evidence-verification status.
- Require clarification or human review when evidence is insufficient or assumptions are material.
- Tests: prompt/output boundary validation, unsupported claims, missing evidence, unsafe action rejection, budget and tenant enforcement.

### GAP-019D — Governed response submission
- Submit approved/eligible proposals through the existing governed Core objective submission path using stable idempotency identity.
- Require exact tenant/principal/objective binding and the existing approval gate for sensitive actions.
- Record the Core run identity only after authoritative lookup verifies exact identity.
- Duplicate triggers must not create duplicate objectives/runs.
- Do not auto-execute external side effects outside registered capabilities and Core policy.
- Tests: idempotent submission, approval-required action, denial, unknown submission outcome, reconciliation, provider uncertainty and no blind replay.

### GAP-019E — Supervised proactive runtime and acceptance
- Compose bounded monitor workers/schedulers into the production host lifecycle with single-flight execution, graceful shutdown, error isolation, and trusted tenant/principal scope.
- Resume from durable observation cursors and signal states after process restart.
- Add end-to-end acceptance from trusted observation → durable signal → evidence-linked proposal → governed Core submission → execution/evaluation → signal resolution.
- Add failure injection at observation persistence, signal persistence, model response, proposal validation, Core submission, shutdown, and reconciliation boundaries.
- Run typecheck, full tests including PostgreSQL integration, and production build. Report skipped tests and all environment-dependent evidence explicitly.
- Separate CI/mock evidence from live provider and deployed production evidence.

## Initial vertical slice and non-goals

The first vertical slice should monitor one explicitly configured objective against one trusted observation source, detect one meaningful change, create one evidence-linked signal, and prepare a governed follow-up proposal. It must demonstrate safe restart/deduplication before adding multiple sources or broad autonomous behaviour.

Out of scope:
- Universal business monitoring or unrestricted web crawling.
- An agent swarm or second planner/orchestrator.
- Direct specialist-to-specialist execution outside Core.
- Automatic approval of consequential actions.
- Autonomous purchases, payments, customer outreach, publishing, or credential/permission changes.
- Claiming that a generated recommendation or model response proves a real-world outcome.
- Production deployment claims based only on unit tests or mocked providers.

## Exit criteria

GAP-019 is complete only when:
- Trusted observations are durable, tenant-isolated, validated, and idempotently consumed.
- Active objectives can be monitored over time with explicit freshness and policy bounds.
- Meaningful changes produce durable, deduplicated, evidence-linked signals.
- Proposals are validated and all execution goes through existing Core governance.
- Duplicate/out-of-order events, restarts, stale/conflicting data, provider failures, and uncertain outcomes are covered by acceptance tests.
- A real configured observation source and deployed workflow are validated separately from CI mocks.
- All required CI checks pass on the exact PR head before merge.

## Implementation order

Implement and validate 019A first. Do not implement speculative downstream interfaces until repository contracts and acceptance tests establish the exact shape of the observation, policy, and signal boundaries. Then proceed through 019B–019E in dependency order, keeping every slice independently testable and CI-green.
