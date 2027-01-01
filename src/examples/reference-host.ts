import type { CapabilityRegistration } from "../core/capability-registry.js";
import type { CapabilityAdmissionStore, CapabilityAvailability } from "../core/capability-admission.js";
import type { CapabilityConcurrencyStore } from "../core/capability-concurrency.js";
import { BusinessContextResolver, validateBusinessContextSelection } from "../core/business-context.js";
import type { ContextSnapshot } from "../core/business-context.js";
import type { BusinessContextSelection, BusinessContextStore } from "../core/business-context.js";
import type { ResourceBudgetStore, ResourceBudgetBinding } from "../core/resource-budget.js";
import type { ExecutionStore } from "../core/execution-store.js";
import {
  reconcileInterruptedCompensation,
  reconcileInterruptedStep,
  resumeSagaCompensation,
  type CompensationReconciliationRequest,
  type ReconciliationRequest,
} from "../core/control-plane.js";
import type { SagaCompensationResult } from "../core/saga.js";
import { Orchestrator } from "../core/orchestrator.js";
import type { PolicyEngine } from "../core/policy.js";
import { TenantExecutionStore } from "../core/tenant-execution-store.js";
import type { TenantContext, VerifiedIdentity } from "../core/tenant-identity.js";
import { resolveTenantContext } from "../core/tenant-identity.js";
import type {
  ApprovalGate,
  Evaluator,
  Objective,
  Planner,
  RunRecord,
} from "../core/types.js";
import { CapabilityRegistry } from "../core/capability-registry.js";
import { assessIntelligencePlanFeasibility } from "../intelligence/plan-feasibility.js";
import { validateSpecialistEnablement, type SpecialistCatalogue, type SpecialistIdentity } from "../intelligence/specialist-catalogue.js";
import { SpecialistRegistry } from "../intelligence/specialist-registry.js";
import type { SpecialistContract } from "../intelligence/specialist-contract.js";
import type { FeasibleIntelligencePlan } from "../intelligence/plan-feasibility.js";
import { WorkerRuntime } from "../core/worker-runtime.js";
import type { SagaRecoveryOutcome } from "../core/recovery.js";

export interface ReferenceHostOptions {
  /** Claims created by trusted authentication middleware after token verification. */
  identity: VerifiedIdentity;
  /** Requested tenant; membership is checked against the verified identity. */
  tenantId: string;
  /** Application-owned worker identity, unique per running worker process. */
  workerId: string;
  /** Construct the backing store only after the trusted tenant context is resolved. */
  createStore(tenantId: string): ExecutionStore;
  /** Optional tenant-bound authoritative Business Context store. */
  businessContextStore?: BusinessContextStore;
  /** Trusted authorization adapter; omitted permissions default to least privilege. */
  businessContextPermissions?(context: TenantContext): Promise<string[]>;
  /**
   * Optional trusted intent-aware selector. It receives verified identity and
   * the objective draft; objective text/context remain untrusted content.
   */
  businessContextSelection?(context: TenantContext, objective: Objective): Promise<BusinessContextSelection>;
  /** Optional tenant-bound durable budget ledger. */
  resourceBudgetStore?: ResourceBudgetStore & { tenantId?: string };
  /** Trusted per-tenant budget policy; tenantBudgetId identifies its billing window. */
  resourceBudgetPolicy?(context: TenantContext): Promise<ResourceBudgetBinding>;
  /** Durable tenant-bound rate admission ledger, required by rate-limited capabilities. */
  capabilityAdmissionStore?: CapabilityAdmissionStore & { readonly tenantId: string };
  /** Durable tenant-bound capability slot and atomic receipt lifecycle. */
  capabilityConcurrencyStore?: CapabilityConcurrencyStore & { readonly tenantId: string };
  /** Trusted operational availability resolver; degraded remains executable, disabled/unavailable fail closed. */
  capabilityAvailability?(context: TenantContext, capability: import("../core/types.js").Capability): Promise<CapabilityAvailability>;
  capabilities: CapabilityRegistration[];
  /** Static application routing catalogue; required together with enabledSpecialists. */
  specialistCatalogue?: SpecialistCatalogue;
  /** Trusted tenant enablement overlay; never model supplied. */
  enabledSpecialists?: readonly SpecialistIdentity[];
  /** Optional GAP-016 contracts; when supplied, every catalogue identity must have one. */
  specialistContracts?: readonly SpecialistContract[];
  planner: Planner;
  evaluator: Evaluator;
  policyEngine: PolicyEngine;
  approvalGate: ApprovalGate;
  /** Must consult the application's authorization source, not request-body fields. */
  authorizeOperator(context: TenantContext): Promise<boolean>;
  leaseDurationMs?: number;
}

export type ObjectiveSubmission = Omit<Objective, "tenantId" | "requestedBy" | "businessContext">;

export interface ReferenceHostStartup {
  recoveredRuns: RunRecord[];
  sagaRecovery: SagaRecoveryOutcome[];
}

/**
 * Thin application composition root for ORDINATIO Core.
 *
 * The host owns authentication integration, tenant selection, capability
 * implementations, policy/approval adapters, and infrastructure construction.
 * The runtime remains authoritative for planning validation, policy, approval,
 * durable execution, leases, recovery, receipts, and event history.
 */
export function createReferenceHost(options: ReferenceHostOptions) {
  if (!options.workerId.trim()) throw new Error("workerId is required.");

  const context = resolveTenantContext(options.identity, options.tenantId);
  const backingStore = options.createStore(context.tenantId);
  const store = new TenantExecutionStore(context.tenantId, backingStore);
  if (options.businessContextSelection && !options.businessContextStore) {
    throw new Error("A tenant-bound Business Context store is required when intent-aware selection is enabled.");
  }
  if (options.businessContextStore && options.businessContextStore.tenantId !== context.tenantId) {
    throw new Error("Business Context store tenant does not match the verified host tenant.");
  }
  if (options.resourceBudgetStore?.tenantId && options.resourceBudgetStore.tenantId !== context.tenantId) {
    throw new Error("Resource budget store tenant does not match the verified host tenant.");
  }
  if (options.resourceBudgetPolicy && !options.resourceBudgetStore) {
    throw new Error("A tenant-bound ResourceBudgetStore is required when resource budget policies are enabled.");
  }
  if (options.capabilityConcurrencyStore && options.capabilityConcurrencyStore.tenantId !== context.tenantId) {
    throw new Error("Capability concurrency store tenant does not match the verified host tenant.");
  }
  if (options.capabilities.some((capability) => capability.concurrencyLimit) && !options.capabilityConcurrencyStore) {
    throw new Error("A tenant-bound durable CapabilityConcurrencyStore is required by concurrency-limited capabilities.");
  }
  if (options.capabilityAdmissionStore && options.capabilityAdmissionStore.tenantId !== context.tenantId) {
    throw new Error("Capability admission store tenant does not match the verified host tenant.");
  }
  if (options.capabilities.some((capability) => capability.rateLimit) && !options.capabilityAdmissionStore) {
    throw new Error("A tenant-bound durable CapabilityAdmissionStore is required when capability rate limits are enabled.");
  }
  if ((options.specialistCatalogue === undefined) !== (options.enabledSpecialists === undefined)) {
    throw new Error("Specialist catalogue and trusted enabled-specialist overlay must be configured together.");
  }
  if (options.specialistContracts && (!options.specialistCatalogue || !options.enabledSpecialists)) {
    throw new Error("Specialist contracts require a specialist catalogue and trusted tenant enablement overlay.");
  }
  // Capture and freeze trusted enablement at host construction; callers cannot mutate
  // the tenant's specialist authorization overlay after validation.
  const specialistCatalogue = options.specialistCatalogue;
  const enabledSpecialists = options.enabledSpecialists
    ? Object.freeze(options.enabledSpecialists.map((identity) => Object.freeze({
        specialistId: identity.specialistId,
        specialistVersion: identity.specialistVersion,
      })))
    : undefined;
  if (specialistCatalogue && enabledSpecialists) {
    validateSpecialistEnablement(specialistCatalogue, enabledSpecialists);
  }
  const businessContextEnabled = options.businessContextStore !== undefined;
  const registry = new CapabilityRegistry(options.capabilities);
  const specialistRegistry = options.specialistContracts && specialistCatalogue && enabledSpecialists
    ? new SpecialistRegistry({
        catalogue: specialistCatalogue,
        capabilityRegistry: registry,
        contracts: options.specialistContracts,
        enabledSpecialists,
      })
    : undefined;
  const businessContextResolver = options.businessContextStore
    ? new BusinessContextResolver(options.businessContextStore)
    : undefined;
  const orchestrator = new Orchestrator({
    planner: options.planner,
    evaluator: options.evaluator,
    capabilityRegistry: registry,
    policyEngine: options.policyEngine,
    approvalGate: options.approvalGate,
    store,
    ...(options.capabilityAdmissionStore ? { capabilityAdmissionStore: options.capabilityAdmissionStore } : {}),
    ...(options.capabilityConcurrencyStore ? { capabilityConcurrencyStore: options.capabilityConcurrencyStore } : {}),
    ...(options.capabilityAvailability ? { capabilityAvailability: async (tenantId: string, capability: import("../core/types.js").Capability) => {
      if (tenantId !== context.tenantId) throw new Error("Capability availability tenant mismatch.");
      return options.capabilityAvailability!(context, capability);
    } } : {}),
    ...(businessContextResolver ? {
      businessContextResolver,
      businessContextPermissions: async () => options.businessContextPermissions
        ? options.businessContextPermissions(context)
        : [],
      ...(options.businessContextSelection ? {
        businessContextSelection: async (objective: Objective) =>
          options.businessContextSelection!(context, objective),
      } : {}),
    } : {}),
    ...(options.resourceBudgetStore && options.resourceBudgetPolicy ? {
      resourceBudgetStore: options.resourceBudgetStore,
      resourceBudgetPolicy: async () => options.resourceBudgetPolicy!(context),
    } : {}),
  });
  const worker = new WorkerRuntime({
    store,
    workerId: options.workerId,
    ...(options.capabilityAdmissionStore ? { capabilityAdmissionStore: options.capabilityAdmissionStore } : {}),
    ...(options.capabilityConcurrencyStore ? { capabilityConcurrencyStore: options.capabilityConcurrencyStore } : {}),
    ...(options.capabilityAvailability ? { capabilityAvailability: async (tenantId: string, capability: import("../core/capability-registry.js").CapabilityRegistration) => {
      if (tenantId !== context.tenantId) throw new Error("Capability availability tenant mismatch.");
      return options.capabilityAvailability!(context, capability);
    } } : {}),
    ...(options.leaseDurationMs !== undefined ? { leaseDurationMs: options.leaseDurationMs } : {}),
  });

  let started = false;

  const assertStarted = () => {
    if (!started) throw new Error("Reference host has not completed startup recovery. Call start() first.");
  };

  const assertOperator = async () => {
    if (!(await options.authorizeOperator(context))) {
      throw new Error("Authenticated principal is not authorized for operator control-plane actions.");
    }
  };

  return {
    context,
    operatorSagaResumeDependencies: {
      registry,
      policyEngine: options.policyEngine,
      approvalGate: options.approvalGate,
      ...(options.leaseDurationMs !== undefined ? { leaseMs: options.leaseDurationMs } : {}),
      ...(options.capabilityAdmissionStore ? { capabilityAdmissionStore: options.capabilityAdmissionStore } : {}),
      ...(options.capabilityConcurrencyStore ? { capabilityConcurrencyStore: options.capabilityConcurrencyStore } : {}),
      ...(options.capabilityAvailability ? { capabilityAvailability: async (tenantId: string, capability: import("../core/capability-registry.js").CapabilityRegistration) => {
        if (tenantId !== context.tenantId) throw new Error("Capability availability tenant mismatch.");
        return options.capabilityAvailability!(context, capability);
      } } : {}),
    },
    businessContextEnabled,
    ...(specialistCatalogue ? { catalogueVersion: specialistCatalogue.version } : {}),

    /** Run forward and saga recovery before accepting new work or claiming runs. */
    async start(): Promise<ReferenceHostStartup> {
      if (started) throw new Error("Reference host has already been started.");
      const recoveredRuns = await worker.recoverRunsOnStartup();
      const sagaRecovery = await worker.recoverSagasOnStartup({
        registry,
        policyEngine: options.policyEngine,
        approvalGate: options.approvalGate,
      });
      started = true;
      return { recoveredRuns, sagaRecovery };
    },

    /** Tenant and principal are injected from verified identity, never caller payload. */
    async submit(submission: ObjectiveSubmission): Promise<RunRecord> {
      assertStarted();
      // Strip any runtime-supplied snapshot even if an untyped caller bypasses ObjectiveSubmission.
      const { businessContext: _untrustedSnapshot, ...safeSubmission } = submission as ObjectiveSubmission & { businessContext?: unknown };
      const objective: Objective = {
        ...safeSubmission,
        tenantId: context.tenantId,
        requestedBy: context.principalId,
      };
      return orchestrator.run(objective);
    },

    /**
     * Submit a prevalidated application-layer plan without invoking the host's
     * default planner. Tenant/principal and context snapshot remain host-owned;
     * Core revalidates the plan and applies every execution governance control.
     */
    /** Deterministically validate an untrusted proposal against this host's exact registry. */
    assessPlan(
      proposal: unknown,
      expectedObjectiveId: string,
      expectedCriteria?: readonly string[],
    ): FeasibleIntelligencePlan {
      assertStarted();
      if (!specialistCatalogue || !enabledSpecialists) {
        throw new Error("A specialist catalogue and trusted tenant enablement overlay are required for governed plan assessment.");
      }
      return assessIntelligencePlanFeasibility({
        proposal,
        expectedObjectiveId,
        catalogue: specialistCatalogue,
        capabilityRegistry: registry,
        enabledSpecialists,
        ...(specialistRegistry ? { specialistRegistry } : {}),
        ...(expectedCriteria ? { expectedCriteria } : {}),
      });
    },

    async previewBusinessContext(selection: BusinessContextSelection): Promise<ContextSnapshot> {
      assertStarted();
      if (!businessContextResolver) {
        throw new Error("Business Context preview requires a configured tenant-bound Business Context store.");
      }
      const validated = validateBusinessContextSelection(selection);
      const permissions = options.businessContextPermissions
        ? await options.businessContextPermissions(context)
        : [];
      return businessContextResolver.preview({
        ...validated,
        permissions,
        includeProposed: false,
      });
    },

    async submitPlanned(
      submission: ObjectiveSubmission,
      plan: import("../core/types.js").ExecutionPlan,
      selection?: BusinessContextSelection,
      expectedContextFactsHash?: string,
    ): Promise<RunRecord> {
      assertStarted();
      const { businessContext: _untrustedSnapshot, ...safeSubmission } =
        submission as ObjectiveSubmission & { businessContext?: unknown };
      const objective: Objective = {
        ...safeSubmission,
        tenantId: context.tenantId,
        requestedBy: context.principalId,
      };
      return orchestrator.runWithPlan(objective, plan, selection, expectedContextFactsHash);
    },

    /** Claim and resume one eligible interrupted run; null means no work is ready. */
    async executeNext(): Promise<RunRecord | null> {
      assertStarted();
      const claim = await worker.claimNext();
      if (!claim) return null;
      return worker.executeClaim(claim, orchestrator);
    },

    /** Explicitly reconcile an uncertain forward step as an authorized operator. */
    async reconcileStep(
      request: Omit<ReconciliationRequest, "operatorId">,
    ): Promise<RunRecord> {
      assertStarted();
      await assertOperator();
      return reconcileInterruptedStep(store, {
        ...request,
        operatorId: context.principalId,
      });
    },

    /** Reconcile an uncertain compensation receipt as an authorized operator. */
    async reconcileCompensation(
      request: Omit<CompensationReconciliationRequest, "operatorId">,
    ): Promise<void> {
      assertStarted();
      await assertOperator();
      return reconcileInterruptedCompensation(store, {
        ...request,
        operatorId: context.principalId,
      });
    },

    /** Resume a saga after operator reconciliation or a durable admission-only block. */
    async resumeCompensation(runId: string): Promise<SagaCompensationResult> {
      assertStarted();
      await assertOperator();
      return resumeSagaCompensation(
        store,
        { runId, workerId: options.workerId, operatorId: context.principalId },
        {
          registry,
          policyEngine: options.policyEngine,
          approvalGate: options.approvalGate,
          ...(options.leaseDurationMs !== undefined ? { leaseMs: options.leaseDurationMs } : {}),
          ...(options.capabilityAdmissionStore ? { capabilityAdmissionStore: options.capabilityAdmissionStore } : {}),
          ...(options.capabilityConcurrencyStore ? { capabilityConcurrencyStore: options.capabilityConcurrencyStore } : {}),
          ...(options.capabilityAvailability ? { capabilityAvailability: async (tenantId: string, capability: import("../core/capability-registry.js").CapabilityRegistration) => {
            if (tenantId !== context.tenantId) throw new Error("Capability availability tenant mismatch.");
            return options.capabilityAvailability!(context, capability);
          } } : {}),
        },
      );
    },

    /** Read a tenant-owned run and its ordered event journal for UI/observability. */
    async inspect(runId: string): Promise<{ run: RunRecord; events: Awaited<ReturnType<typeof store.listEvents>> } | null> {
      const run = await store.getRun(runId);
      if (!run) return null;
      return { run, events: await store.listEvents(runId) };
    },
  };
}
