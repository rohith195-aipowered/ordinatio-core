# GAP-013: First Research Specialist

**Status:** Accepted technical design for the first Research capability slice  
**Date:** 2026-12-22  
**Target:** Prove that a specialist can perform bounded research through a registered, governed Core capability and return source-linked output.

## 1. Product outcome

The first specialist should complete a bounded research objective, such as identifying competitors, comparing public offers, and surfacing evidence-backed market observations. It must return useful findings, source records, explicit unanswered questions, and limitations. It must not represent generated text as verified truth.

GAP-013 is intentionally narrower than the full Research and Strategy domain. The first proof is one research capability, one specialist identity, one governed execution path, and one evidence-backed result.

## 2. Architecture boundary

- The application host owns provider selection, credentials, HTTP clients, provider-specific rate limits, and provider failure mapping.
- ORDINATIO Core owns the registered capability contract, trusted permission/risk/side-effect/cost metadata, execution, receipts, budget enforcement, durable state, evidence capture, and outcome evaluation.
- The provider receives only the bounded research request, stable logical idempotency key, and cancellation signal. Tenant and principal identifiers are not sent to the provider by this capability.
- The LLM or external research provider returns untrusted data. It cannot supply runtime policy, permissions, approval metadata, cost ceilings, or execution authority.

## 3. Capability contract

Identity:
- Capability: `research.market_brief@1.0.0`
- Specialist: `research@1.0.0`
- Side effect: `read_only`
- Risk: `low`
- Default permission: `research.external_sources`
- Idempotency: `unsupported` until a concrete adapter proves provider-side deduplication and billing semantics.
- A trusted maximum provider cost and timeout are required at registration.

Input:
- A bounded query and 1–10 explicit research questions.
- Optional geography, target customer, exact source-domain allowlist, and maximum source count.
- Unknown fields and malformed values fail closed.

Output:
- Provider identity, query, summary, source-linked findings, source records, unanswered questions, limitations, and completion timestamp.
- Each finding must map to a requested question and cite at least one returned source.
- Every requested question must be represented as answered or unanswered, never both.
- Source IDs are unique; URLs must be HTTPS; declared hostnames must match URL hostnames; explicit domain allowlists are enforced.
- Source count, excerpt length, report size, and all arrays are bounded.

## 4. Evidence and truthfulness

The report is a structured capability result. Existing Core automatic capability-output capture makes it traceable when a tenant-bound EvidenceStore is configured. Findings and excerpts are not independently verified merely because the provider returned them. The evaluator must cite evidence for each satisfied objective criterion; independent or human verification remains a separate policy-controlled step.

The summary is an orientation to the returned findings, not an independent fact source. Consumers should use each finding's source references and limitations when making decisions.

## 5. Failure and cost semantics

- Provider adapters must not place credentials in prompts, capability output, or ordinary logs.
- Provider errors should be mapped to existing `CapabilityExecutionError` categories only when the adapter has authoritative knowledge of the failure class. Unknown errors remain non-retryable.
- Because idempotency is declared unsupported in GAP-013A, the Core policy grant must explicitly allow that risk and the runtime will require approval for each invocation. This is intentionally conservative until a concrete provider adapter demonstrates reliable deduplication semantics.
- Cancellation, timeout, or a lost worker lease does not prove the external provider stopped processing.
- The capability declares idempotency unsupported until adapter semantics are demonstrated. Core's uncertain receipt/reconciliation rules remain authoritative.
- The capability declares a trusted `maxCostMicros`. Provider usage is forwarded when available; omitted usage causes the configured reservation to be charged under existing Core resource-budget semantics.

## 6. Delivery slices

### GAP-013A — Contract and governed capability
- Implement the provider-neutral ResearchProvider boundary.
- Implement the versioned Research capability registration and specialist catalogue definition.
- Strictly validate requests, source records, finding/source references, question coverage, timestamps, domains, output size, and cost usage.
- Add deterministic tests and exports.
- Do not claim live provider execution.

### GAP-013B — Production research provider adapter
- Select a provider based on supported source coverage, cost, data handling, rate limits, and available credentials.
- Implement bounded search/retrieval, timeout and cancellation, provider error classification, and usage reporting.
- Keep secrets host-owned.
- Verify source URLs and retrieval metadata; do not treat search snippets as full-document verification.

### GAP-013C — End-to-end governed research proof
- Register and enable the specialist in a trusted host.
- Submit a research objective through governed objective intelligence.
- Execute the registered capability through Core.
- Persist capability-output evidence and evaluate every objective success criterion.
- Inspect the run and produce an outcome report with source references, limitations, and verification status.
- Test worker interruption and ensure uncertain provider calls are not blindly replayed.

## 7. Acceptance criteria for GAP-013A

1. A host can construct a versioned research capability from an injected provider.
2. The specialist catalogue definition binds to the exact capability ID/version.
3. Inputs are bounded and reject unknown fields.
4. Provider output cannot introduce unrequested questions or unsupported source references.
5. Every finding has at least one valid HTTPS source with matching domain metadata.
6. Every requested question is answered or explicitly marked unanswered.
7. Provider usage is propagated; missing usage remains compatible with conservative Core budget settlement.
8. Tenant/principal identity is not passed to the external provider.
9. Existing Core permission, budget, receipt, recovery, evidence, and evaluation controls remain the only execution authority.
10. Typecheck, unit tests, PostgreSQL integration suite, and production build pass.

## 8. Non-goals

- A built-in web crawler or browser.
- Embedded provider credentials or a specific commercial vendor.
- A second orchestration or evidence store.
- Automatic retries of uncertain provider requests.
- Independent verification of source claims.
- Research UI, founder workspace, multi-specialist coordination, or business-wide replanning.


### GAP-013B — Tavily provider adapter

- The first concrete adapter uses Tavily Search through the host-owned HTTPS API. Its API key is injected by the application host and is never accepted from objective or capability input.
- The adapter issues one bounded search per requested question, applies the optional exact source-domain allowlist, deduplicates HTTPS source URLs, and returns provider excerpts as attributed evidence. It does not claim to have opened or independently verified the linked documents and does not synthesize claims beyond the returned excerpts.
- Tavily usage credits are converted to Core USD microdollars using a trusted host-supplied `costPerCreditMicros`; if any response omits usage, actual usage is omitted so Core applies the configured reservation conservatively.
- HTTP 401/403 map to configuration failure, 429 to rate-limited with parsed `Retry-After`, 408/5xx to transient, and other 4xx responses to permanent failure. Unknown transport/cancellation outcomes remain unknown and non-retryable.
- Each request is bounded by a host-configured timeout and the Core execution cancellation signal. The adapter does not claim provider-side idempotency; GAP-013A's approval and uncertain-receipt boundaries remain unchanged.
- Automated tests cover request shaping, host-owned credentials, source filtering, cost reporting, cancellation, and provider error mapping. A live provider smoke test requires a valid host-supplied Tavily key and is not part of CI.

### GAP-013B acceptance criteria

1. A host can construct a Tavily adapter without adding a provider SDK dependency.
2. Credentials remain host-owned and are not exposed in results or error messages.
3. Search requests are bounded by the validated question count and maximum source count.
4. Returned sources are deduplicated, HTTPS-only, and constrained by the requested exact-domain allowlist.
5. Every finding contains source-linked provider excerpts; questions without usable results are explicitly unanswered.
6. Provider usage is converted only from authoritative returned credit counts using a trusted conversion rate; missing usage falls back to Core reservation settlement.
7. Timeouts and Core cancellation abort in-flight HTTP requests.
8. Provider error categories are mapped conservatively; no automatic replay or idempotency claim is introduced.
9. Unit tests, typecheck, full test suite, and production build pass.
