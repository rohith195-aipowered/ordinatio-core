import type { ExecutionEvent, RunRecord } from "./types.js";

export interface WorkerLease {
  runId: string;
  workerId: string;
  token: string;
  expiresAt: string;
}

/** Persist snapshots and events atomically; implementations serialize writes per run. */
export interface ExecutionStore {
  saveRun(run: RunRecord, event: ExecutionEvent): Promise<void>;
  getRun(runId: string): Promise<RunRecord | null>;
  listRecoverableRuns(): Promise<RunRecord[]>;
  listEvents(runId: string): Promise<ExecutionEvent[]>;
  acquireLease(runId: string, workerId: string, leaseMs: number): Promise<WorkerLease | null>;
  renewLease(lease: WorkerLease, leaseMs: number): Promise<WorkerLease | null>;
  releaseLease(lease: WorkerLease): Promise<boolean>;
  isLeaseActive(lease: WorkerLease): Promise<boolean>;
}
