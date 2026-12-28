import type { BeginCapabilityResult, CapabilityReceipt, CapabilityReceiptReconciliation, ExecutionStore } from "./execution-store.js";
import type { CapabilityResult, ExecutionEvent, RunRecord } from "./types.js";
import type { ExecutionOutboxClaim, ExecutionOutboxStore } from "./execution-outbox.js";
import type { WorkerLease } from "./execution-store.js";
import { assertCurrentRunSnapshot, upgradeRunSnapshot } from "./snapshot.js";
import { normalizeExecutionEvent, sameExecutionEvent } from "./execution-event.js";
import { matchObjectiveSubmissionIdentity, validateObjectiveSubmissionIdentity } from "./objective-submission-identity.js";

/** Development/test adapter. Data is intentionally lost when the process exits. */
export class MemoryExecutionStore implements ExecutionStore, ExecutionOutboxStore {
  constructor(private readonly tenantId?: string) {}
  private readonly runs = new Map<string, RunRecord>();
  private readonly events = new Map<string, ExecutionEvent[]>();
  private readonly leases = new Map<string, WorkerLease>();
  private readonly receipts = new Map<string, CapabilityReceipt>();
  private readonly outbox = new Map<string, { tenantId: string; event: ExecutionEvent; availableAt: number; attempts: number; claimGeneration: number; workerId?: string; leaseExpiresAt?: number; publishedAt?: number; lastError?: string }>();

  private enqueueEvent(tenantId: string, event: ExecutionEvent): void {
    if (this.outbox.has(event.id)) return;
    this.outbox.set(event.id,{tenantId,event:structuredClone(event),availableAt:Date.now(),attempts:0,claimGeneration:0});
  }

  private appendReceiptEvent(
    receipt: CapabilityReceipt,
    type: ExecutionEvent["type"],
    payload: Record<string, unknown>,
    actor: ExecutionEvent["actor"] = {type:"runtime"},
  ): void {
    const run=this.runs.get(receipt.runId);
    if(!run)return;
    const current=this.events.get(receipt.runId) ?? [];
    const event:ExecutionEvent={
      id:crypto.randomUUID(),runId:receipt.runId,sequence:current.length+1,type,
      occurredAt:new Date().toISOString(),recordedAt:new Date().toISOString(),schemaVersion:1,
      actor,subject:{type:"receipt",id:receipt.key},stepId:receipt.stepId,payload,
    };
    this.events.set(receipt.runId,[...current,structuredClone(event)]);
    this.enqueueEvent(run.objective.tenantId,event);
  }

  async appendRunEvent(run: RunRecord, event: Omit<ExecutionEvent, "sequence">, lease?: WorkerLease): Promise<ExecutionEvent> {
    if (lease && !(await this.isLeaseActive(lease))) throw new Error("Worker lease lost; stale worker write rejected.");
    assertCurrentRunSnapshot(run);
    const current = this.events.get(run.id) ?? [];
    const existing = [...this.events.values()].flat().find((item) => item.id === event.id);
    if (existing) {
      if (existing.runId !== run.id) throw new Error("Execution event ID is already assigned to another run.");
      if (!sameExecutionEvent(existing, event)) throw new Error("Execution event ID collision: the same ID was submitted with different content.");
      return structuredClone(existing);
    }
    const normalized = normalizeExecutionEvent(event);
    const appended: ExecutionEvent = { ...normalized, sequence: current.length + 1 };
    await this.saveRun(run, appended);
    return structuredClone(appended);
  }

  async reconcileInterruptedStep(run: RunRecord, event: Omit<ExecutionEvent, "sequence">, receiptUpdate: CapabilityReceiptReconciliation): Promise<void> {
    assertCurrentRunSnapshot(run);
    if (event.runId !== run.id || event.stepId !== receiptUpdate.stepId || receiptUpdate.runId !== run.id ||
        (receiptUpdate.outcome === "retry" ? event.type !== "step.retry_authorized" : event.type !== "step.reconciled")) {
      throw new Error("Reconciliation run and step identities must match the event and receipt.");
    }
    const currentRun = this.runs.get(run.id);
    if (!currentRun || currentRun.status !== "interrupted") throw new Error("Only a persisted interrupted run can be reconciled.");
    if (currentRun.updatedAt !== receiptUpdate.expectedRunUpdatedAt) throw new Error("Run changed since reconciliation was prepared; reload and retry.");
    const currentStep = currentRun.steps.find((item) => item.step.id === receiptUpdate.stepId);
    if (!currentStep || currentStep.status !== "interrupted" || (currentStep.attempt ?? 1) !== receiptUpdate.attempt) {
      throw new Error("Persisted step is no longer interrupted at the requested attempt.");
    }
    if (run.status !== "interrupted") throw new Error("Reconciliation must preserve the interrupted run status.");
    const receiptId = `${receiptUpdate.key}:${receiptUpdate.attempt}`;
    const currentReceipt = this.receipts.get(receiptId);
    if (!currentReceipt || currentReceipt.runId !== run.id || currentReceipt.stepId !== receiptUpdate.stepId ||
        !["started", "uncertain"].includes(currentReceipt.status)) {
      throw new Error("A matching started or uncertain capability receipt is required for reconciliation.");
    }
    if (receiptUpdate.key !== `${run.id}:${receiptUpdate.stepId}`) throw new Error("Capability receipt key does not match the run and step.");
    const sequence = (this.events.get(run.id) ?? []).length + 1;
    const appended: ExecutionEvent = { ...structuredClone(event), sequence };
    const timestamp = new Date().toISOString();
    const baseReceipt = { ...currentReceipt };
    delete baseReceipt.error;
    delete baseReceipt.result;
    const updatedReceipt: CapabilityReceipt = receiptUpdate.outcome === "completed"
      ? { ...baseReceipt, status: "completed", result: structuredClone(receiptUpdate.result), updatedAt: timestamp }
      : receiptUpdate.outcome === "failed"
        ? { ...baseReceipt, status: "failed", error: receiptUpdate.error, updatedAt: timestamp }
        : { ...baseReceipt, status: "reconciled", error: receiptUpdate.error, updatedAt: timestamp };
    this.runs.set(run.id, structuredClone(run));
    this.events.set(run.id, [...(this.events.get(run.id) ?? []), structuredClone(appended)]);
    this.receipts.set(receiptId, updatedReceipt);
    this.enqueueEvent(run.objective.tenantId,appended);
  }

  async reconcileCompensationReceipt(event: Omit<ExecutionEvent, "sequence">, receiptUpdate: CapabilityReceiptReconciliation): Promise<void> {
    if (!event.runId || receiptUpdate.runId !== event.runId || !event.stepId ||
        !receiptUpdate.stepId.endsWith("::compensation") ||
        (receiptUpdate.outcome === "retry" ? event.type !== "saga.compensation.retry_authorized" : event.type !== "saga.compensation.reconciled")) {
      throw new Error("Compensation reconciliation identities and event type are invalid.");
    }
    const currentRun = this.runs.get(event.runId);
    if (!currentRun || !["failed", "interrupted"].includes(currentRun.status)) throw new Error("Only a failed or interrupted run can reconcile compensation.");
    if (currentRun.updatedAt !== receiptUpdate.expectedRunUpdatedAt) throw new Error("Run changed since compensation reconciliation was prepared; reload and retry.");
    if (event.stepId !== receiptUpdate.stepId.replace(/::compensation$/, "")) throw new Error("Compensation event must identify its original forward step.");
    const receiptId = `${receiptUpdate.key}:${receiptUpdate.attempt}`;
    const currentReceipt = this.receipts.get(receiptId);
    if (!currentReceipt || currentReceipt.runId !== event.runId || currentReceipt.stepId !== receiptUpdate.stepId ||
        (!["started", "uncertain"].includes(currentReceipt.status) &&
          !(receiptUpdate.outcome === "retry" && currentReceipt.status === "failed")) ||
        receiptUpdate.key !== `${event.runId}:${event.stepId}:compensation`) {
      throw new Error("A matching reconcilable compensation receipt is required.");
    }
    const activeLease = this.leases.get(event.runId);
    if (activeLease && Date.parse(activeLease.expiresAt) > Date.now()) {
      throw new Error("Cannot reconcile compensation while a worker lease is active.");
    }
    const sequence = (this.events.get(event.runId) ?? []).length + 1;
    const appended: ExecutionEvent = { ...structuredClone(event), sequence };
    const base = { ...currentReceipt };
    delete base.error;
    delete base.result;
    const timestamp = new Date().toISOString();
    const updated: CapabilityReceipt = receiptUpdate.outcome === "completed"
      ? { ...base, status: "completed", result: structuredClone(receiptUpdate.result), updatedAt: timestamp }
      : receiptUpdate.outcome === "failed"
        ? { ...base, status: "failed", error: receiptUpdate.error, updatedAt: timestamp }
        : { ...base, status: "reconciled", error: receiptUpdate.error, updatedAt: timestamp };
    this.events.set(event.runId, [...(this.events.get(event.runId) ?? []), structuredClone(appended)]);
    this.receipts.set(receiptId, updated);
    this.enqueueEvent(currentRun.objective.tenantId,appended);
  }

  async saveRun(run: RunRecord, event: ExecutionEvent): Promise<void> {
    assertCurrentRunSnapshot(run);
    if (event.runId !== run.id) throw new Error("Event runId must match the run snapshot.");
    const current = this.events.get(run.id) ?? [];
    const expected = current.length + 1;
    if (event.runId !== run.id || event.sequence !== expected) {
      throw new Error(`Invalid event sequence for run ${run.id}; expected ${expected}.`);
    }
    this.runs.set(run.id, structuredClone(run));
    this.events.set(run.id, [...current, structuredClone(event)]);
    this.enqueueEvent(run.objective.tenantId,event);
  }
  async beginCapability(key: string, runId: string, stepId: string, payloadHash: string, attempt: number): Promise<BeginCapabilityResult> {
    if (!key.trim() || !runId.trim() || !stepId.trim() || !payloadHash.trim() || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error("Valid capability identity, payload hash, and positive attempt are required.");
    const id = `${key}:${attempt}`;
    const existing = this.receipts.get(id);
    if (existing) {
      if (existing.payloadHash !== payloadHash) throw new Error("Capability payload integrity mismatch for the same logical step and attempt.");
      return { receipt: structuredClone(existing), created: false };
    }
    const timestamp = new Date().toISOString();
    const receipt: CapabilityReceipt = { key, runId, stepId, payloadHash, attempt, status: "started", createdAt: timestamp, updatedAt: timestamp };
    this.receipts.set(id, receipt);
    this.appendReceiptEvent(receipt,"receipt.started",{attempt});
    return { receipt: structuredClone(receipt), created: true };
  }

  async completeCapability(key: string, attempt: number, result: CapabilityResult, lease?: WorkerLease): Promise<CapabilityReceipt> {
    if (lease && !(await this.isLeaseActive(lease))) throw new Error("Worker lease lost; stale capability completion rejected.");
    const id = `${key}:${attempt}`;
    const current = this.receipts.get(id);
    if (!current) throw new Error("Cannot complete a capability without a started receipt.");
    if (current.status === "completed") return structuredClone(current);
    if (current.status !== "started") throw new Error(`Cannot complete a capability receipt in ${current.status} state.`);
    const receipt: CapabilityReceipt = { ...current, status: "completed", result: structuredClone(result), updatedAt: new Date().toISOString() };
    this.receipts.set(id, receipt);
    this.appendReceiptEvent(receipt,"receipt.completed",{attempt,resultSummary:result.summary},lease?{type:"worker",id:lease.workerId}:{type:"runtime"});
    return structuredClone(receipt);
  }

  async markCapabilityUncertain(key: string, attempt: number, error: string): Promise<CapabilityReceipt> {
    const id = `${key}:${attempt}`;
    const current = this.receipts.get(id);
    if (!current) throw new Error("Cannot mark a capability uncertain without a started receipt.");
    if (current.status === "completed") throw new Error("A completed capability receipt cannot become uncertain.");
    if (current.status === "uncertain") return structuredClone(current);
    const receipt: CapabilityReceipt = { ...current, status: "uncertain", error, updatedAt: new Date().toISOString() };
    this.receipts.set(id, receipt);
    this.appendReceiptEvent(receipt,"receipt.uncertain",{attempt});
    return structuredClone(receipt);
  }

  async getCapabilityReceipt(key: string, attempt?: number): Promise<CapabilityReceipt | null> {
    const matches = [...this.receipts.values()].filter((receipt) => receipt.key === key && (attempt === undefined || receipt.attempt === attempt));
    const receipt = matches.sort((a, b) => b.attempt - a.attempt)[0];
    return receipt ? structuredClone(receipt) : null;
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

  async claimOutboxBatch(workerId: string, limit: number, leaseMs: number): Promise<ExecutionOutboxClaim[]> {
    if(!this.tenantId?.trim()) throw new Error("A tenant-scoped MemoryExecutionStore is required for outbox delivery.");
    if(!workerId.trim()||!Number.isSafeInteger(limit)||limit<1||limit>500||!Number.isSafeInteger(leaseMs)||leaseMs<1000||leaseMs>600000) {
      throw new Error("workerId, limit (1-500), and leaseMs (1000-600000) are required.");
    }
    const now=Date.now();
    const pending=[...this.outbox.values()].filter(row=>row.tenantId===this.tenantId&&row.publishedAt===undefined&&row.availableAt<=now&&
      (row.leaseExpiresAt===undefined||row.leaseExpiresAt<=now));
    const earliest=pending.filter(row=>![...this.outbox.values()].some(other=>
      other.tenantId===row.tenantId&&other.event.runId===row.event.runId&&
      other.event.sequence<row.event.sequence&&other.publishedAt===undefined));
    earliest.sort((a,b)=>a.availableAt-b.availableAt||a.event.runId.localeCompare(b.event.runId)||a.event.sequence-b.event.sequence);
    return earliest.slice(0,limit).map(row=>{
      row.workerId=workerId;row.leaseExpiresAt=now+leaseMs;row.claimGeneration+=1;row.attempts+=1;
      return {tenantId:row.tenantId,event:structuredClone(row.event),workerId,
        leaseExpiresAt:new Date(row.leaseExpiresAt).toISOString(),claimGeneration:String(row.claimGeneration)};
    });
  }

  async acknowledgeOutbox(claim: ExecutionOutboxClaim): Promise<boolean> {
    if(!this.tenantId?.trim()) throw new Error("A tenant-scoped MemoryExecutionStore is required for outbox delivery.");
    const row=this.outbox.get(claim.event.id);
    if(!row||row.tenantId!==this.tenantId||row.tenantId!==claim.tenantId||row.workerId!==claim.workerId||
      String(row.claimGeneration)!==claim.claimGeneration||row.publishedAt!==undefined||
      row.leaseExpiresAt===undefined||row.leaseExpiresAt<=Date.now())return false;
    row.publishedAt=Date.now();delete row.workerId;delete row.leaseExpiresAt;delete row.lastError;
    return true;
  }

  async retryOutbox(claim: ExecutionOutboxClaim, delayMs: number, safeError: string): Promise<boolean> {
    if(!this.tenantId?.trim()) throw new Error("A tenant-scoped MemoryExecutionStore is required for outbox delivery.");
    if(!Number.isSafeInteger(delayMs)||delayMs<0||delayMs>86400000||!safeError.trim())throw new Error("Valid retry delay and sanitized error are required.");
    const row=this.outbox.get(claim.event.id);
    if(!row||row.tenantId!==this.tenantId||row.tenantId!==claim.tenantId||row.workerId!==claim.workerId||
      String(row.claimGeneration)!==claim.claimGeneration||row.publishedAt!==undefined||
      row.leaseExpiresAt===undefined||row.leaseExpiresAt<=Date.now())return false;
    row.availableAt=Date.now()+delayMs;delete row.workerId;delete row.leaseExpiresAt;
    row.lastError=safeError.replace(/[\u0000-\u001f\u007f]/g," ").slice(0,1000);
    return true;
  }

  async getRunByObjectiveIdentity(identity: import("./objective-submission-identity.js").ObjectiveSubmissionIdentity): Promise<import("./objective-submission-identity.js").ObjectiveSubmissionLookup> {
    validateObjectiveSubmissionIdentity(identity);
    const matches = [...this.runs.values()].filter((run) => run.objective.tenantId === identity.tenantId && run.objective.id === identity.objectiveId);
    if (matches.length === 0) return { outcome: "absent" };
    if (matches.length !== 1) return { outcome: "conflict", reason: "snapshot_identity_mismatch" };
    return matchObjectiveSubmissionIdentity(upgradeRunSnapshot(matches[0]!), identity);
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const run = this.runs.get(runId);
    return run ? structuredClone(upgradeRunSnapshot(run)) : null;
  }
  async listRecoverableRuns(): Promise<RunRecord[]> {
    return [...this.runs.values()]
      .filter((run) => run.status === "running" || run.status === "awaiting_approval" || run.status === "interrupted" || run.status === "failed")
      .map((run) => structuredClone(upgradeRunSnapshot(run)));
  }
  async listEventsPage(runId: string, afterSequence: number, limit: number): Promise<import("./execution-store.js").ExecutionEventPage> {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("afterSequence must be non-negative and limit must be between 1 and 100.");
    }
    const events = (this.events.get(runId) ?? []).filter((event) => event.sequence > afterSequence)
      .sort((a,b) => a.sequence-b.sequence);
    const page = events.slice(0, limit + 1);
    const hasMore = page.length > limit;
    const selected = page.slice(0, limit).map((event) => structuredClone(event));
    return { events: selected, hasMore, nextAfterSequence: hasMore ? selected.at(-1)?.sequence ?? null : null };
  }

  async listEvents(runId: string): Promise<ExecutionEvent[]> {
    return structuredClone(this.events.get(runId) ?? []);
  }
}
