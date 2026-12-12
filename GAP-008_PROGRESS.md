# GAP-008 Progress Handoff

Last updated: 2026-12-12

## Repository state
- Repository: https://github.com/rohith195-aipowered/ordinatio-core
- GAP-007 is merged into `main` at `8eb638d9e298b82d598edc15a6b69ca725e28cc2`.
- GAP-008 branch: `feat/gap-008-evidence-verification-contract`.
- GAP-008 PR: https://github.com/rohith195-aipowered/ordinatio-core/pull/14
- PR #14 is open and unmerged. Do not merge without explicit user approval.
- Final code/test additions are on the current PR branch; inspect PR #14 for the exact branch head SHA. The latest README summary semantics are documented on the branch.
- Previous full CI run #353 passed on the earlier handoff commit `7a520ce5b18534c6af83e6b75858acf0421e1abb`. The new separate-process and summary additions still require CI on the exact latest PR head; do not represent the earlier run as validating these additions.

## GAP-008 implementation status

The requested evidence and verification contract is implemented in PR #14:

1. **Evidence model**
   - Tenant/run/step/attempt-scoped artifacts with explicit source provenance.
   - Canonical SHA-256 content hashes; observation timestamps do not perturb deterministic recovery identity.
   - Append-only artifact and verification history.
   - In-memory and PostgreSQL adapters.

2. **Persistence and isolation**
   - Migration `010_evidence_verification.sql` creates tenant-scoped evidence and verification tables.
   - Forced tenant RLS, foreign-key binding, and database mutation triggers reject UPDATE/DELETE.
   - PostgreSQL adapter binds tenant context per connection, awaits clearing it before pool release, and discards connections if setup/reset fails.

3. **Execution/evidence integration**
   - Successful capability results are captured after durable receipt completion.
   - Recovery reconstructs missing evidence from completed receipts without replaying the external capability.
   - Deterministic artifact IDs are `<stepId>::attempt-<n>::capability-output`.
   - Evaluators receive run evidence and must reference evidence for every satisfied criterion; cross-run references are rejected.
   - A PostgreSQL crash-window integration test covers receipt-completed/evidence-not-appended recovery, policy-bound approval history, exactly one reconstructed artifact, and zero capability re-executions.

4. **Verification authority**
   - Only host-configured independent or human verifier adapters can create a `verified` decision.
   - Agent/provider/runtime classes cannot attest independent verification; a source cannot verify its own artifact.
   - Decisions bind tenant, run, artifact ID, and exact artifact hash.
   - Adapter identity/version make replay idempotent while allowing a new verifier version to create a new immutable decision.
   - Coordinator verifies exact tenant and EvidenceStore compatibility.
   - Trusted criterion-scoped policy defaults to all satisfied criteria; named subsets are validated against objective criteria. Invalid, empty, duplicate, unknown, or insufficient policies fail closed.

5. **Run-level verification summary**
   - `summarizeEvidenceVerification` is a tenant/run-scoped derived read model.
   - States are `not_applicable`, `untraceable`, `traceable`, `attested`, `partially_verified`, and `independently_verified`.
   - Attested requires at least one provider receipt, external observation, human confirmation, or runtime event per criterion; capability output alone remains traceable but not attested.
   - Independently verified requires a current hash-matched verified decision from an independent or human verifier for every satisfied criterion.
   - This summary is descriptive; it does not replace the configured execution policy gate or mutate durable run state.

6. **True process-restart persistence coverage**
   - PostgreSQL integration test starts a separate Node.js process with a fresh pool and adapter.
   - The child process reads the persisted verification decision and checks its artifact hash/verdict, proving the decision survives beyond adapter reconstruction in the original process.

## Key files
- `src/core/evidence.ts` — contracts, validation, hashing, memory store, verifier coordinator, run summary.
- `src/db/migrations/010_evidence_verification.sql` — PostgreSQL schema, RLS, immutability.
- `src/db/postgres-evidence-store.ts` — durable evidence adapter.
- `src/core/orchestrator.ts` — automatic evidence capture, recovery, evaluator traceability.
- `test/evidence.test.ts` — evidence contract and run-summary unit tests.
- `test/evidence-postgres.integration.test.ts` — PostgreSQL persistence, RLS, process restart, immutability.
- `test/postgres-execution-store.integration.test.ts` — receipt/evidence crash-window recovery.
- `README.md` and `PRODUCT_SPEC.md` — product/architecture contract.

## Verification status
- CI #351 passed on corrected code commit `92cfac4c8af64e36fa4149dbcdede41efa8e9173` (typecheck, full tests including PostgreSQL integration, production build).
- CI #353 passed on `7a520ce5b18534c6af83e6b75858acf0421e1abb`.
- The separate-process test, summary implementation/tests, and final documentation were committed after those runs. A fresh CI result on the exact current PR head is still required before calling the branch fully validated.
- A local clone/test run could not be performed in this environment because GitHub DNS/network access was unavailable. Do not claim local tests passed.

## Architecture invariants
- ExecutionStore remains the sole source of truth for run execution state and capability receipts.
- EvidenceStore is a separate append-only ledger, not a second execution store.
- Evidence references prove traceability, not truth.
- Capability outputs/provider receipts are not independently verified merely because they are success-shaped.
- A verification decision is valid only for its exact tenant/run/artifact/hash.
- No automatic external side-effect replay; recovery reuses completed receipts.
- Do not claim independent verification without a qualifying trusted verifier decision.

## Finalization checklist
- [x] Evidence contract and provenance.
- [x] PostgreSQL persistence, RLS, and immutability.
- [x] Automatic capability-output capture and receipt recovery.
- [x] Evaluator evidence traceability and cross-run rejection.
- [x] Trusted verifier authority and criterion-scoped policy.
- [x] PostgreSQL crash-window recovery integration.
- [x] Separate OS-process persistence integration.
- [x] Run-level verification summary and unit coverage.
- [x] README and handoff updated.
- [ ] Run and inspect full CI on the exact latest PR head.
- [ ] Keep PR #14 open until explicit merge approval.

## Working protocol
- Make real repository edits and test them; do not substitute pseudocode.
- Verify CI on the exact PR head SHA.
- Keep PR #14 open/unmerged unless the user explicitly approves merge.
