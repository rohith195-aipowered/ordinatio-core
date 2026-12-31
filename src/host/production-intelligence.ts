import { Buffer } from "node:buffer";
import type { TenantSqlPool } from "../db/postgres-tenant-transaction.js";
import { PostgresIntelligenceUsageStore } from "../db/postgres-intelligence-usage-store.js";
import {
  BudgetedIntelligenceModelGateway,
  type IntelligenceBudgetPolicy,
  type IntelligenceModelAdapter,
} from "../intelligence/model-gateway.js";
import type { Environment } from "./production-host-config.js";

export interface ProductionIntelligenceOptions {
  pool: TenantSqlPool;
  tenantId: string;
  adapter: IntelligenceModelAdapter;
  /** Application-owned resolver. Its result must come from trusted tenant/principal policy, never founder input. */
  resolvePolicy(identity: { tenantId: string; principalId: string }): Promise<IntelligenceBudgetPolicy>;
  env: Environment;
}

export interface ProductionIntelligence {
  usageStore: PostgresIntelligenceUsageStore;
  gateway: BudgetedIntelligenceModelGateway;
}

/**
 * Compose the durable, tenant-scoped model gateway.
 * The encryption key is injected by the deployment secret manager as canonical base64.
 * No ephemeral fallback is permitted because it would make persisted checkpoints unreadable after restart.
 */
export function createProductionIntelligence(options: ProductionIntelligenceOptions): ProductionIntelligence {
  const encoded = options.env.ORDINATIO_INTELLIGENCE_CHECKPOINT_KEY?.trim();
  if (!encoded) {
    throw new Error("ORDINATIO_INTELLIGENCE_CHECKPOINT_KEY is required when production intelligence is enabled.");
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error("ORDINATIO_INTELLIGENCE_CHECKPOINT_KEY must be canonical base64.");
  }
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64") !== encoded) {
    key.fill(0);
    throw new Error("ORDINATIO_INTELLIGENCE_CHECKPOINT_KEY must decode to exactly 32 bytes.");
  }

  try {
    const usageStore = new PostgresIntelligenceUsageStore(options.pool, options.tenantId, key);
    const gateway = new BudgetedIntelligenceModelGateway(options.adapter, usageStore, options.resolvePolicy);
    return { usageStore, gateway };
  } finally {
    key.fill(0);
  }
}
