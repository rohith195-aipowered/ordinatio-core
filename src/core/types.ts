import type { ContextSnapshot } from "./business-context.js";
import type { EvidenceArtifact } from "./evidence.js";

export type RiskLevel = "low" | "medium" | "high";
export type RunStatus = "planned" | "awaiting_approval" | "running" | "succeeded" | "failed" | "rejected" | "interrupted";
export type StepStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "interrupted";

export interface Objective {
  /** Mandatory tenant boundary for every objective and derived execution. */
  tenantId: string;
  id: string;
  description: string;
  successCriteria: string[];
  constraints?: string[];
  requestedBy: string;
  context?: Record<string, unknown>;
  /** Immutable, tenant-authorized business facts used to interpret and execute this objective. */
  businessContext?: ContextSnapshot;
  /** Bounded, non-authoritative provenance supplied by trusted application services. */
  provenance?: Record<string, unknown>;
}
export interface PlannedStep {
  id: string;
  description: string;
  capability: string;
  /** Exact registered capability contract version when a registry is configured. */
  capabilityVersion?: string;
  input: Record<string, unknown>;
  dependsOn: string[];
  risk: RiskLevel;
  requiresApproval: boolean;
}
export interface ExecutionPlan { objectiveId: string; rationale: string; steps: PlannedStep[]; }
export interface UsageUnit {
  /** Provider-neutral, stable unit identifier, e.g. `tavily_api_credits`. */
  unit: string;
  /** Non-negative integer quantity reported by the provider. */
  quantity: number;
}

export interface CapabilityUsage {
  /** Provider-reported actual cost in USD microdollars; omitted means charge the reserved maximum. */
  costMicros: number;
  /** Optional provider-specific quantities; never interpreted as currency. */
  units?: UsageUnit[];
}

export interface CapabilityResult {
  output: Record<string, unknown>;
  summary: string;
  usage?: CapabilityUsage;
}
export interface Capability {
  id: string;
  description: string;
  execute(input: Record<string, unknown>, context: ExecutionContext): Promise<CapabilityResult>;
  /** Permissions required by this capability; policy grants must include every item. */
  requiredPermissions?: string[];
  /** Trusted capability metadata; planner-supplied step risk is not authoritative. */
  risk?: RiskLevel;
}
export interface ExecutionContext {
  objective: Objective;
  plan: ExecutionPlan;
  completedSteps: ReadonlyMap<string, CapabilityResult>;
  /** Stable across retries of the same logical step; pass through to external providers. */
  idempotencyKey: string;
  /** Aborted when the worker loses its execution lease; providers should stop promptly. */
  signal?: AbortSignal;
}
export interface StepRecord {
  step: PlannedStep;
  status: StepStatus;
  /** Explicit execution attempt; defaults to 1 and changes only after authorized reconciliation. */
  attempt?: number;
  result?: CapabilityResult;
  error?: string;
}
import type { ResourceBudgetBinding } from "./resource-budget.js";

export interface RunRecord {
  /** Persisted snapshot schema version; increment only with an explicit upgrader. */
  schemaVersion: 1;
  id: string;
  objective: Objective;
  plan: ExecutionPlan;
  status: RunStatus;
  steps: StepRecord[];
  createdAt: string;
  updatedAt: string;
  evaluation?: Evaluation;
  /** Immutable budget policy binding used for this run and every resumed attempt. */
  resourceBudget?: ResourceBudgetBinding;
}
export interface Evaluation {
  passed: boolean;
  satisfiedCriteria: string[];
  unmetCriteria: string[];
  explanation: string;
  /** Evidence artifacts the evaluator used to support each satisfied criterion. These are references, not proof of independent verification. */
  evidenceByCriterion?: Record<string, string[]>;
}
export type ExecutionEventType =
  | "run.created" | "run.awaiting_approval" | "run.approved" | "run.rejected"
  | "run.started" | "run.succeeded" | "run.failed" | "run.interrupted"
  | "step.started" | "step.succeeded" | "step.failed" | "step.skipped"
  | "step.interrupted" | "run.recovered" | "step.reconciled" | "step.retry_authorized"
  | "policy.allowed" | "policy.denied" | "evidence.recorded"
  | "budget.reserved" | "budget.settled" | "budget.exceeded"
  | "saga.compensation.started" | "saga.compensation.succeeded"
  | "saga.compensation.failed" | "saga.compensation.interrupted"
  | "saga.compensation.approved" | "saga.compensation.rejected"
  | "saga.compensation.reconciled" | "saga.compensation.retry_authorized"
  | "saga.started" | "saga.completed" | "saga.failed" | "saga.interrupted" | "saga.rejected"
  | "receipt.started" | "receipt.completed" | "receipt.uncertain" | "receipt.reconciled"
  | "slot.reserved" | "slot.activated" | "slot.quarantined" | "slot.released"
  | "recovery.started" | "recovery.blocked" | "recovery.completed"
  | "operator.reconciliation_recorded" | "operator.action_rejected" | "operator.saga_resume_requested";

export type ExecutionActorType = "runtime" | "worker" | "provider_adapter" | "operator" | "application";
export type ExecutionSubjectType = "run" | "step" | "receipt" | "slot" | "saga";
export interface ExecutionEventActor { type: ExecutionActorType; id?: string; }
export interface ExecutionEventSubject { type: ExecutionSubjectType; id: string; }
export interface ExecutionEventFencingContext {
  capabilityId?: string;
  capabilityVersion?: string;
  slotId?: string;
  fencingToken?: string;
  workerId?: string;
}

/** Versioned, tenant-scoped historical fact. Optional metadata preserves v0 caller compatibility. */
export interface ExecutionEvent {
  id: string;
  runId: string;
  sequence: number;
  type: ExecutionEventType;
  occurredAt: string;
  recordedAt?: string;
  schemaVersion?: 1;
  correlationId?: string;
  causationId?: string;
  actor?: ExecutionEventActor;
  subject?: ExecutionEventSubject;
  fencingContext?: ExecutionEventFencingContext;
  stepId?: string;
  payload?: Record<string, unknown>;
}
export interface Planner { createPlan(objective: Objective): Promise<ExecutionPlan>; }
export interface Evaluator {
  evaluate(objective: Objective, plan: ExecutionPlan, results: ReadonlyMap<string, CapabilityResult>, evidence?: readonly EvidenceArtifact[]): Promise<Evaluation>;
}
export type ApprovalGateResult = boolean | { approved: boolean; approverId: string };
export interface ApprovalGate { requestApproval(run: RunRecord, steps: PlannedStep[]): Promise<ApprovalGateResult>; }
