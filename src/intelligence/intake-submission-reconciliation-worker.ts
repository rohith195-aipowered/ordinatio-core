import type {
  CoreObjectiveLookupResult,
  CoreObjectiveSubmissionLookup,
  IntakeSubmissionReconciliationIdentity,
  IntakeSubmissionReconciliationStore,
} from "./intake-submission-reconciliation-contracts.js";
import { assertCoreLookupMatchesIdentity } from "./intake-submission-reconciliation-contracts.js";

export interface ReconciliationWorkerOptions {
  store: IntakeSubmissionReconciliationStore;
  lookup: CoreObjectiveSubmissionLookup;
  workerId: string;
  leaseMs?: number;
  retryDelayMs?: number;
  now?: () => Date;
  /** Must use the same objective identity/idempotency key and governed Core path. */
  resubmitAfterAuthoritativeAbsence: (identity: IntakeSubmissionReconciliationIdentity) => Promise<{
    runId: string; tenantId: string; principalId: string; objectiveId: string;
  }>;
  /** Must atomically/idempotently link the verified run and mark intake submitted. */
  linkSubmittedRun: (identity: IntakeSubmissionReconciliationIdentity, runId: string) => Promise<void>;
}
export type ReconciliationWorkerResult =
  | { outcome: "idle" }
  | { outcome: "submitted"; runId: string }
  | { outcome: "unknown"; reasonCode: string }
  | { outcome: "conflict"; reasonCode: string }
  | { outcome: "retry_scheduled"; nextAttemptAt: string };

function errorCode(prefix: string, error: unknown): string {
  return (error instanceof Error ? `${prefix}:${error.name}` : `${prefix}:unknown`).slice(0,160);
}
function verifyRun(identity: IntakeSubmissionReconciliationIdentity, run: {runId:string;tenantId:string;principalId:string;objectiveId:string}): void {
  assertCoreLookupMatchesIdentity(identity,{status:"found",...run});
}

/** One-shot worker. A scheduler may invoke reconcile repeatedly; leases fence concurrent workers. */
export class IntakeSubmissionReconciliationWorker {
  constructor(private readonly options: ReconciliationWorkerOptions) {
    if (!options.workerId.trim() || options.workerId.length>200) throw new Error("A valid reconciliation workerId is required.");
    if (!options.resubmitAfterAuthoritativeAbsence || !options.linkSubmittedRun) throw new Error("Governed resubmission and atomic intake-link callbacks are required.");
  }
  private now(): Date { return this.options.now?.() ?? new Date(); }
  private async confirmAndLink(identity: IntakeSubmissionReconciliationIdentity, lease: import("./intake-submission-reconciliation-contracts.js").IntakeSubmissionReconciliationLease, expectedStatus: "claimed"|"lookup_in_progress", run: {runId:string;tenantId:string;principalId:string;objectiveId:string}): Promise<ReconciliationWorkerResult> {
    try { verifyRun(identity,run); }
    catch {
      await this.options.store.transition({identity,expectedStatus,nextStatus:"integrity_conflict",lease,now:this.now().toISOString(),reasonCode:"core_identity_mismatch"});
      return {outcome:"conflict",reasonCode:"core_identity_mismatch"};
    }
    const confirmed=await this.options.store.transition({identity,expectedStatus,nextStatus:"confirmed_submitted",lease,now:this.now().toISOString(),coreRunId:run.runId});
    // If this callback fails, confirmed_submitted remains durable and a later lease retries it.
    await this.options.linkSubmittedRun(identity,confirmed.coreRunId!);
    return {outcome:"submitted",runId:confirmed.coreRunId!};
  }
  async reconcile(identity: IntakeSubmissionReconciliationIdentity): Promise<ReconciliationWorkerResult> {
    const claim=await this.options.store.claim({identity,workerId:this.options.workerId,now:this.now().toISOString(),leaseMs:this.options.leaseMs??30_000});
    if(!claim) return {outcome:"idle"};
    const {record,lease}=claim;
    if(record.status==="confirmed_submitted" && record.coreRunId) {
      await this.options.linkSubmittedRun(identity,record.coreRunId);
      return {outcome:"submitted",runId:record.coreRunId};
    }
    // A previous authoritative absence is durable evidence permitting the governed,
    // idempotent retry. Do not perform another blind submission after an unknown result.
    if(record.reasonCode==="authoritative_absence" && record.status==="claimed") {
      try {
        const run=await this.options.resubmitAfterAuthoritativeAbsence(identity);
        return await this.confirmAndLink(identity,lease,"claimed",run);
      } catch(error) {
        const reasonCode=errorCode("resubmit_unknown",error);
        await this.options.store.transition({identity,expectedStatus:"claimed",nextStatus:"outcome_unknown",lease,now:this.now().toISOString(),reasonCode});
        return {outcome:"unknown",reasonCode};
      }
    }
    await this.options.store.transition({identity,expectedStatus:"claimed",nextStatus:"lookup_in_progress",lease,now:this.now().toISOString()});
    let result: CoreObjectiveLookupResult;
    try {
      result=await this.options.lookup.findByObjectiveIdentity({
        tenantId:identity.principal.tenantId,principalId:identity.principal.principalId,objectiveId:identity.objectiveId,
      });
    } catch(error) {
      const reasonCode=errorCode("lookup_unknown",error);
      await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"outcome_unknown",lease,now:this.now().toISOString(),reasonCode});
      return {outcome:"unknown",reasonCode};
    }
    if(result.status==="unknown") {
      await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"outcome_unknown",lease,now:this.now().toISOString(),reasonCode:result.reasonCode});
      return {outcome:"unknown",reasonCode:result.reasonCode};
    }
    if(result.status==="conflict") {
      await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"integrity_conflict",lease,now:this.now().toISOString(),reasonCode:result.reasonCode});
      return {outcome:"conflict",reasonCode:result.reasonCode};
    }
    if(result.status==="found") return this.confirmAndLink(identity,lease,"lookup_in_progress",result);
    if(result.authoritative!==true) {
      await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"outcome_unknown",lease,now:this.now().toISOString(),reasonCode:"non_authoritative_absence"});
      return {outcome:"unknown",reasonCode:"non_authoritative_absence"};
    }
    await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"confirmed_absent",lease,now:this.now().toISOString(),reasonCode:"authoritative_absence"});
    const nextAttemptAt=new Date(this.now().getTime()+(this.options.retryDelayMs??5_000)).toISOString();
    await this.options.store.transition({identity,expectedStatus:"confirmed_absent",nextStatus:"retry_scheduled",now:this.now().toISOString(),nextAttemptAt,reasonCode:"authoritative_absence"});
    return {outcome:"retry_scheduled",nextAttemptAt};
  }
}
