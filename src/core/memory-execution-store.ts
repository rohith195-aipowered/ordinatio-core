import type { ExecutionStore } from "./execution-store.js";
import type { ExecutionEvent, RunRecord } from "./types.js";
import type { WorkerLease } from "./execution-store.js";

/** Development/test adapter. Data is intentionally lost when the process exits. */
export class MemoryExecutionStore implements ExecutionStore {
  private readonly runs = new Map<string, RunRecord>();
  private readonly events = new Map<string, ExecutionEvent[]>();
  private readonly leases = new Map<string, WorkerLease>();

  async saveRun(run: RunRecord, event: ExecutionEvent): Promise<void> {
    if (event.runId !== run.id) throw new Error("Event runId must match the run snapshot.");
    const current = this.events.get(run.id) ?? [];
    const expected = current.length + 1;
    if (event.runId !== run.id || event.sequence !== expected) {
      throw new Error(`Invalid event sequence for run ${run.id}; expected ${expected}.`);
    }
    this.runs.set(run.id, structuredClone(run));
    this.events.set(run.id, [...current, structuredClone(event)]);
  }
  async acquireLease(runId: string, workerId: string, leaseMs: number): Promise<WorkerLease | null> {
    if (!workerId.trim() || !Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error("workerId and a positive lease duration are required.");
    const now = Date.now();
    const current = this.leases.get(runId);
    if (current && Date.parse(current.expiresAt) > now) return null;
    const lease: WorkerLease = { runId, workerId, token: crypto.randomUUID(), expiresAt: new Date(now + leaseMs).toISOString() };
    this.leases.set(runId, lease);
    return structuredClone(lease);
  }

  async renewLease(lease: WorkerLease, leaseMs: number): Promise<WorkerLease | null> {
    if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error("A positive lease duration is required.");
    const current = this.leases.get(lease.runId);
    if (!current || current.token !== lease.token || Date.parse(current.expiresAt) <= Date.now()) return null;
    const renewed = { ...current, expiresAt: new Date(Math.max(Date.now() + leaseMs, Date.parse(current.expiresAt) + 1)).toISOString() };
    this.leases.set(lease.runId, renewed);
    return structuredClone(renewed);
  }

  async releaseLease(lease: WorkerLease): Promise<boolean> {
    const current = this.leases.get(lease.runId);
    if (!current || current.token !== lease.token) return false;
    this.leases.delete(lease.runId);
    return true;
  }

  async isLeaseActive(lease: WorkerLease): Promise<boolean> {
    const current = this.leases.get(lease.runId);
    return Boolean(current && current.token === lease.token && Date.parse(current.expiresAt) > Date.now());
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const run = this.runs.get(runId);
    return run ? structuredClone(run) : null;
  }
  async listRecoverableRuns(): Promise<RunRecord[]> {
    return [...this.runs.values()]
      .filter((run) => run.status === "running" || run.status === "awaiting_approval" || run.status === "interrupted")
      .map((run) => structuredClone(run));
  }
  async listEvents(runId: string): Promise<ExecutionEvent[]> {
    return structuredClone(this.events.get(runId) ?? []);
  }
}
