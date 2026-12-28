import type { ObjectiveSubmissionLookup } from "../core/objective-submission-identity.js";
import type {
  CoreObjectiveLookupResult,
  CoreObjectiveSubmissionLookup,
  IntakeSubmissionReconciliationIdentity,
  IntakeSubmissionReconciliationLease,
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

function lookupFailureCode(error: unknown): string {
  return error instanceof Error ? `lookup_error:${error.name}`.slice(0,160) : "lookup_error:unknown";
}
function verifyRun(identity: IntakeSubmissionReconciliationIdentity, run: {runId:string;tenantId:string;principalId:string;objectiveId:string}): void {
  assertCoreLookupMatchesIdentity(identity,{status:"found",...run});
}

/** One-shot worker: every pass is lease-fenced and safe to restart after process loss. */
export class IntakeSubmissionReconciliationWorker {
  constructor(private readonly options: ReconciliationWorkerOptions) {
    if (!options.workerId.trim() || options.workerId.length>200) throw new Error("A valid reconciliation workerId is required.");
    if (!options.resubmitAfterAuthoritativeAbsence || !options.linkSubmittedRun) throw new Error("Governed resubmission and atomic intake-link callbacks are required.");
  }
  async reconcile(identity: IntakeSubmissionReconciliationIdentity): Promise<ReconciliationWorkerResult> {
    const now=this.options.now?.()??new Date();
    const claim=await this.options.store.claim({identity,workerId:this.options.workerId,now:now.toISOString(),leaseMs:this.options.leaseMs??30_000});
    if(!claim) return {outcome:"idle"};
    const {record,lease}=claim;
    if(record.status==="confirmed_submitted" && record.coreRunId) {
      await this.options.linkSubmittedRun(identity,record.coreRunId);
      return {outcome:"submitted",runId:record.coreRunId};
    }
    const inLookup=await this.options.store.transition({identity,expectedStatus:"claimed",nextStatus:"lookup_in_progress",lease,now:now.toISOString()});
    let result: CoreObjectiveLookupResult;
    try {
      result=await this.options.lookup.findByObjectiveIdentity({
        tenantId:identity.principal.tenantId,principalId:identity.principal.principalId,objectiveId:identity.objectiveId,
      });
    } catch(error) {
      const reasonCode=lookupFailureCode(error);
      await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"outcome_unknown",lease,now:(this.options.now?.()??new Date()).toISOString(),reasonCode});
      return {outcome:"unknown",reasonCode};
    }
    if(result.status==="unknown") {
      await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"outcome_unknown",lease,now:(this.options.now?.()??new Date()).toISOString(),reasonCode:result.reasonCode});
      return {outcome:"unknown",reasonCode:result.reasonCode};
    }
    if(result.status==="conflict") {
      await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"integrity_conflict",lease,now:(this.options.now?.()??new Date()).toISOString(),reasonCode:result.reasonCode});
      return {outcome:"conflict",reasonCode:result.reasonCode};
    }
    let run: {runId:string;tenantId:string;principalId:string;objectiveId:string};
    if(result.status==="found") {
      try { verifyRun(identity,result); }
      catch {
        await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"integrity_conflict",lease,now:(this.options.now?.()??new Date()).toISOString(),reasonCode:"core_identity_mismatch"});
        return {outcome:"conflict",reasonCode:"core_identity_mismatch"};
      }
      run=result;
    } else {
      // The type only admits authoritative absence; non-authoritative absence is unrepresentable.
      const absent=result as Extract<CoreObjectiveLookupResult,{status:"absent"}>;
      if(absent.authoritative!==true) {
        await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"outcome_unknown",lease,now:(this.options.now?.()??new Date()).toISOString(),reasonCode:"non_authoritative_absence"});
        return {outcome:"unknown",reasonCode:"non_authoritative_absence"};
      }
      await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"confirmed_absent",lease,now:(this.options.now?.()??new Date()).toISOString(),reasonCode:"authoritative_absence"});
      // Reclaim on a later pass through retry_scheduled; never resubmit in the same lease as lookup.
      const nextAttemptAt=new Date((this.options.now?.()??new Date()).getTime()+(this.options.retryDelayMs??5_000)).toISOString();
      await this.options.store.transition({identity,expectedStatus:"confirmed_absent",nextStatus:"retry_scheduled",now:(this.options.now?.()??new Date()).toISOString(),nextAttemptAt,reasonCode:"authoritative_absence");
      return {outcome:"retry_scheduled",nextAttemptAt};
    }
    const confirmed=await this.options.store.transition({identity,expectedStatus:"lookup_in_progress",nextStatus:"confirmed_submitted",lease,now:(this.options.now?.()??new Date()).toISOString(),coreRunId:run.runId});
    // The durable confirmed state survives a crash; the next worker pass retries this idempotent link.
    await this.options.linkSubmittedRun(identity,confirmed.coreRunId!);
    return {outcome:"submitted",runId:confirmed.coreRunId!};
  }
}
