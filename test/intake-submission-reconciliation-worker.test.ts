import { describe, expect, it, vi } from "vitest";
import { IntakeSubmissionReconciliationWorker } from "../src/intelligence/intake-submission-reconciliation-worker.js";
import type {
  IntakeSubmissionReconciliationIdentity,
  IntakeSubmissionReconciliationRecord,
  IntakeSubmissionReconciliationLease,
  IntakeSubmissionReconciliationStore,
  IntakeSubmissionReconciliationStatus,
} from "../src/intelligence/intake-submission-reconciliation-contracts.js";

const identity: IntakeSubmissionReconciliationIdentity = {
  principal:{tenantId:"tenant-a",principalId:"founder-a"},conversationId:"conversation-a",
  objectiveId:"objective-a",confirmationIdempotencyKey:"confirm-a",confirmedRevision:5,draftHash:"a".repeat(64),
};
const lease: IntakeSubmissionReconciliationLease={ownerId:"worker-a",token:"lease-a",expiresAt:"2026-12-28T12:00:30.000Z"};
function harness(initialStatus: IntakeSubmissionReconciliationStatus="not_started", reasonCode?:string) {
  let status=initialStatus;
  let coreRunId:string|undefined = initialStatus==="confirmed_submitted" ? "run-a" : undefined;
  const record=():IntakeSubmissionReconciliationRecord=>({
    ...identity,status,attempt:1,createdAt:"2026-12-28T12:00:00.000Z",updatedAt:"2026-12-28T12:00:00.000Z",
    ...(reasonCode?{reasonCode}:{}),...(coreRunId?{coreRunId}:{}),
  });
  const store: IntakeSubmissionReconciliationStore={
    get:async()=>record(),
    listDue:async()=>[],
    listDue:async()=>[],
    claim:async()=>{ if(status!=="confirmed_submitted") status="claimed"; return {record:record(),lease}; },
    transition:vi.fn(async(input)=>{
      status=input.nextStatus;
      reasonCode=input.reasonCode;
      coreRunId=input.coreRunId??coreRunId;
      return record();
    }),
  };
  const linkSubmittedRun=vi.fn(async()=>{});
  const resubmitAfterAuthoritativeAbsence=vi.fn(async()=>({runId:"run-a",tenantId:"tenant-a",principalId:"founder-a",objectiveId:"objective-a"}));
  const worker=new IntakeSubmissionReconciliationWorker({
    store,workerId:"worker-a",lookup:{findByObjectiveIdentity:async()=>({status:"found",runId:"run-a",tenantId:"tenant-a",principalId:"founder-a",objectiveId:"objective-a"})},
    resubmitAfterAuthoritativeAbsence,linkSubmittedRun,now:()=>new Date("2026-12-28T12:00:00.000Z"),
  });
  return {worker,store,linkSubmittedRun,resubmitAfterAuthoritativeAbsence};
}
describe("IntakeSubmissionReconciliationWorker",()=>{
  it("verifies an existing Core run before durable confirmation and intake linking",async()=>{
    const h=harness();
    await expect(h.worker.reconcile(identity)).resolves.toEqual({outcome:"submitted",runId:"run-a"});
    expect(h.store.transition).toHaveBeenCalledWith(expect.objectContaining({nextStatus:"confirmed_submitted",coreRunId:"run-a"}));
    expect(h.linkSubmittedRun).toHaveBeenCalledWith(identity,"run-a");
    expect(h.resubmitAfterAuthoritativeAbsence).not.toHaveBeenCalled();
  });
  it("does not treat unknown lookup as absence or resubmit",async()=>{
    const h=harness();
    h.worker=new IntakeSubmissionReconciliationWorker({
      store:h.store,workerId:"worker-a",lookup:{findByObjectiveIdentity:async()=>({status:"unknown",reasonCode:"timeout"})},
      resubmitAfterAuthoritativeAbsence:h.resubmitAfterAuthoritativeAbsence,linkSubmittedRun:h.linkSubmittedRun,
      now:()=>new Date("2026-12-28T12:00:00.000Z"),
    });
    await expect(h.worker.reconcile(identity)).resolves.toEqual({outcome:"unknown",reasonCode:"timeout"});
    expect(h.resubmitAfterAuthoritativeAbsence).not.toHaveBeenCalled();
    expect(h.store.transition).toHaveBeenCalledWith(expect.objectContaining({nextStatus:"outcome_unknown"}));
  });
  it("marks mismatched Core identity as an integrity conflict",async()=>{
    const h=harness();
    h.worker=new IntakeSubmissionReconciliationWorker({
      store:h.store,workerId:"worker-a",lookup:{findByObjectiveIdentity:async()=>({status:"found",runId:"run-a",tenantId:"tenant-b",principalId:"founder-a",objectiveId:"objective-a"})},
      resubmitAfterAuthoritativeAbsence:h.resubmitAfterAuthoritativeAbsence,linkSubmittedRun:h.linkSubmittedRun,
      now:()=>new Date("2026-12-28T12:00:00.000Z"),
    });
    await expect(h.worker.reconcile(identity)).resolves.toEqual({outcome:"conflict",reasonCode:"core_identity_mismatch"});
    expect(h.linkSubmittedRun).not.toHaveBeenCalled();
  });
  it("only schedules a retry after authoritative absence",async()=>{
    const h=harness();
    h.worker=new IntakeSubmissionReconciliationWorker({
      store:h.store,workerId:"worker-a",lookup:{findByObjectiveIdentity:async()=>({status:"absent",authoritative:true})},
      resubmitAfterAuthoritativeAbsence:h.resubmitAfterAuthoritativeAbsence,linkSubmittedRun:h.linkSubmittedRun,
      now:()=>new Date("2026-12-28T12:00:00.000Z"),retryDelayMs:5000,
    });
    await expect(h.worker.reconcile(identity)).resolves.toEqual({outcome:"retry_scheduled",nextAttemptAt:"2026-12-28T12:00:05.000Z"});
    expect(h.store.transition).toHaveBeenCalledWith(expect.objectContaining({nextStatus:"confirmed_absent"}));
    expect(h.store.transition).toHaveBeenCalledWith(expect.objectContaining({nextStatus:"retry_scheduled"}));
    expect(h.resubmitAfterAuthoritativeAbsence).not.toHaveBeenCalled();
  });
  it("resubmits only when a previous durable authoritative-absence marker is present",async()=>{
    const h=harness("claimed","authoritative_absence");
    await expect(h.worker.reconcile(identity)).resolves.toEqual({outcome:"submitted",runId:"run-a"});
    expect(h.resubmitAfterAuthoritativeAbsence).toHaveBeenCalledWith(identity);
    expect(h.store.transition).toHaveBeenCalledWith(expect.objectContaining({expectedStatus:"claimed",nextStatus:"confirmed_submitted"}));
  });
  it("retries the idempotent intake link from a durable confirmed state",async()=>{
    const h=harness("confirmed_submitted");
    await expect(h.worker.reconcile(identity)).resolves.toEqual({outcome:"submitted",runId:"run-a"});
    expect(h.linkSubmittedRun).toHaveBeenCalledWith(identity,"run-a");
    expect(h.store.transition).not.toHaveBeenCalled();
  });
});
