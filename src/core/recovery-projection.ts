import type { ExecutionEvent } from "./types.js";
import type { ExecutionOutboxClaim } from "./execution-outbox.js";

export type RecoveryItemKind = "step" | "receipt" | "slot" | "saga" | "recovery";
export type RecoverySignalKind = "started_receipt" | "uncertain_receipt" | "quarantined_slot" | "incomplete_saga" | "recovery_blocked";
export interface RecoveryItem {
  tenantId: string; runId: string; kind: RecoveryItemKind; key: string; state: string;
  attempt?: number; firstUnresolvedAt: string | null; conditionSinceAt: string | null; lastTransitionAt: string;
  lastEventSequence: number; metadata: Record<string, string | number | boolean>;
}
export interface RecoveryRunProjection {
  tenantId: string; runId: string; lastEventSequence: number; lastEventId: string | null;
  lastEventRecordedAt: string | null; runStatus: string | null; sagaStatus: string | null;
  sagaAttempt: number; unresolvedSteps: number; startedReceipts: number; uncertainReceipts: number;
  quarantinedSlots: number; incompleteSagas: number; blockedRecoveries: number;
  earliestStartedReceiptAt: string | null; earliestUncertainReceiptAt: string | null;
  earliestQuarantinedSlotAt: string | null; earliestIncompleteSagaAt: string | null;
  earliestRecoveryBlockedAt: string | null; updatedAt: string;
}
export interface RecoveryEscalationPolicy {
  startedReceiptAfterMs?: number | null; uncertainReceiptAfterMs?: number | null;
  quarantinedSlotAfterMs?: number | null; incompleteSagaAfterMs?: number | null;
  recoveryBlockedAfterMs?: number | null; enabled?: boolean;
}
export interface RecoveryEscalation {
  tenantId: string; escalationKey: string; runId: string; itemKind: RecoveryItemKind; itemKey: string;
  signalKind: RecoverySignalKind; openedAt: string; thresholdAt: string; observedAgeMs: number;
  state: "open" | "resolved"; resolvedAt: string | null;
}
export interface RecoveryProjectionState {
  summary: RecoveryRunProjection;
  items: RecoveryItem[];
  escalations: RecoveryEscalation[];
}
export interface RecoveryEscalationCursor { openedAt: string; escalationKey: string; }
export interface RecoveryEscalationPage { items: RecoveryEscalation[]; hasMore: boolean; nextCursor: RecoveryEscalationCursor | null; }
export interface RecoveryProjectionStore {
  readonly tenantId: string;
  setPolicy(policy: RecoveryEscalationPolicy): Promise<void> | void;
  applyOutboxClaim(claim: ExecutionOutboxClaim): Promise<"applied" | "duplicate">;
  rebuildRunProjection(runId: string): Promise<RecoveryRunProjection>;
  evaluateEscalations(now?: Date, batchSize?: number): Promise<number>;
  getRunProjection(runId: string): Promise<RecoveryProjectionState | null>;
  listOpenEscalations(limit?: number): Promise<RecoveryEscalation[]>;
  listOpenEscalationsPage(after: RecoveryEscalationCursor | null, limit: number): Promise<RecoveryEscalationPage>;
}

const signalFor = (item: RecoveryItem): { kind: RecoverySignalKind; threshold: number | null } | null => {
  if (item.kind === "receipt" && item.state === "started") return { kind: "started_receipt", threshold: null };
  if (item.kind === "receipt" && item.state === "uncertain") return { kind: "uncertain_receipt", threshold: null };
  if (item.kind === "slot" && item.state === "quarantined") return { kind: "quarantined_slot", threshold: null };
  if (item.kind === "saga" && (item.state === "started" || item.state === "interrupted")) return { kind: "incomplete_saga", threshold: null };
  if (item.kind === "recovery" && item.state === "blocked") return { kind: "recovery_blocked", threshold: null };
  return null;
};
export { signalFor };

function safeMetadata(event: ExecutionEvent): Record<string, string | number | boolean> {
  const p = event.payload ?? {};
  const result: Record<string, string | number | boolean> = {};
  for (const key of ["attempt", "sagaAttempt", "trigger", "outcome", "reasonCode"] as const) {
    const value = p[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") result[key] = value;
  }
  return result;
}

/** Pure event fold. It intentionally ignores raw payloads and never infers provider termination. */
export function reduceRecoveryEvent(state: RecoveryProjectionState, event: ExecutionEvent, tenantId: string): RecoveryProjectionState {
  if (!tenantId.trim() || !event.runId.trim() || !event.id.trim() || !Number.isSafeInteger(event.sequence) || event.sequence < 1) {
    throw new Error("A valid tenant-scoped execution event is required.");
  }
  if (state.summary.tenantId !== tenantId || state.summary.runId !== event.runId) throw new Error("Recovery projection tenant/run mismatch.");
  if (event.sequence <= state.summary.lastEventSequence) {
    if (event.sequence === state.summary.lastEventSequence && event.id === state.summary.lastEventId) return state;
    throw new Error("Recovery projection event sequence is stale or conflicting.");
  }
  if (event.sequence !== state.summary.lastEventSequence + 1) {
    throw new Error("Recovery projection sequence gap; rebuild from the authoritative journal.");
  }
  const at = event.recordedAt ?? event.occurredAt;
  const metadata = safeMetadata(event);
  const baseKey = event.subject?.id ?? event.stepId ?? event.runId;
  const kind = event.subject?.type;
  const find = (itemKind: RecoveryItemKind, itemKey: string) => state.items.findIndex(x => x.kind === itemKind && x.key === itemKey);
  const upsert = (itemKind: RecoveryItemKind, itemKey: string, next: string, unresolved: boolean, attempt?: number) => {
    const i = find(itemKind, itemKey);
    const prior = i >= 0 ? state.items[i]! : undefined;
    const item: RecoveryItem = {
      tenantId, runId: event.runId, kind: itemKind, key: itemKey, state: next,
      ...(attempt !== undefined ? { attempt } : prior?.attempt !== undefined ? { attempt: prior.attempt } : {}),
      firstUnresolvedAt: unresolved ? (prior?.firstUnresolvedAt ?? at) : null,
      conditionSinceAt: unresolved
        ? (prior && (prior.state===next ||
            (itemKind==="saga" && ["started","interrupted"].includes(prior.state) && ["started","interrupted"].includes(next)))
            ? (prior.conditionSinceAt ?? at) : at)
        : null,
      lastTransitionAt: at, lastEventSequence: event.sequence, metadata,
    };
    if (i >= 0) state.items[i] = item; else state.items.push(item);
  };
  const attempt = typeof event.payload?.attempt === "number" ? event.payload.attempt : undefined;
  const key = kind === "receipt" && attempt !== undefined ? `${baseKey}#${attempt}` : baseKey;
  switch (event.type) {
    case "run.created": case "run.started": case "run.awaiting_approval": case "run.approved":
    case "run.rejected": case "run.succeeded": case "run.failed": case "run.interrupted":
      state.summary.runStatus = event.type.slice(4); break;
    case "step.started": upsert("step", key, "running", true, attempt); break;
    case "step.interrupted": upsert("step", key, "interrupted", true, attempt); break;
    case "step.succeeded": case "step.failed": case "step.skipped": case "step.reconciled":
      upsert("step", key, event.type.slice(5), false, attempt); break;
    case "step.retry_authorized": upsert("step", key, "retry_authorized", false, attempt); break;
    case "receipt.started": upsert("receipt", key, "started", true, attempt); break;
    case "receipt.uncertain": upsert("receipt", key, "uncertain", true, attempt); break;
    case "receipt.completed": case "receipt.reconciled":
      upsert("receipt", key, event.type.slice(8), false, attempt); break;
    case "slot.reserved": upsert("slot", key, "reserved", false, attempt); break;
    case "slot.activated": upsert("slot", key, "active", false, attempt); break;
    case "slot.quarantined": upsert("slot", key, "quarantined", true, attempt); break;
    case "slot.released": upsert("slot", key, "released", false, attempt); break;
    case "saga.started":
      state.summary.sagaAttempt = typeof event.payload?.sagaAttempt === "number" ? event.payload.sagaAttempt : state.summary.sagaAttempt + 1;
      state.summary.sagaStatus = "started"; upsert("saga", "saga", "started", true, state.summary.sagaAttempt); break;
    case "saga.completed": case "saga.failed": case "saga.rejected": case "saga.interrupted":
      state.summary.sagaStatus = event.type.slice(5);
      upsert("saga", "saga", state.summary.sagaStatus, event.type === "saga.interrupted", state.summary.sagaAttempt); break;
    case "recovery.started": upsert("recovery", key, "started", true, attempt); break;
    case "recovery.blocked": upsert("recovery", key, "blocked", true, attempt); break;
    case "recovery.completed": upsert("recovery", key, "completed", false, attempt); break;
    case "run.recovered": {
      state.summary.runStatus = "interrupted";
      const completed = Array.isArray(event.payload?.recoveredCompletedStepIds)
        ? event.payload.recoveredCompletedStepIds.filter((value): value is string => typeof value === "string") : [];
      const interrupted = Array.isArray(event.payload?.interruptedStepIds)
        ? event.payload.interruptedStepIds.filter((value): value is string => typeof value === "string") : [];
      for (const stepId of completed) upsert("step",stepId,"succeeded",false);
      for (const stepId of interrupted) upsert("step",stepId,"interrupted",true);
      break;
    }
    default: break;
  }
  state.summary.lastEventSequence = event.sequence;
  state.summary.lastEventId = event.id;
  state.summary.lastEventRecordedAt = at;
  state.summary.updatedAt = at;
  state.summary.unresolvedSteps = state.items.filter(x => x.kind === "step" && x.firstUnresolvedAt !== null).length;
  state.summary.startedReceipts = state.items.filter(x => x.kind === "receipt" && x.state === "started").length;
  state.summary.uncertainReceipts = state.items.filter(x => x.kind === "receipt" && x.state === "uncertain").length;
  state.summary.quarantinedSlots = state.items.filter(x => x.kind === "slot" && x.state === "quarantined").length;
  state.summary.incompleteSagas = state.items.filter(x => x.kind === "saga" && x.firstUnresolvedAt !== null).length;
  state.summary.blockedRecoveries = state.items.filter(x => x.kind === "recovery" && x.state === "blocked").length;
  const earliest = (kind: RecoverySignalKind): string | null => state.items
    .filter(item => signalFor(item)?.kind === kind && item.conditionSinceAt !== null)
    .map(item => item.conditionSinceAt!)
    .sort((a,b)=>Date.parse(a)-Date.parse(b))[0] ?? null;
  state.summary.earliestStartedReceiptAt=earliest("started_receipt");
  state.summary.earliestUncertainReceiptAt=earliest("uncertain_receipt");
  state.summary.earliestQuarantinedSlotAt=earliest("quarantined_slot");
  state.summary.earliestIncompleteSagaAt=earliest("incomplete_saga");
  state.summary.earliestRecoveryBlockedAt=earliest("recovery_blocked");
  return state;
}

export function emptyRecoveryProjection(tenantId: string, runId: string, now = new Date().toISOString()): RecoveryProjectionState {
  return {
    summary: { tenantId, runId, lastEventSequence: 0, lastEventId: null, lastEventRecordedAt: null,
      runStatus: null, sagaStatus: null, sagaAttempt: 0, unresolvedSteps: 0, startedReceipts: 0,
      uncertainReceipts: 0, quarantinedSlots: 0, incompleteSagas: 0, blockedRecoveries: 0,
      earliestStartedReceiptAt:null,earliestUncertainReceiptAt:null,earliestQuarantinedSlotAt:null,
      earliestIncompleteSagaAt:null,earliestRecoveryBlockedAt:null,updatedAt: now },
    items: [], escalations: [],
  };
}
