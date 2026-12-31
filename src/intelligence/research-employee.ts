import type { Objective, ExecutionPlan, RunRecord, StepRecord } from "../core/types.js";
import type { BusinessContextSelection, ContextSnapshot } from "../core/business-context.js";
import { hashBusinessContextContent } from "../core/business-context.js";
import type { FeasibleIntelligencePlan } from "./plan-feasibility.js";
import type { ResearchRequest } from "./research-specialist.js";
import {
  RESEARCH_CAPABILITY_ID,
  RESEARCH_CAPABILITY_VERSION,
} from "./research-specialist.js";
import type { ResearchQualityAssessment } from "./research-quality.js";
import type { SpecialistContract, SpecialistFailureState } from "./specialist-contract.js";

export const RESEARCH_SPECIALIST_CONTRACT = Object.freeze<SpecialistContract>({
  schemaVersion: 1,
  specialistId: "research",
  specialistVersion: "1.1.0",
  role: "Research and Intelligence Employee",
  responsibilities: [
    "Investigate bounded business questions using permitted external sources",
    "Return source-linked findings and identify unanswered questions",
    "Disclose evidence quality, limitations and source freshness",
    "Interpret findings against authorized, verified business context",
  ],
  outOfScope: [
    "Publish or send content",
    "Contact customers, prospects or third parties",
    "Make purchases, financial commitments or operational changes",
    "Treat provider output as independently verified truth",
    "Treat proposed or inaccessible business facts as verified context",
  ],
  permissionCeiling: ["research.external_sources"],
  dataAccess: { readScopes: ["business_context.verified"], writeScopes: [] },
  execution: {
    mode: "core_capability_only",
    maxTaskDurationMs: 120_000,
    cancellationRequired: true,
    retryAuthority: "core_policy_only",
  },
  verification: {
    requirements: [
      "Every finding references one or more returned source records",
      "Every requested question is answered or explicitly listed as unanswered",
      "Source URLs use HTTPS and match their declared hostnames",
      "Evidence quality and research limitations remain visible",
      "Business context is selected by trusted host authorization and bound to the Core run",
    ],
    completionAuthority: "core_evidence_and_evaluation",
  },
  failureHandling: {
    supportedStates: ["needs_clarification", "blocked", "failed", "partially_completed"],
    escalationRequiredFor: ["blocked", "failed", "partially_completed"],
  },
});

export interface ResearchEmployeeObjective {
  id: string;
  description: string;
  successCriteria: string[];
}

export interface ResearchEmployeeRunInput {
  objective: ResearchEmployeeObjective;
  research: ResearchRequest;
  /** Optional exact fact selection; the host applies tenant permissions and verified-only filtering. */
  businessContextSelection?: BusinessContextSelection;
  taskId?: string;
}

export interface ResearchEmployeeHost {
  assessPlan(
    proposal: unknown,
    expectedObjectiveId: string,
    expectedCriteria?: readonly string[],
  ): FeasibleIntelligencePlan;
  previewBusinessContext(selection: BusinessContextSelection): Promise<ContextSnapshot>;
  submitPlanned(
    submission: Omit<Objective, "tenantId" | "requestedBy" | "businessContext">,
    plan: ExecutionPlan,
    selection?: BusinessContextSelection,
    expectedContextFactsHash?: string,
  ): Promise<RunRecord>;
}

export interface ResearchIntelligenceSynthesis {
  schemaVersion: 1;
  summary: string;
  findings: Array<{
    question: string;
    claim: string;
    sourceIds: string[];
    domains: string[];
    corroboration: "cross_domain" | "single_domain";
    freshness: "recent" | "mixed" | "dated" | "undated";
  }>;
  evidenceQuality: ResearchQualityAssessment;
  unansweredQuestions: string[];
  limitations: string[];
  sourceRegister: Array<{ id: string; title: string; url: string; domain: string; publishedAt?: string }>;
  interpretation: string;
}

export interface ResearchEmployeeFailure {
  state: SpecialistFailureState;
  runStatus: RunRecord["status"];
  requiresOperatorEscalation: boolean;
  failedSteps: Array<{ stepId: string; capabilityId: string; status: StepRecord["status"]; error?: string }>;
  recoveryAuthority: "core_runtime_and_authorized_operator";
  retryAuthority: "core_policy_only";
}

export interface ResearchEmployeeRunResult {
  run: RunRecord;
  catalogueVersion: string;
  assignments: FeasibleIntelligencePlan["assignments"];
  assumptions: FeasibleIntelligencePlan["assumptions"];
  unresolvedRisks: string[];
  businessContext: {
    snapshotId: string;
    contentHash: string;
    factCount: number;
  } | null;
  intelligence: ResearchIntelligenceSynthesis | null;
  failure: ResearchEmployeeFailure | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Deterministic synthesis; it preserves source links and never upgrades metadata quality into truth confidence. */
export function synthesizeResearchIntelligence(output: Record<string, unknown>): ResearchIntelligenceSynthesis {
  if (output.schemaVersion !== 2 || typeof output.summary !== "string" ||
      !Array.isArray(output.findings) || !Array.isArray(output.sources) ||
      !Array.isArray(output.unansweredQuestions) || !Array.isArray(output.limitations) ||
      !isRecord(output.quality)) {
    throw new Error("Research output does not satisfy the validated Research capability result contract.");
  }
  const sourceById = new Map<string, Record<string, unknown>>();
  for (const source of output.sources) {
    if (!isRecord(source) || typeof source.id !== "string" || typeof source.domain !== "string" ||
        typeof source.url !== "string" || typeof source.title !== "string") {
      throw new Error("Research output contains an invalid source record.");
    }
    sourceById.set(source.id, source);
  }
  const quality = output.quality as unknown as ResearchQualityAssessment;
  const assessmentByQuestion = new Map(quality.findingAssessments.map((item) => [item.question, item]));
  const findings = output.findings.map((raw) => {
    if (!isRecord(raw) || typeof raw.question !== "string" || typeof raw.claim !== "string" ||
        !Array.isArray(raw.supportingSourceIds) || raw.supportingSourceIds.some((id) => typeof id !== "string")) {
      throw new Error("Research output contains an invalid finding.");
    }
    const sourceIds = raw.supportingSourceIds as string[];
    const sources = sourceIds.map((id) => sourceById.get(id));
    if (sources.some((source) => !source)) throw new Error("Research finding references a missing source.");
    const assessment = assessmentByQuestion.get(raw.question);
    if (!assessment) throw new Error("Research finding is missing its deterministic evidence assessment.");
    return {
      question: raw.question,
      claim: raw.claim,
      sourceIds,
      domains: [...new Set(sources.map((source) => (source as Record<string, unknown>).domain as string))].sort(),
      corroboration: assessment.corroboration,
      freshness: assessment.freshness,
    };
  });
  const sourceRegister = output.sources.map((source) => {
    const item = source as Record<string, unknown>;
    return {
      id: item.id as string,
      title: item.title as string,
      url: item.url as string,
      domain: item.domain as string,
      ...(typeof item.publishedAt === "string" ? { publishedAt: item.publishedAt } : {}),
    };
  });
  return {
    schemaVersion: 1,
    summary: output.summary,
    findings,
    evidenceQuality: quality,
    unansweredQuestions: output.unansweredQuestions as string[],
    limitations: output.limitations as string[],
    sourceRegister,
    interpretation: "This synthesis organizes the Research capability's source-linked output. Citation coverage, hostname diversity and freshness are structural diagnostics, not proof of claim truth or source independence.",
  };
}

function failureFor(run: RunRecord): ResearchEmployeeFailure | null {
  let state: SpecialistFailureState | undefined;
  if (run.status === "rejected") state = "blocked";
  else if (run.status === "failed") state = "failed";
  else if (run.status === "interrupted") state = "partially_completed";
  if (!state) return null;
  return {
    state,
    runStatus: run.status,
    requiresOperatorEscalation: RESEARCH_SPECIALIST_CONTRACT.failureHandling.escalationRequiredFor.includes(state),
    failedSteps: run.steps.filter((step) => step.status === "failed" || step.status === "interrupted").map((step) => ({
      stepId: step.step.id,
      capabilityId: step.step.capability,
      status: step.status,
      ...(step.error ? { error: step.error } : {}),
    })),
    recoveryAuthority: "core_runtime_and_authorized_operator",
    retryAuthority: "core_policy_only",
  };
}

/**
 * Bounded employee facade. Planning, policy, approval, execution, evidence,
 * retry, recovery and completion remain exclusively owned by the Core host.
 */
export class ResearchIntelligenceEmployee {
  constructor(private readonly host: ResearchEmployeeHost) {}

  async run(input: ResearchEmployeeRunInput): Promise<ResearchEmployeeRunResult> {
    const { objective, research } = input;
    if (!objective || typeof objective.id !== "string" || !objective.id.trim() ||
        typeof objective.description !== "string" || !objective.description.trim()) {
      throw new Error("Research employee requires an objective id and description.");
    }
    if (!Array.isArray(objective.successCriteria) || objective.successCriteria.length < 1 ||
        objective.successCriteria.length > 50 ||
        objective.successCriteria.some((item) => typeof item !== "string" || !item.trim()) ||
        new Set(objective.successCriteria).size !== objective.successCriteria.length) {
      throw new Error("Research employee requires 1 to 50 unique, non-empty objective success criteria.");
    }
    const taskId = input.taskId ?? "research-market-brief";
    if (typeof taskId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(taskId)) {
      throw new Error("Research employee taskId is invalid.");
    }

    let contextSnapshot: ContextSnapshot | undefined;
    let researchRequest: ResearchRequest = structuredClone(research);
    if (input.businessContextSelection !== undefined) {
      contextSnapshot = await this.host.previewBusinessContext(input.businessContextSelection);
      const contextBrief = contextSnapshot.facts.map((fact) => ({
        entityType: fact.entityType,
        entityId: fact.entityId,
        key: fact.key,
        value: fact.value,
        source: fact.source,
        version: fact.version,
      }));
      const contextText = JSON.stringify(contextBrief);
      const enrichedQuery = `${research.query} | Authorized verified business context: ${contextText}`;
      if (enrichedQuery.length > 500) {
        throw new Error("Research query plus authorized business context exceeds the Research capability query limit.");
      }
      researchRequest = { ...researchRequest, query: enrichedQuery };
    }

    const proposal = {
      schemaVersion: 1,
      objectiveId: objective.id,
      rationale: "Delegate the bounded research objective to the registered Research and Intelligence Employee capability.",
      tasks: [{
        id: taskId,
        specialistId: RESEARCH_SPECIALIST_CONTRACT.specialistId,
        specialistVersion: RESEARCH_SPECIALIST_CONTRACT.specialistVersion,
        description: "Gather and synthesize source-linked research for the objective.",
        capabilityId: RESEARCH_CAPABILITY_ID,
        capabilityVersion: RESEARCH_CAPABILITY_VERSION,
        input: researchRequest,
        dependsOn: [],
        expectedEvidence: [
          "Source-linked research findings",
          "Explicit unanswered questions and limitations",
          "Research evidence-quality diagnostics",
        ],
        coversCriteria: [...objective.successCriteria],
      }],
      assumptions: [],
      unresolvedRisks: [],
    };

    const feasible = this.host.assessPlan(proposal, objective.id, objective.successCriteria);
    const run = await this.host.submitPlanned(
      { id: objective.id, description: objective.description, successCriteria: [...objective.successCriteria] },
      feasible.plan,
      input.businessContextSelection,
      contextSnapshot ? hashBusinessContextContent(contextSnapshot) : undefined,
    );

    const researchStep = run.steps.find((step) => step.step.id === taskId);
    const rawOutput = researchStep?.result?.output;
    const intelligence = run.status === "succeeded" && rawOutput
      ? synthesizeResearchIntelligence(rawOutput)
      : null;
    return {
      run,
      catalogueVersion: feasible.catalogueVersion,
      assignments: feasible.assignments,
      assumptions: feasible.assumptions,
      unresolvedRisks: feasible.unresolvedRisks,
      businessContext: contextSnapshot ? {
        snapshotId: contextSnapshot.id,
        contentHash: contextSnapshot.contentHash,
        factCount: contextSnapshot.facts.length,
      } : null,
      intelligence,
      failure: failureFor(run),
    };
  }
}
