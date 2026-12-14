export type IntelligenceModelOperation =
  | "interpret_intent"
  | "compose_objective"
  | "propose_plan";

export type IntelligenceCallOutcome =
  | "succeeded"
  | "provider_error"
  | "timed_out"
  | "invalid_output"
  | "budget_overrun";

export interface IntelligenceRequestReservation {
  tenantId: string;
  principalId: string;
  correlationId: string;
  requestId: string;
  operation: IntelligenceModelOperation;
  provider: string;
  model: string;
  promptVersion: string;
  windowId: string;
  policyId: string;
  policyVersion: string;
  requestHash: string;
  inputBytes: number;
  reservedCostMicros: number;
  maxRequests: number;
  maxCostMicros: number;
  tenantMaxRequests: number;
  tenantMaxCostMicros: number;
  createdAt: string;
}

export interface IntelligenceRequestSettlement {
  tenantId: string;
  principalId: string;
  requestId: string;
  outcome: IntelligenceCallOutcome;
  actualCostMicros: number;
  outputHash?: string;
  outputBytes?: number;
  inputTokens?: number;
  outputTokens?: number;
  completedAt: string;
}

export interface IntelligenceUsageStore {
  /** Atomically reserve request quota and spend before the provider is invoked. */
  reserve(request: IntelligenceRequestReservation): Promise<void>;
  /** Settle once; implementations must preserve the reservation if settlement fails. */
  settle(request: IntelligenceRequestSettlement): Promise<void>;
}

export interface IntelligenceAuditEvent {
  event: "request_reserved" | "request_settled";
  tenantId: string;
  principalId: string;
  correlationId: string;
  requestId: string;
  operation: IntelligenceModelOperation;
  provider: string;
  model: string;
  promptVersion: string;
  requestHash: string;
  inputBytes: number;
  reservedCostMicros: number;
  outcome?: IntelligenceCallOutcome;
  actualCostMicros?: number;
  outputHash?: string;
  outputBytes?: number;
  inputTokens?: number;
  outputTokens?: number;
  recordedAt: string;
}
