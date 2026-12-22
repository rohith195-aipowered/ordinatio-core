# ORDINATIO Core

**Working company name:** ORDINATIO (provisional; the name can change without changing the architecture).

An objective-to-execution orchestration runtime. Applications express outcomes; the runtime plans work, validates dependencies, gates sensitive actions for approval, invokes capabilities, records execution history, and evaluates whether the outcome was achieved.

## Product direction — Autonomous Business System

ORDINATIO is being developed toward an **autonomous business system** that helps founders create, launch, operate, and grow businesses. Its accepted workforce architecture is **hybrid: central governance with specialist execution**.

- **Central intelligence** understands business context, interprets objectives, plans work, delegates to specialists, monitors execution, and reports outcomes.
- **Specialist agents and capabilities** perform bounded domain work such as research, brand, development, marketing, sales, customer experience, operations, and finance.
- **ORDINATIO Core runtime** governs durable execution, permissions, approvals, state, leases, recovery, compensation, reconciliation, and verification.
- **Shared business context** provides structured, permission-scoped organizational knowledge across agents and workflows.
- **Human governance** provides visibility, approvals, autonomy limits, and intervention.

The long-term product serves both aspiring founders and existing businesses. The first proposed end-to-end MVP is a Business Launch System: business setup and research, brand preparation, website creation and verified deployment, followed by prospect research and approval-governed outreach. This is a product direction, not a claim that those application capabilities already exist in this repository.

**Architecture decision AD-001 (accepted):** central governance with specialist execution. The LLM proposes plans and decisions; the runtime remains authoritative for execution state and must govern consequential actions. Agents cannot bypass runtime policy or treat generated text as proof of external completion.

See [ORDINATIO Product & Technical Specification](./PRODUCT_SPEC.md) for the product definition, six capability domains, six-layer architecture, agent and capability contracts, data/context model, governance, MVP, roadmap, and acceptance criteria.



## GAP-008 — Evidence & Verification Contract

Evidence is modeled as immutable, tenant- and run-scoped artifacts with provenance and a canonical SHA-256 content hash. Capability outputs are captured automatically after successful receipt completion, including recovery from a completed receipt. Evidence writes use deterministic per-step-attempt IDs and idempotent content matching. The evaluator receives the run's evidence artifacts and must reference at least one artifact for each criterion it marks satisfied. These references establish traceability, not independent verification: agent/capability output remains unverified until a separate verifier records a decision bound to the exact artifact hash. PostgreSQL persistence enforces tenant RLS and immutable records. A host-configured `EvidenceVerificationCoordinator` can run independent or human verifier adapters; only those verifier classes may record a `verified` verdict, and a source cannot verify its own artifact. A trusted verification policy can require qualifying verified artifacts for every satisfied criterion (the default) or a named subset of objective criteria; invalid criterion names and insufficient evidence fail closed. The tenant/run-scoped `summarizeEvidenceVerification` read model distinguishes untraceable, traceable, attested (provider receipt, external observation, human confirmation, or runtime event), partially verified, and independently verified outcomes. Capability output alone is traceable but not attested; independent verification requires a current hash-matched decision from an independent or human verifier for each satisfied criterion. This summary is descriptive and does not replace the configured execution policy gate.

## GAP-012E — Grounded outcome interpretation

`interpretRunOutcome` builds a deterministic user-facing read model from a trusted tenant ID, the authoritative Core run snapshot, its event journal, and tenant/run-scoped evidence artifacts and verification decisions. It reports execution state, step progress, evaluator criteria, and evidence-verification level without invoking a model or copying raw capability outputs/provider errors into the report.

A run is reported as evaluated completion only when its Core status is `succeeded` and its evaluator result passes while accounting for every objective success criterion with no unmet or unknown criteria. Independent verification is a separate claim and requires hash-matched independent or human verification for every satisfied criterion. Traceable capability output, provider attestation, and independent verification are never conflated. Interrupted, rejected, failed, or unevaluated runs are not described as completed. Cross-tenant/cross-run evidence and events are rejected.

Example application composition:

```ts
const inspected = await host.inspect(runId);
if (inspected) {
  const report = interpretRunOutcome({
    tenantId: host.context.tenantId,
    run: inspected.run,
    events: inspected.events,
    artifacts: await evidenceStore.listArtifacts(runId),
    verifications: await evidenceStore.listVerifications(runId),
  });
}
```

The interpreter is a read model only. It does not mutate execution state, authorize actions, or replace Core's policy and verification gates.

## GAP-009 — Capability availability and admission governance

Registered capabilities may declare a trusted fixed-window rate limit (`maxCalls`, `windowMs`). The runtime checks a trusted operational availability resolver before admission: `enabled` and `degraded` capabilities may execute; `disabled` and `unavailable` capabilities fail closed. Rate-limited capabilities require a tenant-bound `CapabilityAdmissionStore`; the reference host rejects a missing or mismatched store. `MemoryCapabilityAdmissionStore` is for deterministic tests/local development only. `PostgresCapabilityAdmissionStore` uses an atomic upsert and a tenant-RLS-protected bucket so independent workers share the same quota. Admission is performed before the capability receipt is started and before the provider is invoked; throttling is reported as a rate-limited failure with a retry delay, never as authorization to replay an uncertain external effect. The same guard is applied to saga compensation in automatic failure handling, startup recovery, and operator resumption. An admission-only block is durably marked with `providerInvoked: false`, creates no compensation receipt, and can be explicitly resumed after availability or quota recovers; completed compensation receipts are reused without consuming quota.

## GAP-010 — Distributed capability concurrency governance

<sub>Implementation complete · merged in commit `1acac1a8c6cc2cd8028e9592e5f47e09000ad64d`</sub>

Capabilities may declare an immutable, trusted, per-tenant and exact-version `concurrencyLimit`. This is independent of GAP-009 fixed-window rate admission and the existing per-run worker lease. The durable slot lifecycle is `reserved → active → quarantined → released`: the first three states consume capacity; only `released` frees it. A reservation is idempotent for the exact tenant/capability/version/run/step/attempt/invocation-kind identity.

Migration `012_capability_concurrency.sql` adds tenant-RLS-protected policy and slot tables. `PostgresCapabilityConcurrencyStore` serializes acquisition and policy changes on the policy row, allocates monotonic BIGINT fencing tokens (decimal strings in TypeScript), and atomically pairs slot transitions with receipt transitions. `PostgresTenantTransactionRunner` provides transaction-local tenant context. Expired unactivated reservations are released only after exact receipt-absence verification; expired active invocations become quarantined and remain capacity-consuming. The WorkerRuntime runs this reaper during startup recovery and before each claim cycle. Lease renewal is fenced and is performed during forward and compensation provider execution.

The forward/compensation order is availability → slot reservation → rate admission → budget reservation → atomic receipt/slot activation → provider invocation. Admission failures release only an unactivated reservation. Provider timeouts, aborts, lost responses, and lease expiry do not prove provider termination. Quarantined slots require authoritative reconciliation; automatic replay is forbidden. PostgreSQL operator reconciliation releases the quarantined slot and transitions its receipt in the same transaction.

The implementation includes the core contract, registry metadata, PostgreSQL adapter/migration, memory adapter, forward and saga integration, worker/recovery/reference-host wiring, and unit/PostgreSQL integration coverage. CI #480 passed typecheck, the full test suite, PostgreSQL 16 integration, and production build on the final code-hardening commit; CI #481 passed on the latest documentation commit. It does not enforce provider-global quotas across tenants. A separate append-only slot event journal/metrics, quarantine-age escalation, and provider-specific authoritative recovery adapters remain follow-up work. PR #17 was merged after explicit approval.

## GAP-011A — Durable execution event journal

The existing per-run journal now has a versioned envelope for recording time, correlation and causation, actor, subject, and fencing context. Migration `013_durable_execution_event_journal.sql` backfills legacy rows and adds tenant-scoped correlation/type-time indexes. Event IDs are idempotent on the memory and PostgreSQL append paths: a retry with identical content returns the original event, while a content collision is rejected. The runtime database role is restricted to reading and appending journal rows and cannot delete runs (which would cascade-delete history).

This slice establishes the event contract and append-only persistence boundary. The transactional outbox, delivery workers, rebuildable projections, and operator audit/recovery APIs remain subsequent GAP-011 work.

## GAP-011B — Transactional execution outbox

Implementation in progress on branch `gap-011b-transactional-outbox`.

The outbox extends the existing per-run journal; it is not a second event log or execution authority. Migration `014_durable_execution_outbox.sql` creates tenant-RLS-protected publication records for newly appended events only. Historical GAP-011A events are not backfilled.

`PostgresExecutionEventWriter` is the shared transactional append primitive. Run snapshot/journal writes, receipt transitions, capability slot lifecycle changes, operator reconciliation, and their outbox rows are committed in the same PostgreSQL transaction. The execution state remains authoritative; journal rows remain append-only history; outbox rows contain delivery bookkeeping only.

`PostgresExecutionOutboxStore` provides at-least-once delivery with `FOR UPDATE SKIP LOCKED` claims, per-run sequence ordering, retry scheduling, and monotonically increasing claim-generation fencing. A stale worker cannot acknowledge or retry a newer claim. Expired claims can be reclaimed. Delivery retries do not release quarantined execution capacity.

The memory execution adapter also implements deterministic outbox claim, retry, acknowledgement, ordering, and stale-claim behavior for unit tests. External brokers, projections, and operator APIs remain outside this slice (GAP-011C/011D).

## Current engineering slice
- Versioned Research Specialist capability contract with bounded provider input/output, source-linked findings, strict citation-reference validation, HTTPS/domain checks, explicit unanswered questions, provider cost reporting, and Core registry integration (GAP-013A)

- Structured objective and success-criteria contract
- Evidence artifact and verification contracts with provenance, canonical content hashes, append-only verification history, in-memory and PostgreSQL adapters, automatic capability-output capture, recovery-safe idempotency, evaluator-to-evidence references, separate-process persistence coverage, and run-level verification summaries (GAP-008)
- Provider-independent planner and evaluator interfaces
- Execution-plan validation and dependency-cycle detection
- Versioned capability registry with input/output contracts, side-effect and idempotency metadata, availability governance, and optional rate limits
- Registry-backed capability input/output validation and optional plan-pinned capability versions
- Capability registry and execution context
- Deny-by-default policy engine with principal/capability grants and deny precedence
- Capability-declared permission requirements and trusted risk classification
- Policy decisions journaled before execution; approval requirements derived from policy
- Human approval gate for policy-sensitive actions
- Dependency-aware deterministic execution
- Execution-store abstraction with in-memory and PostgreSQL adapters
- Explicitly versioned durable run snapshots with fail-closed upgrade handling
- Atomic PostgreSQL run-snapshot + event writes
- Append-only, per-run ordered event history
- Crash recovery that marks in-flight capabilities interrupted instead of blindly retrying them
- Operator reconciliation for completed, failed, and explicitly retry-authorized uncertain steps
- Stable per-step logical idempotency keys and canonical payload-hash integrity checks
- Durable capability receipt ledger with started, completed, and uncertain states
- Explicit attempt numbering: a new attempt is created only after operator-authorized retry
- Resumable execution that restores persisted results, skips completed work, and reevaluates the original objective
- Expiring worker leases with exclusive claims, token-fenced heartbeats, and safe release
- PostgreSQL-backed worker lease coordination across processes
- Mandatory tenant identity on objectives
- Tenant-scoped execution-store facade isolating run snapshots, event history, receipts, recovery scans, and worker leases
- CI with PostgreSQL 16 integration tests for concurrency, approvals, and leases

## Architecture boundary

```text
Application -> Objective -> Planner -> Validated Plan
                                   -> Policy Authorization (default deny)
                                   -> Approval (policy-derived)
                                   -> Capability Runtime
                                   -> Outcome Evaluation
                                   -> Durable State + Event Journal
```

The core does not depend on a specific model provider, database, UI, or customer workflow. Those are adapters around the execution contract.

## Thin reference host (GAP-003)

`src/examples/reference-host.ts` is the application composition root. It is intentionally not an HTTP server or dashboard: the consuming application supplies verified authentication claims, a PostgreSQL-backed store factory, planner/evaluator, registered capabilities, policy and approval adapters, and an operator-authorization adapter.

The host resolves tenant membership before constructing the store, wraps the backing store in `TenantExecutionStore`, and does not expose the backing store. Tenant and principal identifiers on submitted objectives are injected from the verified identity rather than accepted from the request payload. Operator reconciliation is unavailable unless the application's authorization adapter approves the authenticated context.

Example composition from an application after its authentication middleware has verified the token:

```ts
import { Pool } from "pg";
import { PostgresExecutionStore } from "../db/postgres-execution-store.js";
import { createReferenceHost } from "./reference-host.js";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// req.auth.identity must be populated by trusted token-verification middleware.
// Never construct VerifiedIdentity from request-body fields.
const host = createReferenceHost({
  identity: req.auth.identity,
  tenantId: req.params.tenantId,
  workerId: process.env.WORKER_ID!,
  createStore: (trustedTenantId) => new PostgresExecutionStore(pool, trustedTenantId),
  capabilities: capabilityRegistrations,
  planner,
  evaluator,
  policyEngine,
  approvalGate,
  authorizeOperator: (context) => authorization.canOperate(context),
});

// Complete recovery before accepting new objectives or claiming work.
const startup = await host.start();
logger.info(startup, "ORDINATIO recovery complete");

// The host injects tenantId and requestedBy from verified identity.
const run = await host.submit({
  id: crypto.randomUUID(),
  description: "Prepare a launch research brief",
  successCriteria: ["The brief contains verified market evidence"],
});

// The application worker loop can call executeNext() on each polling cycle.
const resumed = await host.executeNext();
const execution = await host.inspect(run.id);

// For uncertain effects, expose reconcileStep/reconcileCompensation only
// through an operator-authorized application route. Never retry uncertain
// external effects without explicit confirmation that no effect occurred.
```

The reference host exposes `start`, `submit`, `executeNext`, `inspect`, `reconcileStep`, `reconcileCompensation`, and `resumeCompensation`. The application owns the PostgreSQL pool lifecycle and must use a non-superuser, non-`BYPASSRLS` database role. See `test/reference-host.test.ts` for tenant identity, approval, execution, event inspection, startup ordering, and operator authorization coverage.

## Run locally

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm dev
```

## PostgreSQL setup

Apply migrations `001_execution_store.sql` through `013_durable_execution_event_journal.sql` in order. Construct `PostgresEvidenceStore` with a `pg.Pool` and the authenticated tenant ID when storing evidence. Evidence artifacts and verification decisions are immutable, tenant-scoped, and hash-bound. Construct `PostgresExecutionStore with a `pg.Pool` and the authenticated tenant ID: `new PostgresExecutionStore(pool, trustedTenantId)`. The adapter binds tenant context to each checked-out connection and clears it before returning the connection to the pool. The caller owns the pool lifecycle. Use a non-superuser database role for application traffic; PostgreSQL superusers bypass row-level security.

## Capability-aware policy intelligence

Policy evaluation receives trusted registry metadata alongside principal, capability identity, permissions, and effective risk:

- Side-effect class must be explicitly authorized by the grant. If omitted, a grant permits only `read_only` and `reversible` operations.
- Irreversible operations require an explicit `allowedSideEffects: ["irreversible"]` grant and always require approval.
- Unsupported idempotency is denied unless the grant opts in with `allowUnsupportedIdempotency: true`; an allowed operation still requires approval.
- Grants can require a compensation capability for irreversible actions and cap the declared timeout with `maxTimeoutMs`.
- Explicit deny rules retain precedence over grants, and missing grants remain denied.

Each policy decision journals the trusted policy context (capability version, risk, permissions, side effects, idempotency support, compensation identity, and timeout) for later audit. Planner-supplied step risk is not authoritative. Legacy capabilities without registry metadata are treated conservatively as irreversible; their grants must explicitly authorize that class.

## Capability registry and contracts

Applications can provide a `CapabilityRegistry` instead of a loose capability list. Each registration binds an implementation to an immutable semantic version and trusted metadata:

- Input and output schemas (a deliberately supported JSON Schema subset: object, array, string, number, integer, boolean, null, enum, required properties, additional-property policy, and basic bounds).
- Trusted risk level and required permissions.
- Side-effect classification: `read_only`, `reversible`, or `irreversible`.
- Idempotency support: `native`, `adapter_managed`, or `unsupported`.
- An advertised timeout budget and optional compensating capability identity.

When a registry is configured, the orchestrator validates every planned capability input before policy authorization and validates provider output before persisting a successful receipt. A plan may pin `capabilityVersion`; if multiple versions are registered for one capability, a plan must pin the exact version. The registry freezes contract metadata after registration and rejects duplicate versions or unsupported schema keywords.

The registry's `timeoutMs` is enforced around capability execution by the orchestrator. On expiry, the runtime aborts the provider signal, marks the in-flight step interrupted, and leaves its durable receipt uncertain; the runtime does not assume that cancellation undid an external side effect. Providers should honor `ExecutionContext.signal` promptly. Compensation identity remains descriptive metadata until the compensation/saga milestone. The legacy capability-list constructor remains supported for backwards compatibility, but it does not provide registry contract validation or registry timeout enforcement. New integrations should use the registry path.

### Capability failure classification

Adapters may throw `CapabilityExecutionError` with a trusted category: `transient`, `permanent`, `rate_limited`, or `configuration`. Rate-limited errors must include a non-negative `retryAfterMs`. Unclassified exceptions are recorded as `unknown`. The runtime journals the category and advisory retryability (plus retry delay when supplied) on failure events. This metadata guides operator remediation; it does not authorize automatic retries. If a provider call was already in flight, its effect remains `unknown`, the receipt remains uncertain, and operator reconciliation is required before another attempt. A provider category is an adapter assertion, not independent proof that an external operation did or did not occur.

## Policy and execution governance

Every planned capability is evaluated against an explicit policy grant before execution. Grants bind a requesting principal to a capability, the permissions it may exercise, and the maximum risk it may execute. Explicit deny rules take precedence; missing grants, missing permissions, and risk above the grant maximum are denied. The runtime defaults to deny-all when no policy engine is configured.

Required permissions and risk are declared by trusted capability metadata, not by planner output. An undeclared capability risk is treated as high. Policy decisions are written to the execution journal. Approval requirements are derived from policy grants and trusted capability risk; a planner cannot lower risk or bypass approval by setting its own plan flags. Approval is bound to a canonical hash of the validated plan, tenant, requesting principal, exact gated step set, capability identities, trusted effective risk, required permissions, and policy IDs. The approval event records this binding plus the approving identity. On resume, the runtime reevaluates policy and recomputes the binding; a changed plan, permission set, capability risk, policy ID, or gated-step set invalidates the prior approval and blocks execution. Policy IDs must therefore identify an immutable policy revision (or otherwise change whenever its effective rules change). Structured approval adapters should return `{ approved: true, approverId }`; the legacy boolean result remains supported and is attributed to the adapter as `approval-gate`, not to an individually authenticated human. The original approval decision is required again when resuming a gated run.

Configure `StaticPolicyEngine` with explicit `PolicyGrant` entries for the principal and capabilities your application intends to authorize. Production deployments should supply a policy engine backed by their identity, tenancy, and authorization source.

## Tenant isolation

Every objective must carry a non-empty `tenantId`. Resolve the principal and tenant with `resolveTenantContext` from claims produced by trusted authentication middleware; the helper verifies that the tenant is included in the principal's verified membership claims (token verification remains the auth adapter's responsibility). Use the resulting `tenantId` for `TenantExecutionStore(tenantId, backingStore)` and `new PostgresExecutionStore(pool, tenantId)` as the only stores supplied to an application's orchestrator, worker runtime, recovery process, and control-plane operations. The facade validates ownership on reads and writes, filters recovery scans, and checks receipt and lease ownership before allowing access. Run IDs are globally unique in the backing store; a tenant cannot overwrite an existing run owned by another tenant.

Treat the backing store as a privileged infrastructure dependency: do not expose it to application handlers, capability implementations, or tenant-facing code. Give each request the scoped facade for its authenticated tenant. Tenant identity must come from trusted authentication/session context, never from planner output or untrusted objective payloads.

**Boundary:** PostgreSQL RLS now protects the durable execution tables, including runs, events, approval decisions, worker leases, and capability receipts. The adapter requires an explicit tenant context, and composite foreign keys prevent child records from being attached to a run in another tenant. The application must still resolve tenant identity from verified authentication claims and use a non-superuser, non-`BYPASSRLS` database role. The in-memory adapter and application facade remain useful defense-in-depth, not substitutes for database enforcement.

## Input and plan validation

Planner output is treated as untrusted input. Before a run is created, the runtime validates the objective and complete plan: required identifiers and descriptions, objective binding, step-count limits, dependency array shape and uniqueness, dependency references and cycles, risk values, approval flags, and JSON input structure. Plans are limited to 100 steps and 256 KiB serialized; JSON values are bounded by depth and node-count limits.

Capability inputs and objective context must be strict JSON. The canonicalizer rejects undefined values, non-finite numbers, BigInt, functions, symbols, circular references, sparse arrays, custom object prototypes, accessors, non-enumerable properties, and Unicode-normalized key collisions. Strings and keys are normalized to Unicode NFC, object keys are sorted, and negative zero is normalized before hashing. Capability payload hashes use this same canonical representation.

The runtime clones and deeply freezes the validated objective and plan before passing them to the planner, capabilities, evaluator, or approval flow, preventing downstream code from mutating caller-owned input or changing the validated execution definition. Resumed runs validate their persisted objective and plan again before execution.

## Operator reconciliation integrity

When an operator resolves an interrupted capability, the runtime commits four related facts as one store operation: the updated run snapshot, the next ordered event-journal entry, the capability receipt transition, and the operator's audit context in the event payload. A confirmed completion changes the receipt to `completed` and stores the supplied result; a confirmed failure changes it to `failed`; an explicitly authorized retry closes the old attempt as `reconciled` and increments the step attempt so a new receipt can be created without overwriting history. The old attempt is never silently reused.

The PostgreSQL adapter performs this work in one transaction while holding the run row and receipt row locks. It verifies that the persisted step is still interrupted at the expected attempt and that the receipt belongs to the same run and step. Concurrent or stale reconciliations are rejected. The in-memory adapter applies the same state and identity checks for tests and development. Migration `007_reconciliation_receipts.sql` adds the distinct `reconciled` receipt state.

## Snapshot compatibility

Every durable `RunRecord` carries a `schemaVersion`. The current format is version `1`; the PostgreSQL adapter stores the version both in the JSON snapshot and in the `snapshot_version` column, with a database check that keeps them consistent. Migration `006_run_snapshot_versioning.sql` upgrades historical unversioned snapshots (v0) to v1. Store reads pass snapshots through the upgrade boundary before exposing them to the runtime. Unknown future versions and inconsistent metadata fail closed; they are never silently interpreted as the current shape. When the snapshot contract changes, add an explicit version-to-version upgrader and a migration before incrementing `CURRENT_RUN_SNAPSHOT_VERSION`.

## Recovery safety

A process can crash after a capability performs an external side effect but before the runtime records success. ORDINATIO marks such a step `interrupted` and requires operator reconciliation. A retry is only authorized after an operator confirms that no external effect occurred. The runtime writes a durable `started` receipt before invoking a capability and persists the provider result as a `completed` receipt before marking the step successful. The logical idempotency key is always `runId:stepId`; the canonical SHA-256 payload hash is stored separately and rejects changed input for the same attempt. If the provider call throws or the process dies before completion is recorded, the receipt remains or becomes `uncertain` and blocks automatic re-execution. Capability adapters should pass the logical key to providers that support idempotency.

After reconciliation, `Orchestrator.resume(runId)` restores persisted successful results, executes only pending steps, and evaluates the original objective. It refuses to resume while any step remains uncertain or unresolved. An explicitly authorized retry increments the step attempt; it never overwrites the previous receipt.

## Current limitation

`WorkerRuntime.claimNext()` claims only interrupted runs whose uncertain steps have already been reconciled and whose remaining work is pending. `executeClaim()` hands the lease to `Orchestrator.resume()`, renews it while execution is active, and releases it on completion. The orchestrator validates the lease before resuming and before each capability step, fencing off workers whose lease was lost. Lease expiry permits another worker to claim abandoned work, but operators must still reconcile uncertain in-flight capability effects before retrying them. Durable receipts narrow the crash window and prevent the runtime from blindly repeating an operation; they cannot guarantee exactly-once external side effects when a provider lacks idempotency support or when a provider accepts an action but its response is lost.


### Worker lease fencing

During resumed execution, heartbeat failure aborts the execution signal exposed to capability providers. Snapshot/event writes and capability completion are fenced against the active lease token in both memory and PostgreSQL adapters; PostgreSQL locks the lease row while committing fenced writes. Providers should honor `ExecutionContext.signal` promptly. A provider that ignores cancellation may still finish an external side effect; the runtime then refuses stale completion writes and leaves the outcome for reconciliation.


## Worker startup recovery

A durable worker should recover interrupted forward executions and unfinished sagas once during process startup, before it begins claiming new work. The core intentionally exposes these as explicit lifecycle hooks because this repository does not own an application server or worker process.

First recover forward execution snapshots. The hook acquires a per-run lease, rereads the snapshot after acquiring it, and atomically records the recovered state and event. Matching completed receipts restore successful step results; uncertain, started, missing, or mismatched receipts remain interrupted for operator reconciliation. `claimNext()` repeats this lease-fenced scan on each polling cycle, so a worker can recover work whose previous owner’s lease expires after startup.

```ts
const worker = new WorkerRuntime({
  store: tenantScopedStore,
  workerId: process.env.WORKER_ID!,
  leaseDurationMs: 30_000,
});

const forwardRecoveries = await worker.recoverRunsOnStartup();
// Alert on recovered runs whose steps remain interrupted.
// Do not retry uncertain external effects automatically.
```

Then recover unfinished sagas:

```ts
const recoveryOutcomes = await worker.recoverSagasOnStartup({
  registry: capabilityRegistry,
  policyEngine,
  approvalGate,
});

// Record/alert on "interrupted", "failed", or "rejected" outcomes.
// "busy" means another worker currently owns that run.
// Only after startup recovery completes should the worker enter its claim loop.
for (const outcome of recoveryOutcomes) {
  if (outcome.status !== "compensated" && outcome.status !== "busy") {
    logger.warn({ outcome }, "Saga requires attention");
  }
}

const claim = await worker.claimNext();
```

The startup hook scans durable failed/interrupted runs for an unfinished saga lifecycle, claims each candidate with the same per-run lease mechanism used by normal workers, and renews that lease while compensation is executing. If the lease is lost, the compensation signal is aborted and stale journal/receipt writes are fenced. Completed compensation receipts are reused; ambiguous receipts remain blocked for explicit operator reconciliation. Call this hook on every worker process start, not on every polling iteration. Each worker may call it safely: the database lease ensures only one worker recovers a given run at a time.

## Compensation and saga execution

The first saga slice exposes `compensateRun(run, ...)` for an explicitly failed or interrupted run. It derives reverse dependency order from the persisted plan (not array order), preflights every successful side-effecting step before performing any reversal, and refuses to start if a successful side effect has no declared compensation capability. Read-only steps are skipped.

A forward capability declares its separately registered inverse through `compensationCapability`. The inverse receives a structured payload containing the original step ID, input, output, summary, and original idempotency key. Its own input/output schemas, timeout budget, trusted risk, permissions, and policy grant are enforced. Compensation policy decisions are journaled; approval-required reversals pass through the approval gate, with the approver identity recorded in the event journal.

Each inverse has its own durable receipt under `runId:stepId:compensation`. Completed receipts are reused on replay. Started/uncertain/failed receipts are never automatically re-executed. Compensation runs in reverse dependency order and stops at the first uncertain failure, leaving earlier reversals untouched. If any original forward step is still running or interrupted, compensation is blocked until that forward effect is reconciled.

The orchestrator now automatically invokes compensation after a definite failed outcome or other definite run failure when a capability registry and durable store are configured. It never starts compensation while a forward step is running or interrupted, because that external effect must first be reconciled. The saga coordinator persists each inverse receipt and journal event; replay reuses completed reversals and blocks uncertain attempts.\n\nOperators can resolve an uncertain inverse with `reconcileInterruptedCompensation(store, request)`. A confirmed completion stores the provider result; a confirmed failure closes the receipt; an authorized retry requires explicit confirmation that no external effect occurred, closes the old attempt as `reconciled`, and allows the next saga invocation to create a new numbered attempt. The operator identity and reason are appended to the event journal atomically with the receipt transition. Providers must implement real inverse behavior and honor cancellation; a compensation call is not a database rollback and cannot guarantee reversal of an external effect.


## Tenant-scoped Business Context (GAP-005)

Business Context is a separate persistence boundary from execution state. It stores business facts and the exact context snapshots supplied to tasks; it does not own objectives, run state, events, leases, approvals, or capability receipts.

Construct a tenant-bound adapter from trusted authentication context:

```ts
const contextStore = new PostgresBusinessContextStore(pool, verifiedTenantId);
const resolver = new BusinessContextResolver(contextStore);

const fact = await contextStore.createFact({
  entityType: "business",
  entityId: "acme",
  key: "public_name",
  value: "Acme",
  source: { type: "user", reference: "onboarding:profile" },
  status: "verified",
  recordedBy: authenticatedPrincipalId,
});

const contextSnapshot = await resolver.resolve({
  entityType: "business",
  entityId: "acme",
  permissions: ["business.profile.read"],
  runId: "optional-run-id",
});
```

Facts are identified by tenant, entity type, entity ID, and key. Revisions require the expected current version and append a new immutable version; stale concurrent writes fail rather than overwrite newer data. Each version records its source type/reference, recording principal, verification state, and required permissions. Agent-originated facts cannot be marked verified at ingestion. Proposed facts are excluded from normal context resolution unless explicitly requested; rejected facts are never returned as current context.

Permission filtering requires every permission attached to a fact. Explicit fact-ID resolution fails closed if a requested fact is missing, rejected, or inaccessible. The PostgreSQL adapter applies tenant RLS on every connection; the in-memory adapter is for tests and development only.

A `BusinessContextResolver` persists a content-hashed snapshot of the exact fact versions it resolved. Snapshot identity, tenant, run reference, timestamp, and fact content are covered by the hash. Fact versions and snapshots are append-only at the database boundary. A later fact revision does not change a previously stored context snapshot.

Apply migration `008_business_context.sql` after the existing execution migrations, followed by `009_resource_budgets.sql` when enabling budget governance. It creates tenant-RLS-protected fact identity, immutable version, and context snapshot tables. The application database role needs SELECT/INSERT/UPDATE on the fact identity table and SELECT/INSERT on the immutable version and snapshot tables; UPDATE/DELETE on immutable tables are rejected by database triggers.


## Objective execution with Business Context (GAP-006)

The reference host can optionally receive a tenant-bound `BusinessContextStore` and a trusted permission resolver. When configured, each submitted objective is resolved against verified, permission-visible facts before the planner is called. The resulting immutable snapshot is persisted by the Business Context store, bound to the newly allocated run ID, and embedded in the durable objective snapshot. This keeps the execution record self-describing while the Business Context store remains the authoritative fact and snapshot store.

```ts
const businessContextStore = new PostgresBusinessContextStore(pool, verifiedTenantId);
const host = createReferenceHost({
  // ...verified identity, execution store, capabilities, planner, policy and approval adapters
  businessContextStore,
  businessContextPermissions: async (tenantContext) =>
    authorization.permissionsFor(tenantContext.principalId, tenantContext.tenantId),
});

await host.start();
const run = await host.submit({
  id: "objective-42",
  description: "Prepare a launch plan for the current service area",
  successCriteria: ["A launch plan is prepared"],
});

// Planner and capabilities receive the same pinned snapshot through objective.businessContext.
const snapshot = run.objective.businessContext;
```

The permission callback is application-owned and receives verified tenant/principal context; permissions are never accepted from objective input. If no callback is provided, the host grants no fact permissions (least privilege). A mismatched tenant store fails at host construction. Caller-supplied context snapshots are stripped at the host boundary. The run-created event records the snapshot ID and content hash, and resume validates the embedded snapshot hash and run binding instead of resolving newer facts. Without a configured Business Context store, existing objective execution remains unchanged.


## Durable resource budgets (GAP-007)

A budgeted reference host receives a tenant-bound `ResourceBudgetStore` and a trusted `resourceBudgetPolicy` callback. The policy includes a stable `tenantBudgetId` (normally the billing period), tenant-wide and per-run cost ceilings, capability-call ceilings, step ceilings, a maximum run duration, and an optional approval threshold. When the sum of trusted per-capability maximum costs reaches that threshold, the normal human approval gate is required and its binding includes the budget policy. Budget policy is snapshotted into each run so recovery cannot silently adopt a more permissive policy.

Every registered capability must declare `maxCostMicros` in trusted registry metadata when budgets are enabled. Values are USD microdollars. The runtime reserves this maximum atomically against both tenant-window and run budgets before invoking the capability. A successful capability may report `usage.costMicros`; otherwise the full reservation is charged conservatively. If actual reported cost exceeds the reservation, the overrun is journaled and the run fails after recording the completed external action. Uncertain effects retain their reservation; the runtime never refunds an unknown outcome automatically.

The PostgreSQL adapter uses tenant RLS and transactional row locks to serialize concurrent reservations. The in-memory adapter is for tests and development only. Provider/model planning costs are not inferred by the core; planner adapters must be separately metered if those costs are to be included in a complete organization bill. This milestone enforces capability execution budgets, not external provider-side hard spending caps.


## Recovery projections and escalation (GAP-011C)

Recovery projections are tenant-scoped operational read models derived from the existing execution journal. They summarize unresolved steps, started/uncertain receipts, quarantined capability slots, incomplete sagas, and blocked recovery attempts, including the earliest unresolved timestamp for each escalation condition family. They never authorize execution, replay a provider call, release a slot, or mutate a receipt.

Apply migration `015_recovery_projections.sql` after migrations 001–014. It creates forced-RLS projection, item, escalation-policy, and escalation tables. The runtime database role receives SELECT/INSERT/UPDATE but no DELETE; projection and escalation identity columns are protected by database triggers. Provision `ordinatio_app` before applying the migration or grant the equivalent privileges manually.

A tenant-bound PostgreSQL projection adapter can be created from verified tenant context:

```ts
const projections = new PostgresRecoveryProjectionStore(pool, verifiedTenantId);
const outbox = new PostgresExecutionOutboxStore(pool, verifiedTenantId);

await projections.setPolicy({
  startedReceiptAfterMs: 60_000,
  uncertainReceiptAfterMs: 5_000,
  quarantinedSlotAfterMs: 30_000,
  incompleteSagaAfterMs: 120_000,
  recoveryBlockedAfterMs: 10_000,
});

// A delivery worker claims from PostgresExecutionOutboxStore, applies the event,
// commits the projection, and only then acknowledges the outbox claim.
for (const claim of await outbox.claimOutboxBatch(workerId, 100, 30_000)) {
  await projections.applyOutboxClaim(claim);
  await outbox.acknowledgeOutbox(claim);
}

await projections.evaluateEscalations();
const openSignals = await projections.listOpenEscalations();
```

Thresholds are tenant-configured in milliseconds; omitted or NULL thresholds disable that signal. A disabled policy pauses evaluation and leaves existing open signals unchanged. Threshold age starts when the current escalation condition begins; receipt started-to-uncertain transitions reset condition age, while saga started-to-interrupted transitions preserve the saga's original lifecycle age. The separate first-unresolved timestamp remains available for continuous unresolved duration. When an item's authoritative lifecycle event resolves it, the next escalation evaluation resolves its open signal. A subsequent attempt is tracked independently for receipts. Quarantine age raises an escalation only: it is never evidence that the provider stopped and never releases capacity.

Migration 014 intentionally did not backfill historical outbox rows. When a projector first sees an event for a run, it bootstraps from that run's complete journal prefix through the claimed sequence, including history written before the outbox existed. Projection writes are committed before outbox acknowledgement, making delivery replay safe. Sequence gaps trigger a journal rebuild; events are ordered per run, not globally.

Forward and saga recovery now emit explicit `recovery.started`, `recovery.blocked`, and `recovery.completed` lifecycle events. These events describe recovery workflow outcomes; they do not replace run, receipt, or slot state as the execution authority.
