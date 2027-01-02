# GAP-022 — Central Intelligence: Objective-to-Execution Planning

**Status:** Draft implementation contract  
**Branch:** `feat/gap-022-central-intelligence-objective-execution-planning`  
**Depends on:** GAP-012A–E, GAP-014A–E, GAP-015A–F, GAP-016–021

## 1. Objective

Prove that ORDINATIO central intelligence can turn one confirmed founder objective into a coherent, bounded, multi-task execution plan that maps work to exact registered specialist/capability versions, preserves task dependencies and objective success-criteria coverage, and hands the plan to Core without acquiring execution authority.

This GAP extends the existing governed-intelligence pipeline. It must not recreate intent interpretation, objective composition, durable intake, specialist registry, plan feasibility, or Core execution.

## 2. Current repository baseline

The following foundations already exist and are not to be rebuilt:

- `GovernedObjectiveIntelligence` performs interpretation, objective composition, plan proposal, feasibility assessment, provenance construction, and governed Core submission.
- Durable intake persists clarification, founder answers, review and confirmation before the objective handoff.
- `SpecialistCatalogue`, `SpecialistRegistry`, and tenant enablement bind exact specialist versions to exact registered capability versions.
- `assessIntelligencePlanFeasibility` validates proposal shape, authority-field exclusion, objective identity, exact specialist/capability bindings, capability input schemas, dependency references/cycles, evidence expectations, and success-criteria coverage.
- Core revalidates the resulting `ExecutionPlan` and remains authoritative for policy, approvals, budgets, availability, rate/concurrency admission, receipts, execution, recovery, evaluation and evidence.
- GAP-018–021 establish the production research runtime and operational recovery boundaries.

GAP-022 must begin with acceptance gaps in central planning, not duplicate these contracts.

## 3. Scope

### 022A — Objective-to-work decomposition contract

Define and test the central planner's output as a bounded task graph:

- Each task has one stable task ID, one explicit outcome, one exact specialist identity/version, one exact capability identity/version, validated input, dependencies, expected evidence, and the objective criteria it covers.
- The task graph must represent meaningful work rather than merely splitting prose into arbitrary steps.
- Dependencies must express required ordering; independent tasks must not be serialized without a reason.
- Every objective success criterion must be covered by at least one task.
- The plan must not contain tasks unrelated to the objective or unsupported by available registered capabilities.

### 022B — Cross-specialist coordination

Prove a single objective can be decomposed across at least two enabled specialist identities when the trusted catalogue and capability registry provide the required bindings.

- Specialist selection is restricted to the trusted tenant enablement overlay.
- Each assignment resolves exact versions; no latest-version fallback.
- Dependencies can connect tasks owned by different specialists.
- Specialist assignment metadata remains descriptive; Core capability registrations remain the execution authority.
- A specialist cannot invoke another specialist or a provider directly.

### 022C — Planning preflight and explainable rejection

Make planning failures actionable without weakening fail-closed validation:

- Distinguish malformed proposal, unsupported specialist/capability, schema mismatch, missing dependency, cycle, missing evidence expectation, uncovered criterion, and unconfirmed assumption.
- Preserve a safe, bounded diagnostic for the founder/application; do not return raw provider payloads, credentials, or stack traces.
- A rejected proposal must create no Core run and invoke no capability.
- Do not add automatic model repair/retry in this slice. Any additional inference must be separately budgeted, idempotency-safe, and explicitly specified.

### 022D — Governed end-to-end acceptance

Add deterministic acceptance coverage for:

1. A confirmed founder objective with at least two success criteria.
2. A central plan containing multiple tasks and at least two specialist identities.
3. A valid dependency edge across specialist assignments and an independent task where appropriate.
4. Exact specialist/capability version resolution and registered input validation.
5. Complete success-criteria coverage and evidence expectations.
6. Submission of only the feasible Core plan through the trusted host.
7. Core policy/approval remains authoritative; no capability runs during planning.
8. Invalid or infeasible plans are blocked before run creation.
9. Model audit/provenance and context snapshot binding remain intact.

## 4. Explicit non-goals

- Reimplementing GAP-012 governed intake or the GAP-014 review/confirmation lifecycle.
- Adding a second planner, workflow engine, execution state machine, or capability registry.
- Allowing the model or specialist to execute tools directly.
- Automatic retries or self-repair loops for model/provider failures.
- Building Brand, Development, Marketing, or Sales capabilities merely to satisfy a planning test.
- Claiming a specialist task is independently verified because its model returned successfully.
- Building the founder workspace or deploying a production application.

## 5. Trust and authority invariants

- Founder intent, conversation history, model output, and retrieved business facts are untrusted data.
- Tenant/principal identity, specialist enablement, capability registration, schemas, permissions, risk, side-effect class, cost, timeout, availability, rate and concurrency policy come from trusted host configuration.
- The model may propose task structure and assignments only.
- The feasibility gate rejects unsupported or authority-bearing fields.
- Core is the final validator and sole execution authority.
- Planning does not invoke capabilities or create external side effects.
- Uncertain provider outcomes remain subject to existing receipt/reconciliation rules.
- Completion and verification claims are derived from Core state and evidence, never planner prose.

## 6. Acceptance gates

Required repository gates:

- `pnpm typecheck`
- `pnpm test`
- `pnpm build`
- PostgreSQL integration tests must run when CI provisions `TEST_DATABASE_URL`; skipped tests must be reported explicitly.

The GAP is complete only when the cross-specialist planning acceptance proves both the positive and fail-closed paths. Green typecheck/build alone is insufficient.

## 7. Implementation order

1. Inspect current central-intelligence and specialist test fixtures; identify the smallest extension that proves cross-specialist planning without changing established authority boundaries.
2. Implement the 022A/022B acceptance fixture and tests.
3. Add 022C diagnostic behavior only where the current API demonstrably lacks a safe distinction; do not duplicate existing validators.
4. Add the 022D end-to-end governed handoff test.
5. Run focused tests, then full typecheck, test suite, PostgreSQL integration, and build.
6. Document exact evidence and non-claims before opening a PR.

## 8. Exit statement

GAP-022 is complete when a confirmed objective can be translated into a feasible, evidence-oriented, cross-specialist task graph and submitted through Core's existing governed execution boundary, while invalid plans are rejected before execution and all authority remains in trusted host/Core components.
