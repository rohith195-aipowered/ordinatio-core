# GAP-013D3: Durable PostgreSQL Provider Usage Accounting

**Status:** Implementation in progress  
**Base:** `gap-013d-research-usage-accounting` (contains merged GAP-013D2)  
**Branch:** `gap-013d3-durable-postgres-provider-usage-accounting`

## Outcome
Move provider usage-unit reservations and settlements into PostgreSQL so tenant/run limits survive restarts, retries, concurrent workers, and resumed runs. Provider units remain independent from monetary cost.

## Durable model
Migration `018_provider_usage_budgets.sql` adds:
- `ordinatio_resource_budget_usage_units`: immutable ceiling plus reserved/spent counters per tenant or run scope and unit.
- `ordinatio_resource_budget_reservation_units`: reserved and actual quantity per unit for each capability attempt.

Both tables use tenant-keyed foreign keys, forced RLS, and least-privilege application grants. Existing monetary rows remain valid and receive no fabricated usage.

## Initialization and policy pinning
Within one transaction, `initializeRun` validates policy, locks/creates the tenant budget, and compares the exact tenant unit set and quantities with the persisted billing-window ledger. Additions, removals, renames, and quantity changes are rejected within a window. Existing run bindings must match exactly on resume, including run-unit ceilings. New run unit ceilings and planned-step counters are inserted atomically. An empty unit set is pinned too.

## Reservation transaction
`reserveCapability` preserves tenant binding and exact same-attempt idempotency across cost and units. Lock order is tenant budget, run budget, then unit ledgers and reservation. It validates both ceilings, then writes monetary counters, unit counters, call counters, and reservation rows in one transaction. Any failure rolls back all writes. Tenant-row locking serializes shared-window capacity across concurrent runs.

## Settlement transaction
`settleCapability` locks the reservation and parent scopes, loads all reserved unit rows, and validates actual usage. Duplicate, unknown, malformed, negative, unsafe-integer, or over-reservation values fail. Omitted actual units are conservatively charged at their reserved maximum. Unit and monetary settlement are independent but atomic. Exact replay succeeds; changed replay fails. Uncertain provider outcomes never release reservations.

## Database invariants
- Composite tenant foreign keys preserve tenant/run/reservation identity.
- Forced RLS uses `ordinatio.tenant_id`.
- Unit identities, configured limits, reservation identities, and reserved quantities are immutable.
- Actual quantities cannot exceed reserved quantities.
- Settled reservation-unit rows are immutable.
- SQL transactions use deterministic lock order.

## Compatibility
Monetary-only runs and existing migration-009 rows remain valid. Legacy reservations map to empty unit arrays. Memory adapter behaviour is unchanged. PostgreSQL fails closed on missing or inconsistent required ledgers. No provider-specific unit names or pricing are hardcoded.

## Acceptance criteria
1. Tenant and run ceilings persist across store/process instances.
2. Tenant policy identity, including unit names and quantities, is immutable per billing window.
3. Run unit policy is immutable across resume.
4. Reservation writes cost and all usage units atomically.
5. Concurrent runs cannot exceed a shared tenant unit ceiling.
6. Same-attempt replay is idempotent only for an exact cost/unit match.
7. Settlement validates and updates all unit ledgers atomically.
8. Omitted actual usage is charged at the reserved maximum.
9. Exact settlement replay succeeds; changed replay fails.
10. Failed transactions leave no partial counters or reservation rows.
11. RLS prevents cross-tenant access.
12. Legacy monetary-only behaviour remains compatible.
13. Integration tests cover concurrency, restart/resume, malformed units, policy mutation, settlement, rollback, and tenant isolation.
14. Orchestrator execution remains fail-closed when durable accounting is unavailable.

## Out of scope
Provider-specific pricing/conversion, automatic retries of uncertain provider calls, dynamic policy changes within an active window, invoicing, billing UI, and analytics.
