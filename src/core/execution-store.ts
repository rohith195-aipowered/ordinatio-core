import type { CapabilityResult, ExecutionEvent, RunRecord } from "./types.js";
import type { ObjectiveSubmissionIdentity, ObjectiveSubmissionLookup } from "./objective-submission-identity.js";

export type CapabilityReceiptStatus = "started" | "completed" | "uncertain" | "failed" | "reconciled";
export interface CapabilityReceipt {
  key: string;
  runId: string;
  stepId: string;
  payloadHash: string;
  attempt: number;
  status: CapabilityReceiptStatus;
  result?: CapabilityResult;
  error?: string;
  createdAt: string;
  updatedAt: string;
}
export interface BeginCapabilityResult { receipt: CapabilityReceipt; created: boolean; }
export type CapabilityReceiptReconciliation =
  | { key: string; runId: string; stepId: string; attempt: number; expectedRunUpdatedAt: string; outcome: "completed"; result: CapabilityResult }
  | { key: string; runId: string; stepId: string; attempt: number; expectedRunUpdatedAt: string; outcome: "failed"; error: string }
  | { key: string; runId: string; stepId: string; attempt: number; expectedRunUpdatedAt: string; outcome: "retry"; error: string };


export interface WorkerLease {
  runId: string;
  workerId: string;
  token: string;
  expiresAt: string;
}

export interface ExecutionEventPage { events: ExecutionEvent[]; nextAfterSequence: number | null; hasMore: boolean; }

/** Persist snapshots and events atomically; implementations serialize writes per run. */
export interface ExecutionStore {
  saveRun(run: RunRecord, event: ExecutionEvent): Promise<void>;
  /** Atomically allocates the next per-run event sequence and persists its snapshot. */
  appendRunEvent(run: RunRecord, event: Omit<ExecutionEvent, "sequence">, lease?: WorkerLease): Promise<ExecutionEvent>;
  /** Atomically persist an operator reconciliation, its event, and the matching forward receipt transition. */
  reconcileInterruptedStep(run: RunRecord, event: Omit<ExecutionEvent, "sequence">, receipt: CapabilityReceiptReconciliation): Promise<void>;
  /** Atomically reconcile a compensation receipt and append its operator audit event. */
  reconcileCompensationReceipt(event: Omit<ExecutionEvent, "sequence">, receipt: CapabilityReceiptReconciliation): Promise<void>;
  beginCapability(key: string, runId: string, stepId: string, payloadHash: string, attempt: number): Promise<BeginCapabilityResult>;
  completeCapability(key: string, attempt: number, result: CapabilityResult, lease?: WorkerLease): Promise<CapabilityReceipt>;
  markCapabilityUncertain(key: string, attempt: number, error: string): Promise<CapabilityReceipt>;
  getCapabilityReceipt(key: string, attempt?: number): Promise<CapabilityReceipt | null>;
  getRun(runId: string): Promise<RunRecord | null>;
  /** Authoritative tenant-scoped lookup; undefined capability means caller must fail closed for retries. */
  getRunByObjectiveIdentity?(identity: ObjectiveSubmissionIdentity): Promise<ObjectiveSubmissionLookup>;
  listRecoverableRuns(): Promise<RunRecord[]>;
  listEvents(runId: string): Promise<ExecutionEvent[]>;
  listEventsPage(runId: string, afterSequence: number, limit: number): Promise<ExecutionEventPage>;
  acquireLease(runId: string, workerId: string, leaseMs: number): Promise<WorkerLease | null>;
  renewLease(lease: WorkerLease, leaseMs: number): Promise<WorkerLease | null>;
  releaseLease(lease: WorkerLease): Promise<boolean>;
  isLeaseActive(lease: WorkerLease): Promise<boolean>;
}
