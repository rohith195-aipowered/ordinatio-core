# GAP-015E — Monitoring, progress, and recovery visibility

## Goal

Expose a safe, tenant-scoped operational read model for durable execution progress and recovery state. Operators and application UIs must be able to understand what Core has persisted without inspecting raw capability inputs, outputs, or event payloads.

## Scope

1. Add a read-only `ProductionExecutionMonitor` over the tenant-bound PostgreSQL execution store.
2. Return run identity/status, bounded step status counts, per-step status and attempt, and a deterministic progress percentage.
3. Return the durable journal checkpoint (last sequence and event ID).
4. Add bounded event pagination that exposes event identity/type/time and safe actor/subject/correlation fields, but never raw event payloads, step inputs, or capability results.
5. Surface failed/interrupted run and step states as `attention_required` recovery signals. These signals are informational only and explicitly do not authorize automatic retry.
6. Fail closed on invalid tenant wiring, tenant-mismatched persisted runs, invalid cursors, and invalid page sizes.

## Progress semantics

- Completed work counts only `succeeded` and `skipped` steps.
- Pending, running, failed, and interrupted steps do not count as completed.
- A run with no steps is 100% only when its run status is terminal (`succeeded` or `rejected`); otherwise it is 0%.
- Progress is a snapshot of the durable run record, not a live estimate of external provider activity.
- Recovery attention is raised for failed/interrupted run or step states. It is not proof that an external effect did or did not occur.

## Deliberate boundaries

- This milestone is read-only; it does not claim, retry, reconcile, compensate, or mutate runs.
- Core's execution leases, capability receipts, operator reconciliation, saga recovery, and tenant authorization remain authoritative.
- The monitor is tenant-scoped but is not an authentication or operator-authorization layer. The application must authorize callers before exposing these views.
- Raw event payloads, step inputs, capability outputs, provider errors, and business fact values are omitted from the monitor response.
- It does not add a scheduler, hosted dashboard, alert delivery, or global cross-tenant worker.

## Acceptance

- Progress is derived only from persisted run snapshots.
- Journal cursors and event pages are bounded and tenant-scoped; cursors ahead of the durable checkpoint fail closed.
- Safe event pages do not expose payloads.
- Recovery indicators never authorize automatic retry.
- Focused tests, full typecheck, complete test suite, and production build pass.
