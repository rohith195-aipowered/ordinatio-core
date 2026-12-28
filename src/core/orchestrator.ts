import { MissingCapabilityError } from "./errors.js";
import type { CapabilityAdmissionStore, CapabilityAvailability } from "./capability-admission.js";
import type { CapabilityConcurrencyStore, CapabilitySlotReservation } from "./capability-concurrency.js";
import { CapabilityExecutionError } from "./capability-errors.js";
import { classifyCapabilityError } from "./capability-errors.js";
import type { ExecutionStore, WorkerLease } from "./execution-store.js";
import { matchObjectiveSubmissionIdentity } from "./objective-submission-identity.js";
import { cloneAndFreezeJson, validateObjective, validatePlan } from "./plan-validator.js";
import { hashCapabilityPayload } from "./idempotency.js";
import { capabilityPolicyRequest, DenyByDefaultPolicyEngine } from "./policy.js";
import type { PolicyEngine, PolicyRequest } from "./policy.js";
import { CapabilityRegistry } from "./capability-registry.js";
import { compensateRun } from "./saga.js";
import { BusinessContextResolver, validateBusinessContextSelection, validateContextSnapshot } from "./business-context.js";
import type { BusinessContextSelection } from "./business-context.js";
import type { ResourceBudgetBinding, ResourceBudgetStore } from "./resource-budget.js";
import { validateEvidenceVerificationPolicy } from "./evidence.js";
import type { EvidenceArtifact, EvidenceStore, EvidenceVerificationCoordinator, EvidenceVerificationPolicy } from "./evidence.js";
import { validateResourceBudgetPolicy } from "./resource-budget.js";
import type {
  ApprovalGate, Capability, CapabilityResult, Evaluation, Evaluator, ExecutionContext,
  ExecutionEvent, ExecutionEventType, ExecutionPlan, Objective, Planner, RunRecord, StepRecord,
} from "./types.js";


function approvalBinding(
  run: RunRecord,
  decisions: Map<string, { policyId: string; capability: string; risk: string; requiredPermissions: string[]; requiresApproval: boolean; policyContext: PolicyRequest }>,
): { planHash: string; stepIds: string[]; bindingHash: string } {
  const approvedSteps = run.plan.steps
    .filter((step) => decisions.get(step.id)?.requiresApproval)
    .map((step) => {
      const decision = decisions.get(step.id)!;
      return { stepId: step.id, capability: decision.capability, effectiveRisk: decision.risk,
        requiredPermissions: [...decision.requiredPermissions].sort(), policyId: decision.policyId, policyContext: decision.policyContext };
    }).sort((a, b) => a.stepId.localeCompare(b.stepId));
  const planHash = hashCapabilityPayload(run.plan as unknown as Record<string, unknown>);
  const bindingHash = hashCapabilityPayload({
    tenantId: run.objective.tenantId,
    principal: run.objective.requestedBy,
    planHash,
    approvedSteps,
    ...(run.resourceBudget ? { resourceBudget: run.resourceBudget } : {}),
  } as unknown as Record<string, unknown>);
  return { planHash, stepIds: approvedSteps.map((step) => step.stepId), bindingHash };
}

export interface OrchestratorDependencies {
  planner: Planner;
  evaluator: Evaluator;
  capabilities?: Capability[];
  capabilityRegistry?: CapabilityRegistry;
  approvalGate: ApprovalGate;
  policyEngine?: PolicyEngine;
  store?: ExecutionStore;
  /** Resolves and persists one immutable business-context snapshot before planning. */
  businessContextResolver?: BusinessContextResolver;
  /** Permissions are supplied by trusted host authorization, never objective input. */
  businessContextPermissions?: (objective: Objective) => Promise<string[]>;
  /** Trusted application selector; its output cannot supply permissions or identity. */
  businessContextSelection?: (objective: Objective) => Promise<BusinessContextSelection>;
  /** Durable budget ledger; required whenever a budget policy is configured. */
  resourceBudgetStore?: ResourceBudgetStore;
  /** Trusted tenant policy snapshot, including a stable billing-window identifier. */
  resourceBudgetPolicy?: (objective: Objective) => Promise<ResourceBudgetBinding>;
  /** Durable tenant-scoped evidence ledger; capability outputs are captured when configured. */
  evidenceStore?: EvidenceStore;
  /** Trusted verifier adapters; invoked before outcome evaluation. */
  evidenceVerificationCoordinator?: EvidenceVerificationCoordinator;
  /** Optional trusted policy requiring verified evidence for satisfied criteria. */
  evidenceVerificationPolicy?: (objective: Objective) => Promise<EvidenceVerificationPolicy>;
  /** Durable tenant-scoped admission ledger for registered capability rate limits. */
  capabilityAdmissionStore?: CapabilityAdmissionStore;
  /** Durable tenant-scoped slot and receipt lifecycle for concurrency-limited capabilities. */
  capabilityConcurrencyStore?: CapabilityConcurrencyStore;
  /** Trusted operational availability; never sourced from planner or objective input. */
  capabilityAvailability?: (tenantId: string, capability: Capability) => Promise<CapabilityAvailability>;
  now?: () => Date;
  createId?: () => string;
  /** Independent unique IDs for journal events; separate from deterministic run-ID factories. */
  createEventId?: () => string;
}

/** Objective -> plan -> approval -> capabilities -> evaluation, with optional durable journaling. */
export class Orchestrator {
  private readonly capabilities: Map<string, Capability>;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly createEventId: () => string;

  constructor(private readonly dependencies: OrchestratorDependencies) {
    this.capabilities = new Map((dependencies.capabilities ?? []).map((capability) => [capability.id, capability]));
    if (!dependencies.capabilityRegistry && this.capabilities.size === 0) {
      throw new Error("At least one capability or a capability registry must be configured.");
    }
    this.now = dependencies.now ?? (() => new Date());
    this.createId = dependencies.createId ?? (() => crypto.randomUUID());
    this.createEventId = dependencies.createEventId ?? (() => crypto.randomUUID());
  }

  private resolveCapability(id: string, version?: string): Capability {
    if (this.dependencies.capabilityRegistry) return this.dependencies.capabilityRegistry.resolve(id, version);
    if (version) throw new Error(`Capability version ${version} requires a capability registry.`);
    const capability = this.capabilities.get(id);
    if (!capability) throw new MissingCapabilityError(id);
    return capability;
  }

  private validateCapabilityInput(capability: Capability, input: Record<string, unknown>, version?: string): void {
    if (this.dependencies.capabilityRegistry) {
      const registered = this.dependencies.capabilityRegistry.resolve(capability.id, version);
      this.dependencies.capabilityRegistry.validateInput(registered, input);
    }
  }

  private validateCapabilityResult(capability: Capability, result: CapabilityResult, version?: string): void {
    if (this.dependencies.capabilityRegistry) {
      const registered = this.dependencies.capabilityRegistry.resolve(capability.id, version);
      this.dependencies.capabilityRegistry.validateResult(registered, result);
      if ((result.usage?.units?.length ?? 0) > 0 && (registered.maxUsageUnits?.length ?? 0) === 0) {
        throw new Error(`Capability ${capability.id} reported provider usage units without trusted maxUsageUnits metadata; refusing unmetered success.`);
      }
    }
  }

  /**
   * Capture a deterministic artifact ID for each logical step attempt. The store's
   * idempotent append lets recovery finish this write if a worker crashed after the
   * capability receipt completed but before the evidence/event write finished.
   */
  private async captureCapabilityEvidence(
    run: RunRecord,
    step: StepRecord,
    capability: Capability,
    result: CapabilityResult,
    lease?: WorkerLease,
  ): Promise<EvidenceArtifact | undefined> {
    const store = this.dependencies.evidenceStore;
    if (!store) return undefined;
    const attempt = step.attempt ?? 1;
    const evidence = await store.appendArtifact({
      id: `${step.step.id}::attempt-${attempt}::capability-output`,
      tenantId: run.objective.tenantId,
      runId: run.id,
      stepId: step.step.id,
      attempt,
      source: {
        type: "capability_output",
        identity: capability.id,
        ...(step.step.capabilityVersion ? { version: step.step.capabilityVersion } : {}),
        reference: `${run.id}:${step.step.id}:${attempt}`,
      },
      claim: `Capability ${capability.id} returned an output for step ${step.step.id}.`,
      mediaType: "application/json",
      payload: { output: result.output, summary: result.summary, ...(result.usage ? { usage: result.usage } : {}) },
      observedAt: this.now().toISOString(),
    });
    await this.record(run, "evidence.recorded", {
      evidenceId: evidence.id, contentHash: evidence.contentHash,
      sourceType: evidence.source.type, attempt,
    }, step.step.id, lease);
    return evidence;
  }

  private async evaluateRun(
    run: RunRecord,
    completed: ReadonlyMap<string, CapabilityResult>,
    lease?: WorkerLease,
  ): Promise<Evaluation> {
    const evidenceStore = this.dependencies.evidenceStore;
    if (!evidenceStore) {
      if (this.dependencies.evidenceVerificationCoordinator || this.dependencies.evidenceVerificationPolicy) {
        throw new Error("Evidence verification requires a configured EvidenceStore.");
      }
      return this.dependencies.evaluator.evaluate(run.objective, run.plan, completed);
    }
    const artifacts = await evidenceStore.listArtifacts(run.id);
    const coordinator = this.dependencies.evidenceVerificationCoordinator;
    coordinator?.assertCompatible(evidenceStore, run.objective.tenantId);
    const verificationPolicy = await this.dependencies.evidenceVerificationPolicy?.(run.objective);
    if (verificationPolicy) {
      validateEvidenceVerificationPolicy(verificationPolicy);
      const unknownCriteria = (verificationPolicy.requiredCriteria ?? []).filter((criterion) => !run.objective.successCriteria.includes(criterion));
      if (unknownCriteria.length) throw new Error(`Evidence verification policy references unknown objective criteria: ${unknownCriteria.join(", ")}`);
      if (!coordinator) throw new Error("An EvidenceVerificationCoordinator is required by the configured verification policy.");
    }
    if (coordinator) {
      for (const artifact of artifacts) await coordinator.verifyArtifact(run.id, artifact.id);
    }
    const evaluation = await this.dependencies.evaluator.evaluate(run.objective, run.plan, completed, artifacts);
    const byId = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
    const satisfied = new Set(evaluation.satisfiedCriteria);
    for (const criterion of evaluation.satisfiedCriteria) {
      const references = evaluation.evidenceByCriterion?.[criterion];
      if (!references?.length) throw new Error(`Evidence-aware evaluation must reference at least one artifact for satisfied criterion: ${criterion}`);
      for (const evidenceId of references) {
        const artifact = byId.get(evidenceId);
        if (!artifact || artifact.tenantId !== run.objective.tenantId || artifact.runId !== run.id) {
          throw new Error(`Evaluation references evidence outside this run: ${evidenceId}`);
        }
      }
      const criterionRequiresVerification = verificationPolicy !== undefined &&
        (verificationPolicy.requiredCriteria === undefined || verificationPolicy.requiredCriteria.includes(criterion));
      if (criterionRequiresVerification && verificationPolicy) {
        const qualifying = new Set<string>();
        for (const evidenceId of references) {
          const decisions = await evidenceStore.listVerifications(run.id, evidenceId);
          if (decisions.some((decision) => decision.verdict === "verified" &&
            (decision.verifier.kind === "independent" || decision.verifier.kind === "human") &&
            verificationPolicy.allowedVerifierKinds.includes(decision.verifier.kind))) qualifying.add(evidenceId);
        }
        if (qualifying.size < verificationPolicy.minimumVerifiedArtifactsPerCriterion) {
          throw new Error(`Satisfied criterion lacks the required independently verified evidence: ${criterion}`);
        }
      }
    }
    for (const criterion of Object.keys(evaluation.evidenceByCriterion ?? {})) {
      if (!satisfied.has(criterion)) throw new Error(`Evaluation attached evidence to a criterion it did not mark satisfied: ${criterion}`);
    }
    return evaluation;
  }

  private requiresBudgetApproval(plan: ExecutionPlan, policy?: ResourceBudgetBinding): boolean {
    if (policy?.approvalThresholdMicros === undefined) return false;
    if (!this.dependencies.capabilityRegistry) throw new Error("Budget approval thresholds require a capability registry with trusted cost metadata.");
    let projectedCostMicros = 0;
    for (const step of plan.steps) {
      const capability = this.dependencies.capabilityRegistry.resolve(step.capability, step.capabilityVersion);
      if (capability.maxCostMicros === undefined) {
        throw new Error(`Capability ${capability.id} has no trusted maxCostMicros declaration; budget approval cannot be evaluated.`);
      }
      projectedCostMicros += capability.maxCostMicros;
      if (!Number.isSafeInteger(projectedCostMicros)) throw new Error("Projected run cost exceeds the safe integer range.");
    }
    return projectedCostMicros >= policy.approvalThresholdMicros;
  }

  private async assertCapabilityAvailable(capability: Capability, tenantId: string): Promise<void> {
    const availability = await (this.dependencies.capabilityAvailability?.(tenantId, capability) ?? Promise.resolve("enabled" as const));
    if (!["enabled", "degraded", "disabled", "unavailable"].includes(availability)) throw new Error("Capability " + capability.id + " returned an invalid availability state.");
    if (availability === "disabled" || availability === "unavailable") {
      throw new CapabilityExecutionError("Capability " + capability.id + " is " + availability + ".", { category: "configuration" });
    }
  }

  private async assertCapabilityRateAdmitted(capability: Capability, tenantId: string, version?: string): Promise<void> {
    if (!this.dependencies.capabilityRegistry) return;
    const registration = this.dependencies.capabilityRegistry.resolve(capability.id, version);
    if (!registration.rateLimit) return;
    const store = this.dependencies.capabilityAdmissionStore;
    if (!store) throw new Error("Capability " + capability.id + " declares a rate limit but no durable CapabilityAdmissionStore is configured.");
    const now = this.now().getTime();
    const windowStartMs = Math.floor(now / registration.rateLimit.windowMs) * registration.rateLimit.windowMs;
    const result = await store.consume({ tenantId, capabilityId: registration.id, capabilityVersion: registration.version, windowStartMs, policy: registration.rateLimit });
    if (!result.admitted) {
      throw new CapabilityExecutionError("Capability " + capability.id + " rate limit exceeded.", {
        category: "rate_limited", retryAfterMs: windowStartMs + registration.rateLimit.windowMs - now,
      });
    }
  }
  private async executeCapability(
    capability: Capability,
    input: Record<string, unknown>,
    context: ExecutionContext,
    version?: string,
  ): Promise<CapabilityResult> {
    const timeoutMs = this.dependencies.capabilityRegistry
      ? this.dependencies.capabilityRegistry.resolve(capability.id, version).timeoutMs
      : undefined;
    if (timeoutMs === undefined) return capability.execute(input, context);
    if (context.signal?.aborted) throw context.signal.reason ?? new Error("Execution was cancelled.");

    const controller = new AbortController();
    let rejectCancellation: (reason?: unknown) => void = () => undefined;
    const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject; });
    const abortFromParent = () => {
      const reason = context.signal?.reason ?? new Error("Execution was cancelled.");
      controller.abort(reason);
      rejectCancellation(reason);
    };
    context.signal?.addEventListener("abort", abortFromParent, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (context.signal?.aborted) abortFromParent();
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error("Execution was cancelled.");
      const execution = capability.execute(input, { ...context, signal: controller.signal });
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Capability ${capability.id}@${version ?? "unversioned"} exceeded its ${timeoutMs}ms execution budget.`);
          controller.abort(error);
          reject(error);
        }, timeoutMs);
      });
      return await Promise.race([execution, timeout, cancellation]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      context.signal?.removeEventListener("abort", abortFromParent);
    }
  }

  private async executeCapabilityWithConcurrencyLease(
    capability: Capability,
    input: Record<string, unknown>,
    context: ExecutionContext,
    version: string,
    reservation: CapabilitySlotReservation,
    onRenew: (reservation: CapabilitySlotReservation) => void,
  ): Promise<CapabilityResult> {
    const store = this.dependencies.capabilityConcurrencyStore;
    const policy = this.dependencies.capabilityRegistry?.resolve(capability.id, version).concurrencyLimit;
    if (!store || !policy) throw new Error("Concurrency lease renewal requires its durable store and registered policy.");
    let current = reservation;
    const initialRenewal = await store.renew(current);
    if (!initialRenewal) throw new Error("Capability concurrency lease expired before provider invocation.");
    current = initialRenewal;
    onRenew(initialRenewal);
    let renewalInFlight: Promise<void> | undefined;
    const controller = new AbortController();
    const abortFromParent = () => controller.abort(context.signal?.reason ?? new Error("Capability execution was cancelled."));
    if (context.signal?.aborted) abortFromParent();
    else context.signal?.addEventListener("abort", abortFromParent, { once: true });
    const heartbeat = setInterval(() => {
      if (renewalInFlight || controller.signal.aborted) return;
      renewalInFlight = (async () => {
        try {
          const renewed = await store.renew(current);
          if (!renewed) {
            controller.abort(new Error("Capability concurrency lease was lost; provider result is no longer authoritative."));
            return;
          }
          current = renewed;
          onRenew(renewed);
        } catch (error) {
          controller.abort(error instanceof Error ? error : new Error(String(error)));
        }
      })().finally(() => { renewalInFlight = undefined; });
    }, Math.max(1_000, Math.floor(policy.leaseDurationMs / 3)));
    try {
      const result = await this.executeCapability(capability, input, { ...context, signal: controller.signal }, version);
      clearInterval(heartbeat);
      if (renewalInFlight) await renewalInFlight;
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error("Capability concurrency lease was lost.");
      return result;
    } finally {
      clearInterval(heartbeat);
      if (renewalInFlight) await renewalInFlight;
      context.signal?.removeEventListener("abort", abortFromParent);
    }
  }

  /**
   * Finalize a definite forward failure through the same durable saga lifecycle,
   * regardless of whether the failure occurred during the initial run or a resume.
   * Interrupted forward effects are deliberately excluded until an operator reconciles them.
   */
  private async finalizeFailedRun(run: RunRecord, lease?: WorkerLease, signal?: AbortSignal): Promise<void> {
    const store = this.dependencies.store;
    const registry = this.dependencies.capabilityRegistry;
    if (run.status !== "failed" || !store || !registry) return;

    const priorEvents = await store.listEvents(run.id);
    const sagaAttempt = priorEvents.filter((event) => event.type === "saga.started").length + 1;
    const appendLifecycle = async (
      type: ExecutionEventType,
      payload: Record<string, unknown>,
    ): Promise<void> => {
      run.updatedAt = new Date(Math.max(this.now().getTime(), Date.parse(run.updatedAt) + 1)).toISOString();
      await store.appendRunEvent(run, {
        id: this.createEventId(), runId: run.id, type, occurredAt: run.updatedAt, payload,
      }, lease);
    };

    await appendLifecycle("saga.started", { sagaAttempt, trigger: "forward_failure" });
    try {
      const result = await compensateRun(run, {
        registry,
        policyEngine: this.dependencies.policyEngine ?? new DenyByDefaultPolicyEngine(),
        approvalGate: this.dependencies.approvalGate,
        store,
        now: this.now,
        createId: this.createEventId,
        ...(signal ? { signal } : {}),
        ...(lease ? { lease } : {}),
        ...(this.dependencies.capabilityAdmissionStore ? { capabilityAdmissionStore: this.dependencies.capabilityAdmissionStore } : {}),
        ...(this.dependencies.capabilityConcurrencyStore ? { capabilityConcurrencyStore: this.dependencies.capabilityConcurrencyStore } : {}),
        ...(this.dependencies.capabilityAvailability ? { capabilityAvailability: this.dependencies.capabilityAvailability } : {}),
      });
      const terminalType: ExecutionEventType = result.status === "compensated" ? "saga.completed" : `saga.${result.status}`;
      await appendLifecycle(terminalType, {
        sagaAttempt,
        status: result.status,
        compensatedStepIds: result.compensatedStepIds,
        skippedReadOnlyStepIds: result.skippedReadOnlyStepIds,
        ...(result.failedStepId ? { failedStepId: result.failedStepId } : {}),
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.admissionBlocked ? { admissionBlocked: true, providerInvoked: false } : {}),
        ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await appendLifecycle("saga.failed", { sagaAttempt, reason, orchestrationError: true });
    }
  }

  async run(objective: Objective): Promise<RunRecord> {
    return this.runWithPlanSource(objective);
  }

  /**
   * Submit an already-feasibility-checked plan through the same authoritative
   * Core policy, approval, budget, receipt, execution, and evidence path.
   * This bypasses only the injected planner; Core still validates the plan.
   */
  async runWithPlan(
    objective: Objective,
    proposedPlan: ExecutionPlan,
    contextSelection?: BusinessContextSelection,
    expectedContextFactsHash?: string,
  ): Promise<RunRecord> {
    return this.runWithPlanSource(objective, {
      plan: proposedPlan,
      ...(contextSelection === undefined ? {} : { contextSelection }),
      ...(expectedContextFactsHash === undefined ? {} : { expectedContextFactsHash }),
    });
  }

  private async runWithPlanSource(
    objective: Objective,
    supplied?: { plan: ExecutionPlan; contextSelection?: BusinessContextSelection; expectedContextFactsHash?: string },
  ): Promise<RunRecord> {
    validateObjective(objective);
    if (this.dependencies.store?.getRunByObjectiveIdentity) {
      const existing = await this.dependencies.store.getRunByObjectiveIdentity({
        tenantId: objective.tenantId, principalId: objective.requestedBy, objectiveId: objective.id,
      });
      if (existing.outcome === "found") return existing.run;
      if (existing.outcome === "conflict") throw new Error(`Core objective submission identity conflict: ${existing.reason}.`);
    }
    const runId = this.createId();
    let objectiveWithContext = objective;
    if (this.dependencies.businessContextResolver) {
      if (objective.businessContext !== undefined) {
        throw new Error("Business context snapshots must be resolved by the configured tenant context resolver.");
      }
      const permissions = await (this.dependencies.businessContextPermissions?.(objective) ?? Promise.resolve([]));
      const selection = supplied?.contextSelection !== undefined
        ? validateBusinessContextSelection(supplied.contextSelection)
        : this.dependencies.businessContextSelection
          ? validateBusinessContextSelection(await this.dependencies.businessContextSelection(objective))
          : undefined;
      const snapshot = await this.dependencies.businessContextResolver.resolve({
        ...(selection ?? {}),
        runId,
        permissions,
        includeProposed: false,
      }, supplied?.expectedContextFactsHash);
      if (selection && !("factIds" in selection) && snapshot.facts.length !== 1) {
        throw new Error("Structured Business Context selection did not resolve exactly one accessible verified fact.");
      }
      validateContextSnapshot(snapshot, objective.tenantId);
      if (snapshot.runId !== runId) throw new Error("Resolved business context snapshot is not bound to this run.");
      objectiveWithContext = { ...objective, businessContext: snapshot };
    } else if (objective.businessContext !== undefined) {
      throw new Error("A business context snapshot cannot be supplied without a configured context resolver.");
    }
    const safeObjective = cloneAndFreezeJson(objectiveWithContext);
    if (supplied?.contextSelection !== undefined && !this.dependencies.businessContextResolver) {
      throw new Error("A tenant-bound Business Context resolver is required for explicit context selection.");
    }
    if (supplied?.expectedContextFactsHash !== undefined && !this.dependencies.businessContextResolver) {
      throw new Error("A planning-time Business Context hash requires an authoritative tenant resolver.");
    }
    const plannerOutput = supplied ? supplied.plan : await this.dependencies.planner.createPlan(safeObjective);
    validatePlan(plannerOutput, safeObjective.id);
    const plan = cloneAndFreezeJson(plannerOutput);
    const budgetPolicy = await this.dependencies.resourceBudgetPolicy?.(safeObjective);
    if (budgetPolicy) {
      if (!this.dependencies.resourceBudgetStore) throw new Error("A durable ResourceBudgetStore is required when resource budgets are enabled.");
      validateResourceBudgetPolicy(budgetPolicy);
      if (!this.dependencies.store) throw new Error("Resource budgets require a durable execution store.");
      if (budgetPolicy && safeObjective.tenantId.trim() === "") throw new Error("A tenant is required for resource budgets.");
    }

    const timestamp = this.now().toISOString();
    const records: StepRecord[] = plan.steps.map((step) => ({ step, status: "pending" }));
    const run: RunRecord = {
      schemaVersion: 1,
      id: runId, objective: safeObjective, plan, status: "planned", steps: records,
      createdAt: timestamp, updatedAt: timestamp,
      ...(budgetPolicy ? { resourceBudget: cloneAndFreezeJson(budgetPolicy) } : {}),
    };
    await this.record(run, "run.created", {
      stepCount: records.length,
      ...(safeObjective.businessContext ? {
        businessContextSnapshotId: safeObjective.businessContext.id,
        businessContextContentHash: safeObjective.businessContext.contentHash,
      } : {}),
      ...(budgetPolicy ? { resourceBudget: budgetPolicy } : {}),
      ...(safeObjective.provenance ? { objectiveProvenanceHash: hashCapabilityPayload(safeObjective.provenance) } : {}),
    });

    let activeCapabilitySlot: CapabilitySlotReservation | undefined;
    let reservedCapabilitySlot: CapabilitySlotReservation | undefined;
    try {
    if (run.resourceBudget) {
      await this.dependencies.resourceBudgetStore!.initializeRun(run.objective.tenantId, run.id, run.createdAt, run.plan.steps.length, run.resourceBudget);
    }
    const budgetApprovalRequired = this.requiresBudgetApproval(plan, run.resourceBudget);
    const policyEngine = this.dependencies.policyEngine ?? new DenyByDefaultPolicyEngine();
    const policyDecisions = new Map<string, { policyId: string; capability: string; risk: string; requiredPermissions: string[]; requiresApproval: boolean; policyContext: PolicyRequest }>();
    for (const step of plan.steps) {
      const capability = this.resolveCapability(step.capability, step.capabilityVersion);
      this.validateCapabilityInput(capability, step.input, step.capabilityVersion);
      const registration = this.dependencies.capabilityRegistry?.resolve(capability.id, step.capabilityVersion);
      if ((registration?.maxUsageUnits?.length ?? 0) > 0 && !run.resourceBudget) {
        throw new Error(`Capability ${capability.id} declares provider usage ceilings but no ResourceBudgetPolicy is configured.`);
      }
      const policyContext = capabilityPolicyRequest(safeObjective.requestedBy, capability);
      const decision = await policyEngine.evaluate(policyContext);
      const requiresApproval = decision.requiresApproval || budgetApprovalRequired;
      await this.record(run, decision.effect === "allow" ? "policy.allowed" : "policy.denied", {
        policyId: decision.policyId, reason: decision.reason, requiresApproval,
        budgetApprovalRequired, policyContext,
      }, step.id);
      if (decision.effect === "deny") {
        run.status = "rejected";
        await this.record(run, "run.rejected", { policyDenied: true, stepId: step.id, policyId: decision.policyId });
        return run;
      }
      policyDecisions.set(step.id, { policyId: decision.policyId, capability: capability.id, risk: capability.risk ?? "high", requiredPermissions: [...(capability.requiredPermissions ?? [])], requiresApproval, policyContext });
    }
    const gatedSteps = plan.steps.filter((step) => policyDecisions.get(step.id)?.requiresApproval);
    if (gatedSteps.length > 0) {
      run.status = "awaiting_approval";
      await this.record(run, "run.awaiting_approval", { stepIds: gatedSteps.map((step) => step.id) });
      const approval = await this.dependencies.approvalGate.requestApproval(run, gatedSteps);
      const approved = typeof approval === "boolean" ? approval : approval.approved;
      if (!approved) {
        run.status = "rejected";
        await this.record(run, "run.rejected");
        return run;
      }
      const binding = approvalBinding(run, policyDecisions);
      const approverId = typeof approval === "boolean" ? "approval-gate" : approval.approverId.trim();
      if (!approverId) throw new Error("An approving identity is required.");
      await this.record(run, "run.approved", { ...binding, approverId, policyBound: true });
    }

    run.status = "running";
    await this.record(run, "run.started");
    const completed = new Map<string, CapabilityResult>();
    const recordsById = new Map(records.map((record) => [record.step.id, record]));

      let remaining = records.filter((record) => record.status === "pending");
      while (remaining.length > 0) {
        const ready = remaining.filter((record) =>
          record.step.dependsOn.every((id) => recordsById.get(id)?.status === "succeeded"),
        );
        const blocked = remaining.filter((record) =>
          record.step.dependsOn.some((id) => {
            const status = recordsById.get(id)?.status;
            return status === "failed" || status === "skipped" || status === "interrupted";
          }),
        );

        for (const record of blocked) {
          record.status = "skipped";
          await this.record(run, "step.skipped", { reason: "A dependency did not succeed." }, record.step.id);
        }
        remaining = remaining.filter((record) => !blocked.includes(record));
        if (remaining.length === 0) break;
        if (ready.length === 0) throw new Error("Execution stalled: no pending step is ready to run.");

        const record = ready[0]!;
        const capability = this.resolveCapability(record.step.capability, record.step.capabilityVersion);
        this.validateCapabilityInput(capability, record.step.input, record.step.capabilityVersion);

        const key = `${run.id}:${record.step.id}`;
        const attempt = record.attempt ?? 1;
        const registration = this.dependencies.capabilityRegistry?.resolve(capability.id, record.step.capabilityVersion);
        const payloadHash = hashCapabilityPayload(record.step.input);
        const concurrencyPolicy = registration?.concurrencyLimit;
        if (concurrencyPolicy) {
          const concurrencyStore = this.dependencies.capabilityConcurrencyStore;
          if (!concurrencyStore || !this.dependencies.store) {
            throw new CapabilityExecutionError(`Capability ${capability.id} declares concurrency governance but its durable slot/receipt store is not configured.`, { category: "configuration" });
          }
          const priorReceipt = await concurrencyStore.getReceipt({ tenantId: run.objective.tenantId, receiptKey: key, attempt });
          if (priorReceipt?.status === "completed" && priorReceipt.result) {
            if (run.resourceBudget) {
              const maxCost = registration?.maxCostMicros;
              if (maxCost === undefined) throw new Error(`Capability ${capability.id} has no trusted maxCostMicros declaration; budgeted execution fails closed.`);
              const priorBudget = await this.dependencies.resourceBudgetStore!.reserveCapability(run.objective.tenantId, run.id, record.step.id, attempt, maxCost, registration?.maxUsageUnits ?? []);
              const actualCost = priorReceipt.result.usage?.costMicros ?? priorBudget.reservedCostMicros;
              await this.dependencies.resourceBudgetStore!.settleCapability(run.objective.tenantId, run.id, record.step.id, attempt, actualCost, priorReceipt.result.usage?.units);
            }
            record.result = priorReceipt.result;
            record.status = "succeeded";
            await this.captureCapabilityEvidence(run, record, capability, priorReceipt.result);
            completed.set(record.step.id, priorReceipt.result);
            await this.record(run, "step.succeeded", { summary: priorReceipt.result.summary, receiptReused: true }, record.step.id);
            remaining = remaining.filter((item) => item !== record);
            continue;
          }
          if (priorReceipt) {
            record.status = "interrupted";
            record.error = `Capability receipt is ${priorReceipt.status}; operator reconciliation is required before another invocation.`;
            run.status = "interrupted";
            await this.record(run, "step.interrupted", { receiptStatus: priorReceipt.status, automaticRetry: false }, record.step.id);
            await this.record(run, "run.interrupted", { automaticRetry: false });
            return run;
          }
        }
        await this.assertCapabilityAvailable(capability, run.objective.tenantId);
        if (concurrencyPolicy) {
          const reservation = await this.dependencies.capabilityConcurrencyStore!.reserve({
            tenantId: run.objective.tenantId, capabilityId: capability.id, capabilityVersion: registration!.version,
            runId: run.id, stepId: record.step.id, attempt, kind: "forward", receiptKey: key, payloadHash,
          });
          if (reservation.status === "unconfigured") {
            throw new CapabilityExecutionError(`Capability ${capability.id}@${registration!.version} has no matching durable concurrency policy.`, { category: "configuration" });
          }
          if (reservation.status === "limited") {
            throw new CapabilityExecutionError(`Capability ${capability.id}@${registration!.version} concurrency capacity is exhausted.`, { category: "concurrency_limited" });
          }
          if (reservation.reservation.state !== "reserved") {
            record.status = "interrupted";
            record.error = `Capability slot is ${reservation.reservation.state}; automatic provider replay is forbidden.`;
            run.status = "interrupted";
            await this.record(run, "step.interrupted", { slotState: reservation.reservation.state, automaticRetry: false }, record.step.id);
            await this.record(run, "run.interrupted", { automaticRetry: false });
            return run;
          }
          reservedCapabilitySlot = reservation.reservation;
        }
        await this.assertCapabilityRateAdmitted(capability, run.objective.tenantId, record.step.capabilityVersion);
        let budgetReservation: Awaited<ReturnType<ResourceBudgetStore["reserveCapability"]>> | undefined;
        if (run.resourceBudget) {
          const maxCost = this.dependencies.capabilityRegistry?.resolve(capability.id, record.step.capabilityVersion).maxCostMicros;
          if (maxCost === undefined) throw new Error(`Capability ${capability.id} has no trusted maxCostMicros declaration; budgeted execution fails closed.`);
          budgetReservation = await this.dependencies.resourceBudgetStore!.reserveCapability(run.objective.tenantId, run.id, record.step.id, attempt, maxCost, registration?.maxUsageUnits ?? []);
          await this.record(run, "budget.reserved", { reservedCostMicros: maxCost, attempt }, record.step.id);
        }
        if (reservedCapabilitySlot) {
          activeCapabilitySlot = await this.dependencies.capabilityConcurrencyStore!.activate(reservedCapabilitySlot);
          reservedCapabilitySlot = undefined;
        } else if (this.dependencies.store) {
          const begun = await this.dependencies.store.beginCapability(key, run.id, record.step.id, payloadHash, attempt);
          if (!begun.created) {
            if (begun.receipt.status === "completed" && begun.receipt.result) {
              if (budgetReservation) {
                const actualCost = begun.receipt.result.usage?.costMicros ?? budgetReservation.reservedCostMicros;
                await this.dependencies.resourceBudgetStore!.settleCapability(run.objective.tenantId, run.id, record.step.id, attempt, actualCost, begun.receipt.result.usage?.units);
              }
              record.result = begun.receipt.result;
              record.status = "succeeded";
              await this.captureCapabilityEvidence(run, record, capability, begun.receipt.result);
              completed.set(record.step.id, begun.receipt.result);
              await this.record(run, "step.succeeded", { summary: begun.receipt.result.summary, receiptReused: true }, record.step.id);
              remaining = remaining.filter((item) => item !== record);
              continue;
            }
            record.status = "interrupted";
            record.error = `Capability receipt is ${begun.receipt.status}; operator reconciliation is required before another attempt.`;
            run.status = "interrupted";
            await this.record(run, "step.interrupted", { receiptStatus: begun.receipt.status, automaticRetry: false }, record.step.id);
            await this.record(run, "run.interrupted", { automaticRetry: false });
            return run;
          }
        }
        record.status = "running";
        await this.record(run, "step.started", { capability: record.step.capability, attempt }, record.step.id);
        const context: ExecutionContext = { objective: safeObjective, plan, completedSteps: completed, idempotencyKey: key };
        const result = activeCapabilitySlot && registration?.concurrencyLimit
          ? await this.executeCapabilityWithConcurrencyLease(capability, record.step.input, context, registration.version, activeCapabilitySlot, (renewed) => { activeCapabilitySlot = renewed; })
          : await this.executeCapability(capability, record.step.input, context, record.step.capabilityVersion);
        this.validateCapabilityResult(capability, result, record.step.capabilityVersion);
        if (activeCapabilitySlot) {
          await this.dependencies.capabilityConcurrencyStore!.complete(activeCapabilitySlot, result);
          activeCapabilitySlot = undefined;
        } else if (this.dependencies.store) await this.dependencies.store.completeCapability(key, attempt, result);
        await this.captureCapabilityEvidence(run, record, capability, result);
        if (budgetReservation) {
          const actualCost = result.usage?.costMicros ?? budgetReservation.reservedCostMicros;
          const settled = await this.dependencies.resourceBudgetStore!.settleCapability(run.objective.tenantId, run.id, record.step.id, attempt, actualCost, result.usage?.units);
          await this.record(run, "budget.settled", { reservedCostMicros: settled.reservedCostMicros, actualCostMicros: actualCost, attempt }, record.step.id);
          if (actualCost > settled.reservedCostMicros) {
            await this.record(run, "budget.exceeded", { reservedCostMicros: settled.reservedCostMicros, actualCostMicros: actualCost, overrunMicros: actualCost - settled.reservedCostMicros }, record.step.id);
          }
        }
        completed.set(record.step.id, result);
        record.result = result;
        record.status = "succeeded";
        await this.record(run, "step.succeeded", { summary: result.summary, attempt }, record.step.id);
        remaining = remaining.filter((item) => item !== record);
        if (budgetReservation && (result.usage?.costMicros ?? budgetReservation.reservedCostMicros) > budgetReservation.reservedCostMicros) {
          throw new Error(`Capability ${capability.id} reported actual cost above its reserved maximum.`);
        }
      }

      const evaluation = await this.evaluateRun(run, completed);
      run.evaluation = evaluation;
      run.status = evaluation.passed ? "succeeded" : "failed";
      await this.record(run, evaluation.passed ? "run.succeeded" : "run.failed", {
        explanation: evaluation.explanation,
        satisfiedCriteria: evaluation.satisfiedCriteria,
        unmetCriteria: evaluation.unmetCriteria,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (activeCapabilitySlot && this.dependencies.capabilityConcurrencyStore) {
        await this.dependencies.capabilityConcurrencyStore.quarantine(activeCapabilitySlot, message);
        activeCapabilitySlot = undefined;
      } else if (reservedCapabilitySlot && this.dependencies.capabilityConcurrencyStore) {
        await this.dependencies.capabilityConcurrencyStore.releaseReservation(reservedCapabilitySlot);
        reservedCapabilitySlot = undefined;
      }
      const failure = classifyCapabilityError(error);
      const failureContext = {
        error: message,
        errorCategory: failure.category,
        retryable: failure.retryable,
        ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
      };
      const active = records.find((record) => record.status === "running");
      if (active) {
        const key = `${run.id}:${active.step.id}`;
        const attempt = active.attempt ?? 1;
        if (this.dependencies.store) {
          const receipt = await this.dependencies.store.getCapabilityReceipt(key, attempt);
          if (receipt?.status === "started") await this.dependencies.store.markCapabilityUncertain(key, attempt, message);
        }
        active.status = "interrupted";
        active.error = `Outcome uncertain: ${message}`;
        await this.record(run, "step.interrupted", { ...failureContext, automaticRetry: false, effectOutcome: "unknown" }, active.step.id);
      } else {
        const firstPending = records.find((record) => record.status === "pending");
        if (firstPending) {
          firstPending.status = "failed";
          firstPending.error = message;
          await this.record(run, "step.failed", failureContext, firstPending.step.id);
        }
      }
      if (!active) {
        for (const record of records) {
          if (record.status === "pending") {
            record.status = "skipped";
            await this.record(run, "step.skipped", { reason: "Execution stopped after a definite failure." }, record.step.id);
          }
        }
      }
      run.status = active ? "interrupted" : "failed";
      await this.record(run, active ? "run.interrupted" : "run.failed", { ...failureContext, automaticRetry: active ? false : undefined, effectOutcome: active ? "unknown" : "not_started" });
    }
    await this.finalizeFailedRun(run);
    return run;
  }

  /**
   * Resume a reconciled interrupted run without replanning or repeating successful steps.
   * Any remaining interrupted/failed/skipped step blocks resumption.
   */
  async resume(runId: string, lease?: WorkerLease, signal?: AbortSignal): Promise<RunRecord> {
    const store = this.dependencies.store;
    if (!store) throw new Error("Resuming requires a persistent execution store.");
    if (lease && (lease.runId !== runId || !(await store.isLeaseActive(lease)))) throw new Error("A valid active worker lease is required to resume this run.");
    const assertLease = async () => { if (signal?.aborted) throw signal.reason ?? new Error("Worker lease was lost; execution is fenced off."); if (lease && !(await store.isLeaseActive(lease))) throw new Error("Worker lease was lost; execution is fenced off."); };
    const run = await store.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    validateObjective(run.objective);
    if (run.objective.businessContext) {
      validateContextSnapshot(run.objective.businessContext, run.objective.tenantId);
      if (run.objective.businessContext.runId !== run.id) {
        throw new Error("Persisted business context snapshot is not bound to the resumed run.");
      }
    }
    validatePlan(run.plan, run.objective.id);
    const safeObjective = cloneAndFreezeJson(run.objective);
    const safePlan = cloneAndFreezeJson(run.plan);
    run.objective = safeObjective;
    run.plan = safePlan;
    const validatedSteps = new Map(safePlan.steps.map((step) => [step.id, step]));
    for (const stepRecord of run.steps) {
      const validatedStep = validatedSteps.get(stepRecord.step.id);
      if (!validatedStep) throw new Error(`Persisted step ${stepRecord.step.id} is not present in the validated plan.`);
      stepRecord.step = validatedStep;
    }
    if (run.status !== "interrupted") throw new Error("Only interrupted runs can be resumed.");
    if (run.steps.some((step) => step.status === "interrupted" || step.status === "running")) {
      throw new Error("Reconcile every uncertain in-flight step before resuming.");
    }
    if (run.steps.some((step) => step.status === "failed" || step.status === "skipped")) {
      throw new Error("A failed or skipped step blocks this run; create a new objective or explicitly resolve the failure.");
    }

    if (run.resourceBudget) {
      if (!this.dependencies.resourceBudgetStore) throw new Error("A ResourceBudgetStore is required to resume this budgeted run.");
      await this.dependencies.resourceBudgetStore.initializeRun(run.objective.tenantId, run.id, run.createdAt, run.plan.steps.length, run.resourceBudget);
      await this.dependencies.resourceBudgetStore.assertWithinDuration(run.objective.tenantId, run.id, run.createdAt, this.now().toISOString());
    }
    const events = await store.listEvents(runId);
    const budgetApprovalRequired = this.requiresBudgetApproval(safePlan, run.resourceBudget);
    const policyEngine = this.dependencies.policyEngine ?? new DenyByDefaultPolicyEngine();
    const policyDecisions = new Map<string, { policyId: string; capability: string; risk: string; requiredPermissions: string[]; requiresApproval: boolean; policyContext: PolicyRequest }>();
    for (const step of run.plan.steps) {
      const capability = this.resolveCapability(step.capability, step.capabilityVersion);
      this.validateCapabilityInput(capability, step.input, step.capabilityVersion);
      const policyContext = capabilityPolicyRequest(run.objective.requestedBy, capability);
      const decision = await policyEngine.evaluate(policyContext);
      const requiresApproval = decision.requiresApproval || budgetApprovalRequired;
      await this.record(run, decision.effect === "allow" ? "policy.allowed" : "policy.denied", {
        policyId: decision.policyId, reason: decision.reason, requiresApproval,
        budgetApprovalRequired, policyContext, resumed: true,
      }, step.id, lease);
      if (decision.effect === "deny") throw new Error(`Policy denied resumed capability ${step.capability}: ${decision.reason}`);
      policyDecisions.set(step.id, { policyId: decision.policyId, capability: capability.id, risk: capability.risk ?? "high", requiredPermissions: [...(capability.requiredPermissions ?? [])], requiresApproval, policyContext });
    }
    const gated = [...policyDecisions.values()].some((decision) => decision.requiresApproval);
    const priorApprovalRequired = events.some((event) => event.type === "run.awaiting_approval");
    const approvalEvent = [...events].reverse().find((event) => event.type === "run.approved");
    if (gated || priorApprovalRequired) {
      if (!approvalEvent || approvalEvent.payload?.policyBound !== true) {
        throw new Error("A policy-bound approval record is missing; resumption is blocked.");
      }
      const binding = approvalBinding(run, policyDecisions);
      const approvedStepIds = approvalEvent.payload.stepIds;
      if (approvalEvent.payload.bindingHash !== binding.bindingHash ||
          approvalEvent.payload.planHash !== binding.planHash ||
          JSON.stringify(approvedStepIds) !== JSON.stringify(binding.stepIds) ||
          typeof approvalEvent.payload.approverId !== "string" || !approvalEvent.payload.approverId.trim()) {
        throw new Error("Approval is stale or does not match the current plan and policy context; resumption is blocked.");
      }
    }

    const completed = new Map<string, CapabilityResult>();
    for (const step of run.steps) {
      if (step.status === "succeeded") {
        if (!step.result) throw new Error(`Completed step ${step.step.id} has no persisted result.`);
        if (run.resourceBudget) {
          const capability = this.resolveCapability(step.step.capability, step.step.capabilityVersion);
          const maxCost = this.dependencies.capabilityRegistry?.resolve(capability.id, step.step.capabilityVersion).maxCostMicros;
          if (maxCost === undefined) throw new Error(`Capability ${capability.id} has no trusted maxCostMicros declaration; budgeted recovery fails closed.`);
          const reservation = await this.dependencies.resourceBudgetStore!.reserveCapability(run.objective.tenantId, run.id, step.step.id, step.attempt ?? 1, maxCost, this.dependencies.capabilityRegistry?.resolve(capability.id, step.step.capabilityVersion).maxUsageUnits ?? []);
          const actualCost = step.result.usage?.costMicros ?? reservation.reservedCostMicros;
          await this.dependencies.resourceBudgetStore!.settleCapability(run.objective.tenantId, run.id, step.step.id, step.attempt ?? 1, actualCost, step.result.usage?.units);
        }
        completed.set(step.step.id, step.result);
        const capability = this.resolveCapability(step.step.capability, step.step.capabilityVersion);
        await this.captureCapabilityEvidence(run, step, capability, step.result, lease);
      }
    }

    run.status = "running";
    await this.record(run, "run.started", { resumed: true, completedStepIds: [...completed.keys()] }, undefined, lease);
    const byId = new Map(run.steps.map((step) => [step.step.id, step]));
    let activeResumeSlot: CapabilitySlotReservation | undefined;
    let reservedResumeSlot: CapabilitySlotReservation | undefined;
    try {
      let remaining = run.steps.filter((step) => step.status === "pending");
      while (remaining.length > 0) {
        const ready = remaining.filter((record) =>
          record.step.dependsOn.every((id) => byId.get(id)?.status === "succeeded"),
        );
        const blocked = remaining.filter((record) =>
          record.step.dependsOn.some((id) => {
            const status = byId.get(id)?.status;
            return status === "failed" || status === "skipped" || status === "interrupted";
          }),
        );
        for (const record of blocked) {
          record.status = "skipped";
          await this.record(run, "step.skipped", { reason: "A dependency did not succeed during resumed execution." }, record.step.id, lease);
        }
        remaining = remaining.filter((record) => !blocked.includes(record));
        if (remaining.length === 0) break;
        if (ready.length === 0) throw new Error("Resumed execution stalled: no pending step is ready.");

        const record = ready[0]!;
        await assertLease();
        const capability = this.resolveCapability(record.step.capability, record.step.capabilityVersion);
        this.validateCapabilityInput(capability, record.step.input, record.step.capabilityVersion);
        const key = `${run.id}:${record.step.id}`;
        const attempt = record.attempt ?? 1;
        const registration = this.dependencies.capabilityRegistry?.resolve(capability.id, record.step.capabilityVersion);
        const concurrencyPolicy = registration?.concurrencyLimit;
        if (concurrencyPolicy) {
          const priorReceipt = await this.dependencies.capabilityConcurrencyStore?.getReceipt({ tenantId: run.objective.tenantId, receiptKey: key, attempt });
          if (priorReceipt?.status === "completed" && priorReceipt.result) {
            record.result = priorReceipt.result;
            record.status = "succeeded";
            if (run.resourceBudget) {
              const maxCost = registration?.maxCostMicros;
              if (maxCost === undefined) throw new Error(`Capability ${capability.id} has no trusted maxCostMicros declaration; budgeted recovery fails closed.`);
              const priorBudget = await this.dependencies.resourceBudgetStore!.reserveCapability(run.objective.tenantId, run.id, record.step.id, attempt, maxCost, registration?.maxUsageUnits ?? []);
              await this.dependencies.resourceBudgetStore!.settleCapability(run.objective.tenantId, run.id, record.step.id, attempt, priorReceipt.result.usage?.costMicros ?? priorBudget.reservedCostMicros, priorReceipt.result.usage?.units);
            }
            await this.captureCapabilityEvidence(run, record, capability, priorReceipt.result, lease);
            completed.set(record.step.id, priorReceipt.result);
            await this.record(run, "step.succeeded", { summary: priorReceipt.result.summary, resumed: true, receiptReused: true }, record.step.id, lease);
            remaining = remaining.filter((item) => item !== record);
            continue;
          }
          if (priorReceipt) {
            record.status = "interrupted";
            record.error = `Capability receipt is ${priorReceipt.status}; automatic provider replay is forbidden.`;
            run.status = "interrupted";
            await this.record(run, "step.interrupted", { receiptStatus: priorReceipt.status, automaticRetry: false }, record.step.id, lease);
            await this.record(run, "run.interrupted", { automaticRetry: false }, undefined, lease);
            return run;
          }
        }
        await this.assertCapabilityAvailable(capability, run.objective.tenantId);
        if (concurrencyPolicy) {
          const reservation = await this.dependencies.capabilityConcurrencyStore?.reserve({
            tenantId: run.objective.tenantId, capabilityId: capability.id, capabilityVersion: registration!.version,
            runId: run.id, stepId: record.step.id, attempt, kind: "forward", receiptKey: key,
            payloadHash: hashCapabilityPayload(record.step.input),
          });
          if (!reservation) throw new CapabilityExecutionError("A durable CapabilityConcurrencyStore is required.", { category: "configuration" });
          if (reservation.status === "unconfigured") throw new CapabilityExecutionError(`Capability ${capability.id}@${registration!.version} has no matching durable concurrency policy.`, { category: "configuration" });
          if (reservation.status === "limited") throw new CapabilityExecutionError(`Capability ${capability.id}@${registration!.version} concurrency capacity is exhausted.`, { category: "concurrency_limited" });
          if (reservation.reservation.state !== "reserved") {
            record.status = "interrupted";
            record.error = `Capability slot is ${reservation.reservation.state}; automatic provider replay is forbidden.`;
            run.status = "interrupted";
            await this.record(run, "step.interrupted", { slotState: reservation.reservation.state, automaticRetry: false }, record.step.id, lease);
            await this.record(run, "run.interrupted", { automaticRetry: false }, undefined, lease);
            return run;
          }
          reservedResumeSlot = reservation.reservation;
        }
        await this.assertCapabilityRateAdmitted(capability, run.objective.tenantId, record.step.capabilityVersion);
        let budgetReservation: Awaited<ReturnType<ResourceBudgetStore["reserveCapability"]>> | undefined;
        if (run.resourceBudget) {
          const maxCost = this.dependencies.capabilityRegistry?.resolve(capability.id, record.step.capabilityVersion).maxCostMicros;
          if (maxCost === undefined) throw new Error(`Capability ${capability.id} has no trusted maxCostMicros declaration; budgeted execution fails closed.`);
          budgetReservation = await this.dependencies.resourceBudgetStore!.reserveCapability(run.objective.tenantId, run.id, record.step.id, record.attempt ?? 1, maxCost, registration?.maxUsageUnits ?? []);
          await this.record(run, "budget.reserved", { reservedCostMicros: maxCost, attempt: record.attempt ?? 1, resumed: true }, record.step.id, lease);
        }
        record.status = "running";
        await this.record(run, "step.started", {
          capability: record.step.capability, resumed: true,
        }, record.step.id, lease);
        let begun: Awaited<ReturnType<typeof store.beginCapability>> | undefined;
        if (reservedResumeSlot) {
          activeResumeSlot = await this.dependencies.capabilityConcurrencyStore!.activate(reservedResumeSlot);
          reservedResumeSlot = undefined;
        } else {
          begun = await store.beginCapability(key, run.id, record.step.id, hashCapabilityPayload(record.step.input), attempt);
        }
        if (begun && !begun.created) {
          if (begun.receipt.status === "completed" && begun.receipt.result) {
            record.result = begun.receipt.result;
            if (budgetReservation) {
              const actualCost = begun.receipt.result.usage?.costMicros ?? budgetReservation.reservedCostMicros;
              await this.dependencies.resourceBudgetStore!.settleCapability(run.objective.tenantId, run.id, record.step.id, attempt, actualCost, begun.receipt.result.usage?.units);
            }
            record.status = "succeeded";
            await this.captureCapabilityEvidence(run, record, capability, begun.receipt.result, lease);
            completed.set(record.step.id, begun.receipt.result);
            await this.record(run, "step.succeeded", { summary: begun.receipt.result.summary, resumed: true, receiptReused: true }, record.step.id, lease);
            remaining = remaining.filter((item) => item !== record);
            continue;
          }
          record.status = "interrupted";
          record.error = `Capability receipt is ${begun.receipt.status}; operator reconciliation is required before another attempt.`;
          await this.record(run, "step.interrupted", { receiptStatus: begun.receipt.status, automaticRetry: false }, record.step.id, lease);
          run.status = "interrupted";
          await this.record(run, "run.interrupted", { automaticRetry: false }, undefined, lease);
          return run;
        }
        const context: ExecutionContext = {
          objective: run.objective, plan: run.plan, completedSteps: completed,
          idempotencyKey: key, ...(signal ? { signal } : {}),
        };
        await assertLease();
        const result = activeResumeSlot && registration?.concurrencyLimit
          ? await this.executeCapabilityWithConcurrencyLease(capability, record.step.input, context, registration.version, activeResumeSlot, (renewed) => { activeResumeSlot = renewed; })
          : await this.executeCapability(capability, record.step.input, context, record.step.capabilityVersion);
        this.validateCapabilityResult(capability, result, record.step.capabilityVersion);
        await assertLease();
        if (activeResumeSlot) {
          await this.dependencies.capabilityConcurrencyStore!.complete(activeResumeSlot, result);
          activeResumeSlot = undefined;
        } else await store.completeCapability(key, attempt, result, lease);
        await this.captureCapabilityEvidence(run, record, capability, result, lease);
        if (budgetReservation) {
          const actualCost = result.usage?.costMicros ?? budgetReservation.reservedCostMicros;
          const settled = await this.dependencies.resourceBudgetStore!.settleCapability(run.objective.tenantId, run.id, record.step.id, attempt, actualCost, result.usage?.units);
          await this.record(run, "budget.settled", { reservedCostMicros: settled.reservedCostMicros, actualCostMicros: actualCost, attempt, resumed: true }, record.step.id, lease);
          if (actualCost > settled.reservedCostMicros) {
            await this.record(run, "budget.exceeded", { reservedCostMicros: settled.reservedCostMicros, actualCostMicros: actualCost, overrunMicros: actualCost - settled.reservedCostMicros }, record.step.id, lease);
          }
        }
        record.result = result;
        record.status = "succeeded";
        completed.set(record.step.id, result);
        await this.record(run, "step.succeeded", { summary: result.summary, resumed: true, attempt }, record.step.id, lease);
        remaining = remaining.filter((item) => item !== record);
        if (budgetReservation && (result.usage?.costMicros ?? budgetReservation.reservedCostMicros) > budgetReservation.reservedCostMicros) {
          throw new Error(`Capability ${capability.id} reported actual cost above its reserved maximum.`);
        }
      }

      if (run.steps.some((step) => step.status !== "succeeded")) {
        throw new Error("Resumed execution did not complete every step.");
      }
      const evaluation = await this.evaluateRun(run, completed, lease);
      run.evaluation = evaluation;
      run.status = evaluation.passed ? "succeeded" : "failed";
      await this.record(run, evaluation.passed ? "run.succeeded" : "run.failed", {
        resumed: true, explanation: evaluation.explanation,
        satisfiedCriteria: evaluation.satisfiedCriteria, unmetCriteria: evaluation.unmetCriteria,
      }, undefined, lease);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (activeResumeSlot && this.dependencies.capabilityConcurrencyStore) {
        await this.dependencies.capabilityConcurrencyStore.quarantine(activeResumeSlot, message);
        activeResumeSlot = undefined;
      } else if (reservedResumeSlot && this.dependencies.capabilityConcurrencyStore) {
        await this.dependencies.capabilityConcurrencyStore.releaseReservation(reservedResumeSlot);
        reservedResumeSlot = undefined;
      }
      const failure = classifyCapabilityError(error);
      const failureContext = {
        error: message,
        errorCategory: failure.category,
        retryable: failure.retryable,
        ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
      };
      const active = run.steps.find((step) => step.status === "running");
      if (active) {
        // A thrown capability may have performed its side effect before failing.
        const key = `${run.id}:${active.step.id}`;
        const attempt = active.attempt ?? 1;
        const receipt = await store.getCapabilityReceipt(key, attempt);
        if (receipt?.status === "started") await store.markCapabilityUncertain(key, attempt, message);
        active.status = "interrupted";
        active.error = `Outcome uncertain: ${message}`;
        await this.record(run, "step.interrupted", { ...failureContext, automaticRetry: false, effectOutcome: "unknown" }, active.step.id, lease);
        run.status = "interrupted";
        await this.record(run, "run.interrupted", { ...failureContext, automaticRetry: false, effectOutcome: "unknown" }, undefined, lease);
      } else {
        run.status = "failed";
        await this.record(run, "run.failed", { ...failureContext, resumed: true, effectOutcome: "not_started" }, undefined, lease);
      }
    }
    await this.finalizeFailedRun(run, lease, signal);
    return run;
  }

  private async record(
    run: RunRecord,
    type: ExecutionEventType,
    payload?: Record<string, unknown>,
    stepId?: string,
    lease?: WorkerLease,
  ): Promise<void> {
    run.updatedAt = this.now().toISOString();
    if (!this.dependencies.store) return;
    const event: Omit<ExecutionEvent, "sequence"> = {
      id: this.createEventId(), runId: run.id,
      type, occurredAt: run.updatedAt,
      ...(stepId ? { stepId } : {}),
      ...(payload ? { payload } : {}),
    };
    await this.dependencies.store.appendRunEvent(run, event, lease);
  }

}
