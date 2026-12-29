# GAP-015D — Production Business Context integration

## Goal

Connect the existing tenant-scoped Business Context subsystem to the durable production intake workflow. A production intake must not silently omit business facts when Business Context is enabled, and model-selected facts must never become an authorization source.

## Current-state finding

- Core already stores versioned business facts and immutable, tenant-bound context snapshots.
- BusinessContextResolver filters facts by trusted permissions and defaults to verified facts only.
- GovernedObjectiveIntelligence already accepts a trusted selectContext adapter, previews the selected facts, sends a minimized projection to objective composition/planning, hashes the selected fact content, and passes the selection plus expected hash to Core.
- Core re-resolves the selection at submission and rejects a changed context before persisting the run.
- The production intake factory did not wire selectContext; with Business Context enabled, the governed pipeline therefore defaulted to an empty factIds selection. The production factory also did not assert that the optional Business Context store matched the host's enabled state and tenant.

## Scope

1. Add a trusted selectContext application adapter to createProductionIntakeWorkflow, typed against verified TenantContext and ReadyForObjectiveInterpretation.
2. Pass the adapter directly to GovernedObjectiveIntelligence; never accept selection, permission, tenant, or fact-status authority from founder/model payloads.
3. Fail closed on inconsistent configuration:
   - Business Context enabled on the host requires the matching tenant-bound production store and a trusted selector.
   - A selector cannot be configured when Business Context is disabled.
   - A configured store must match the verified principal tenant.
4. Preserve the existing pipeline: preview only authorized verified facts, send only the minimized model projection, bind the selected content hash into provenance, and let Core re-resolve and verify the exact content before run creation.
5. Add focused composition tests for configuration boundaries and end-to-end selector forwarding through preview/model planning.

## Out of scope

- New Business Context schema or migration.
- New fact CRUD APIs, verification workflows, or permission model.
- Letting model output create, verify, or authorize facts.
- Changing Core's snapshot hash, run identity, execution authority, or recovery behavior.
- Exposing sensitive fact values in audit logs or provenance.

## Acceptance criteria

- Production intake cannot enable Business Context without a tenant-matched durable store and trusted selector.
- Production intake cannot accept a selector while Business Context is disabled.
- The selector receives only the verified host identity and ready interpretation.
- Selected facts are previewed by the host's permission-filtered resolver; the model receives only the existing minimized projection.
- The expected context content hash continues to be supplied to Core, which rejects changes between planning and persistence.
- Existing behavior remains unchanged when Business Context is disabled.
- Focused tests plus full pnpm typecheck, pnpm test, and pnpm build pass.