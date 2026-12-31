import type { BudgetedIntelligenceModelGateway } from "../intelligence/model-gateway.js";
import { GovernedObjectiveIntelligence } from "../intelligence/governed-objective-intelligence.js";
import type { BusinessContextSelection } from "../core/business-context.js";
import type { TenantContext } from "../core/tenant-identity.js";
import type { ReadyForObjectiveInterpretation } from "../intelligence/intent-contracts.js";
import { IntakeOrchestrator } from "../intelligence/intake-orchestrator.js";
import { IntakeClarificationCommands } from "../intelligence/intake-clarification-commands.js";
import { IntakeObjectiveReviewCommands } from "../intelligence/intake-objective-review-commands.js";
import { IntakeSubmissionReconciliationRuntime } from "../intelligence/intake-submission-reconciliation-runtime.js";
import { IntakeSubmissionReconciliationScheduler } from "../intelligence/intake-submission-reconciliation-scheduler.js";
import type { IntakePrincipal } from "../intelligence/intake-contracts.js";
import type { ProductionHost } from "./production-host.js";

export interface ProductionIntakeWorkflow {
  intelligence: GovernedObjectiveIntelligence;
  intake: IntakeOrchestrator;
  clarifications: IntakeClarificationCommands;
  review: IntakeObjectiveReviewCommands;
  reconciliation: IntakeSubmissionReconciliationRuntime;
  scheduler: IntakeSubmissionReconciliationScheduler;
}

export interface CreateProductionIntakeWorkflowOptions {
  production: Pick<ProductionHost, "host" | "stores" | "config" | "gateway">;
  /** Constructed with the durable PostgreSQL usage store and trusted budget policy. */
  gateway?: BudgetedIntelligenceModelGateway;
  /** Derived only from verified authentication middleware, never from a founder payload. */
  principal: IntakePrincipal;
  /**
   * Trusted application-owned fact selector. Required when Business Context is
   * enabled; it receives verified host identity and the governed interpretation,
   * never founder-supplied permissions or tenant authority.
   */
  selectContext?(input: {
    identity: TenantContext;
    interpretation: ReadyForObjectiveInterpretation;
  }): Promise<BusinessContextSelection>;
  /** Must be unique among active worker processes. Defaults to the production host worker ID. */
  reconciliationWorkerId?: string;
  reconciliationBatchSize?: number;
}

/**
 * Connects durable founder intake to the host's governed objective planner,
 * exact specialist catalogue, Business Context resolver, and Core execution runtime.
 *
 * This factory deliberately accepts a BudgetedIntelligenceModelGateway rather
 * than a raw model adapter: provider calls must pass through quota reservation,
 * timeout enforcement, usage settlement, and durable audit/checkpoint storage.
 */
export function createProductionIntakeWorkflow(
  options: CreateProductionIntakeWorkflowOptions,
): ProductionIntakeWorkflow {
  const { host, stores, config } = options.production;\n  const gateway = options.gateway ?? options.production.gateway;\n  if (!gateway) throw new Error("Production intake requires the production host budgeted intelligence gateway.");
  const { principal } = options;
  if (!principal || principal.tenantId !== host.context.tenantId ||
      principal.principalId !== host.context.principalId) {
    throw new Error("Intake principal must exactly match the verified production host tenant and principal.");
  }
  if (!host.catalogueVersion) {
    throw new Error("Production intake requires a configured specialist catalogue and trusted tenant enablement overlay.");
  }
  if (stores.intake.tenantId !== principal.tenantId ||
      stores.intakeReconciliation.tenantId !== principal.tenantId ||
      stores.execution.tenantId !== principal.tenantId) {
    throw new Error("Production intake stores must all match the verified host tenant.");
  }
  if (host.businessContextEnabled !== (stores.businessContext !== undefined)) {
    throw new Error("Production Business Context host configuration and durable store must be enabled together.");
  }
  if (stores.businessContext && stores.businessContext.tenantId !== principal.tenantId) {
    throw new Error("Production Business Context store must match the verified host tenant.");
  }
  if (host.businessContextEnabled && !options.selectContext) {
    throw new Error("Production Business Context requires a trusted selectContext adapter.");
  }
  if (!host.businessContextEnabled && options.selectContext) {
    throw new Error("A selectContext adapter cannot be configured while Business Context is disabled.");
  }

  const workerId = options.reconciliationWorkerId ?? config.workerId;
  if (!workerId.trim() || workerId.length > 200) {
    throw new Error("A valid reconciliation worker identity is required.");
  }

  const intelligence = new GovernedObjectiveIntelligence({
    host,
    gateway,
    ...(options.selectContext ? { selectContext: options.selectContext } : {}),
  });
  const intake = new IntakeOrchestrator({
    store: stores.intake,
    principal,
    intelligence,
  });
  const clarifications = new IntakeClarificationCommands(stores.intake, principal, intake);
  const review = new IntakeObjectiveReviewCommands(stores.intake, principal, intelligence);

  const reconciliation = new IntakeSubmissionReconciliationRuntime({
    intakeStore: stores.intake,
    reconciliationStore: stores.intakeReconciliation,
    intelligence,
    workerId,
    lookup: {
      async findByObjectiveIdentity(identity) {
        const result = await stores.execution.getRunByObjectiveIdentity(identity);
        if (result.outcome === "absent") return { status: "absent", authoritative: true };
        if (result.outcome === "conflict") return { status: "conflict", reasonCode: result.reason };
        return {
          status: "found",
          runId: result.run.id,
          tenantId: result.run.objective.tenantId,
          principalId: result.run.objective.requestedBy,
          objectiveId: result.run.objective.id,
        };
      },
    },
  });
  const scheduler = new IntakeSubmissionReconciliationScheduler({
    store: stores.intakeReconciliation,
    runtime: reconciliation,
    ...(options.reconciliationBatchSize === undefined ? {} : { batchSize: options.reconciliationBatchSize }),
  });

  return { intelligence, intake, clarifications, review, reconciliation, scheduler };
}