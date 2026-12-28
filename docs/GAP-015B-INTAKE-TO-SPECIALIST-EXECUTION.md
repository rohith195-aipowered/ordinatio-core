# GAP-015B — Durable intake to specialist execution

## Delivered

`createProductionIntakeWorkflow` composes the already durable production stores and governed Core host into one per-principal workflow:

1. Founder intake and multi-turn interpretation via `IntakeOrchestrator`.
2. Typed clarification, correction, and conflict-resolution commands.
3. Exact review/hash-bound founder confirmation via `IntakeObjectiveReviewCommands`.
4. Governed objective composition and planning via `GovernedObjectiveIntelligence`.
5. Specialist routing against the production host's exact, trusted specialist catalogue and tenant enablement overlay.
6. Core feasibility validation and `submitPlanned`; Core remains the only execution authority.
7. Durable submission reconciliation, using Core's authoritative tenant/principal/objective lookup.
8. Bounded, tenant/principal-scoped reconciliation scheduler ticks.

## Usage contract

The caller supplies:

- A `ProductionHost` already started successfully by `startProductionHost`.
- A verified `IntakePrincipal` matching the production host's tenant and principal exactly.
- A `BudgetedIntelligenceModelGateway` backed by the durable PostgreSQL intelligence usage store and trusted budget-policy resolver.

The factory does not accept a raw model adapter. Model calls must pass through budget reservation, timeout enforcement, durable audit settlement, and interpretation checkpoint storage.

The production host must have a `SpecialistCatalogue` and trusted `enabledSpecialists` overlay configured, along with matching registered Core capabilities. Model-produced specialist assignments remain proposals; exact catalogue binding, enabled overlay, capability registry, plan feasibility and Core policy checks are authoritative.

## Reconciliation

The lookup adapter delegates to `PostgresExecutionStore.getRunByObjectiveIdentity`. A database lookup that returns authoritative absence maps to `absent`; identity conflicts map to `conflict`; database/transport exceptions propagate and are handled as unknown by the existing reconciliation worker. No error is converted into absence.

The scheduler is exposed as `workflow.scheduler.runOnce(principal)`; deployment infrastructure must invoke it periodically using the verified principal registry. This PR does not add global cross-tenant enumeration or a hosted cron service.

## Security boundaries

- No tenant or principal identity is accepted from founder request payloads.
- Workflow construction rejects mismatched tenant/principal identity and mismatched tenant-bound stores.
- The host's verified identity is the only authority for Core submission.
- No raw model gateway bypasses budget and audit controls.
- Unknown Core lookup outcomes never authorize resubmission.
- Specialist enablement and capability policy remain trusted application configuration, not model output.

## Acceptance

- Workflow construction fails closed for identity, tenant-store, catalogue, or worker identity mismatches.
- Founder confirmation follows existing durable pending/submitted transitions.
- Reconciliation reuses the existing lease-fenced runtime and authoritative Core identity lookup.
- Full repository typecheck, tests, and production build pass.
