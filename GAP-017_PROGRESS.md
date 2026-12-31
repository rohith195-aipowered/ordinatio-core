# GAP-017 — Research & Intelligence Employee

## Objective

Deliver ORDINATIO's first governed specialist employee as a narrow end-to-end vertical slice: a founder's bounded research objective is assigned to the registered Research specialist, executed through the existing Core capability runtime, and returned with source-linked evidence and explicit limitations.

## Existing foundations reused

- GAP-013 Research capability: `research.market_brief@1.1.0`, provider adapter boundary, strict request/result validation, source-reference checks and evidence-quality diagnostics.
- GAP-016 specialist contract and registry: exact specialist identity/version, tenant enablement, permission ceiling, task-duration ceiling and metadata-only resolution.
- Core runtime: policy, approval, durable execution, idempotency receipts, cancellation, recovery, evidence capture and objective evaluation.
- Existing `ReferenceHost`: tenant/principal injection and governed planned submission.

## First implementation slice

1. Define the Research and Intelligence Employee's specialist contract and bounded responsibilities.
2. Connect optional GAP-016 contracts to the reference host and enforce them during plan feasibility assessment.
3. Add a deterministic employee entry point that converts one research objective into one exact registered capability assignment.
4. Submit the assessed plan through the existing Core host; the employee does not call providers or execute tools directly.
5. Return the Core run, specialist assignment, catalogue version, assumptions and unresolved risks.
6. Test successful execution, tenant-disabled specialist rejection and missing objective success criteria.

## Trust boundaries

- The research request and objective are untrusted input and remain subject to strict proposal/capability validation.
- Specialist enablement and contracts are trusted host configuration, never model- or caller-granted authority.
- The Research employee has only the `research.external_sources` permission ceiling and read-only research capability.
- It cannot publish, contact third parties, make purchases or change business operations.
- Research source records and claims are evidence inputs, not independently verified truth.
- Core alone owns execution, policy, approvals, receipts, recovery, retries and completion evaluation.
- This slice does not introduce background scheduling, autonomous polling, a second planner/orchestrator, or unrestricted agent-to-agent execution.

## Acceptance criteria

- The employee can submit a bounded research objective through the host's exact specialist contract and capability binding.
- A tenant-disabled Research specialist fails closed before provider invocation.
- Missing/invalid objective success criteria are rejected before execution.
- Provider output retains source links, unanswered questions, limitations and quality diagnostics.
- Core remains the only execution and completion authority.
- Typecheck, full test suite and production build pass.

## Deferred

Persistent employee state, proactive monitoring/scheduling, multi-specialist coordination, model-driven research decomposition, richer business-context retrieval, and a production always-on worker deployment are separate follow-on slices. They must build on the same Core runtime and governance boundaries.
