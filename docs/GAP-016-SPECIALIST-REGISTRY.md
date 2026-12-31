# GAP-016 — Specialist Identity, Contract & Registry

## Goal

Establish a versioned, immutable and tenant-enableable specialist registry that binds specialist responsibilities to exact Core capability contracts. This is workforce metadata and a deterministic assignment boundary; it is not a second orchestrator.

## Contract

Every registered specialist has:
- Stable `id@version` identity, domain, role and bounded responsibilities.
- Explicit out-of-scope work and a permission ceiling.
- Declared read/write data scopes.
- Exact capability ID/version bindings resolved from the Core `CapabilityRegistry`.
- A bounded task duration, required cancellation support and Core-only retry authority.
- Verification requirements whose completion authority remains Core evidence and evaluation.
- Explicit supported failure and escalation states.

Capability registrations remain authoritative for input/output schemas, permissions, risk, side effects, idempotency, timeout, budgets, rate and concurrency controls. A specialist contract may narrow these permissions and time bounds; it cannot expand them or override Core metadata.

## Registry behavior

`SpecialistRegistry` composes the existing `SpecialistCatalogue`, Core `CapabilityRegistry`, specialist contracts, and a trusted tenant enablement overlay. Construction rejects missing/duplicate contracts, stale capability versions, permissions outside the specialist ceiling, and capability timeouts beyond the specialist contract. Resolution requires an exact specialist identity and exact capability binding. The registry exposes metadata only and never invokes capabilities.

## Execution boundary

- Workforce planning may propose specialist assignments, but proposals are untrusted.
- Core remains the only execution authority and validates capability input, policy, tenant, approvals, budgets, admission, concurrency, receipts and recovery.
- Specialist identity and enablement are not authorization grants.
- No specialist may invoke a tool or provider directly through this registry.
- No generated response is completion evidence; Core evaluation and persisted evidence establish outcomes.
- Retry and recovery remain Core-governed; specialists cannot self-retry uncertain effects.

## Initial implementation scope

This slice provides strict contract validation, immutable metadata, exact capability binding, trusted tenant enablement, permission-ceiling enforcement, timeout ceilings, and registry tests. Persistent workforce records, assignment telemetry, quality scoring, scheduling and multi-worker specialist leases are separate follow-on work unless already backed by existing Core primitives.

## Acceptance

- Exact identity/version resolution; unknown or disabled identities fail closed.
- Duplicate, malformed and mismatched contracts are rejected.
- Every binding resolves to an exact registered capability version.
- Capability permissions must be a subset of the specialist permission ceiling.
- Capability timeout must not exceed specialist task duration.
- Planning-only specialists cannot be resolved as runtime capability executors.
- Registry output is immutable/read-only and never executes capabilities.
- Existing Core typecheck, test suite and build remain green.
