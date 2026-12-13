import { describe,expect,it } from "vitest";
import { MemoryRecoveryProjectionStore } from "../src/core/memory-recovery-projection-store.js";
import { emptyRecoveryProjection,reduceRecoveryEvent } from "../src/core/recovery-projection.js";
import type { ExecutionEvent } from "../src/core/types.js";
import type { ExecutionOutboxClaim } from "../src/core/execution-outbox.js";

const event=(id:string,sequence:number,type:ExecutionEvent["type"],subjectType:"run"|"step"|"receipt"|"slot"|"saga"="run",subjectId="run-1",payload:Record<string,unknown>={}):ExecutionEvent=>({
 id,runId:"run-1",sequence,type,occurredAt:new Date(sequence*1000).toISOString(),
 subject:{type:subjectType,id:subjectId},payload,
});
const claim=(tenantId:string,e:ExecutionEvent):ExecutionOutboxClaim=>({
 tenantId,event:e,workerId:"projector",leaseExpiresAt:new Date(Date.now()+10000).toISOString(),claimGeneration:"1",
});

describe("recovery projection reducer",()=>{
 it("tracks receipt and slot lifecycles without releasing uncertain capacity by age",()=>{
  const s=emptyRecoveryProjection("tenant-a","run-1");
  reduceRecoveryEvent(s,event("1",1,"receipt.started","receipt","receipt-1",{attempt:1}),"tenant-a");
  reduceRecoveryEvent(s,event("2",2,"receipt.uncertain","receipt","receipt-1",{attempt:1}),"tenant-a");
  reduceRecoveryEvent(s,event("3",3,"slot.quarantined","slot","slot-1"),"tenant-a");
  expect(s.summary).toMatchObject({startedReceipts:0,uncertainReceipts:1,quarantinedSlots:1});
  expect(s.summary.earliestUncertainReceiptAt).toBe(new Date(2000).toISOString());
  expect(s.items.find(x=>x.kind==="receipt")?.firstUnresolvedAt).toBe(new Date(1000).toISOString());
  expect(s.items.find(x=>x.kind==="receipt")?.conditionSinceAt).toBe(new Date(2000).toISOString());
  expect(s.summary.earliestQuarantinedSlotAt).toBe(new Date(3000).toISOString());
  expect(s.items.find(x=>x.kind==="slot")?.firstUnresolvedAt).not.toBeNull();
  reduceRecoveryEvent(s,event("4",4,"receipt.reconciled","receipt","receipt-1",{attempt:1}),"tenant-a");
  expect(s.summary.uncertainReceipts).toBe(0);
  expect(s.summary.earliestUncertainReceiptAt).toBeNull();
  expect(s.summary.quarantinedSlots).toBe(1);
  reduceRecoveryEvent(s,event("5",5,"slot.released","slot","slot-1"),"tenant-a");
  expect(s.summary.quarantinedSlots).toBe(0);
 });
 it("keeps interrupted sagas and blocked recovery visible",()=>{
  const s=emptyRecoveryProjection("tenant-a","run-1");
  reduceRecoveryEvent(s,event("1",1,"saga.started","saga","saga",{sagaAttempt:1}),"tenant-a");
  reduceRecoveryEvent(s,event("2",2,"saga.interrupted","saga","saga"),"tenant-a");
  reduceRecoveryEvent(s,event("3",3,"recovery.blocked","run","run-1"),"tenant-a");
  expect(s.summary).toMatchObject({incompleteSagas:1,blockedRecoveries:1});
 });
 it("uses run.recovered evidence to settle steps recovered from completed receipts",()=>{
  const s=emptyRecoveryProjection("tenant-a","run-1");
  reduceRecoveryEvent(s,event("1",1,"step.started","step","done-step",{attempt:1}),"tenant-a");
  reduceRecoveryEvent(s,event("2",2,"step.started","step","uncertain-step",{attempt:1}),"tenant-a");
  reduceRecoveryEvent(s,event("3",3,"run.recovered","run","run-1",{
    recoveredCompletedStepIds:["done-step"],interruptedStepIds:["uncertain-step"],
  }),"tenant-a");
  expect(s.items.find(x=>x.key==="done-step")?.firstUnresolvedAt).toBeNull();
  expect(s.items.find(x=>x.key==="uncertain-step")?.state).toBe("interrupted");
  expect(s.summary.unresolvedSteps).toBe(1);
 });
 it("escalates a saga that remains started without a terminal lifecycle event",async()=>{
  const store=new MemoryRecoveryProjectionStore("tenant-a");
  store.setPolicy({incompleteSagaAfterMs:1000});
  const started=event("saga-started",1,"saga.started","saga","saga",{sagaAttempt:1});
  started.occurredAt="2026-01-01T00:00:00.000Z";
  started.recordedAt=started.occurredAt;
  await store.applyOutboxClaim(claim("tenant-a",started));
  await store.evaluateEscalations(new Date("2026-01-01T00:00:02.000Z"));
  expect(await store.listOpenEscalations()).toContainEqual(expect.objectContaining({signalKind:"incomplete_saga"}));
  const completed=event("saga-completed",2,"saga.completed","saga","saga",{sagaAttempt:1});
  completed.occurredAt="2026-01-01T00:00:02.000Z";
  completed.recordedAt=completed.occurredAt;
  await store.applyOutboxClaim(claim("tenant-a",completed));
  await store.evaluateEscalations(new Date("2026-01-01T00:00:03.000Z"));
  expect(await store.listOpenEscalations()).toHaveLength(0);
 });
 it("paginates the tenant recovery queue with a stable openedAt/key cursor",async()=>{
  const store=new MemoryRecoveryProjectionStore("tenant-a");
  store.setPolicy({startedReceiptAfterMs:1000});
  const first=event("receipt-a",1,"receipt.started","receipt","receipt-a");
  first.runId="run-a";first.occurredAt="2026-01-01T00:00:00.000Z";
  const second=event("receipt-b",1,"receipt.started","receipt","receipt-b");
  second.runId="run-b";second.occurredAt="2026-01-01T00:00:00.000Z";
  await store.applyOutboxClaim(claim("tenant-a",first));
  await store.applyOutboxClaim(claim("tenant-a",second));
  await store.evaluateEscalations(new Date("2026-01-01T00:00:01.000Z"));
  const page1=await store.listOpenEscalationsPage(null,1);
  expect(page1.items).toHaveLength(1);
  expect(page1.hasMore).toBe(true);
  expect(page1.nextCursor).not.toBeNull();
  const page2=await store.listOpenEscalationsPage(page1.nextCursor,1);
  expect(page2.items).toHaveLength(1);
  expect(page2.hasMore).toBe(false);
  expect(page2.nextCursor).toBeNull();
 });

 it("rejects sequence gaps and cross-tenant application",()=>{
  const s=emptyRecoveryProjection("tenant-a","run-1");
  expect(()=>reduceRecoveryEvent(s,event("2",2,"run.started"),"tenant-a")).toThrow(/sequence gap/i);
  expect(()=>reduceRecoveryEvent(s,event("1",1,"run.started"),"tenant-b")).toThrow(/mismatch/i);
 });
 it("replays duplicate event identity idempotently in the memory adapter",async()=>{
  const store=new MemoryRecoveryProjectionStore("tenant-a");
  const e=event("event-1",1,"receipt.started","receipt","receipt-1");
  expect(await store.applyOutboxClaim(claim("tenant-a",e))).toBe("applied");
  expect(await store.applyOutboxClaim(claim("tenant-a",e))).toBe("duplicate");
  await expect(store.applyOutboxClaim(claim("tenant-b",e))).rejects.toThrow(/tenant mismatch/i);
 });
 it("replays an older outbox event as duplicate after a full projection rebuild",async()=>{
  const store=new MemoryRecoveryProjectionStore("tenant-a");
  const first=event("first",1,"run.created");
  const second=event("second",2,"run.started");
  store.seedJournal("run-1",[first,second]);
  await store.rebuildRunProjection("run-1");
  expect(await store.applyOutboxClaim(claim("tenant-a",first))).toBe("duplicate");
 });
 it("bootstraps from seeded history when the projection has not yet been materialized",async()=>{
  const store=new MemoryRecoveryProjectionStore("tenant-a");
  const first=event("first",1,"run.created");
  const second=event("second",2,"receipt.started","receipt","receipt-1",{attempt:1});
  store.seedJournal("run-1",[first]);
  expect(await store.applyOutboxClaim(claim("tenant-a",second))).toBe("applied");
  expect((await store.getRunProjection("run-1"))?.summary.lastEventSequence).toBe(2);
 });
 it("opens one escalation at threshold and resolves only after the subject resolves",async()=>{
  const store=new MemoryRecoveryProjectionStore("tenant-a");
  store.setPolicy({startedReceiptAfterMs:1000});
  const first=new Date("2026-01-01T00:00:00.000Z");
  const e=event("event-1",1,"receipt.started","receipt","receipt-1");
  e.occurredAt=first.toISOString();e.recordedAt=first.toISOString();
  await store.applyOutboxClaim(claim("tenant-a",e));
  expect(await store.evaluateEscalations(new Date(first.getTime()+999))).toBe(0);
  expect(await store.evaluateEscalations(new Date(first.getTime()+1000))).toBe(1);
  expect(await store.listOpenEscalations()).toHaveLength(1);
  const done=event("event-2",2,"receipt.completed","receipt","receipt-1");
  await store.applyOutboxClaim(claim("tenant-a",done));
  await store.evaluateEscalations(new Date(first.getTime()+2000));
  expect(await store.listOpenEscalations()).toHaveLength(0);
 });
});
