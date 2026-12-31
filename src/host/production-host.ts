import { Pool } from "pg";
import type { PoolConfig } from "pg";
import type { ReferenceHostOptions } from "../examples/reference-host.js";
import { createReferenceHost } from "../examples/reference-host.js";
import { resolveTenantContext } from "../core/tenant-identity.js";
import { PostgresExecutionStore } from "../db/postgres-execution-store.js";
import { PostgresBusinessContextStore } from "../db/postgres-business-context-store.js";
import { PostgresResourceBudgetStore } from "../db/postgres-resource-budget-store.js";
import { PostgresCapabilityAdmissionStore } from "../db/postgres-capability-admission-store.js";
import { PostgresCapabilityConcurrencyStore } from "../db/postgres-capability-concurrency-store.js";
import { PostgresEvidenceStore } from "../db/postgres-evidence-store.js";
import { PostgresIntakeSessionStore } from "../db/postgres-intake-session-store.js";
import { PostgresIntakeSubmissionReconciliationStore } from "../db/postgres-intake-submission-reconciliation-store.js";
import type { IntelligenceBudgetPolicy, IntelligenceModelAdapter, BudgetedIntelligenceModelGateway } from "../intelligence/model-gateway.js";
import { PostgresIntelligenceUsageStore } from "../db/postgres-intelligence-usage-store.js";
import { createProductionIntelligence } from "./production-intelligence.js";
import { loadProductionHostConfig, toPostgresPoolConfig, type Environment, type ProductionHostConfig } from "./production-host-config.js";

export type ProductionHostOptions = Omit<
  ReferenceHostOptions,
  "workerId" | "createStore" | "resourceBudgetStore" | "capabilityAdmissionStore" |
  "capabilityConcurrencyStore" | "businessContextStore"
> & {
  /** Enable durable Business Context only when the application has onboarded its facts and permissions. */
  enableBusinessContext?: boolean;
};

export interface ProductionHostStores {
  execution: PostgresExecutionStore;
  resourceBudget: PostgresResourceBudgetStore;
  capabilityAdmission: PostgresCapabilityAdmissionStore;
  capabilityConcurrency: PostgresCapabilityConcurrencyStore;
  evidence: PostgresEvidenceStore;
  intake: PostgresIntakeSessionStore;
  intakeReconciliation: PostgresIntakeSubmissionReconciliationStore;
  businessContext?: PostgresBusinessContextStore;
  intelligenceUsage?: PostgresIntelligenceUsageStore;
}

export interface ProductionHost {
  host: ReturnType<typeof createReferenceHost>;
  stores: ProductionHostStores;
  config: Omit<ProductionHostConfig, "databaseUrl">;
  /** Closes the pool; safe to call more than once. */
  gateway?: BudgetedIntelligenceModelGateway;
  /** Closes the pool; safe to call more than once. */
  close(): Promise<void>;
}

export interface StartProductionHostOptions extends ProductionHostOptions {
  /** Trusted application-owned provider adapter and tenant/principal budget resolver. */
  intelligenceModel?: {
    adapter: IntelligenceModelAdapter;
    resolvePolicy(identity: { tenantId: string; principalId: string }): Promise<IntelligenceBudgetPolicy>;
  };
  env?: Environment;
  /** Test seam; production callers should omit this and use the validated pg.Pool config. */
  poolFactory?: (config: PoolConfig) => Pool;
}

/**
 * Compose all tenant-bound PostgreSQL adapters and the governed Core host.
 * Authentication claims and authorization/policy adapters must already be
 * verified application inputs; this function never derives identity from env
 * variables, request payloads, or database records.
 */
export async function startProductionHost(options: StartProductionHostOptions): Promise<ProductionHost> {
  const config = loadProductionHostConfig(options.env ?? process.env);
  // Reject unverified tenant selection before allocating a database connection.
  const context = resolveTenantContext(options.identity, options.tenantId);
  if ((options.businessContextPermissions || options.businessContextSelection) && !options.enableBusinessContext) {
    throw new Error("Business Context callbacks require enableBusinessContext=true.");
  }

  const poolConfig = toPostgresPoolConfig(config);
  const pool = options.poolFactory ? options.poolFactory(poolConfig) : new Pool(poolConfig);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await pool.end();
  };

  try {
    await pool.query("SELECT 1");
    const tenantId = context.tenantId;
    const execution = new PostgresExecutionStore(pool, tenantId);
    const resourceBudget = new PostgresResourceBudgetStore(pool, tenantId);
    const capabilityAdmission = new PostgresCapabilityAdmissionStore(pool, tenantId);
    const capabilityConcurrency = new PostgresCapabilityConcurrencyStore(pool, tenantId);
    const evidence = new PostgresEvidenceStore(pool, tenantId);
    const intake = new PostgresIntakeSessionStore(pool, tenantId);
    const intakeReconciliation = new PostgresIntakeSubmissionReconciliationStore(pool, tenantId);
    const businessContext = options.enableBusinessContext
      ? new PostgresBusinessContextStore(pool, tenantId)
      : undefined;

    const {
      env: _env,
      poolFactory: _poolFactory,
      enableBusinessContext: _enableBusinessContext,
      intelligenceModel: _intelligenceModel,
      ...referenceOptions
    } = options;

    const intelligence = options.intelligenceModel
      ? createProductionIntelligence({
          pool,
          tenantId,
          adapter: options.intelligenceModel.adapter,
          resolvePolicy: options.intelligenceModel.resolvePolicy,
          env: options.env ?? process.env,
        })
      : undefined;

    const host = createReferenceHost({
      ...referenceOptions,
      workerId: config.workerId,
      createStore: () => execution,
      resourceBudgetStore: resourceBudget,
      capabilityAdmissionStore: capabilityAdmission,
      capabilityConcurrencyStore: capabilityConcurrency,
      ...(businessContext ? { businessContextStore: businessContext } : {}),
    });

    // Startup recovery completes before the production host is returned to the caller.
    await host.start();
    const { databaseUrl: _databaseUrl, ...publicConfig } = config;
    return {
      host,
      config: publicConfig,
      stores: {
        execution,
        resourceBudget,
        capabilityAdmission,
        capabilityConcurrency,
        evidence,
        intake,
        intakeReconciliation,
        ...(businessContext ? { businessContext } : {}),
        ...(intelligence ? { intelligenceUsage: intelligence.usageStore } : {}),
      },
      ...(intelligence ? { gateway: intelligence.gateway } : {}),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
