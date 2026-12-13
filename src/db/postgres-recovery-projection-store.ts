import type { ExecutionEvent } from "../core/types.js";
import type { ExecutionOutboxClaim } from "../core/execution-outbox.js";
import { emptyRecoveryProjection, reduceRecoveryEvent, type RecoveryEscalation, type RecoveryEscalationPolicy, type RecoveryProjectionState, type RecoveryProjectionStore, type RecoveryRunProjection, signalFor } from "../core/recovery-projection.js";
import { PostgresTenantTransactionRunner, type TenantSqlClient, type TenantSqlPool } from "./postgres-tenant-transaction.js";

interface EventRow {
  id:string;run_id:string;sequence:string;event_type:ExecutionEvent["type"];occurred_at:Date|string;recorded_at:Date|string;
  schema_version:number;correlation_id:string|null;causation_id:string|null;actor_type:NonNullable<ExecutionEvent["actor"]>["type"];
  actor_id:string|null;subject_type:NonNullable<ExecutionEvent["subject"]>["type"];subject_id:string;
  fencing_context:ExecutionEvent["fencingContext"]|null;step_id:string|null;payload:Record<string,unknown>|null;
}
const iso=(v:Date|string)=>new Date(v).toISOString();
function mapEvent(r:EventRow):ExecutionEvent {
  return {id:r.id,runId:r.run_id,sequence:Number(r.sequence),type:r.event_type,occurredAt:iso(r.occurred_at),
    recordedAt:iso(r.recorded_at),schemaVersion:1,actor:{type:r.actor_type,...(r.actor_id?{id:r.actor_id}:{})},
    subject:{type:r.subject_type,id:r.subject_id},...(r.correlation_id?{correlationId:r.correlation_id}:{}),
    ...(r.causation_id?{causationId:r.causation_id}:{}),...(r.fencing_context?{fencingContext:r.fencing_context}:{}),
    ...(r.step_id?{stepId:r.step_id}:{}),...(r.payload?{payload:r.payload}:{})};
}
interface SummaryRow {
 tenant_id:string;run_id:string;last_event_sequence:string;last_event_id:string|null;last_event_recorded_at:Date|string|null;
 run_status:string|null;saga_status:string|null;saga_attempt:number;unresolved_steps:number;started_receipts:number;
 uncertain_receipts:number;quarantined_slots:number;incomplete_sagas:number;blocked_recoveries:number;
 earliest_started_receipt_at:Date|string|null;earliest_uncertain_receipt_at:Date|string|null;
 earliest_quarantined_slot_at:Date|string|null;earliest_incomplete_saga_at:Date|string|null;
 earliest_recovery_blocked_at:Date|string|null;updated_at:Date|string;
}
interface ItemRow {
 tenant_id:string;run_id:string;item_kind:RecoveryProjectionState["items"][number]["kind"];item_key:string;state:string;
 attempt:number|null;first_unresolved_at:Date|string|null;condition_since_at:Date|string|null;last_transition_at:Date|string;last_event_sequence:string;
 metadata:Record<string,string|number|boolean>;resolved_at:Date|string|null;last_escalation_evaluated_at:Date|string|null;
}
interface EscalationRow {
 tenant_id:string;escalation_key:string;run_id:string;item_kind:RecoveryEscalation["itemKind"];item_key:string;
 signal_kind:RecoveryEscalation["signalKind"];opened_at:Date|string;threshold_at:Date|string;observed_age_ms:string;
 state:"open"|"resolved";resolved_at:Date|string|null;
}
const mapSummary=(r:SummaryRow):RecoveryRunProjection=>({
 tenantId:r.tenant_id,runId:r.run_id,lastEventSequence:Number(r.last_event_sequence),lastEventId:r.last_event_id,
 lastEventRecordedAt:r.last_event_recorded_at?iso(r.last_event_recorded_at):null,runStatus:r.run_status,sagaStatus:r.saga_status,
 sagaAttempt:r.saga_attempt,unresolvedSteps:r.unresolved_steps,startedReceipts:r.started_receipts,
 uncertainReceipts:r.uncertain_receipts,quarantinedSlots:r.quarantined_slots,incompleteSagas:r.incomplete_sagas,
 blockedRecoveries:r.blocked_recoveries,
 earliestStartedReceiptAt:r.earliest_started_receipt_at?iso(r.earliest_started_receipt_at):null,
 earliestUncertainReceiptAt:r.earliest_uncertain_receipt_at?iso(r.earliest_uncertain_receipt_at):null,
 earliestQuarantinedSlotAt:r.earliest_quarantined_slot_at?iso(r.earliest_quarantined_slot_at):null,
 earliestIncompleteSagaAt:r.earliest_incomplete_saga_at?iso(r.earliest_incomplete_saga_at):null,
 earliestRecoveryBlockedAt:r.earliest_recovery_blocked_at?iso(r.earliest_recovery_blocked_at):null,
 updatedAt:iso(r.updated_at)});
const mapItem=(r:ItemRow)=>({tenantId:r.tenant_id,runId:r.run_id,kind:r.item_kind,key:r.item_key,state:r.state,
 ...(r.attempt!==null?{attempt:r.attempt}:{}),firstUnresolvedAt:r.first_unresolved_at?iso(r.first_unresolved_at):null,
 conditionSinceAt:r.condition_since_at?iso(r.condition_since_at):null,lastTransitionAt:iso(r.last_transition_at),lastEventSequence:Number(r.last_event_sequence),metadata:r.metadata});
const mapEscalation=(r:EscalationRow):RecoveryEscalation=>({tenantId:r.tenant_id,escalationKey:r.escalation_key,
 runId:r.run_id,itemKind:r.item_kind,itemKey:r.item_key,signalKind:r.signal_kind,openedAt:iso(r.opened_at),
 thresholdAt:iso(r.threshold_at),observedAgeMs:Number(r.observed_age_ms),state:r.state,resolvedAt:r.resolved_at?iso(r.resolved_at):null});

export class PostgresRecoveryProjectionStore implements RecoveryProjectionStore {
 private readonly tx:PostgresTenantTransactionRunner;
 constructor(pool:TenantSqlPool,readonly tenantId:string){if(!tenantId.trim())throw new Error("A trusted tenantId is required.");this.tx=new PostgresTenantTransactionRunner(pool,tenantId);}
 private async lockRun(client:TenantSqlClient,runId:string):Promise<void>{
  const r=await client.query("SELECT id FROM ordinatio_runs WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[runId,this.tenantId]);
  if(!r.rows.length)throw new Error("Run is not visible in the current tenant.");
 }
 private async readJournal(client:TenantSqlClient,runId:string,through?:number):Promise<ExecutionEvent[]>{
  const r=await client.query<EventRow>(`SELECT id,run_id,sequence,event_type,occurred_at,recorded_at,schema_version,
   correlation_id,causation_id,actor_type,actor_id,subject_type,subject_id,fencing_context,step_id,payload
   FROM ordinatio_execution_events WHERE tenant_id=$1 AND run_id=$2 AND ($3::bigint IS NULL OR sequence<=$3)
   ORDER BY sequence`,[this.tenantId,runId,through??null]);
  return r.rows.map(mapEvent);
 }
 private async load(client:TenantSqlClient,runId:string):Promise<RecoveryProjectionState|null>{
  const s=await client.query<SummaryRow>("SELECT * FROM ordinatio_recovery_run_projections WHERE tenant_id=$1 AND run_id=$2",[this.tenantId,runId]);
  if(!s.rows[0])return null;
  const [i,e]=await Promise.all([
   client.query<ItemRow>("SELECT * FROM ordinatio_recovery_items WHERE tenant_id=$1 AND run_id=$2",[this.tenantId,runId]),
   client.query<EscalationRow>("SELECT * FROM ordinatio_recovery_escalations WHERE tenant_id=$1 AND run_id=$2",[this.tenantId,runId])]);
  return {summary:mapSummary(s.rows[0]),items:i.rows.map(mapItem),escalations:e.rows.map(mapEscalation)};
 }
 private async persist(client:TenantSqlClient,state:RecoveryProjectionState,rebuilt=false):Promise<void>{
  const s=state.summary;
  await client.query(`INSERT INTO ordinatio_recovery_run_projections
   (tenant_id,run_id,last_event_sequence,last_event_id,last_event_recorded_at,run_status,saga_status,saga_attempt,
    unresolved_steps,started_receipts,uncertain_receipts,quarantined_slots,incomplete_sagas,blocked_recoveries,
    earliest_started_receipt_at,earliest_uncertain_receipt_at,earliest_quarantined_slot_at,
    earliest_incomplete_saga_at,earliest_recovery_blocked_at,rebuilt_at,updated_at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
    CASE WHEN $20 THEN NOW() ELSE NULL END,$21)
   ON CONFLICT(tenant_id,run_id) DO UPDATE SET last_event_sequence=EXCLUDED.last_event_sequence,last_event_id=EXCLUDED.last_event_id,
    last_event_recorded_at=EXCLUDED.last_event_recorded_at,run_status=EXCLUDED.run_status,saga_status=EXCLUDED.saga_status,
    saga_attempt=EXCLUDED.saga_attempt,unresolved_steps=EXCLUDED.unresolved_steps,started_receipts=EXCLUDED.started_receipts,
    uncertain_receipts=EXCLUDED.uncertain_receipts,quarantined_slots=EXCLUDED.quarantined_slots,
    incomplete_sagas=EXCLUDED.incomplete_sagas,blocked_recoveries=EXCLUDED.blocked_recoveries,
    earliest_started_receipt_at=EXCLUDED.earliest_started_receipt_at,
    earliest_uncertain_receipt_at=EXCLUDED.earliest_uncertain_receipt_at,
    earliest_quarantined_slot_at=EXCLUDED.earliest_quarantined_slot_at,
    earliest_incomplete_saga_at=EXCLUDED.earliest_incomplete_saga_at,
    earliest_recovery_blocked_at=EXCLUDED.earliest_recovery_blocked_at,
    rebuilt_at=CASE WHEN $20 THEN NOW() ELSE ordinatio_recovery_run_projections.rebuilt_at END,updated_at=EXCLUDED.updated_at`,
   [this.tenantId,s.runId,s.lastEventSequence,s.lastEventId,s.lastEventRecordedAt,s.runStatus,s.sagaStatus,s.sagaAttempt,
    s.unresolvedSteps,s.startedReceipts,s.uncertainReceipts,s.quarantinedSlots,s.incompleteSagas,s.blockedRecoveries,
    s.earliestStartedReceiptAt,s.earliestUncertainReceiptAt,s.earliestQuarantinedSlotAt,
    s.earliestIncompleteSagaAt,s.earliestRecoveryBlockedAt,rebuilt,s.updatedAt]);
  for(const item of state.items){
   await client.query(`INSERT INTO ordinatio_recovery_items
    (tenant_id,run_id,item_kind,item_key,state,attempt,first_unresolved_at,condition_since_at,last_transition_at,last_event_sequence,metadata,resolved_at)
    VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz,$9::timestamptz,$10,$11::jsonb,CASE WHEN $7::timestamptz IS NULL THEN $9::timestamptz ELSE NULL END)
    ON CONFLICT(tenant_id,run_id,item_kind,item_key) DO UPDATE SET state=EXCLUDED.state,attempt=EXCLUDED.attempt,
     first_unresolved_at=EXCLUDED.first_unresolved_at,condition_since_at=EXCLUDED.condition_since_at,last_transition_at=EXCLUDED.last_transition_at,
     last_event_sequence=EXCLUDED.last_event_sequence,metadata=EXCLUDED.metadata,resolved_at=EXCLUDED.resolved_at`,
    [this.tenantId,item.runId,item.kind,item.key,item.state,item.attempt??null,item.firstUnresolvedAt,item.conditionSinceAt,item.lastTransitionAt,
     item.lastEventSequence,JSON.stringify(item.metadata)]);
  }
 }
 async applyOutboxClaim(claim:ExecutionOutboxClaim):Promise<"applied"|"duplicate">{
  if(claim.tenantId!==this.tenantId)throw new Error("Recovery projection tenant mismatch.");
  return this.tx.run(async client=>{
   await this.lockRun(client,claim.event.runId);
   let state=await this.load(client,claim.event.runId);
   if(state&&claim.event.sequence<=state.summary.lastEventSequence){
    const historical=await client.query<{id:string}>(
     "SELECT id FROM ordinatio_execution_events WHERE tenant_id=$1 AND run_id=$2 AND sequence=$3",
     [this.tenantId,claim.event.runId,claim.event.sequence]);
    if(historical.rows[0]?.id===claim.event.id)return "duplicate";
    throw new Error("Outbox event is stale or conflicts with the authoritative journal.");
   }
   if(!state||claim.event.sequence!==state.summary.lastEventSequence+1){
    state=emptyRecoveryProjection(this.tenantId,claim.event.runId);
    for(const event of await this.readJournal(client,claim.event.runId,claim.event.sequence))reduceRecoveryEvent(state,event,this.tenantId);
    if(state.summary.lastEventSequence!==claim.event.sequence||state.summary.lastEventId!==claim.event.id)
     throw new Error("Journal bootstrap did not reach the claimed outbox event.");
    await this.persist(client,state,true);
    return "applied";
   }
   reduceRecoveryEvent(state,claim.event,this.tenantId);
   await this.persist(client,state);
   return "applied";
  });
 }
 async rebuildRunProjection(runId:string):Promise<RecoveryRunProjection>{
  return this.tx.run(async client=>{
   await this.lockRun(client,runId);
   const state=emptyRecoveryProjection(this.tenantId,runId);
   for(const event of await this.readJournal(client,runId))reduceRecoveryEvent(state,event,this.tenantId);
   await client.query("UPDATE ordinatio_recovery_items SET state='resolved',first_unresolved_at=NULL,resolved_at=NOW() WHERE tenant_id=$1 AND run_id=$2",[this.tenantId,runId]);
   await this.persist(client,state,true);
   return state.summary;
  });
 }
 async setPolicy(policy:RecoveryEscalationPolicy):Promise<void>{
  const valid=(value:number|null|undefined)=>value===undefined||value===null||(Number.isSafeInteger(value)&&value>=1000&&value<=2592000000);
  if(!Object.entries(policy).filter(([k])=>k!=="enabled").every(([,v])=>valid(v as number|null|undefined)))
   throw new Error("Escalation thresholds must be null or between 1000 and 2592000000 milliseconds.");
  await this.tx.run(async client=>{
   await client.query(`INSERT INTO ordinatio_recovery_escalation_policies
    (tenant_id,started_receipt_after_ms,uncertain_receipt_after_ms,quarantined_slot_after_ms,
     incomplete_saga_after_ms,recovery_blocked_after_ms,enabled,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,NOW()) ON CONFLICT(tenant_id) DO UPDATE SET
     started_receipt_after_ms=EXCLUDED.started_receipt_after_ms,uncertain_receipt_after_ms=EXCLUDED.uncertain_receipt_after_ms,
     quarantined_slot_after_ms=EXCLUDED.quarantined_slot_after_ms,incomplete_saga_after_ms=EXCLUDED.incomplete_saga_after_ms,
     recovery_blocked_after_ms=EXCLUDED.recovery_blocked_after_ms,enabled=EXCLUDED.enabled,updated_at=NOW()`,
    [this.tenantId,policy.startedReceiptAfterMs??null,policy.uncertainReceiptAfterMs??null,
     policy.quarantinedSlotAfterMs??null,policy.incompleteSagaAfterMs??null,policy.recoveryBlockedAfterMs??null,policy.enabled??true]);
  });
 }
 async evaluateEscalations(now=new Date(),batchSize=100):Promise<number>{
  if(!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>1000)throw new Error("batchSize must be between 1 and 1000.");
  return this.tx.run(async client=>{
   const p=await client.query<{started_receipt_after_ms:string|null;uncertain_receipt_after_ms:string|null;quarantined_slot_after_ms:string|null;incomplete_saga_after_ms:string|null;recovery_blocked_after_ms:string|null;enabled:boolean}>(
    "SELECT * FROM ordinatio_recovery_escalation_policies WHERE tenant_id=$1",[this.tenantId]);
   const policy=p.rows[0];if(!policy||!policy.enabled)return 0;
   const threshold:Record<string,string|null>={started_receipt:policy.started_receipt_after_ms,uncertain_receipt:policy.uncertain_receipt_after_ms,
    quarantined_slot:policy.quarantined_slot_after_ms,incomplete_saga:policy.incomplete_saga_after_ms,recovery_blocked:policy.recovery_blocked_after_ms};
   const candidates=await client.query<ItemRow>(`SELECT i.* FROM ordinatio_recovery_items i
    WHERE i.tenant_id=$1 AND (i.first_unresolved_at IS NOT NULL OR EXISTS(
      SELECT 1 FROM ordinatio_recovery_escalations e WHERE e.tenant_id=i.tenant_id AND e.run_id=i.run_id
       AND e.item_kind=i.item_kind AND e.item_key=i.item_key AND e.state='open'))
    ORDER BY COALESCE(i.last_escalation_evaluated_at,i.first_unresolved_at) NULLS FIRST,
      i.run_id,i.item_kind,i.item_key LIMIT $2`,[this.tenantId,batchSize]);
   // Lock affected run rows in a deterministic order, serializing evaluation against projection updates.
   const runIds=[...new Set(candidates.rows.map(row=>row.run_id))].sort((a,b)=>a<b?-1:a>b?1:0);
   for(const runId of runIds)await this.lockRun(client,runId);
   let changed=0;
   for(const candidate of candidates.rows){
    const current=await client.query<ItemRow>(`SELECT * FROM ordinatio_recovery_items
     WHERE tenant_id=$1 AND run_id=$2 AND item_kind=$3 AND item_key=$4`,
     [this.tenantId,candidate.run_id,candidate.item_kind,candidate.item_key]);
    if(!current.rows[0])continue;
    const item=mapItem(current.rows[0]),signal=signalFor(item),duration=signal?threshold[signal.kind]:null;
    const age=item.conditionSinceAt?Math.max(0,now.getTime()-Date.parse(item.conditionSinceAt)):0;
    const shouldOpen=Boolean(signal&&duration!==null&&duration!==undefined&&age>=Number(duration));
    const open=await client.query<EscalationRow>(`SELECT * FROM ordinatio_recovery_escalations
     WHERE tenant_id=$1 AND run_id=$2 AND item_kind=$3 AND item_key=$4 AND state='open' FOR UPDATE`,
     [this.tenantId,item.runId,item.kind,item.key]);
    for(const existing of open.rows){
     if(!shouldOpen||existing.signal_kind!==signal?.kind){
      await client.query("UPDATE ordinatio_recovery_escalations SET state='resolved',resolved_at=$3 WHERE tenant_id=$1 AND escalation_key=$2 AND state='open'",
       [this.tenantId,existing.escalation_key,now.toISOString()]);
      changed++;
     }
    }
    if(shouldOpen&&signal&&duration!==null&&duration!==undefined){
     const key=JSON.stringify([this.tenantId,item.runId,item.kind,item.key,signal.kind]);
     const result=await client.query(`INSERT INTO ordinatio_recovery_escalations
      (tenant_id,escalation_key,run_id,item_kind,item_key,signal_kind,opened_at,threshold_at,observed_age_ms,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'open')
      ON CONFLICT(tenant_id,escalation_key) DO UPDATE SET observed_age_ms=EXCLUDED.observed_age_ms,
       state='open',opened_at=CASE WHEN ordinatio_recovery_escalations.state='resolved' THEN EXCLUDED.opened_at ELSE ordinatio_recovery_escalations.opened_at END,
       threshold_at=EXCLUDED.threshold_at,resolved_at=NULL RETURNING escalation_key`,
      [this.tenantId,key,item.runId,item.kind,item.key,signal.kind,now.toISOString(),
       new Date(Date.parse(item.conditionSinceAt!)+Number(duration)).toISOString(),age]);
     if(result.rows.length)changed++;
    }
    await client.query(`UPDATE ordinatio_recovery_items SET last_escalation_evaluated_at=$5
     WHERE tenant_id=$1 AND run_id=$2 AND item_kind=$3 AND item_key=$4`,
     [this.tenantId,item.runId,item.kind,item.key,now.toISOString()]);
   }
   return changed;
  });
 }
 async getRunProjection(runId:string):Promise<RecoveryProjectionState|null>{
  return this.tx.run(client=>this.load(client,runId));
 }
 async listOpenEscalationsPage(after:{openedAt:string;escalationKey:string}|null,limit:number):Promise<import("../core/recovery-projection.js").RecoveryEscalationPage>{
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new Error("limit must be between 1 and 100.");
  return this.tx.run(async client=>{
   const r=await client.query<EscalationRow>(`SELECT * FROM ordinatio_recovery_escalations
    WHERE tenant_id=$1 AND state='open'
      AND ($2::timestamptz IS NULL OR (opened_at,escalation_key)>($2::timestamptz,$3::text))
    ORDER BY opened_at,escalation_key LIMIT $4`,
    [this.tenantId,after?.openedAt??null,after?.escalationKey??null,limit+1]);
   const hasMore=r.rows.length>limit,items=r.rows.slice(0,limit).map(mapEscalation),last=items.at(-1);
   return {items,hasMore,nextCursor:hasMore&&last?{openedAt:last.openedAt,escalationKey:last.escalationKey}:null};
  });
 }
 async listOpenEscalations(limit=100):Promise<RecoveryEscalation[]>{
  if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw new Error("limit must be between 1 and 1000.");
  return this.tx.run(async client=>{
   const r=await client.query<EscalationRow>("SELECT * FROM ordinatio_recovery_escalations WHERE tenant_id=$1 AND state='open' ORDER BY opened_at LIMIT $2",[this.tenantId,limit]);
   return r.rows.map(mapEscalation);
  });
 }
}
