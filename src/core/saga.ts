import type { ExecutionStore, WorkerLease } from "./execution-store.js";
import type { CapabilityConcurrencyStore, CapabilitySlotReservation } from "./capability-concurrency.js";
import { hashCapabilityPayload } from "./idempotency.js";
import { assertCapabilityInvocationAdmitted, type CapabilityAdmissionStore, type CapabilityAvailability } from "./capability-admission.js";
import { CapabilityExecutionError } from "./capability-errors.js";
import type { CapabilityRegistry, CapabilityRegistration } from "./capability-registry.js";
import { capabilityPolicyRequest } from "./policy.js";
import type { PolicyEngine } from "./policy.js";
import type {
  ApprovalGate, CapabilityResult, ExecutionContext, ExecutionEvent,
  PlannedStep, RunRecord,
} from "./types.js";

export type SagaCompensationStatus = "compensated" | "rejected" | "failed" | "interrupted";
export interface SagaCompensationResult {
  status: SagaCompensationStatus;
  /** True only when no compensation receipt/provider invocation was started. */
  admissionBlocked?: boolean;
  retryAfterMs?: number;
  compensatedStepIds: string[];
  skippedReadOnlyStepIds: string[];
  failedStepId?: string;
  reason?: string;
}

interface CompensationWork {
  original: RunRecord["steps"][number];
  capability: ReturnType<CapabilityRegistry["resolve"]>;
  input: Record<string, unknown>;
  step: PlannedStep;
  policyRequiresApproval: boolean;
  policyId: string;
}

/**
 * Compensate successful side-effecting steps in reverse dependency order.
 * Compensation is explicit, separately authorized, receipt-backed, and never recursive.
 * Re-invoking this function reuses completed compensation receipts and refuses uncertain attempts.
 */
export async function compensateRun(
  run: RunRecord,
  dependencies: {
    registry: CapabilityRegistry;
    policyEngine: PolicyEngine;
    approvalGate: ApprovalGate;
    store: ExecutionStore;
    now?: () => Date;
    createId?: () => string;
    signal?: AbortSignal;
    lease?: WorkerLease;
    capabilityAdmissionStore?: CapabilityAdmissionStore;
    capabilityConcurrencyStore?: CapabilityConcurrencyStore;
    capabilityAvailability?: (tenantId: string, capability: CapabilityRegistration) => Promise<CapabilityAvailability>;
  },
): Promise<SagaCompensationResult> {
  if (!run.id || !run.objective?.tenantId) throw new Error("A persisted tenant-scoped run is required for saga compensation.");
  if (!["failed", "interrupted"].includes(run.status)) throw new Error("Only failed or interrupted runs can enter compensation.");
  const now = dependencies.now ?? (() => new Date());
  const createId = dependencies.createId ?? (() => crypto.randomUUID());
  const appendEvent = (event: Omit<ExecutionEvent, "sequence">) => {
    run.updatedAt = new Date(Math.max(now().getTime(), Date.parse(run.updatedAt) + 1)).toISOString();
    return dependencies.store.appendRunEvent(run, { ...event, occurredAt: run.updatedAt,
      ...(dependencies.lease ? { actor: { type: "worker", id: dependencies.lease.workerId } } : {}) }, dependencies.lease);
  };
  const assertLease = async () => {
    if (dependencies.lease && !(await dependencies.store.isLeaseActive(dependencies.lease))) {
      throw new Error("Worker lease was lost; saga compensation is fenced off.");
    }
  };
  if (run.steps.some((item) => item.status === "running" || item.status === "interrupted")) {
    return {
      status: "interrupted", compensatedStepIds: [], skippedReadOnlyStepIds: [],
      reason: "An original step has an uncertain outcome; reconcile it before compensating earlier effects.",
    };
  }
  const completed = new Map(run.steps.filter((item) => item.status === "succeeded" && item.result)
    .map((item) => [item.step.id, item.result!]));
  const skippedReadOnlyStepIds: string[] = [];
  const alreadyCompensatedStepIds: string[] = [];
  const work: CompensationWork[] = [];

  // Derive reverse dependency order instead of trusting planner array order.
  const ordered: RunRecord["steps"] = [];
  const pending = [...run.steps];
  while (pending.length) {
    const ready = pending.filter((item) => item.step.dependsOn.every((id) => ordered.some((done) => done.step.id === id)));
    if (!ready.length) throw new Error("Cannot derive a valid compensation order from the persisted dependency graph.");
    ordered.push(...ready);
    for (const item of ready) pending.splice(pending.indexOf(item), 1);
  }

  // Preflight the entire saga before executing any reversal: never partially compensate
  // when a successful side effect has no declared inverse.
  for (const original of [...ordered].reverse()) {
    if (original.status !== "succeeded" || !original.result) continue;
    const forward = dependencies.registry.resolve(original.step.capability, original.step.capabilityVersion);
    if (forward.sideEffect === "read_only") {
      skippedReadOnlyStepIds.push(original.step.id);
      continue;
    }
    if (!forward.compensationCapability) {
      const reason = `Successful side-effecting step ${original.step.id} has no registered compensation capability.`;
      await appendEvent({
        id: createId(), runId: run.id, type: "saga.compensation.failed", occurredAt: now().toISOString(),
        stepId: original.step.id, payload: { reason, preflight: true },
      });
      return { status: "failed", compensatedStepIds: [], skippedReadOnlyStepIds, failedStepId: original.step.id, reason };
    }
    const compensation = dependencies.registry.resolve(forward.compensationCapability);
    const input = {
      originalStepId: original.step.id,
      originalInput: original.step.input,
      originalOutput: original.result.output,
      originalSummary: original.result.summary,
      originalIdempotencyKey: `${run.id}:${original.step.id}`,
    };
    dependencies.registry.validateInput(compensation, input);
    const key = `${run.id}:${original.step.id}:compensation`;
    const existingReceipt = await dependencies.store.getCapabilityReceipt(key);
    const payloadHash = hashCapabilityPayload(input);
    if (existingReceipt && existingReceipt.payloadHash !== payloadHash) {
      throw new Error(`Compensation receipt integrity mismatch for step ${original.step.id}.`);
    }
    if (existingReceipt?.status === "completed") {
      if (!existingReceipt.result) throw new Error(`Completed compensation receipt for step ${original.step.id} has no result.`);
      dependencies.registry.validateResult(compensation, existingReceipt.result);
      alreadyCompensatedStepIds.push(original.step.id);
      continue;
    }
    const policy = await dependencies.policyEngine.evaluate(capabilityPolicyRequest(run.objective.requestedBy, compensation));
    if (policy.effect === "deny") {
      const reason = `Compensation policy denied ${compensation.id}: ${policy.reason}`;
      await appendEvent({
        id: createId(), runId: run.id, type: "policy.denied", occurredAt: now().toISOString(),
        stepId: original.step.id, payload: { policyId: policy.policyId, compensationCapability: compensation.id, reason, saga: true },
      });
      await appendEvent({
        id: createId(), runId: run.id, type: "saga.compensation.failed", occurredAt: now().toISOString(),
        stepId: original.step.id, payload: { reason, preflight: true },
      });
      return { status: "rejected", compensatedStepIds: [], skippedReadOnlyStepIds, failedStepId: original.step.id, reason };
    }
    const step: PlannedStep = {
      id: `${original.step.id}::compensation`,
      description: `Compensate ${original.step.description}`,
      capability: compensation.id,
      ...(compensation.version ? { capabilityVersion: compensation.version } : {}),
      input, dependsOn: [], risk: compensation.risk ?? "high", requiresApproval: policy.requiresApproval,
    };
    work.push({ original, capability: compensation, input, step, policyRequiresApproval: policy.requiresApproval, policyId: policy.policyId });
  }

  for (const item of work) {
    await appendEvent({
      id: createId(), runId: run.id, type: "policy.allowed", occurredAt: now().toISOString(),
      stepId: item.original.step.id,
      payload: { policyId: item.policyId, compensationCapability: item.capability.id, requiresApproval: item.policyRequiresApproval, saga: true },
    });
  }
  if (work.some((item) => item.policyRequiresApproval)) {
    const approval = await dependencies.approvalGate.requestApproval(run, work.filter((item) => item.policyRequiresApproval).map((item) => item.step));
    const approved = typeof approval === "boolean" ? approval : approval.approved;
    const approverId = typeof approval === "boolean" ? "approval-gate" : approval.approverId.trim();
    if (!approved) {
      await appendEvent({
        id: createId(), runId: run.id, type: "saga.compensation.rejected", occurredAt: now().toISOString(),
        payload: { compensationStepIds: work.filter((item) => item.policyRequiresApproval).map((item) => item.step.id) },
      });
      return { status: "rejected", compensatedStepIds: [], skippedReadOnlyStepIds, reason: "Saga compensation approval was rejected." };
    }
    if (!approverId) throw new Error("An approving identity is required for saga compensation.");
    await appendEvent({
      id: createId(), runId: run.id, type: "saga.compensation.approved", occurredAt: now().toISOString(),
      payload: { approverId, compensationStepIds: work.filter((item) => item.policyRequiresApproval).map((item) => item.step.id) },
    });
  }

  const compensatedStepIds: string[] = [...alreadyCompensatedStepIds];
  for (const item of work) {
    if (dependencies.signal?.aborted) {
      return { status: "interrupted", compensatedStepIds, skippedReadOnlyStepIds,
        failedStepId: item.original.step.id, reason: String(dependencies.signal.reason ?? "Saga compensation cancelled.") };
    }
    const key = `${run.id}:${item.original.step.id}:compensation`;
    const previousReceipt = item.capability.concurrencyLimit && dependencies.capabilityConcurrencyStore
      ? await dependencies.capabilityConcurrencyStore.getReceipt({ tenantId: run.objective.tenantId, receiptKey: key })
      : await dependencies.store.getCapabilityReceipt(key);
    if (previousReceipt?.status === "completed" && previousReceipt.result) {
      dependencies.registry.validateResult(item.capability, previousReceipt.result);
      compensatedStepIds.push(item.original.step.id);
      continue;
    }
    const attempt = previousReceipt?.status === "reconciled" ? previousReceipt.attempt + 1 : previousReceipt?.attempt ?? 1;
    const payloadHash = hashCapabilityPayload(item.input);
    const receiptStepId = `${item.original.step.id}::compensation`;
    if (previousReceipt && previousReceipt.status !== "completed" && previousReceipt.status !== "reconciled") {
      return { status: "interrupted", compensatedStepIds, skippedReadOnlyStepIds,
        failedStepId: item.original.step.id,
        reason: `Compensation receipt is ${previousReceipt.status}; operator reconciliation is required.` };
    }
    await assertLease();
    const availability = await (dependencies.capabilityAvailability?.(run.objective.tenantId, item.capability) ?? Promise.resolve("enabled" as const));
    if (availability === "disabled" || availability === "unavailable" || !["enabled","degraded","disabled","unavailable"].includes(availability)) {
      const reason = `Compensation capability ${item.capability.id} is not available (${availability}).`;
      await appendEvent({
        id: createId(), runId: run.id, type: "saga.compensation.interrupted", occurredAt: now().toISOString(),
        stepId: item.original.step.id, payload: { compensationCapability: item.capability.id, error: reason, admissionBlocked: true, providerInvoked: false, automaticRetry: false },
      });
      return { status: "interrupted", compensatedStepIds, skippedReadOnlyStepIds, failedStepId: item.original.step.id, reason, admissionBlocked: true };
    }
    let reservedSlot: CapabilitySlotReservation | undefined;
    let activeSlot: CapabilitySlotReservation | undefined;
    if (item.capability.concurrencyLimit) {
      if (!dependencies.capabilityConcurrencyStore) throw new CapabilityExecutionError("A durable CapabilityConcurrencyStore is required for this compensation capability.", { category: "configuration" });
      const reservation = await dependencies.capabilityConcurrencyStore.reserve({
        tenantId: run.objective.tenantId, capabilityId: item.capability.id, capabilityVersion: item.capability.version,
        runId: run.id, stepId: receiptStepId, attempt, kind: "compensation", receiptKey: key, payloadHash,
      });
      if (reservation.status === "unconfigured") throw new CapabilityExecutionError(`Compensation capability ${item.capability.id}@${item.capability.version} has no matching durable concurrency policy.`, { category: "configuration" });
      if (reservation.status === "limited") {
        const reason = `Compensation capability ${item.capability.id}@${item.capability.version} concurrency capacity is exhausted.`;
        await appendEvent({
          id: createId(), runId: run.id, type: "saga.compensation.interrupted", occurredAt: now().toISOString(),
          stepId: item.original.step.id, payload: { compensationCapability: item.capability.id, error: reason, concurrencyBlocked: true, admissionBlocked: true, providerInvoked: false, automaticRetry: false },
        });
        return { status: "interrupted", compensatedStepIds, skippedReadOnlyStepIds, failedStepId: item.original.step.id, reason, admissionBlocked: true };
      }
      if (reservation.reservation.state !== "reserved") {
        return { status: "interrupted", compensatedStepIds, skippedReadOnlyStepIds, failedStepId: item.original.step.id,
          reason: `Compensation slot is ${reservation.reservation.state}; provider replay is forbidden.` };
      }
      reservedSlot = reservation.reservation;
    }
    try {
      await assertCapabilityInvocationAdmitted(run.objective.tenantId, item.capability, {
        ...(dependencies.capabilityAdmissionStore ? { store: dependencies.capabilityAdmissionStore } : {}),
        now,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const retryAfterMs = error instanceof CapabilityExecutionError ? error.retryAfterMs : undefined;
      await appendEvent({
        id: createId(), runId: run.id, type: "saga.compensation.interrupted", occurredAt: now().toISOString(),
        stepId: item.original.step.id,
        payload: {
          compensationCapability: item.capability.id,
          error: reason,
          admissionBlocked: true,
          providerInvoked: false,
          automaticRetry: false,
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        },
      });
      if (reservedSlot && dependencies.capabilityConcurrencyStore) {
        await dependencies.capabilityConcurrencyStore.releaseReservation(reservedSlot);
        reservedSlot = undefined;
      }
      return {
        status: "interrupted", compensatedStepIds, skippedReadOnlyStepIds,
        failedStepId: item.original.step.id, reason, admissionBlocked: true,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      };
    }
    const begun = reservedSlot
      ? undefined
      : await dependencies.store.beginCapability(key, run.id, receiptStepId, payloadHash, attempt);
    if (reservedSlot && dependencies.capabilityConcurrencyStore) {
      activeSlot = await dependencies.capabilityConcurrencyStore.activate(reservedSlot);
      reservedSlot = undefined;
    }
    if (begun && !begun.created) {
      if (begun.receipt.status === "completed" && begun.receipt.result) {
        compensatedStepIds.push(item.original.step.id);
        continue;
      }
      return { status: "interrupted", compensatedStepIds, skippedReadOnlyStepIds,
        failedStepId: item.original.step.id,
        reason: `Compensation receipt is ${begun.receipt.status}; operator reconciliation is required.` };
    }

    const emit = async (type: ExecutionEvent["type"], payload?: Record<string, unknown>) => {
      const occurredAt = now().toISOString();
      const event: Omit<ExecutionEvent, "sequence"> = {
        id: createId(), runId: run.id, type, occurredAt,
        stepId: item.original.step.id,
        ...(payload ? { payload } : {}),
      };
      await appendEvent(event);
    };
    await emit("saga.compensation.started", {
      compensationCapability: item.capability.id,
      compensationVersion: item.capability.version,
      attempt, originalAttempt: item.original.attempt ?? 1,
    });

    const context: ExecutionContext = {
      objective: run.objective, plan: run.plan, completedSteps: completed,
      idempotencyKey: key, ...(dependencies.signal ? { signal: dependencies.signal } : {}),
    };
    const controller = new AbortController();
    let rejectCancellation: (reason?: unknown) => void = () => undefined;
    const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject; });
    const abort = () => {
      const reason = dependencies.signal?.reason ?? new Error("Saga compensation cancelled.");
      controller.abort(reason);
      rejectCancellation(reason);
    };
    dependencies.signal?.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let renewalInFlight: Promise<void> | undefined;
    const heartbeat = activeSlot && item.capability.concurrencyLimit && dependencies.capabilityConcurrencyStore
      ? setInterval(() => {
          if (renewalInFlight || controller.signal.aborted || !activeSlot) return;
          renewalInFlight = (async () => {
            try {
              const renewed = await dependencies.capabilityConcurrencyStore!.renew(activeSlot!);
              if (!renewed) {
                const reason = new Error("Compensation concurrency lease was lost; provider result is no longer authoritative.");
                controller.abort(reason);
                rejectCancellation(reason);
              } else activeSlot = renewed;
            } catch (error) {
              const reason = error instanceof Error ? error : new Error(String(error));
              controller.abort(reason);
              rejectCancellation(reason);
            }
          })().finally(() => { renewalInFlight = undefined; });
        }, Math.max(1_000, Math.floor(item.capability.concurrencyLimit.leaseDurationMs / 3)))
      : undefined;
    const stopHeartbeat = async (): Promise<void> => {
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (renewalInFlight) await renewalInFlight;
    };
    try {
      if (dependencies.signal?.aborted) abort();
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error("Saga compensation cancelled.");
      await assertLease();
      if (activeSlot && dependencies.capabilityConcurrencyStore) {
        const renewed = await dependencies.capabilityConcurrencyStore.renew(activeSlot);
        if (!renewed) throw new Error("Compensation concurrency lease expired before provider invocation.");
        activeSlot = renewed;
      }
      const execution = item.capability.execute(item.input, { ...context, signal: controller.signal });
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Compensation ${item.capability.id}@${item.capability.version} exceeded its ${item.capability.timeoutMs}ms execution budget.`);
          controller.abort(error);
          reject(error);
        }, item.capability.timeoutMs);
      });
      const result: CapabilityResult = await Promise.race([execution, timeout, cancellation]);
      await stopHeartbeat();
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error("Compensation concurrency lease was lost.");
      dependencies.registry.validateResult(item.capability, result);
      if (activeSlot && dependencies.capabilityConcurrencyStore) {
        await dependencies.capabilityConcurrencyStore.complete(activeSlot, result);
        activeSlot = undefined;
      } else await dependencies.store.completeCapability(key, attempt, result, dependencies.lease);
      await emit("saga.compensation.succeeded", {
        compensationCapability: item.capability.id, summary: result.summary, attempt,
      });
      compensatedStepIds.push(item.original.step.id);
    } catch (error) {
      await stopHeartbeat();
      const reason = error instanceof Error ? error.message : String(error);
      if (activeSlot && dependencies.capabilityConcurrencyStore) {
        await dependencies.capabilityConcurrencyStore.quarantine(activeSlot, reason);
        activeSlot = undefined;
      } else {
        const receipt = await dependencies.store.getCapabilityReceipt(key, attempt);
        if (receipt?.status === "started") await dependencies.store.markCapabilityUncertain(key, attempt, reason);
      }
      if (reservedSlot && dependencies.capabilityConcurrencyStore) {
        await dependencies.capabilityConcurrencyStore.releaseReservation(reservedSlot);
        reservedSlot = undefined;
      }
      await emit("saga.compensation.interrupted", {
        compensationCapability: item.capability.id, error: reason, automaticRetry: false,
      });
      return { status: "interrupted", compensatedStepIds, skippedReadOnlyStepIds,
        failedStepId: item.original.step.id, reason };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      await stopHeartbeat();
      dependencies.signal?.removeEventListener("abort", abort);
    }
  }

  return { status: "compensated", compensatedStepIds, skippedReadOnlyStepIds };
}
