# GAP-017 — Research & Intelligence Employee

## Objective

Deliver ORDINATIO's first governed specialist employee as a narrow end-to-end vertical slice: a founder's bounded research objective is assigned to the registered Research specialist, executed through the existing Core capability runtime, synthesized into a source-linked intelligence brief, and returned with explicit evidence limitations and failure state.

## 017-A — Employee contract and registry integration

- Defined the Research and Intelligence Employee role, responsibilities, out-of-scope actions, permission ceiling, verified-context read boundary, execution limits, verification requirements and escalation policy.
- Wired optional GAP-016 specialist contracts into the reference host and validated exact specialist/capability bindings during plan feasibility assessment.
- Tenant enablement remains trusted host configuration; disabled specialists fail closed.

## 017-B — Research task execution

- Employee accepts a bounded objective, explicit success criteria and a validated Research request.
- Produces one exact Research capability assignment and submits it through the existing Core host.
- Research provider invocation remains inside the registered read-only capability; the employee never executes tools or calls providers directly.

## 017-C — Intelligence synthesis and evidence quality

- Deterministically synthesizes source-linked findings, source register, unanswered questions and limitations from the validated Research capability output.
- Preserves the existing evidence-quality assessment: domain corroboration, freshness, citation coverage and caveats.
- Explicitly states that metadata coverage is not proof of truth, credibility, source ownership independence or semantic agreement.
- Rejects synthesis if a finding references a missing source or lacks its quality assessment.

## 017-D — Business-context awareness

- Accepts only the existing narrow Business Context selector contract.
- Uses the host's tenant-bound preview and trusted permissions; Core re-resolves the same facts at submission and compares the planning-time content hash.
- Only accessible verified facts enter the immutable run snapshot and bounded research query context. Proposed, rejected, missing or inaccessible facts remain excluded/fail-closed.

## 017-E — Failure handling and recovery

- Reports failed, blocked and interrupted outcomes with affected step identifiers and errors.
- Does not invent retries or perform recovery outside Core.
- Core remains the retry authority; interrupted/uncertain execution is handled by existing durable recovery and authorized operator reconciliation paths.
- Escalation is required for blocked, failed and partially completed states; an uncertain provider interruption is not misreported as a proven no-effect failure and remains pending Core recovery/operator reconciliation.

## 017-F — End-to-end acceptance testing

Tests cover:
- successful specialist assignment and Core execution;
- tenant-disabled specialist rejection before provider invocation;
- verified Business Context snapshot binding and query enrichment;
- source-linked synthesis and evidence quality output;
- synthesis rejection for missing source references;
- provider failure, failure-state reporting and no employee-level retry;
- objective success-criteria validation.

## Trust boundaries

- Objective and Research request are untrusted input and remain subject to strict proposal/capability validation.
- Specialist contracts and tenant enablement are trusted host configuration, never model- or caller-granted authority.
- The employee cannot publish, contact third parties, make purchases or change business operations.
- Business Context selection cannot carry tenant identity, permissions, verification status or proposed-fact inclusion.
- Research claims remain evidence inputs, not independently verified truth.
- Core alone owns policy, approval, execution, receipts, cancellation, recovery, retries, evidence capture and completion evaluation.
- No second planner/orchestrator, unrestricted agent-to-agent execution or always-on polling loop is introduced.

## Remaining validation gate

The implementation is not complete until GitHub Actions reports green for typecheck, the full test suite and production build on the latest PR head. Any failures must be fixed and CI rerun before marking GAP-017 ready or merging.
