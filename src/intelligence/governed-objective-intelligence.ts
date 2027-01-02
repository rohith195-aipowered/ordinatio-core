import { randomUUID } from "node:crypto";
import { canonicalJson, cloneAndFreezeJson } from "../core/plan-validator.js";
import type { ExecutionPlan } from "../core/types.js";
import type { TenantContext } from "../core/tenant-identity.js";
import {
  BusinessContextChangedError,
  hashBusinessContextContent,
  validateBusinessContextSelection,
  type ContextSnapshot,
} from "../core/business-context.js";
import type { BusinessContextSelection, BusinessFact } from "../core/business-context.js";
import type { RunRecord } from "../core/types.js";
import type { ObjectiveSubmission } from "../examples/reference-host.js";
import {
  parseIntentInterpretation,
  validateFounderIntentRequest,
} from "./intent-validation.js";
import type {
  FounderIntentRequest,
  IntentInterpretation,
  ReadyForObjectiveInterpretation,
} from "./intent-contracts.js";
import type {
  BudgetedIntelligenceModelGateway,
  IntelligenceModelOperation,
} from "./model-gateway.js";
import { deriveIntelligenceRequestId } from "./model-gateway.js";
import type { FeasibleIntelligencePlan } from "./plan-feasibility.js";

export interface IntentConversationTurn {
  role: "user" | "assistant";
  content: string;
}

export interface GovernedObjectiveDraft {
  description: string;
  successCriteria: string[];
  constraints?: string[];
  context?: Record<string, unknown>;
}

export interface GovernedObjectiveHost {
  readonly context: TenantContext;
  readonly businessContextEnabled: boolean;
  readonly catalogueVersion?: string;
  assessPlan(
    proposal: unknown,
    expectedObjectiveId: string,
    expectedCriteria?: readonly string[],
  ): FeasibleIntelligencePlan;
  previewBusinessContext(selection: BusinessContextSelection): Promise<ContextSnapshot>;
  submitPlanned(
    submission: ObjectiveSubmission,
    plan: ExecutionPlan,
    selection?: BusinessContextSelection,
    expectedContextFactsHash?: string,
  ): Promise<RunRecord>;
}

export interface GovernedObjectiveIntelligenceOptions {
  host: GovernedObjectiveHost;
  gateway: BudgetedIntelligenceModelGateway;
  /** Trusted intent-aware selector; returned fact IDs and values are rechecked by Core before snapshot persistence. */
  selectContext?(input: {
    identity: TenantContext;
    interpretation: ReadyForObjectiveInterpretation;
  }): Promise<BusinessContextSelection>;
  createId?: () => string;
}

export interface GovernedModelAuditReference {
  operation: IntelligenceModelOperation;
  requestId: string;
  provider: string;
  model: string;
  requestHash: string;
  resultHash: string;
}

export type GovernedInterpretationResult =
  | { status: "interpreted"; correlationId: string; interpretation: IntentInterpretation; audit: GovernedModelAuditReference[] }
  | { status: "blocked"; correlationId: string; reason: string; audit: GovernedModelAuditReference[] };

export type GovernedPlanningDiagnosticCode =
  | "malformed_proposal"
  | "unsupported_assignment"
  | "capability_input_mismatch"
  | "missing_dependency"
  | "dependency_cycle"
  | "missing_evidence"
  | "uncovered_success_criteria"
  | "unconfirmed_assumption"
  | "infeasible_plan";

export interface GovernedPlanningDiagnostic {
  code: GovernedPlanningDiagnosticCode;
  message: string;
}

export type GovernedObjectiveResult =
  | {
      status: "needs_clarification";
      correlationId: string;
      interpretation: Extract<IntentInterpretation, { status: "needs_clarification" }>;
      audit: GovernedModelAuditReference[];
    }
  | {
      status: "blocked";
      correlationId: string;
      stage: "interpretation" | "objective_composition" | "context_selection" | "planning" | "feasibility" | "core_submission";
      reason: string;
      diagnostic?: GovernedPlanningDiagnostic;
      audit: GovernedModelAuditReference[];
    }
  | {
      status: "submitted";
      correlationId: string;
      objectiveId: string;
      catalogueVersion: string;
      run: RunRecord;
      assignments: FeasibleIntelligencePlan["assignments"];
      assumptions: FeasibleIntelligencePlan["assumptions"];
      unresolvedRisks: string[];
      contextSelection?: BusinessContextSelection;
      contextFactsHash?: string;
      audit: GovernedModelAuditReference[];
    };

function requireString(value: unknown, label: string, max = 4_096): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${label} must be a non-empty string no longer than ${max} characters.`);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateStringArray(value: unknown, label: string, maximum: number): asserts value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maximum ||
      value.some((item) => typeof item !== "string" || !item.trim() || item.length > 2_000) ||
      new Set(value).size !== value.length) {
    throw new Error(`${label} must contain between 1 and ${maximum} unique non-empty strings.`);
  }
}

function projectBusinessContextFacts(facts: readonly BusinessFact[]): Record<string, unknown>[] {
  return facts.map((fact) => ({
    id: fact.id,
    entityType: fact.entityType,
    entityId: fact.entityId,
    key: fact.key,
    version: fact.version,
    value: fact.value,
    sourceType: fact.source.type,
  }));
}

function validateHistory(value: readonly IntentConversationTurn[] | undefined): IntentConversationTurn[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 50) throw new Error("Conversation history must contain at most 50 turns.");
  canonicalJson(value);
  let totalBytes = 0;
  const history = value.map((turn, index) => {
    if (!isPlainRecord(turn) || Object.keys(turn).some((key) => key !== "role" && key !== "content")) {
      throw new Error(`Conversation history turn ${index} has an invalid shape.`);
    }
    if (turn.role !== "user" && turn.role !== "assistant") throw new Error(`Conversation history turn ${index} has an invalid role.`);
    requireString(turn.content, `Conversation history turn ${index}.content`, 20_000);
    totalBytes += Buffer.byteLength(turn.content, "utf8");
    return { role: turn.role as "user" | "assistant", content: turn.content };
  });
  if (totalBytes > 64 * 1024) throw new Error("Conversation history exceeds the 64 KiB limit.");
  return history;
}

function validateObjectiveDraft(value: unknown): GovernedObjectiveDraft {
  if (!isPlainRecord(value)) throw new Error("Objective draft must be a plain JSON object.");
  canonicalJson(value);
  const allowed = new Set(["description", "successCriteria", "constraints", "context"]);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length) throw new Error(`Objective draft contains unsupported fields: ${unknown.join(", ")}.`);
  requireString(value.description, "Objective draft description");
  validateStringArray(value.successCriteria, "Objective draft successCriteria", 50);
  if (value.constraints !== undefined) {
    if (!Array.isArray(value.constraints) || value.constraints.length > 50 ||
        value.constraints.some((item) => typeof item !== "string" || !item.trim() || item.length > 2_000)) {
      throw new Error("Objective draft constraints must contain at most 50 non-empty strings.");
    }
  }
  if (value.context !== undefined) {
    if (!isPlainRecord(value.context)) throw new Error("Objective draft context must be a plain JSON object.");
    if (Buffer.byteLength(canonicalJson(value.context), "utf8") > 32 * 1024) {
      throw new Error("Objective draft context exceeds the 32 KiB limit.");
    }
  }
  return cloneAndFreezeJson(value) as unknown as GovernedObjectiveDraft;
}

export function classifyGovernedPlanningDiagnostic(error: unknown): GovernedPlanningDiagnostic {
  const detail = error instanceof Error ? error.message : "";
  const normalized = detail.toLowerCase();
  if (/requires confirmation|requiresconfirmation/.test(normalized)) {
    return { code: "unconfirmed_assumption", message: "The proposed plan relies on an assumption that requires founder confirmation." };
  }
  if (/dependency cycle/.test(normalized)) {
    return { code: "dependency_cycle", message: "The proposed task dependencies contain a cycle. Revise the task order." };
  }
  if (/depends on unknown task|unknown task/.test(normalized)) {
    return { code: "missing_dependency", message: "A task depends on a task that is not present in the proposed plan." };
  }
  if (/expectedevidence|evidence expectation/.test(normalized)) {
    return { code: "missing_evidence", message: "One or more tasks do not define the evidence needed to assess their result." };
  }
  if (/do not cover objective success criteria|unknown objective criterion/.test(normalized)) {
    return { code: "uncovered_success_criteria", message: "The proposed tasks do not cover every objective success criterion." };
  }
  if (/input.*schema|schema.*input|does not match.*schema|invalid.*input/.test(normalized)) {
    return { code: "capability_input_mismatch", message: "A task's input does not match the registered capability contract." };
  }
  if (/not enabled|not present in catalogue|not bound to capability|not registered|planning_only/.test(normalized)) {
    return { code: "unsupported_assignment", message: "A proposed specialist or capability is unavailable or not enabled for this objective." };
  }
  if (/must be|unsupported fields|invalid|plain object|schemaVersion/.test(normalized)) {
    return { code: "malformed_proposal", message: "The proposed execution plan does not match the required planning contract." };
  }
  return { code: "infeasible_plan", message: "The proposed plan could not pass trusted feasibility checks." };
}

function blocked(
  correlationId: string,
  stage: Extract<GovernedObjectiveResult, { status: "blocked" }>["stage"],
  error: unknown,
  audit: GovernedModelAuditReference[],
): GovernedObjectiveResult {
  const reason = error instanceof BusinessContextChangedError
    ? error.message
    : stage === "context_selection" || stage === "core_submission"
      ? "Trusted host infrastructure could not complete this step; no successful submission is confirmed."
      : error instanceof Error ? error.message : "Governed objective processing failed.";
  return {
    status: "blocked",
    correlationId,
    stage,
    reason: stage === "feasibility" ? classifyGovernedPlanningDiagnostic(error).message : reason,
    ...(stage === "feasibility" ? { diagnostic: classifyGovernedPlanningDiagnostic(error) } : {}),
    audit: [...audit],
  };
}

/**
 * Application-layer orchestration for a single governed intake turn.
 * Conversation history/session persistence remains owned by the application.
 */
export class GovernedObjectiveIntelligence {
  private readonly createId: () => string;

  constructor(private readonly options: GovernedObjectiveIntelligenceOptions) {
    this.createId = options.createId ?? randomUUID;
  }

  /** Verified host identity used by durable intake runtime composition. */
  get tenantContext(): TenantContext {
    return this.options.host.context;
  }

  /**
   * Run only the interpretation stage for a durable multi-turn intake.
   * This method cannot compose objectives, plan, or submit to Core.
   */
  async interpretTurn(input: {
    request: FounderIntentRequest;
    idempotencyKey: string;
    history?: readonly IntentConversationTurn[];
  }): Promise<GovernedInterpretationResult> {
    validateFounderIntentRequest(input.request);
    requireString(input.idempotencyKey, "Governed intake idempotencyKey", 256);
    const history = validateHistory(input.history);
    const { host, gateway } = this.options;
    const correlationId = input.request.conversationId;
    const identity = host.context;
    const audit: GovernedModelAuditReference[] = [];
    try {
      const requestId = deriveIntelligenceRequestId(identity.tenantId, identity.principalId, input.idempotencyKey, "interpret_intent");
      const result = await gateway.invoke({
        tenantId: identity.tenantId,
        principalId: identity.principalId,
        correlationId,
        requestId,
      }, "interpret_intent", { request: input.request, history });
      audit.push({
        operation: "interpret_intent",
        requestId,
        provider: result.provider,
        model: result.model,
        requestHash: result.requestHash,
        resultHash: result.resultHash,
      });
      return {
        status: "interpreted",
        correlationId,
        interpretation: parseIntentInterpretation(result.output),
        audit,
      };
    } catch (error) {
      return {
        status: "blocked",
        correlationId,
        reason: error instanceof Error ? error.message : "Governed interpretation failed.",
        audit,
      };
    }
  }

  async process(input: {
    request: FounderIntentRequest;
    /** Stable client/application idempotency key, reused unchanged on retries. */
    idempotencyKey: string;
    history?: readonly IntentConversationTurn[];
    /** Exact interpretation reviewed by the founder. When supplied, interpretation is not re-run. */
    reviewedInterpretation?: ReadyForObjectiveInterpretation;
    /** Stable objective identity durably allocated before this pipeline is invoked. */
    objectiveId?: string;
  }): Promise<GovernedObjectiveResult> {
    validateFounderIntentRequest(input.request);
    requireString(input.idempotencyKey, "Governed intake idempotencyKey", 256);
    if (input.objectiveId !== undefined) requireString(input.objectiveId, "Governed objectiveId", 128);
    const history = validateHistory(input.history);
    const reviewedInterpretation = input.reviewedInterpretation === undefined
      ? undefined
      : parseIntentInterpretation(input.reviewedInterpretation);
    if (reviewedInterpretation && reviewedInterpretation.status !== "ready_for_objective") {
      throw new Error("Reviewed objective handoff requires a ready_for_objective interpretation.");
    }
    const { host, gateway } = this.options;
    const correlationId = input.request.conversationId;
    const identity = host.context;
    const audit: GovernedModelAuditReference[] = [];
    let stage: Extract<GovernedObjectiveResult, { status: "blocked" }>["stage"] = "interpretation";

    const invoke = async (operation: IntelligenceModelOperation, payload: unknown): Promise<unknown> => {
      const requestId = deriveIntelligenceRequestId(identity.tenantId, identity.principalId, input.idempotencyKey, operation);
      const result = await gateway.invoke({
        tenantId: identity.tenantId,
        principalId: identity.principalId,
        correlationId,
        requestId,
      }, operation, payload);
      audit.push({
        operation,
        requestId,
        provider: result.provider,
        model: result.model,
        requestHash: result.requestHash,
        resultHash: result.resultHash,
      });
      return result.output;
    };

    let interpretation: IntentInterpretation;
    if (reviewedInterpretation) {
      interpretation = reviewedInterpretation;
    } else {
      try {
        const raw = await invoke("interpret_intent", {
          request: input.request,
          history,
        });
        interpretation = parseIntentInterpretation(raw);
      } catch (error) {
        return blocked(correlationId, stage, error, audit);
      }
    }

    if (interpretation.status === "needs_clarification") {
      return {
        status: "needs_clarification",
        correlationId,
        interpretation,
        audit,
      };
    }

    const objectiveId = input.objectiveId ?? this.createId();
    let selection: BusinessContextSelection | undefined;
    let contextSnapshot: ContextSnapshot | undefined;
    let contextFactsHash: string | undefined;
    let modelContextFacts: Record<string, unknown>[] | undefined;
    stage = "context_selection";
    if (host.businessContextEnabled) {
      try {
        const proposed = this.options.selectContext
          ? await this.options.selectContext({ identity, interpretation })
          : { factIds: [] };
        selection = validateBusinessContextSelection(proposed);
        contextSnapshot = await host.previewBusinessContext(selection);
        contextFactsHash = hashBusinessContextContent(contextSnapshot);
        modelContextFacts = projectBusinessContextFacts(contextSnapshot.facts);
      } catch (error) {
        return blocked(correlationId, stage, error, audit);
      }
    }

    let objectiveDraft: GovernedObjectiveDraft;
    stage = "objective_composition";
    try {
      const raw = await invoke("compose_objective", {
        objectiveId,
        interpretation,
        ...(contextSnapshot ? {
          businessContextFacts: modelContextFacts,
        } : {}),
      });
      objectiveDraft = validateObjectiveDraft(raw);
    } catch (error) {
      return blocked(correlationId, stage, error, audit);
    }

    stage = "planning";
    let rawProposal: unknown;
    try {
      rawProposal = await invoke("propose_plan", {
        objectiveId,
        objective: objectiveDraft,
        interpretation,
        ...(selection ? { contextSelection: selection } : {}),
        ...(contextSnapshot ? { businessContextFacts: modelContextFacts } : {}),
        catalogueVersion: host.catalogueVersion,
      });
    } catch (error) {
      return blocked(correlationId, stage, error, audit);
    }

    let feasible: FeasibleIntelligencePlan;
    stage = "feasibility";
    try {
      feasible = host.assessPlan(rawProposal, objectiveId, objectiveDraft.successCriteria);
    } catch (error) {
      return blocked(correlationId, stage, error, audit);
    }

    const submission: ObjectiveSubmission = {
      id: objectiveId,
      description: objectiveDraft.description,
      successCriteria: [...objectiveDraft.successCriteria],
      ...(objectiveDraft.constraints ? { constraints: [...objectiveDraft.constraints] } : {}),
      ...(objectiveDraft.context ? { context: objectiveDraft.context } : {}),
      provenance: {
        schemaVersion: 1,
        source: "governed_intelligence",
        catalogueVersion: feasible.catalogueVersion,
        assignments: feasible.assignments,
        assumptions: [...interpretation.assumptions, ...feasible.assumptions],
        unresolvedRisks: [...interpretation.unresolvedRisks, ...feasible.unresolvedRisks],
        modelAudit: audit,
        ...(contextFactsHash ? { businessContextFactsHash: contextFactsHash } : {}),
      },
    };
    stage = "core_submission";
    try {
      const run = await host.submitPlanned(submission, feasible.plan, selection, contextFactsHash);
      return {
        status: "submitted",
        correlationId,
        objectiveId,
        catalogueVersion: feasible.catalogueVersion,
        run,
        assignments: feasible.assignments,
        assumptions: [...interpretation.assumptions, ...feasible.assumptions],
        unresolvedRisks: [...interpretation.unresolvedRisks, ...feasible.unresolvedRisks],
        ...(selection ? { contextSelection: selection } : {}),
        ...(contextFactsHash ? { contextFactsHash } : {}),
        audit,
      };
    } catch (error) {
      return blocked(correlationId, stage, error, audit);
    }
  }
}
