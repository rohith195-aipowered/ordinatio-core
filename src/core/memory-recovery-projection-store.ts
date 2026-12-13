import type { ExecutionEvent } from "./types.js";
import type { ExecutionOutboxClaim } from "./execution-outbox.js";
import { emptyRecoveryProjection, reduceRecoveryEvent, type RecoveryEscalationPolicy, type RecoveryProjectionState, type RecoveryProjectionStore, type RecoveryRunProjection, signalFor } from "./recovery-projection.js";

export class MemoryRecoveryProjectionStore implements RecoveryProjectionStore {
  private readonly runs = new Map<string, RecoveryProjectionState>();
  private readonly journals = new Map<string, ExecutionEvent[]>();
  private readonly policies = new Map<string, RecoveryEscalationPolicy>();
  constructor(readonly tenantId: string) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required.");
  }
  private key(runId: string): string { return JSON.stringify([this.tenantId, runId]); }
  setPolicy(policy: RecoveryEscalationPolicy): void {
    for (const value of [policy.startedReceiptAfterMs,policy.uncertainReceiptAfterMs,policy.quarantinedSlotAfterMs,
      policy.incompleteSagaAfterMs,policy.recoveryBlockedAfterMs]) {
      if (value !== undefined && value !== null && (!Number.isSafeInteger(value) || value < 1000 || value > 2592000000))
        throw new Error("Escalation thresholds must be null or between 1000 and 2592000000 milliseconds.");
    }
    this.policies.set(this.tenantId, { ...policy });
  }
  seedJournal(runId: string, events: ExecutionEvent[]): void {
    const sorted = [...events].sort((a,b) => a.sequence-b.sequence);
    this.journals.set(this.key(runId), structuredClone(sorted));
  }
  async applyOutboxClaim(claim: ExecutionOutboxClaim): Promise<"applied" | "duplicate"> {
    if (claim.tenantId !== this.tenantId) throw new Error("Recovery projection tenant mismatch.");
    const key = this.key(claim.event.runId);
    const current = this.runs.get(key);
    const journal = this.journals.get(key) ?? [];
    const prior = journal.find(e => e.id === claim.event.id && e.sequence === claim.event.sequence);
    const conflictingSequence = journal.find(e => e.sequence === claim.event.sequence && e.id !== claim.event.id);
    if (conflictingSequence) throw new Error("Projection event conflicts with the seeded authoritative journal.");
    if (prior && current) return "duplicate";
    if (current && claim.event.sequence <= current.summary.lastEventSequence) {
      throw new Error("Stale or conflicting projection event.");
    }
    let next: RecoveryProjectionState;
    if (!current || claim.event.sequence !== current.summary.lastEventSequence + 1) {
      next = emptyRecoveryProjection(this.tenantId, claim.event.runId);
      const prefix = [...journal.filter(e => e.sequence < claim.event.sequence), structuredClone(claim.event)]
        .sort((a,b) => a.sequence-b.sequence);
      for (const event of prefix) reduceRecoveryEvent(next,event,this.tenantId);
      if (next.summary.lastEventSequence !== claim.event.sequence || next.summary.lastEventId !== claim.event.id)
        throw new Error("Journal bootstrap did not reach the claimed outbox event.");
      next.escalations = current?.escalations ?? [];
    } else {
      next = reduceRecoveryEvent(structuredClone(current), claim.event, this.tenantId);
      next.escalations = current.escalations;
    }
    this.runs.set(key,next);
    this.journals.set(key,[...journal.filter(e=>e.id!==claim.event.id),structuredClone(claim.event)]);
    return "applied";
  }
  async rebuildRunProjection(runId: string): Promise<RecoveryRunProjection> {
    const key = this.key(runId), events = this.journals.get(key) ?? [];
    const state = emptyRecoveryProjection(this.tenantId, runId);
    for (const event of [...events].sort((a,b)=>a.sequence-b.sequence)) reduceRecoveryEvent(state,event,this.tenantId);
    state.escalations = this.runs.get(key)?.escalations ?? [];
    this.runs.set(key,state);
    return structuredClone(state.summary);
  }
  async evaluateEscalations(now = new Date(), batchSize = 100): Promise<number> {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new Error("batchSize must be between 1 and 1000.");
    const policy = this.policies.get(this.tenantId);
    if (!policy || policy.enabled === false) return 0;
    const thresholds: Record<string, number | null | undefined> = {
      started_receipt: policy.startedReceiptAfterMs, uncertain_receipt: policy.uncertainReceiptAfterMs,
      quarantined_slot: policy.quarantinedSlotAfterMs, incomplete_saga: policy.incompleteSagaAfterMs,
      recovery_blocked: policy.recoveryBlockedAfterMs,
    };
    let changed = 0, visited = 0;
    for (const state of this.runs.values()) {
      if (visited++ >= batchSize) break;
      for (const item of state.items) {
        const signal = signalFor(item), threshold = signal ? thresholds[signal.kind] : null;
        const age = item.conditionSinceAt ? Math.max(0,now.getTime() - Date.parse(item.conditionSinceAt)) : 0;
        const key = JSON.stringify([this.tenantId,item.runId,item.kind,item.key,signal?.kind]);
        const openPrior = state.escalations.find(x => x.runId===item.runId && x.itemKind===item.kind && x.itemKey===item.key && x.state==="open");
        const sameSignal = state.escalations.find(x => x.escalationKey===key);
        if (signal && typeof threshold === "number" && age >= threshold) {
          if (openPrior?.signalKind === signal.kind) { openPrior.observedAgeMs = age; }
          else {
            if (openPrior) { openPrior.state="resolved"; openPrior.resolvedAt=now.toISOString(); }
            if (sameSignal) {
              sameSignal.state="open"; sameSignal.openedAt=now.toISOString();
              sameSignal.thresholdAt=new Date(Date.parse(item.conditionSinceAt!)+threshold).toISOString();
              sameSignal.observedAgeMs=age; sameSignal.resolvedAt=null;
            } else {
              state.escalations.push({ tenantId:this.tenantId, escalationKey:key, runId:item.runId,
                itemKind:item.kind,itemKey:item.key,signalKind:signal.kind,openedAt:now.toISOString(),
                thresholdAt:new Date(Date.parse(item.firstUnresolvedAt!)+threshold).toISOString(),
                observedAgeMs:age,state:"open",resolvedAt:null });
            }
          }
          changed++;
        } else if (openPrior && (!signal || threshold === null || threshold === undefined || age < threshold)) {
          openPrior.state="resolved"; openPrior.resolvedAt=now.toISOString(); changed++;
        }
      }
    }
    return changed;
  }
  async getRunProjection(runId: string): Promise<RecoveryProjectionState | null> {
    const value=this.runs.get(this.key(runId)); return value ? structuredClone(value) : null;
  }
  async listOpenEscalationsPage(after: { openedAt: string; escalationKey: string } | null, limit: number): Promise<import("./recovery-projection.js").RecoveryEscalationPage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be between 1 and 100.");
    const compare=(a: {openedAt:string;escalationKey:string},b:{openedAt:string;escalationKey:string}) =>
      Date.parse(a.openedAt)-Date.parse(b.openedAt) || a.escalationKey.localeCompare(b.escalationKey);
    const all=[...this.runs.values()].flatMap(x=>x.escalations)
      .filter(x=>x.state==="open"&&(!after||compare(x,after)>0))
      .sort(compare);
    const page=all.slice(0,limit+1),hasMore=page.length>limit,items=page.slice(0,limit).map(x=>structuredClone(x));
    const last=items.at(-1);
    return {items,hasMore,nextCursor:hasMore&&last?{openedAt:last.openedAt,escalationKey:last.escalationKey}:null};
  }
  async listOpenEscalations(limit=100): Promise<RecoveryProjectionState["escalations"]> {
    if (!Number.isSafeInteger(limit)||limit<1||limit>1000) throw new Error("limit must be between 1 and 1000.");
    return [...this.runs.values()].flatMap(x=>x.escalations).filter(x=>x.state==="open").slice(0,limit).map(x=>structuredClone(x));
  }
}
