# GAP-014 — Founder-to-Execution Intake Lifecycle

**Status:** Design approved for implementation planning  
**Base:** GAP-013E merge commit `e7c3a9a78cef0cf8fa85ba551d3b40854b40c39d`  
**Branch:** `gap-014-founder-to-execution-intake-lifecycle`

## 1. Objective

Turn the existing governed intent interpreter into a resumable founder-to-execution intake lifecycle.

A founder must be able to submit an incomplete objective, receive clarification questions, answer them over multiple turns, correct earlier answers, review the resulting objective, and hand it to the existing governed planning and Core execution pipeline without losing state or creating duplicate submissions.

This milestone extends GAP-012A–E. It does not rebuild the interpreter, objective composer, planner, feasibility gate, model gateway, Business Context resolver, or Core execution engine.

## 2. Existing foundations (reuse; do not duplicate)

- `intent-contracts.ts` and `intent-validation.ts`: versioned founder-intent and interpretation contracts with strict shape, size, and authority-field validation.
- `GovernedObjectiveIntelligence`: current single-turn pipeline for interpretation, clarification, objective composition, planning, feasibility, and Core submission.
- `model-gateway.ts`: allowlisted model operations, request budgets, stable request IDs, provider audit references, and usage accounting.
- Business Context selection and immutable run-bound snapshots.
- Specialist catalogue and plan-feasibility gate.
- Core `submitPlanned` / `runWithPlan`: authoritative execution governance, approvals, budgets, evidence, recovery, and tenant isolation.

The current governed service explicitly leaves conversation history and session persistence to the application. GAP-014 addresses that application-owned lifecycle boundary.

## 3. Target founder experience

1. Founder submits: “Help me launch a premium home cleaning service.”
2. ORDINATIO returns a concise understanding plus the few material questions that block safe planning.
3. Founder answers over multiple turns, including partial answers and corrections.
4. ORDINATIO reconciles the new answers with previously stated facts, flags contradictions, and asks follow-up questions only where needed.
5. When required information and confirmation-dependent assumptions are resolved, ORDINATIO presents a reviewable objective summary.
6. Founder confirms submission; only then may the governed objective pipeline compose/plan/submit to Core.
7. Founder can resume the same conversation later and inspect whether it is awaiting answers, awaiting confirmation, submitted, or blocked.

Clarification is conversational, not a giant questionnaire. Questions should be prioritized by material impact on objective meaning, feasibility, risk, cost, permissions, or external commitments.

## 4. Scope

### In scope

- Tenant- and principal-bound conversation identity supplied by trusted host context.
- Durable conversation/session state with explicit schema version and lifecycle status.
- Append-only turn history for user messages, assistant clarification prompts, and structured answers.
- Stable question IDs and answer references so answers can be reconciled across turns.
- Explicit answer/correction contracts; user-stated facts remain distinguishable from inferred facts.
- Re-interpretation using bounded conversation context and prior unresolved questions/facts.
- Conflict detection and resolution across turns.
- Required-question and confirmation-dependent-assumption readiness gates.
- A review/confirmation step before objective composition and Core submission.
- Per-turn idempotency and durable submission identity to prevent duplicate objective/run creation.
- Recovery behavior for interrupted intake commands and uncertain Core submission outcomes.
- Tenant isolation, authorization checks, bounded storage, retention hooks, audit metadata, and tests.

### Out of scope

- Replacing or redesigning the existing intent interpreter prompt/model.
- Rebuilding objective composition, plan proposal, feasibility, or specialist routing.
- New Core execution authority, approval semantics, policy rules, or worker orchestration.
- Autonomous publication, spending, external commitments, or other side effects during intake.
- A hosted chat UI, HTTP API, authentication provider, or end-user application.
- Treating inferred facts as user-confirmed facts.
- A generic long-term memory or business knowledge graph.
- Model-generated confidence scores or silent resolution of material conflicts.

## 5. Lifecycle state machine

Conversation status:

- `collecting`: awaiting user answers or additional context.
- `awaiting_confirmation`: required clarification is resolved; founder must review and confirm the objective handoff.
- `submission_pending`: confirmed handoff has been durably accepted and is being processed.
- `submitted`: a Core run identity is durably associated with this conversation.
- `blocked`: a non-retryable validation, policy, or governance boundary prevents progress; reason is safe and actionable.
- `abandoned`: explicitly closed by the founder or trusted application policy.

Allowed transitions:

- `collecting -> collecting` after a new answer, correction, or follow-up clarification.
- `collecting -> awaiting_confirmation` only when all required questions, material conflicts, and confirmation-required assumptions are resolved.
- `awaiting_confirmation -> collecting` when the founder edits the objective or adds information.
- `awaiting_confirmation -> submission_pending` only after explicit founder confirmation.
- `submission_pending -> submitted` only after Core returns a run identity and the session store durably records the association.
- `submission_pending -> blocked` only when a definitive non-retryable failure is known.
- Any non-terminal state may become `abandoned` through an explicit authorized action.
- `submitted`, `blocked`, and `abandoned` are terminal for this conversation version. A new objective revision starts a linked new conversation/revision rather than mutating a submitted run.

No transition may be inferred solely from a model response without deterministic validation and trusted application checks.

## 6. Proposed application contracts

Exact TypeScript names may be refined during implementation, but the contracts must express:

- `IntakeConversation`: opaque conversation ID, schema version, trusted tenant/principal binding, status, revision, created/updated timestamps, and optional submitted run/objective references.
- `IntakeTurn`: stable turn ID, monotonically increasing sequence, actor, user-authored content or structured answer payload, timestamp, and idempotency key reference.
- `ClarificationAnswer`: question ID, typed answer value, and explicit answer provenance (user supplied); never accept tenant, principal, permission, approval, or execution fields.
- `IntakeSnapshot`: current validated interpretation, unresolved questions/conflicts, confirmed answers, objective review draft when available, and revision.
- `IntakeCommand`: stable client idempotency key, expected conversation revision, command type, and bounded payload.
- `IntakeSessionStore`: tenant-scoped create/load/append/update/claim/complete operations with atomic compare-and-swap on conversation revision and command identity.

The trusted host supplies tenant/principal identity separately from request payloads. Store APIs must enforce tenant and principal ownership on every read and mutation. A conversation ID is not an authorization credential.

## 7. Turn reconciliation and fact provenance

- Every user message and structured answer is retained as user-authored input, subject to configured retention.
- The interpreter may extract `user_stated` or `inferred` facts, but the application must preserve that origin and the supporting text.
- A model cannot upgrade an inferred fact to user-stated. Only a matching explicit user answer/correction can do so.
- Answers must reference a question in the current or explicitly superseded question set. Unknown, stale, cross-conversation, or already-invalidated question IDs fail closed or require a fresh clarification.
- If a new answer conflicts with an earlier user-stated fact, preserve both source turns and mark the conflict unresolved until the founder resolves it.
- A correction supersedes the prior answer; it does not erase the audit history.
- Required questions must be answered. Optional questions may remain unanswered only when the interpreter/host records why they do not block readiness.
- Any assumption marked `requiresConfirmation` blocks readiness until the founder explicitly confirms or rejects it.
- The model may propose questions and summaries; deterministic application logic decides whether readiness gates are satisfied.

## 8. Confirmation and governed handoff

- The founder receives a concise review of goal, desired outcomes, user-stated facts, inferred assumptions, constraints, unresolved risks, and material unknowns.
- The review must clearly distinguish facts from assumptions and identify anything requiring confirmation.
- Confirmation is bound to the exact conversation revision and objective-draft hash. Any subsequent edit invalidates the confirmation.
- The client must reuse the same idempotency key when retrying the same confirmation command.
- On confirmation, the application records a durable submission intent before invoking the existing governed objective pipeline.
- The existing `GovernedObjectiveIntelligence` path remains the only route to objective composition, plan proposal, feasibility assessment, and Core submission.
- Core remains authoritative for tenant identity, permissions, policy, approvals, budgets, capability execution, evidence, and recovery.
- No model-produced field may grant authority or bypass a Core gate.

## 9. Durability, idempotency, and recovery

- Every accepted command is keyed by tenant, principal, conversation, and client idempotency key. Reusing a key with a different canonical payload fails closed.
- Conversation revision increments atomically; stale expected revisions return a conflict with the current revision and do not overwrite newer answers.
- Appending a turn, updating the validated snapshot, and recording command completion must be transactionally consistent.
- Confirmation creates one durable submission identity/objective ID before downstream processing.
- A retry must resume the same submission identity; it must not create a second objective or Core run.
- If the downstream result is uncertain, keep the conversation in `submission_pending` and reconcile using the durable submission identity and Core's authoritative records. Do not report success or start a second submission merely because a client timed out.
- The existing model gateway currently treats repeated model request IDs as fail-closed rather than replaying prior output. GAP-014 must not bypass this behavior. The lifecycle adapter must persist completed stage outputs/checkpoints where safe, or surface a recoverable blocked/pending state rather than silently replaying a charged model operation.
- Storage outages, serialization errors, malformed model output, and cross-tenant references fail closed.
- No unbounded retries or hidden background worker are introduced in this milestone.

## 10. Security, privacy, and resource bounds

- Tenant and principal IDs are derived exclusively from authenticated host context.
- All store operations enforce tenant and principal scope; tests must attempt cross-tenant and cross-principal reads, writes, and command replay.
- Session content is untrusted input. Prompt injection inside user messages, answers, or stored history cannot override system instructions, policies, or tool permissions.
- Persist only the minimum data required for resumable intake and audit. Do not store provider credentials, secrets, raw authorization context, or unnecessary model prompts.
- Define explicit limits for message size, turn count, total conversation bytes, question count, answer size, and snapshot size. Limits must be enforced before persistence and before model invocation.
- Provide retention/deletion hooks that can be implemented by the host's privacy policy; do not invent indefinite retention.
- Logs/audit records should use IDs, hashes, status, and bounded metadata rather than dumping full conversation content.

## 11. Acceptance criteria

1. A founder can create a conversation, receive clarification, answer across multiple turns, and resume after process restart.
2. Partial answers are supported; the system asks only remaining material questions.
3. Corrections preserve history and supersede prior values without silently deleting them.
4. Conflicting user-stated facts remain explicit and block readiness until resolved.
5. Inferred facts never become user-confirmed without explicit user input.
6. Required questions and confirmation-required assumptions deterministically gate readiness.
7. Objective review is bound to a revision/hash; any edit invalidates confirmation.
8. Duplicate commands with identical keys/payloads do not append duplicate turns or create duplicate runs; key reuse with a different payload fails closed.
9. Concurrent updates using the same revision cannot overwrite each other.
10. A crash/restart during submission does not create a second objective/run; uncertain outcomes remain pending until reconciled.
11. Cross-tenant and cross-principal isolation is proven by tests.
12. All existing GAP-012 and GAP-013 tests and contracts remain intact.
13. Typecheck, unit tests, PostgreSQL integration tests, and production build pass.
14. No Core governance, approval, budget, evidence, recovery, auditability, or tenant-isolation guarantees are weakened.

## 12. Suggested implementation slices

- **GAP-014A — Intake Lifecycle Contracts & State Machine:** versioned session/turn/answer/command contracts, deterministic transition/readiness validation, and unit tests.
- **GAP-014B — Durable Conversation Store:** tenant/principal-scoped persistence, atomic revisions, idempotent commands, retention hooks, and PostgreSQL integration tests.
- **GAP-014C — Multi-turn Clarification Orchestrator:** connect stored conversation state to existing interpretation service; reconcile answers, corrections, conflicts, and follow-up questions.
- **GAP-014D — Objective Review & Confirmation:** revision/hash-bound founder confirmation and safe durable handoff to existing governed pipeline.
- **GAP-014E — Recovery & End-to-End Acceptance:** restart/concurrency/uncertain-submission recovery and end-to-end founder-to-Core tests.

Each slice should be separately reviewable and tested. The design does not authorize weakening or bypassing existing Core boundaries.
