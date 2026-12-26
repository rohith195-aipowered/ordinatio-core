# GAP-013D2: Provider-Unit Budget Enforcement

**Status:** Proposed implementation contract  
**Base:** `gap-013d-research-usage-accounting`  
**Branch:** `gap-013d2-provider-unit-budget-enforcement`  
**Scope:** Core contracts, in-memory enforcement, and orchestrator integration. Durable PostgreSQL enforcement is GAP-013D3.

## 1. Outcome

Provider-reported usage units must be governed before and after a capability invocation. A capability declares trusted maximum quantities for named units; the tenant/run policy defines independent ceilings for those same units. The runtime reserves the declared maximum before dispatch and settles against provider-reported actual usage after execution.

Usage units are not currency. They must never be converted to, added to, or compared with `costMicros`.

## 2. Existing foundation

GAP-013D1 adds the provider-neutral `UsageUnit { unit, quantity }` contract and forwards Tavily credits through `CapabilityUsage.units`.

Existing Core resource budgets already reserve and settle monetary cost before/after execution. GAP-013D2 extends that same lifecycle without changing its currency semantics.

## 3. Trusted declarations

### Capability registration

Add optional trusted `maxUsageUnits` metadata to `CapabilityRegistration`. Each entry is a maximum reservation for one stable unit identifier:

- Unit identifiers follow the existing D1 validation rules.
- Quantities are non-negative safe integers.
- Unit identifiers are unique within a declaration.
- The declaration is bounded to the existing maximum unit count.
- A capability version's declaration is immutable and host-owned.
- Planner input and provider output cannot set or increase the maximum.

### Resource budget policy

Add optional independent tenant and run ceilings:

- `tenantMaxUsageUnits`: per-tenant billing-window ceiling by unit.
- `runMaxUsageUnits`: per-run ceiling by unit.

For a unit used by a capability, both ceilings must explicitly contain that unit. Missing policy coverage fails closed before provider dispatch. The run ceiling must not exceed the tenant ceiling. Policy snapshots are persisted in the run's immutable resource-budget binding and must match on resume.

No implicit conversion between different unit names is allowed. For example, `tavily_api_credits` cannot be compared with tokens or currency.

## 4. Reservation and settlement contract

Extend the existing resource-budget reservation with:

- `reservedUsageUnits`: immutable maximum quantities reserved for this attempt.
- `actualUsageUnits`: actual quantities recorded at settlement, when reported.
- Existing monetary fields and status remain unchanged.

Before dispatch:
1. Validate trusted capability maxima.
2. Validate that tenant and run policies cover every declared unit.
3. Atomically reserve all declared quantities against tenant and run ceilings.
4. Reject before capability execution if any ceiling would be exceeded.
5. Repeated reservation for the same tenant/run/step/attempt is idempotent only when both monetary and unit reservations match exactly.

After execution:
1. Validate provider-reported units against the reservation.
2. Reject unknown units, duplicate units, malformed quantities, or quantities above the reserved maximum.
3. If usage units are omitted, conservatively settle the full reserved maximum for every declared unit.
4. Settle unit quantities and monetary cost independently.
5. Repeated settlement is idempotent only when both actual monetary cost and actual unit quantities match exactly.
6. Settlement cannot silently change an existing reservation or release consumed usage.

A provider may report a subset of reserved units; omitted declared units are charged at their full reservation to avoid undercounting.

## 5. Orchestrator behaviour

- Resolve maximum unit declarations from trusted, exact-version capability registration metadata.
- Reserve maximum units before invoking the capability.
- Apply the same reservation and settlement semantics to fresh execution, completed-receipt reuse, resumed execution, and recovery paths.
- Provider output cannot enlarge a reservation.
- If a capability returns units without a trusted maximum reservation, fail closed and record the execution as an accounting/governance failure; never treat the result as unmetered success.
- If actual usage exceeds a reserved maximum, settle the reserved amount only if safe to do so, record the overrun, and fail the run. Do not silently accept the overrun.
- Preserve existing cost accounting, approval threshold and event semantics.

## 6. Memory adapter

GAP-013D2 implements deterministic in-memory enforcement for development and tests:
- Tenant and run usage ledgers are independent by unit identifier.
- Reservations count against available capacity immediately.
- Settlement moves reserved quantities to consumed quantities.
- Failed attempts do not accidentally free a reservation when the provider outcome is uncertain.
- Tenant policy changes inside an existing budget window are rejected.
- Run policy bindings are immutable across resume.
- All arithmetic checks safe-integer overflow before mutating state.

The memory adapter is not production durability and must remain documented as development/test only.

## 7. PostgreSQL boundary

GAP-013D2 does not claim production persistence for provider-unit budgets. Until GAP-013D3 adds durable PostgreSQL ledgers and atomic transactions, production hosts must fail closed when provider-unit limits or capability unit reservations are configured with a store that cannot enforce them.

GAP-013D3 will add tenant/run unit scopes and reservation rows, RLS policies, atomic locking and transaction semantics. All relevant updates must be atomic; PostgreSQL transactions provide all-or-nothing visibility, and row-level locks serialize concurrent budget updates.

## 8. Non-goals

- Durable PostgreSQL unit accounting (GAP-013D3).
- Provider-specific pricing or conversion.
- Currency conversion.
- Automatic retries of uncertain external provider calls.
- Dynamic or planner-controlled budget changes.
- A general-purpose billing and invoicing subsystem.

## 9. Acceptance criteria

1. A registered capability can declare trusted maximum usage units.
2. Tenant and run ceilings are validated independently for every declared unit.
3. Missing unit policy coverage fails closed before capability execution.
4. Reservation occurs before provider invocation.
5. Tenant and run limits prevent over-reservation.
6. Same-attempt reservation replay is idempotent only for an exact match.
7. Actual usage is validated against reserved unit names and quantities.
8. Missing actual usage is conservatively charged at the reserved maximum.
9. Unit and monetary accounting remain separate.
10. Settlement is immutable and idempotent for exact matches.
11. Arithmetic overflow and malformed values fail closed without partial in-memory mutation.
12. Fresh, resumed and receipt-reuse execution paths use the same accounting rules.
13. A provider overrun cannot be reported as successful execution.
14. Existing monetary budget behaviour remains compatible.
15. Tests are authored for all boundary cases; test execution is deferred to the agreed consolidated validation session.
