# GAP-013E — Research Quality & Evidence-Backed Synthesis

**Status:** Initial implementation in progress  
**Base:** GAP-013D3 merged commit `d5947d4cf0d1720f824f1c1bc2073a7371ae8386`  
**Branch:** `gap-013e-research-quality-evidence-synthesis`

## 1. Objective

Improve the Research Specialist from returning source-linked retrieval output to returning a structured report with deterministic diagnostics about evidence coverage, hostname diversity, publication-date coverage, and unanswered questions.

This slice deliberately separates measurable evidence structure from semantic truth. It must not assign a probability that a claim is true, infer source ownership independence from hostnames, or claim that sources agree merely because they cite the same finding.

## 2. Architecture boundaries

- The provider continues to return untrusted research findings and source records.
- The host validates every source, finding, question mapping, and source reference before assessment.
- The deterministic quality assessor consumes only validated findings, sources, and unanswered questions.
- Core remains responsible for execution authority, approvals, receipts, recovery, budgets, evidence persistence, and objective evaluation.
- Existing EvidenceStore artifacts remain append-only and tenant/run-bound.
- Independent verification remains a separate policy-controlled operation using trusted human or independent verifier adapters.

## 3. Initial quality dimensions

For each finding, compute:
- Number of cited source records.
- Number of distinct source hostnames.
- Whether citations span multiple hostnames (`cross_domain`) or one hostname (`single_domain`).
- Publication-date freshness (`recent`, `mixed`, `dated`, or `undated`) using an injectable reference time and configurable freshness window.

For the report, compute:
- Evidence coverage (`broad`, `partial`, or `thin`) using deterministic citation-structure rules.
- Distinct hostname count and finding-level corroboration counts.
- Unanswered question count.
- Undated and stale source counts.
- Explicit caveats explaining what the diagnostics cannot establish.

These labels describe structure and metadata only. A distinct hostname does not prove distinct ownership, editorial independence, credibility, or truth. Search snippets may omit context. Contradiction detection is not inferred from hostname or citation counts.

## 4. Versioning and compatibility

- The Research capability advances from `research.market_brief@1.0.0` to `research.market_brief@1.1.0`.
- The specialist catalogue binding advances with the capability.
- The output schema advances to schema version 2 and includes a required `quality` assessment object.
- Provider input and Tavily credentials remain unchanged.
- Provider usage reporting and GAP-013D3 reservation/settlement semantics remain unchanged.
- Existing v1.0.0 registrations remain immutable; hosts must register the exact version they intend to execute.

## 5. Acceptance criteria

1. Quality assessment is deterministic for a fixed report and reference time.
2. Every finding's quality assessment resolves only its validated supporting source IDs.
3. Same-hostname repetitions are not labelled cross-domain corroboration.
4. Freshness distinguishes recent, mixed, dated, and undated cited sources.
5. Overall coverage is based on declared deterministic thresholds and unanswered-question count.
6. The report contains caveats that explicitly prevent interpreting structural diagnostics as truth, confidence, source ownership, or contradiction verification.
7. The quality assessment is included in capability output and therefore captured by the existing Core evidence pipeline.
8. Capability version and output schema version are advanced rather than silently mutating v1.0.0.
9. No changes weaken governance, tenant isolation, evidence immutability, budgets, or recovery.
10. Unit tests, full CI, PostgreSQL integration tests, typecheck, and production build pass.

## 6. Deferred follow-on work

The initial deterministic assessor does not perform semantic source-content comparison. A later slice may add structured source-level stances (supports, contradicts, contextualizes) from a separately bounded synthesis component, but such annotations must be validated against exact source excerpts and remain unverified until an independent/human verifier confirms them.

Not included here:
- A truth probability or model-generated confidence score.
- Automated claim verification by search snippets.
- Web crawling or full-page retrieval.
- Changes to the Core EvidenceVerificationPolicy.
- New provider credentials, permissions, or side effects.
- Changes to resource-budget or durable execution semantics.