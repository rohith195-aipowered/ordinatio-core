import type { ExecutionStore, WorkerLease } from "./execution-store.js";
import { hashCapabilityPayload } from "./idempotency.js";
import { CapabilityRegistry, type CapabilityRegistration } from "./capability-registry.js";
import type { CapabilityAdmissionStore, CapabilityAvailability } from "./capability-admission.js";
import type { CapabilityConcurrencyStore } from "./capability-concurrency.js";
import { compensateRun, type SagaCompensationResult } from "./saga.js";
import type { PolicyEngine } from "./policy.js";
import type { ApprovalGate, ExecutionEvent, ExecutionEventType, RunRecord } from "./types.js";

export interface SagaRecoveryDependencies {
  registry: CapabilityRegistry;
  policyEngine: PolicyEngine;
  approvalGate: ApprovalGate;
  workerId: string;
  leaseMs?: number;
  now?: () => Date;
  createId?: () => string;
  capabilityAdmissionStore?: CapabilityAdmissionStore;
  capabilityConcurrencyStore?: CapabilityConcurrencyStore;
  capabilityAvailability?: (tenantId: string, capability: CapabilityRegistration) => Promise<CapabilityAvailability>;
}

export interface SagaRecoveryOutcome {
  runId: string;
  status: "compensated" | "failed" | "interrupted" | "rejected" | "busy";
  result?: SagaCompensationResult;
  reason?: string;
}

function isSagaLifecycle(type: ExecutionEvent["type"]): boolean {
  return ["saga.started", "saga.completed", "saga.failed", "saga.interrupted", "saga.rejected"].includes(type);
}

/**
 * Recover saga attempts whose process died before writing a terminal lifecycle event.
 *
 * Completed receipts are authoritative and are reused. Missing receipts are safe to
 * begin because no attempt was durably started. A started/uncertain/failed receipt is
 * an ambiguity boundary: recovery journals saga.interrupted and waits for an operator
 * instead of risking a duplicate external reversal.
 */
export async function recoverInterruptedSagas(
  store: ExecutionStore,
  dependencies: SagaRecoveryDependencies,
): Promise<SagaRecoveryOutcome[]> {
  if (!dependencies.workerId.trim()) throw new Error("A worker identity is required for saga recovery.");
  const now = dependencies.now ?? (() => new Date());
  const createId = dependencies.createId ?? (() => crypto.randomUUID());
  const outcomes: SagaRecoveryOutcome[] = [];

  for (const candidate of await store.listRecoverableRuns()) {
    if (candidate.status !== "failed" && candidate.status !== "interrupted") continue;
    const candidateEvents = await store.listEvents(candidate.id);
    const candidateLifecycle = candidateEvents.filter((event) => isSagaLifecycle(event.type));
    const candidateLatest = candidateLifecycle.at(-1);
    if (candidateLatest?.type !== "saga.started" ||
        (candidateLatest.payload?.trigger !== "forward_failure" && candidateLatest.payload?.trigger !== "recovery")) continue;

    const lease = await store.acquireLease(candidate.id, dependencies.workerId, dependencies.leaseMs ?? 60_000);
    if (!lease) {
      outcomes.push({ runId: candidate.id, status: "busy", reason: "Another worker currently owns this run." });
      continue;
    }

    const appendLifecycle = async (
      current: RunRecord,
      workerLease: WorkerLease,
      type: ExecutionEventType,
      payload: Record<string, unknown>,
    ): Promise<void> => {
      if (!(await store.isLeaseActive(workerLease))) throw new Error("Worker lease lost; saga recovery is fenced off.");
      current.updatedAt = new Date(Math.max(now().getTime(), Date.parse(current.updatedAt) + 1)).toISOString();
      await store.appendRunEvent(current, {
        id: createId(), runId: current.id, type, occurredAt: current.updatedAt, payload,
        actor: { type: "worker", id: workerLease.workerId }, subject: { type: "run", id: current.id },
      }, workerLease);
    };

    // Recovery can invoke provider operations that outlive the initial lease window.
    // Renew the same fencing token while compensation is active; if renewal fails,
    // abort execution so no further provider calls or journal writes are authorized.
    const controller = new AbortController();
    let heartbeatInFlight: Promise<void> | undefined;
    const leaseMs = dependencies.leaseMs ?? 60_000;
    const heartbeat = setInterval(() => {
      if (heartbeatInFlight || controller.signal.aborted) return;
      heartbeatInFlight = (async () => {
        try {
          const renewed = await store.renewLease(lease, leaseMs);
          if (!renewed) controller.abort(new Error("Saga recovery lease was lost."));
        } catch (error) {
          controller.abort(error instanceof Error ? error : new Error(String(error)));
        }
      })().finally(() => { heartbeatInFlight = undefined; });
    }, Math.max(50, Math.floor(leaseMs / 3)));

    try {
      // Re-read the run, lifecycle, and receipts after taking the lease. This closes
      // the race where another worker completes a reversal between discovery and claim.
      const run = await store.getRun(candidate.id);
      if (!run || (run.status !== "failed" && run.status !== "interrupted")) continue;
      const events = await store.listEvents(run.id);
      const lifecycle = events.filter((event) => isSagaLifecycle(event.type));
      const latest = lifecycle.at(-1);
      if (latest?.type !== "saga.started" ||
          (latest.payload?.trigger !== "forward_failure" && latest.payload?.trigger !== "recovery")) continue;
      await appendLifecycle(run, lease, "recovery.started", { recoveryKind: "saga", workerId: dependencies.workerId });
      if (run.steps.some((step) => step.status === "running" || step.status === "interrupted")) {
        const reason = "Forward steps still have uncertain outcomes; reconcile them before saga compensation.";
        await appendLifecycle(run, lease, "recovery.blocked", { recoveryKind: "saga", reason, automaticRetry: false });
        outcomes.push({ runId: run.id, status: "interrupted", reason });
        continue;
      }

      const ambiguous: string[] = [];
      for (const step of run.steps) {
        if (step.status !== "succeeded" || !step.result) continue;
        const forward = dependencies.registry.resolve(step.step.capability, step.step.capabilityVersion);
        if (forward.sideEffect === "read_only" || !forward.compensationCapability) continue;
        const receipt = await store.getCapabilityReceipt(`${run.id}:${step.step.id}:compensation`);
        if (receipt && receipt.status !== "completed") ambiguous.push(step.step.id);
      }

      if (ambiguous.length > 0) {
        const reason = `Compensation receipts require operator reconciliation: ${ambiguous.join(", ")}.`;
        await appendLifecycle(run, lease, "saga.interrupted", {
          trigger: "recovery",
          ambiguousStepIds: ambiguous,
          automaticRetry: false,
          reason,
        });
        await appendLifecycle(run, lease, "recovery.blocked", { recoveryKind: "saga", reason, automaticRetry: false });
        outcomes.push({ runId: run.id, status: "interrupted", reason });
        continue;
      }

      const attempt = lifecycle.filter((event) => event.type === "saga.started").length + 1;
      await appendLifecycle(run, lease, "saga.started", {
        sagaAttempt: attempt,
        trigger: "recovery",
        recoveredFromSequence: latest.sequence,
      });
      const result = await compensateRun(run, {
        registry: dependencies.registry,
        policyEngine: dependencies.policyEngine,
        approvalGate: dependencies.approvalGate,
        store,
        now,
        createId,
        lease,
        signal: controller.signal,
        ...(dependencies.capabilityAdmissionStore ? { capabilityAdmissionStore: dependencies.capabilityAdmissionStore } : {}),
        ...(dependencies.capabilityConcurrencyStore ? { capabilityConcurrencyStore: dependencies.capabilityConcurrencyStore } : {}),
        ...(dependencies.capabilityAvailability ? { capabilityAvailability: dependencies.capabilityAvailability } : {}),
      });
      const terminalType: ExecutionEventType = result.status === "compensated"
        ? "saga.completed" : `saga.${result.status}`;
      await appendLifecycle(run, lease, terminalType, {
        sagaAttempt: attempt,
        status: result.status,
        compensatedStepIds: result.compensatedStepIds,
        skippedReadOnlyStepIds: result.skippedReadOnlyStepIds,
        ...(result.failedStepId ? { failedStepId: result.failedStepId } : {}),
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.admissionBlocked ? { admissionBlocked: true, providerInvoked: false } : {}),
        ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
      });
      if (result.status === "compensated") {
        await appendLifecycle(run, lease, "recovery.completed", { recoveryKind: "saga", sagaAttempt: attempt, status: result.status });
      } else {
        await appendLifecycle(run, lease, "recovery.blocked", {
          recoveryKind: "saga", sagaAttempt: attempt, status: result.status,
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.admissionBlocked ? { admissionBlocked: true, providerInvoked: false } : {}),
          automaticRetry: false,
        });
      }
      outcomes.push({
        runId: run.id,
        status: result.status === "compensated" ? "compensated" : result.status,
        result,
        ...(result.reason ? { reason: result.reason } : {}),
      });
    } finally {
      clearInterval(heartbeat);
      await heartbeatInFlight;
      await store.releaseLease(lease);
    }
  }
  return outcomes;
}

/**
 * Recover forward steps after process restart using durable capability receipts.
 *
 * A matching completed receipt is authoritative evidence that the capability returned
 * successfully. Started, uncertain, missing, or mismatched receipts remain interrupted
 * and require operator reconciliation; recovery never retries an external effect.
 */
export async function recoverInterruptedRuns(
  store: ExecutionStore,
  options: { workerId: string; leaseMs?: number; now?: () => Date; createId?: () => string },
): Promise<RunRecord[]> {
  if (!options.workerId.trim()) throw new Error("A worker identity is required for forward-run recovery.");
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? (() => crypto.randomUUID());
  const leaseMs = options.leaseMs ?? 30_000;
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new Error("leaseMs must be a positive integer.");
  const candidates = await store.listRecoverableRuns();
  const recovered: RunRecord[] = [];

  for (const candidate of candidates) {
    if (candidate.status !== "running" && !candidate.steps.some((step) => step.status === "running")) continue;
    const lease = await store.acquireLease(candidate.id, options.workerId, leaseMs);
    if (!lease) continue;
    try {
      // Re-read after acquiring the per-run lease. A competing worker may have
      // recovered or completed this run after the initial scan.
      const run = await store.getRun(candidate.id);
      if (!run || (run.status !== "running" && !run.steps.some((step) => step.status === "running"))) continue;

      run.updatedAt = new Date(Math.max(now().getTime(), Date.parse(run.updatedAt) + 1)).toISOString();
      await store.appendRunEvent(run, {
        id: createId(), runId: run.id, type: "recovery.started", occurredAt: run.updatedAt,
        payload: { recoveryKind: "forward", workerId: options.workerId },
      }, lease);
      const runningSteps = run.steps.filter((step) => step.status === "running");
      const recoveredCompletedStepIds: string[] = [];
      const interruptedStepIds: string[] = [];

      for (const record of runningSteps) {
        const attempt = record.attempt ?? 1;
        const key = `${run.id}:${record.step.id}`;
        const receipt = await store.getCapabilityReceipt(key, attempt);
        const expectedPayloadHash = hashCapabilityPayload(record.step.input);
        const receiptMatches = receipt !== null &&
          receipt.key === key &&
          receipt.runId === run.id &&
          receipt.stepId === record.step.id &&
          receipt.attempt === attempt &&
          receipt.payloadHash === expectedPayloadHash;

        if (receiptMatches && receipt.status === "completed" && receipt.result) {
          record.status = "succeeded";
          record.attempt = attempt;
          record.result = structuredClone(receipt.result);
          delete record.error;
          recoveredCompletedStepIds.push(record.step.id);
          continue;
        }

        record.status = "interrupted";
        record.attempt = attempt;
        record.error = receipt?.status === "completed"
          ? "A completed capability receipt failed identity, payload, or result integrity checks. Operator reconciliation is required."
          : "Process stopped while this capability was running. Reconcile external effects before retrying.";
        interruptedStepIds.push(record.step.id);
      }

      const timestampNow = now().getTime();
      const previousTimestamp = Date.parse(run.updatedAt);
      const timestamp = new Date(Math.max(
        timestampNow,
        Number.isFinite(previousTimestamp) ? previousTimestamp + 1 : timestampNow,
      )).toISOString();
      run.status = "interrupted";
      run.updatedAt = timestamp;
      const event: Omit<ExecutionEvent, "sequence"> = {
        id: createId(),
        runId: run.id,
        type: "run.recovered",
        occurredAt: timestamp,
        actor: { type: "worker", id: lease.workerId },
        subject: { type: "run", id: run.id },
        payload: { recoveredCompletedStepIds, interruptedStepIds, automaticRetry: false },
      };
      // Lease-fenced append persists the recovered snapshot and event atomically.
      await store.appendRunEvent(run, event, lease);
      run.updatedAt = new Date(Math.max(now().getTime(), Date.parse(run.updatedAt) + 1)).toISOString();
      await store.appendRunEvent(run, {
        id: createId(), runId: run.id,
        type: interruptedStepIds.length > 0 ? "recovery.blocked" : "recovery.completed",
        occurredAt: run.updatedAt,
        actor: { type: "worker", id: lease.workerId },
        subject: { type: "run", id: run.id },
        payload: { recoveryKind: "forward", recoveredCompletedStepIds, interruptedStepIds, automaticRetry: false },
      }, lease);
      recovered.push(run);
    } finally {
      await store.releaseLease(lease);
    }
  }
  return recovered;
}
