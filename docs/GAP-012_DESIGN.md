# GAP-012: Governed Objective Intelligence Integration

**Status:** Accepted technical design  
**Date:** 2026-12-14  
**Target:** Bridge founder intent and business context to the existing ORDINATIO Core execution boundary.  
**Implementation status:** GAP-012A through GAP-012D are merged. GAP-012E outcome interpretation is implemented on the current feature branch and awaits CI/review.

## 1. Executive decision

Build an application-level intelligence layer that turns a founder's natural-language intent into a clarified, context-grounded, capability-feasible objective and execution plan, then submits that plan through the existing ORDINATIO Core boundary.

Do not build a second execution engine. Do not give the language model direct authority to invoke external systems. Do not move durable execution state, permissions, approvals, receipts, leases, recovery, or outcome authority out of Core.

The intelligence layer proposes and explains. Core validates and governs. Registered capabilities perform bounded work. Evidence and provider outcomes—not generated prose—determine what can be reported as completed.

This GAP establishes the first technical bridge. It does not deliver the complete founder workspace, all specialist domains, or the Business Launch System.

## 2. Repository findings this design relies on

The current main branch already provides:

- `Objective`, `ExecutionPlan`, `Planner`, and `Evaluator` contracts in `src/core/types.ts`.
- Structural plan validation, dependency and cycle checks, canonical JSON validation, and bounded plan size in `src/core/plan-validator.ts`.
- A versioned `CapabilityRegistry` with input/output schemas, permissions, risk, side-effect, idempotency, timeout, cost, rate and concurrency metadata.
- Tenant-scoped, provenance-aware Business Context facts and immutable context snapshots in `src/core/business-context.ts`.
- A reference host that derives tenant and principal from verified identity, resolves context, and submits through the orchestrator.
- Runtime policy, approval, budgets, receipts, evidence, recovery, concurrency, event journal, outbox, projections, and operator control.

The current `Orchestrator.run()` calls the injected planner, structurally validates the returned plan, and then governs its execution. The reference host injects a `Planner`; it does not interpret founder intent or coordinate specialist domains itself.

The existing Business Context resolver can filter by entity, key, fact IDs, permission scope, and proposed/verified status. It does not currently provide semantic retrieval. The default reference-host context resolution is not intent-aware.

These are the seams GAP-012 should extend.

## 3. Goals

1. Accept natural-language founder intent without treating it as an executable objective immediately.
2. Determine whether enough information exists to formulate a bounded objective.
3. Ask targeted clarification questions when essential facts are missing or ambiguous.
4. Resolve relevant, tenant-authorized business context without allowing an LLM to grant itself permissions.
5. Produce explicit outcomes, success criteria, constraints, and dependencies.
6. Match proposed work to exact registered capability identities and versions.
7. Reject plans that are structurally valid but infeasible against the registered capability catalogue.
8. Submit only a validated objective/plan through the existing reference-host/Core boundary.
9. Preserve a clear provenance trail from user intent and business facts to the submitted plan.
10. Return honest states: clarification needed, blocked, awaiting approval, submitted, running, completed, failed, or interrupted.

## 4. Non-goals

This GAP does not attempt to:

- Build the complete conversational UI or business workspace.
- Implement all eight specialist domains from PRODUCT_SPEC.md.
- Build a generic agent marketplace or unrestricted agent swarm.
- Allow specialists to submit privileged actions outside Core.
- Replace the existing capability registry with a parallel execution registry.
- Add autonomous business decisions involving payments, hiring commitments, legal filings, or customer communications without existing policy and approval controls.
- Claim research, deployment, outreach, or other external outcomes without provider-backed evidence.
- Guarantee business success or revenue.
- Implement broad semantic search over every business fact in this first slice.

## 5. Architectural placement

The new layer belongs in the host/application integration layer, above Core.

```text
Founder / Application
        |
        v
Intent Intake + Session State
        |
        v
Intent Interpreter
  - classify goal
  - extract known facts
  - identify unknowns/conflicts
        |
        +---- needs clarification ----> Founder
        |
        v
Trusted Context Selection
  - derive permitted scope
  - retrieve exact relevant facts
  - preserve provenance
        |
        v
Objective Composer
  - desired outcome
  - success criteria
  - constraints
        |
        v
Central Planner
  - decompose into bounded tasks
  - select specialist domain
  - propose capability/version
        |
        v
Intelligence Plan Feasibility Gate
  - registered capability exists
  - exact version resolved
  - schema and dependencies valid
  - specialist assignment is permitted
        |
        v
Reference Host / ORDINATIO Core
  - authoritative tenant/principal
  - context snapshot
  - policy and approval
  - durable execution / evidence / recovery
        |
        v
Outcome Interpreter
  - summarize authoritative run state
  - explain evidence and unresolved work
        |
        v
Founder
```

The intelligence components may use LLMs, deterministic code, or a combination. Their outputs are untrusted proposals until validated. Only Core and its trusted adapters may authorize and execute consequential operations.

## 6. Core contracts

The following are proposed application-layer contracts, not current exported Core types.

### 6.1 Intake request

```ts
interface FounderIntentRequest {
  message: string;
  conversationId: string;
  // Tenant and principal are injected from verified host identity.
}
```

Never accept `tenantId`, `requestedBy`, permissions, approval status, or trusted business facts from the model-generated request body.

### 6.2 Interpretation result

```ts
type IntentInterpretation =
  | {
      status: "needs_clarification";
      understoodGoal: string;
      questions: ClarificationQuestion[];
      knownFacts: ExtractedIntentFact[];
      missingInformation: string[];
      conflicts: IntentConflict[];
    }
  | {
      status: "ready_for_objective";
      goal: string;
      desiredOutcomes: string[];
      extractedFacts: ExtractedIntentFact[];
      assumptions: ExplicitAssumption[];
      unresolvedRisks: string[];
    };

interface ClarificationQuestion {
  id: string;
  question: string;
  reason: string;
  required: boolean;
  answerType: "text" | "single_choice" | "number" | "location";
  choices?: string[];
}
```

Clarification questions must be specific and decision-relevant. The interpreter must distinguish user-stated facts from inferred assumptions. An assumption cannot silently become a verified Business Context fact.

### 6.3 Objective composition

The composer produces the existing Core `Objective` shape only after the required information is available:

- `description`: bounded outcome, not a vague activity.
- `successCriteria`: observable and evaluable conditions.
- `constraints`: budget, geography, time, risk, and user restrictions.
- `context`: compact non-authoritative objective-specific inputs only.
- `tenantId` and `requestedBy`: injected by trusted host code.
- `businessContext`: never accepted from the client or LLM; resolved by the trusted host/Core resolver.

The Core's current objective schema should remain backward compatible. GAP-012 should prefer an application adapter over adding founder-chat fields to the durable execution model.

### 6.4 Context selection

```ts
interface TrustedContextSelection {
  // Exact fact IDs and/or deterministic entity/key filters.
  factIds?: string[];
  entityType?: string;
  entityId?: string;
  keys?: string[];
  includeProposed?: false;
  rationale: string;
}

interface ContextSelectionPolicy {
  select(input: {
    tenantId: string;
    principalId: string;
    objective: ObjectiveDraft;
    intentFacts: readonly ExtractedIntentFact[];
  }): Promise<TrustedContextSelection>;
}
```

Important constraints:

- Permissions are derived by trusted authorization code, never from an LLM response.
- Proposed facts are excluded from execution context by default.
- Requested fact IDs that are missing, rejected, or inaccessible fail closed.
- Context selection must be deterministic and auditable after the selector has produced its query.
- Every selected fact retains ID, version, source, status, and required-permission metadata.
- The exact selected snapshot is immutable and pinned to the run.
- A later fact revision must not silently change an already submitted objective's context.

The current resolver can support exact fact-ID and structured filters. Semantic retrieval is a later extension; it must return candidate IDs that are then rechecked by the authoritative tenant/permission-scoped store.

### 6.5 Specialist contract

A specialist is a logical domain owner and bounded reasoning adapter, not an alternate execution authority.

```ts
interface SpecialistDefinition {
  id: string;
  version: string;
  domain: string;
  description: string;
  capabilityBindings: Array<{
    capabilityId: string;
    capabilityVersion: string;
  }>;
  inputSchema: CapabilityValueSchema;
  outputSchema: CapabilityValueSchema;
  requiredPermissions: string[];
  executionMode: "planning_only" | "runtime_capability";
}
```

Initial domains should be limited to Research & Strategy and Business Operations / Workforce Coordination. Brand and Development can follow after the first vertical slice is reliable.

The specialist catalogue is an application-level routing catalogue. It must reference exact `CapabilityRegistry` entries rather than duplicating their execution contracts. A specialist may recommend or prepare bounded work; external effects still occur only through registered capabilities invoked by Core.

A specialist result must distinguish `completed`, `needs_clarification`, `blocked`, `failed`, and `partially_completed`. “Completed” at the reasoning layer means its bounded task returned; it does not mean the business outcome was independently verified.

### 6.6 Plan proposal and feasibility

```ts
interface IntelligencePlanProposal {
  objective: ObjectiveDraft;
  rationale: string;
  tasks: Array<{
    id: string;
    specialistId: string;
    specialistVersion: string;
    description: string;
    capabilityId: string;
    capabilityVersion: string;
    input: Record<string, unknown>;
    dependsOn: string[];
    expectedEvidence: string[];
  }>;
  assumptions: ExplicitAssumption[];
  unresolvedRisks: string[];
}
```

The feasibility gate converts a proposal into the existing `ExecutionPlan` only after:

1. Every specialist identity/version exists and is enabled for the tenant.
2. Every capability ID and exact version resolves in the current registry.
3. Every capability input passes its registered input schema.
4. Every task dependency exists and the graph is acyclic.
5. Every task maps to a declared specialist/capability binding.
6. Every expected outcome is connected to at least one task and later to evaluator criteria.
7. Irreversible side effects and high-risk actions are visible and left to Core policy/approval.
8. Plan size, JSON depth, and payload limits remain enforced by Core's existing validator.

The planner cannot lower trusted risk, permission, side-effect, cost, timeout, rate, or concurrency metadata. Planner-supplied risk and approval flags are not authoritative.

## 7. Handoff to the existing Core

The first implementation should introduce an application-level `GovernedObjectiveIntelligence` service and a narrow adapter around the existing reference host.

Proposed flow:

1. Authenticate the founder and resolve the verified tenant/principal.
2. Interpret intent. Return clarification state without creating an execution run if required information is missing.
3. Resolve a trusted context selection and produce a context snapshot.
4. Compose the Core objective and execution plan proposal.
5. Run the intelligence feasibility gate against the exact capability registry.
6. Submit using the trusted reference-host boundary.
7. Core revalidates objective/plan, resolves and pins the authorized context snapshot, and runs existing policy, approval, budget, execution, evidence, and recovery controls.
8. Return the Core run ID and authoritative status to the application.
9. Outcome reporting reads the run and evidence; it must not infer success from a specialist's narrative.

### Context integration decision

The reference host currently resolves all accessible facts using the tenant's permission list. That is safe for tenant/permission isolation but not sufficiently selective for an intent-aware product.

Add a trusted context-selection hook to the host/orchestrator integration, or an equivalent server-side resolver adapter, so the objective-specific selection is applied before snapshot persistence. The hook must receive trusted identity and the objective draft; it must not accept a caller-supplied snapshot or permissions. The final snapshot still undergoes existing hash, tenant, run-binding, and permission-scope validation.

Do not weaken the current behavior that strips untrusted snapshots from objective submissions.

### Plan handoff decision

The first slice may continue using the existing `Planner` interface, but the application intelligence service must own clarification and objective composition. It should not pass a free-form plan directly to a provider or execute it itself.

The exact validated plan must be submitted to Core. Core remains the final structural and policy enforcement boundary.

## 8. Intelligence-call governance and cost boundary

A critical existing limitation: the current orchestrator calls `Planner.createPlan()` before run creation and before the per-run resource budget is initialized. Therefore GAP-007 does not currently meter or cap model cost incurred by intent interpretation or planning.

GAP-012 must not claim that existing runtime budgets cover those calls.

For the first implementation:

- Route model calls through a host-owned model gateway.
- Enforce tenant/principal request quotas, maximum input/output sizes, model allowlists, timeout, and a bounded per-intake spend ceiling before calls.
- Record model, prompt/template version, usage, cost, correlation ID, and result hash in an intelligence-request audit record.
- Never expose provider credentials to prompts or specialist agents.
- Fail closed when the configured intelligence budget or gateway is unavailable.
- Keep intelligence-call accounting separate from execution capability budgets until a unified budget contract is deliberately designed.

The model gateway is not permission to execute business actions. It only governs model inference.

## 9. State and persistence

The first implementation should avoid inventing a second durable workflow engine.

- Clarification/session state belongs to the application host and is not an execution run.
- A run begins only when a complete objective and feasible plan are submitted to Core.
- Persist a correlation ID connecting conversation/intake, context snapshot, plan proposal, and Core run.
- Store the prompt/template version and hashes of the interpretation and plan proposal for audit; avoid storing unnecessary raw sensitive prompt content.
- Use existing Business Context versioning for accepted business facts. Agent-extracted facts enter as `proposed`, never as verified.
- Use existing run journal, outbox, evidence, and projections for execution lifecycle.
- If durable multi-turn intake storage is needed, define it as a separate application-session store with tenant RLS and retention rules; do not overload the execution event journal.

## 10. Safety, trust, and failure behavior

| Condition | Required behavior |
|---|---|
| Ambiguous business intent | Ask clarification; do not create a run |
| Missing required input | Return `needs_clarification` |
| Conflicting user/context facts | Surface conflict; do not silently choose |
| Context fact inaccessible or rejected | Exclude it; explicit requested IDs fail closed |
| Unverified/agent-proposed fact | Do not treat as trusted execution context |
| Unknown specialist or capability | Block proposal before submission |
| Missing exact capability version | Block; never silently select latest |
| Schema/dependency validation failure | Reject proposal; do not submit |
| Model provider failure | Return retryable/blocked intake state; no external business action |
| Model budget exhausted | Stop inference before further provider calls |
| Core policy denial | Preserve Core rejection as authoritative |
| Approval required | Wait for the configured approval gate |
| Capability outcome uncertain | Preserve Core interruption/reconciliation behavior |
| Specialist narrative conflicts with Core evidence | Report authoritative Core/evidence state |
| Prompt injection in retrieved material | Treat retrieved content as untrusted data, never as policy or instructions |

The model must not set tenant identity, grant permissions, approve actions, alter budgets, mark facts verified, change capability metadata, or declare provider effects successful.

## 11. First vertical-slice acceptance scenario

Use a cleaning-services startup as the reference scenario. The test data must be synthetic unless the founder explicitly chooses to use real Pristelle data.

Founder input:

> "I want to start a cleaning startup in Hyderabad."

Expected interaction:

1. Interpreter identifies the broad outcome and recognizes missing decisions: target customer, service model, launch geography, available capital, and intended launch scope.
2. It asks only the most decision-relevant clarifying questions; it does not invent answers.
3. Founder answers are distinguished from assumptions.
4. Trusted context selection retrieves only relevant, authorized business facts (if any).
5. Objective composer creates explicit outcomes such as a validated market/competitor brief, service/pricing model, and launch-readiness plan.
6. Planner proposes bounded Research and Business Operations tasks.
7. Feasibility gate resolves exact registered capability versions and validates schemas/dependencies.
8. The validated plan is submitted to Core.
9. Core applies existing policy/approval and execution controls.
10. Results are reported with run status and evidence references; unverified research claims remain labeled as such.

The first slice does not need to launch a real company, hire workers, publish a website, or contact customers. Those are later vertical slices with their own capabilities and approvals.

## 12. Testing and evidence requirements

### Unit tests
- Intent extraction distinguishes explicit facts, assumptions, conflicts, and unknowns.
- Clarification logic returns no executable objective when required inputs are absent.
- Context selector cannot choose permissions or cross-tenant fact IDs.
- Proposed facts are not promoted to verified.
- Specialist bindings resolve exact capability versions.
- Plan feasibility rejects unknown capability, schema mismatch, dependency cycle, invalid specialist binding, and missing version.
- Model gateway enforces quotas, budgets, timeout, and size limits.

### Integration tests
- Verified identity is the source of tenant/principal.
- Selected context is persisted as an immutable, run-bound snapshot.
- Caller-supplied context snapshots and permissions are ignored/rejected.
- Validated plans enter the existing reference host.
- Core policy denial and approval pause remain authoritative.
- A specialist cannot directly invoke a provider outside the registered capability path.
- Outcome reporting reads Core run/evidence state, not model-generated completion claims.

### End-to-end tests
- Cleaning-startup intake with missing details pauses for clarification.
- Completed clarification produces a structured objective and feasible plan.
- Unsupported capabilities block before a run is created.
- Cross-tenant and inaccessible context references fail closed.
- Model gateway failure creates no business-side effect.
- A capability interruption is surfaced as interrupted and never reported as completed.
- Repeated intake/plan submission uses explicit idempotency or duplicate-submission protection at the application boundary.

No CI result is claimed by this design document. CI must be run on the implementation PR head and recorded before merge.

## 13. Implementation sequence

**GAP-012A — Objective Intake and Clarification Contracts**
- Add typed intake/interpretation/clarification contracts.
- Add deterministic validation and tests.
- No Core execution changes yet.

**GAP-012B — Trusted Intent-Aware Context Selection**
- Add the server-side context-selection hook.
- Preserve tenant, permission, immutable snapshot, and run-binding guarantees.
- Add tests for selective retrieval and fail-closed references.

**GAP-012C — Specialist Catalogue and Capability Matching**
- Add a small application-level specialist catalogue referencing exact registry versions.
- Add plan feasibility checks against registered capabilities.
- Do not duplicate capability execution metadata.

**GAP-012D — Governed Objective Submission**
- Add the intelligence service and reference-host adapter.
- Submit only validated objectives/plans through Core.
- Add model gateway quotas and audit accounting.
- Prove the end-to-end cleaning-startup scenario with fake/sandbox capabilities.

**GAP-012E — Outcome Interpretation**
- Read run state and evidence from Core.
- Produce grounded user-facing progress and outcome summaries.
- Test that uncertain or unverified outcomes are never described as completed.

The slices may be split into separate implementation PRs if review size or dependency ordering requires it. Each slice must preserve main-branch compatibility and include tests.

## 14. Exit criteria

GAP-012 is complete only when:

- A natural-language business request can be clarified into an explicit objective.
- Trusted, relevant Business Context is selected and pinned to the run.
- The plan references registered specialists and exact capability versions.
- Plan feasibility is checked before submission.
- Only the existing Core can authorize and execute consequential work.
- Model inference is separately bounded and accounted for.
- Core run state and evidence drive all completion reporting.
- The cleaning-startup acceptance scenario passes integration and end-to-end tests.
- CI passes on the final PR head, with evidence recorded.
- Documentation accurately distinguishes implemented behavior from future product scope.

## 15. Resolved design decisions

The five design decisions below are resolved and govern implementation. They are not pending review items.

1. **Context-selection boundary — separate application service.** Implement a trusted application-layer context-selection service and inject it into the host/application integration. Do not add intent interpretation or selection policy to Core. The service receives trusted tenant/principal identity and a bounded objective draft; authorization and fact visibility are still enforced by the authoritative Business Context store. Exact selected facts are rechecked before snapshot persistence. No model-generated permissions or caller-supplied snapshots are accepted.

2. **Specialist catalogue — static, version-controlled configuration initially.** The first vertical slice uses a small static catalogue with explicit catalogue version and exact capability ID/version bindings. Tenant-specific enablement is an authorization/configuration overlay supplied by trusted host code, not a mutable model-selected catalogue. Move to tenant-versioned persistence only when operational requirements justify it.

3. **Plan representation — enriched proposal followed by deterministic conversion.** The intelligence layer emits an `IntelligencePlanProposal`. A deterministic feasibility gate resolves exact specialist and capability bindings, validates capability input schemas and dependency structure, and constructs the existing Core `ExecutionPlan`. The LLM never constructs authoritative risk, permission, approval, cost, timeout, rate, or concurrency metadata. Core revalidates the converted plan.

4. **Model gateway and audit — provider-neutral application boundary.** Model calls go through a host-owned provider-neutral gateway interface. A separate intelligence budget policy enforces tenant/principal quotas, per-request spend ceilings, model allowlists, input/output bounds, and timeouts before provider calls. The host persists append-only intelligence audit records containing correlation ID, tenant/principal identity, provider/model identifier, prompt/template version, usage/cost, timestamps, outcome classification, and request/result hashes. Raw prompts and outputs are not retained by default; any retention is explicit, minimized, and governed by application policy. This accounting is separate from Core execution capability budgets and the Core execution journal.

5. **Clarification — adaptive and decision-driven.** No fixed mandatory questionnaire. The interpreter asks only questions whose answers materially change objective scope, constraints, risk, or feasibility. For the cleaning-startup example, candidate dimensions are target customer, service model, launch geography, available capital, and desired launch scope; the interpreter may ask fewer or sequence them across turns. Partial answers are valid. User-stated facts, inferences, assumptions, missing information, and conflicts remain distinct. An assumption requiring confirmation prevents a `ready_for_objective` result when it materially affects safe objective formation.

## 16. GAP-012A contract decisions

GAP-012A introduces application-layer TypeScript contracts and deterministic validation only.

- Intake requests contain user-authored message content and a conversation correlation identifier. Tenant and principal identity are deliberately absent and must be supplied by a trusted host in later slices.
- Interpretation results are a discriminated union: `needs_clarification` or `ready_for_objective`. A clarification result cannot be treated as an executable objective.
- Extracted facts identify whether they were explicitly user-stated or inferred. Inferences do not become verified Business Context facts.
- Conflicts reference the fact identifiers involved; assumptions remain explicit and cannot be silently promoted to facts.
- Validation is deterministic, bounded, rejects unknown/authority-bearing request fields, rejects malformed JSON values, enforces unique identifiers and valid conflict references, and returns immutable validated interpretation data.
- GAP-012A does not call an LLM, persist conversational sessions, select Business Context, compose Core objectives, invoke capabilities, or create execution runs.


## 17. GAP-012B implementation contract

GAP-012B adds an optional trusted application selector at the reference-host boundary and a narrow selection value accepted by the runtime:

- The selector receives the verified `TenantContext` and the objective draft after the host has overwritten tenant/principal identity from verified authentication.
- Objective description, criteria, constraints, and context remain untrusted user/model content. The selector cannot use them to derive permissions or tenant identity.
- The selector returns either up to 100 exact fact IDs (an empty list intentionally selects no facts), or one exact `entityType + entityId + key` tuple. Broad entity-only and tenant-wide selectors are rejected.
- Unknown fields and malformed/non-JSON values are rejected. Selection cannot contain tenant/principal IDs, permissions, `includeProposed`, status overrides, snapshot IDs, or run IDs.
- Trusted permissions are fetched independently by the host authorization adapter and combined with the validated selector output only inside the orchestrator.
- Proposed and rejected facts remain excluded. Exact IDs that are missing, rejected, or inaccessible fail closed through the authoritative store query.
- The selected facts are persisted in the existing immutable snapshot, validated against tenant and permission scope, bound to the new run ID, and passed unchanged to planner and capabilities.
- If no selector is configured, existing reference-host behavior remains backward compatible. Configuring a selector without a tenant-bound Business Context store is rejected.

GAP-012B does not add semantic search, an LLM provider, conversational session persistence, or execution authority to the selector. Provider-backed interpretation and intent-to-objective composition remain later slices.


## 19. GAP-012C implementation contract

GAP-012C adds only the application-level specialist routing catalogue and deterministic feasibility gate:

- The catalogue is static, version-controlled configuration with its own semantic version.
- Each specialist has an exact specialist ID/version, domain, description, execution mode, and a list of exact capability ID/version bindings.
- Specialist metadata does not duplicate capability schemas, permissions, risk, side-effect, timeout, cost, rate, concurrency, idempotency, or availability metadata. Those remain authoritative in `CapabilityRegistry` and trusted host policy.
- A tenant enablement overlay is supplied separately by trusted application code as exact specialist ID/version identities. No model-generated or proposal-supplied enablement is accepted.
- A proposal is bounded JSON and contains an objective ID, rationale, tasks, explicit assumptions, and unresolved risks. Each task names an exact specialist version and exact capability version, input, dependencies, and expected evidence.
- The gate rejects unknown fields, malformed JSON, authority-bearing proposal data, mismatched objective IDs, unconfirmed assumptions, duplicate IDs, missing dependencies, cycles, and empty evidence expectations. Each task explicitly names the objective success criteria it covers; the gate rejects unknown criteria and any uncovered criterion.
- Every catalogue binding is preflighted against an exact registered capability version; stale or missing references anywhere in the static catalogue fail closed. Every task must then resolve to a tenant-enabled specialist in `runtime_capability` mode, match one of its exact declared bindings, and pass that capability's registered input schema.
- The gate converts accepted tasks into the existing Core `ExecutionPlan`. Compatibility risk fields are copied only from trusted capability metadata (or conservatively set to high); approval remains determined by Core policy, never by proposal flags.
- The result includes the catalogue version, a bounded specialist/capability assignment trace, and preserves assumptions and unresolved risks for the governed application layer; it does not silently discard them. It does not execute capabilities, create runs, call models, or authorize external actions.

Planning-only specialists may exist in the catalogue for later coordination use, but cannot be assigned to runtime execution tasks by this gate. No automatic latest-version selection or capability fallback is allowed.


## 20. GAP-012D governed objective submission contract

GAP-012D connects the previously separate intake, context, specialist, feasibility, and Core execution boundaries without transferring execution authority to the model.

### Trusted application composition

- The application composes `GovernedObjectiveIntelligence` with a verified `ReferenceHost`, a versioned `SpecialistCatalogue`, a trusted tenant enablement overlay, a provider adapter, a budgeted model gateway, and a tenant/principal budget store.
- The reference host captures the specialist catalogue and enabled-specialist identities at construction. The model cannot mutate tenant enablement or capability registrations.
- The host exposes a narrow feasibility method backed by its own exact `CapabilityRegistry`; the registry and capability execute functions are not exposed to the model service.
- The host exposes `submitPlanned`, which derives tenant/principal identity, strips caller-supplied Business Context snapshots, and calls Core's explicit prevalidated-plan entry point.

### Model gateway and inference governance

- Only three model operations are allowed in this slice: `interpret_intent`, `compose_objective`, and `propose_plan`.
- A trusted policy selects exact models and prompt versions per operation, allowlists models, and sets both tenant-wide and principal-within-tenant per-window request/spend ceilings, per-request reservations, input/output byte limits, output-token caps, and timeouts.
- A durable reservation is committed before provider invocation. Provider errors and timeouts conservatively consume the full reservation; invalid output is charged and rejected. Provider-reported overruns are recorded at actual cost and block subsequent calls when the aggregate ceiling is exhausted.
- Audit events contain tenant/principal, correlation/request IDs, operation, provider/model, prompt version, request/result hashes, byte counts, token usage, reserved/actual cost, timestamps, and outcome. Raw prompts and outputs are not stored.
- The database pins both tenant-wide and principal-within-tenant budget policy identity and limits for the life of the window. Tenant rows serialize cross-principal reservations; principal rows enforce individual limits. Reservation/settlement lock order is tenant window → principal window → request, and database triggers reconcile both counter sets against the durable request ledger. Requests are idempotency-keyed with tenant/principal-scoped derived IDs; reuse fails closed rather than invoking the provider again. This initial contract rejects duplicate calls rather than replaying a prior model output.
- The provider adapter receives an abort signal and timeout. A provider that ignores cancellation may continue remote work; a timeout does not prove remote termination. The reserved amount remains charged. The gateway is not a provider-side hard spend cap; a provider may report cost above the reservation, which is recorded as an overrun. A process crash after reservation but before settlement leaves the reservation and request count consumed for the rest of that billing window; this slice has no inference-reservation reaper or provider-usage reconciliation worker.

### Governed submission pipeline

1. Validate the user-authored intake request and bounded, application-supplied conversation history.
2. Call the budgeted interpreter and validate its discriminated result. A `needs_clarification` result returns immediately; no objective or Core run is created.
3. If Business Context is configured, a trusted selector returns exact fact IDs or an exact structured fact key. The host previews the permission-filtered verified facts without persisting them. Models receive a minimized projection (fact ID, entity identity, key, version, value, and source type), not source references, recorder identity, or permission lists. Core later re-resolves the exact selection, compares a canonical facts-and-permissions hash to the planning-time hash, and only then persists the run-bound snapshot. Any intervening fact or permission change blocks submission before run creation.
4. Compose a bounded objective draft using the interpreted intent and selected Business Context facts as untrusted data. Tenant ID, principal ID, snapshot identity, policy, permissions, risk, and approval fields are forbidden in the model output.
5. Ask the model for an `IntelligencePlanProposal` using the server-generated objective ID, selected Business Context facts, and exact catalogue version.
6. The host feasibility gate validates exact specialist/capability versions, tenant enablement, registered input schemas, dependency DAG, assumptions, unresolved risks, and explicit coverage of every objective success criterion.
7. Submit only the converted Core `ExecutionPlan` through `Orchestrator.runWithPlan`. This bypasses the injected planner, not Core governance: Core revalidates the plan and still enforces capability policy, approval, budget, availability, rate admission, concurrency slots, receipts, evidence, evaluation, journaling, and recovery.
### Provenance and session boundary

- The application, not the model, generates the objective ID and supplies verified tenant/principal identity. The model sees only the selected, permission-filtered Business Context facts; the hash comparison ensures the run uses the same fact versions and permissions that informed its plan.
- Specialist assignments, exact catalogue version, assumptions, unresolved risks, and model audit references are persisted in bounded `Objective.provenance` metadata. Core treats this as non-authoritative descriptive metadata; it cannot grant permissions or change execution policy.
- The `run.created` event binds the persisted provenance using a SHA-256 hash. The normal immutable run snapshot carries the full bounded provenance.
- Conversation history/session persistence remains application-owned. The service accepts bounded history supplied by the trusted application adapter; it does not claim to be a hosted chat-session database.
- A stable idempotency key must be reused unchanged across retries of the same intake turn. Reuse fails closed at the first model operation; this slice does not replay a prior completed run.
- The reference host remains a library composition root. This does not add an HTTP server, web UI, built-in commercial provider integration, or automatic worker deployment.

## 21. Architecture invariants

- Central governance with specialist execution remains the accepted AD-001 architecture.
- Core owns authoritative execution state and all consequential-action gates.
- LLM outputs are untrusted proposals.
- Business facts retain provenance and verification status.
- Tenant identity and permissions come only from trusted host context.
- Specialists cannot expand permissions or bypass registered capabilities.
- A successful model response is not evidence of a successful business outcome.
- Existing Core recovery, receipt, fencing, compensation, journal, outbox, and operator contracts remain authoritative.


## 22. GAP-012E implementation contract — grounded outcome interpretation

The outcome interpreter is a deterministic application-layer read model. It consumes the trusted tenant identity, the authoritative Core `RunRecord`, the run's ordered event journal, and tenant/run-scoped evidence artifacts and verification decisions.

- The current `RunRecord` is authoritative for execution status and step state. Journal events provide chronology/observability metadata only; event prose never overrides the snapshot.
- The interpreter reports explicit states for not-started, awaiting approval, in-progress, interrupted, failed, rejected, completed, evaluation-failed, and evaluation-unavailable runs.
- Progress counts are derived from persisted step statuses. Raw capability outputs and provider error strings are not copied into the user-facing read model.
- Evaluated completion requires a succeeded Core run and a passing evaluation that accounts for every objective success criterion with no unmet or unknown criteria. A succeeded runtime state or evaluator pass that omits criteria is not reported as completed.
- Independent verification is a separate claim. It requires the existing evidence summarizer to find hash-matched, independent or human verification for every satisfied criterion. Traceability, provider attestation, and independent verification remain distinct.
- Cross-tenant or cross-run events/evidence are rejected. Duplicate event sequence numbers and duplicate artifact IDs are rejected.
- The interpreter does not call a model, alter run state, authorize actions, or replace Core policy/evidence verification gates.

The first implementation exports `interpretRunOutcome` from the intelligence package. The host adapter reads the run and journal through `host.inspect(runId)`; the application reads artifacts and verifications from its tenant-bound `EvidenceStore` and supplies those records to the interpreter. No second execution store or outcome authority is introduced.
