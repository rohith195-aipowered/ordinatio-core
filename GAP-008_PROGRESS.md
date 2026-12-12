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
- CI run #302 passed for the initial evidence-contract foundation. CI runs #315, #317, #323, #327, and #329 exposed intermediate regressions in typechecking, verifier validation, stale test expectations, and the recovery fixture's approval policy; each was corrected. **CI run #331 passed completely on code head `a0cca72d8e6713bbeb6f3d5cb0abf8435d9622ee`**: typecheck, full unit + PostgreSQL integration tests, and production build. PR #14 remains open/unmerged.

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
- Verification policy can require a minimum number of verified artifacts for all satisfied criteria or a configured subset via trusted `requiredCriteria`; unknown criterion names fail closed.
- Verifier replay checks existing decisions to avoid duplicate verification writes after recovery. Adapter identity + version distinguish new verification revisions; coordinator asserts it is bound to the exact same tenant and EvidenceStore as the orchestrator.
- PostgreSQL connection cleanup now awaits clearing the session-scoped tenant setting before returning a client to the pool; a failed reset destroys the connection. Unit tests cover setup/reset failure paths.
- PostgreSQL integration coverage checks tenant isolation for verification history, adapter reconstruction reads persisted decisions, and both evidence tables reject direct mutation.
- PostgreSQL execution-store integration exercises the exact receipt-completed/evidence-not-appended crash window. It seeds the original policy-bound approval, recovers the completed step from the durable receipt, resumes with a fresh EvidenceStore adapter, reconstructs one deterministic artifact, references it during evaluation, and asserts the capability is never executed again.
- PostgreSQL execution-store integration now exercises the receipt-completed/evidence-not-appended crash window: worker recovery restores the completed step from the durable receipt, resume reconstructs one deterministic evidence artifact in the PostgreSQL EvidenceStore, evaluation references it, and the capability is not re-executed.
- Added criterion-scoped verification policy selection and validation; the default remains fail-closed for every satisfied criterion.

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
1. Add an end-to-end PostgreSQL-backed worker recovery test that crashes after receipt completion but before evidence append, then resumes with exactly one artifact and no capability replay.
2. Add a true separate-process persistence test for verification decisions (the current adapter-reconstruction test proves persistence across adapter instances, not an OS process restart).
3. Add explicit evaluator cross-run reference coverage at the orchestrator boundary.
4. Run full CI on the latest exact PR head and inspect typecheck, unit tests, PostgreSQL integration tests, and production build. CI #333 passed on the pre-hardening baseline; the latest engineering commits still need a fresh run.
5. Refresh PR #14 description and this handoff after CI results are available.

## Latest engineering slice
Criterion-scoped verification policy and PostgreSQL tenant-session lifecycle hardening are implemented in the branch. The global default remains strict: when `requiredCriteria` is omitted, every satisfied criterion needs the configured number of verified artifacts. A trusted policy may narrow verification to named objective criteria; unknown names, empty/duplicate lists, malformed policies, missing coordinators, and insufficient verified evidence fail closed. PostgreSQL session cleanup is awaited; failed tenant setup or reset discards the connection. Orchestrator tests reject cross-run evidence references. The PostgreSQL-backed crash-window test verifies completed receipt recovery, deterministic evidence reconstruction, exactly one evidence artifact, and zero capability re-executions. Initial CI #348/#350 found the fixture needed its original policy-bound approval history; the test now seeds the matching plan/policy approval binding in commit `92cfac4c8af64e36fa4149dbcdede41efa8e9173`. **CI #351 passed completely on that corrected code commit**: typecheck, full tests including PostgreSQL integration, and production build. CI #352 is checking the latest handoff-only commit.

Do not claim a run is independently verified merely because a capability returned a success-shaped payload or an evaluator referenced it.

## Working protocol
- Do real repository edits and tests, not pseudocode.
- Verify CI on exact PR head SHA.
- Keep PR #14 open/unmerged unless user explicitly approves merge.
- When resuming in a new chat, read this file and inspect PR #14 + latest CI before continuing.
