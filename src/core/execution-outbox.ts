import type { ExecutionEvent } from "./types.js";

/** A fenced, tenant-scoped claim for one durable journal event awaiting publication. */
export interface ExecutionOutboxClaim {
  tenantId: string;
  event: ExecutionEvent;
  workerId: string;
  leaseExpiresAt: string;
  claimGeneration: string;
}

/** Delivery bookkeeping only; it never changes execution state or journal history. */
export interface ExecutionOutboxStore {
  claimOutboxBatch(workerId: string, limit: number, leaseMs: number): Promise<ExecutionOutboxClaim[]>;
  acknowledgeOutbox(claim: ExecutionOutboxClaim): Promise<boolean>;
  retryOutbox(claim: ExecutionOutboxClaim, delayMs: number, safeError: string): Promise<boolean>;
}
