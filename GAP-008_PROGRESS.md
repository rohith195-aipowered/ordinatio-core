# GAP-008 Progress Handoff

Last updated: 2026-12-12

## Repository state
- Repository: https://github.com/rohith195-aipowered/ordinatio-core
- GAP-007 is merged into `main`.
- GAP-007 merge commit: `8eb638d9e298b82d598edc15a6b69ca725e28cc2`
- GAP-008 branch: `feat/gap-008-evidence-verification-contract`
- GAP-008 PR: https://github.com/rohith195-aipowered/ordinatio-core/pull/14
- PR #14 is intended to remain open until implementation and CI are complete; do not merge without explicit user approval.
- Current implementation includes core evidence contracts, PostgreSQL persistence, automatic capability output capture, and evaluation references.
- CI run #302 passed for the initial evidence-contract foundation (typecheck, unit tests, PostgreSQL integration, production build). CI run #315 failed typecheck because the evidence-aware method replacement accidentally removed budget/timeout methods; restored. CI run #317 passed typecheck but failed one unit test because the validator still only rejected `agent` verifiers; the validator was tightened. CI run #323 passed typecheck but exposed a stale assertion message in the agent-verifier unit test; the assertion was updated. CI run #327 passed typecheck and all evidence unit tests, but the worker-recovery test lacked a persisted policy-bound approval record because the default static policy requires approval for irreversible capabilities. The fixture now injects an explicit no-approval test policy; rerun full CI.

## Product/architecture invariants
- ExecutionStore remains the sole source of truth for run execution state and capability receipts.
- EvidenceStore is a separate append-only evidence ledger, not a second execution store.
- Every evidence artifact is tenant- and run-scoped, with optional step/attempt identity and explicit provenance.
- Agent assertions and capability outputs are not independently verified facts.
- A verification decision binds to the exact tenant, run, artifact ID, and artifact content hash.
- An agent cannot mark evidence verified.
- Evidence references in an evaluation establish traceability only; they do not themselves prove independent verification.
- No automatic external side-effect replay: recovery reuses completed capability receipts.

## Latest implementation status
- Automatic capability-output evidence capture now runs after successful capability completion.
- Completed receipts are used to reconstruct evidence during resume without re-executing the capability.
- Evidence-aware evaluators receive all run artifacts and must attach evidence IDs to each satisfied criterion.
- Added trusted `independent` and `human` verifier adapter coordinator; `agent`, `provider`, and `runtime` classes cannot produce a `verified` verdict.
- Verification policy can require a minimum number of verified artifacts per satisfied criterion from explicitly allowed trusted verifier kinds.
- Verifier replay checks existing decisions to avoid duplicate verification writes after recovery. Adapter identity + version distinguish new verification revisions; coordinator asserts it is bound to the exact same tenant and EvidenceStore as the orchestrator.
- CI run #315 failed at typecheck because an edit removed the existing budget-approval and capability-timeout methods. Those methods have been restored in the current branch commit `fb9c0e8e0fff3043aa663e5568dc2cbcad504c18`; a fresh CI run is still required.

## Implemented in PR #14
1. `src/core/evidence.ts`
   - Evidence source types, artifact and verification contracts.
   - Canonical SHA-256 content hashing.
   - Input validation.
   - In-memory adapter.
   - Idempotent append for same deterministic artifact ID and same content; conflicting content is rejected.
2. `src/db/migrations/010_evidence_verification.sql`
   - Tenant-scoped evidence artifact and verification tables.
   - Foreign key from verification to its artifact.
   - RLS enabled and forced.
   - Database triggers reject UPDATE/DELETE.
3. `src/db/postgres-evidence-store.ts`
   - Per-connection tenant context.
   - Durable append/list APIs.
   - Idempotent artifact insert with content conflict detection.
4. `src/core/orchestrator.ts`
   - Optional `evidenceStore` dependency.
   - Automatically captures capability outputs after receipt completion.
   - Deterministic artifact ID: `<stepId>::attempt-<n>::capability-output`.
   - Reconstructs evidence from a completed receipt during resume without rerunning the capability.
   - Appends `evidence.recorded` to execution journal.
   - Passes run artifacts into evaluator.
   - When evidence is enabled, requires each satisfied criterion to reference at least one artifact from the same tenant/run.
5. `src/core/types.ts`
   - Evaluator may receive evidence artifacts as optional fourth argument.
   - Evaluation may return `evidenceByCriterion`.
6. Tests:
   - `test/evidence.test.ts`
   - `test/evidence-postgres.integration.test.ts`
   - `test/orchestrator.test.ts` includes capture, criterion traceability, and worker-crash recovery using a completed capability receipt; resume reconstructs evidence without invoking the capability again.
7. README updated. Duplicate barrel exports removed.

## Important implementation semantics
- Capability output evidence is recorded only after a successful capability result/receipt; uncertain in-flight effects are not fabricated as completed evidence.
- Evidence artifact IDs are stable per logical step attempt.
- The observation timestamp is metadata and is excluded from the content hash so recovery can replay the same artifact after a crash without changing its identity. The persisted first-write timestamp remains authoritative.
- A successful evaluation with EvidenceStore configured must attach at least one artifact ID to each satisfied criterion.
- This still does not make those artifacts independently verified. A separate verifier must append a verification decision.

## Remaining GAP-008 work
1. Harden the verifier adapter contract and verification policy:
   - distinguish independent verifier, human, provider, runtime, and agent identity;
   - ensure only trusted verifier classes can produce a verified verdict;
   - prevent same-identity/self-verification and ideally define independence policy.
2. Connect verification outcomes to evaluation:
   - allow criteria to declare whether independent verification is required;
   - block verified completion where required evidence is only an agent/capability assertion, rejected, or inconclusive.
3. Harden PostgreSQL behavior:
   - test append idempotency on duplicate artifact ID and conflict on changed content;
   - test tenant RLS with app role and immutability trigger;
   - inspect pool tenant-setting cleanup and failure handling.
4. Add end-to-end integration tests for:
   - capability receipt completed -> worker crash before evidence append -> resume -> one artifact, no duplicate execution;
   - evidence verification survives process restart;
   - evaluator cannot reference another tenant/run artifact;
   - independent verification required by a success criterion.
5. Re-run CI and inspect exact latest head SHA before reporting completion.
6. Update PR body and this handoff document as work progresses.

## Next recommended engineering slice
Implement trusted verifier adapters and a criterion-level verification policy. Do not claim a run is independently verified merely because a capability returned a success-shaped payload or an evaluator referenced it.

## Working protocol
- Do real repository edits and tests, not pseudocode.
- Verify CI on exact PR head SHA.
- Keep PR #14 open/unmerged unless user explicitly approves merge.
- When resuming in a new chat, read this file and inspect PR #14 + latest CI before continuing.
