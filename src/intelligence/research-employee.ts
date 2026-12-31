import type { Objective, ExecutionPlan, RunRecord } from "../core/types.js";
import type { FeasibleIntelligencePlan } from "./plan-feasibility.js";
import type { ResearchRequest } from "./research-specialist.js";
import {
  RESEARCH_CAPABILITY_ID,
  RESEARCH_CAPABILITY_VERSION,
} from "./research-specialist.js";
import type { SpecialistContract } from "./specialist-contract.js";

export const RESEARCH_SPECIALIST_CONTRACT = Object.freeze<SpecialistContract>({
  schemaVersion: 1,
  specialistId: "research",
  specialistVersion: "1.1.0",
  role: "Research and Intelligence Employee",
  responsibilities: [
    "Investigate bounded business questions using permitted external sources",
    "Return source-linked findings and identify unanswered questions",
    "Disclose evidence quality, limitations and source freshness",
  ],
  outOfScope: [
    "Publish or send content",
    "Contact customers, prospects or third parties",
    "Make purchases, financial commitments or operational changes",
    "Treat provider output as independently verified truth",
  ],
  permissionCeiling: ["research.external_sources"],
  dataAccess: { readScopes: [], writeScopes: [] },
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
    ],
    completionAuthority: "core_evidence_and_evaluation",
  },
  failureHandling: {
    supportedStates: ["needs_clarification", "blocked", "failed", "partially_completed"],
    escalationRequiredFor: ["blocked", "failed"],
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
  taskId?: string;
}

export interface ResearchEmployeeHost {
  assessPlan(
    proposal: unknown,
    expectedObjectiveId: string,
    expectedCriteria?: readonly string[],
  ): FeasibleIntelligencePlan;
  submitPlanned(
    submission: Omit<Objective, "tenantId" | "requestedBy" | "businessContext">,
    plan: ExecutionPlan,
  ): Promise<RunRecord>;
}

export interface ResearchEmployeeRunResult {
  run: RunRecord;
  catalogueVersion: string;
  assignments: FeasibleIntelligencePlan["assignments"];
  assumptions: FeasibleIntelligencePlan["assumptions"];
  unresolvedRisks: string[];
}

/**
 * First bounded employee workflow: translate a research objective into one
 * registered Research capability assignment, validate it against the trusted
 * specialist registry, and hand execution to the existing Core host.
 *
 * This class does not call providers, execute tools, retry, or declare success.
 * The host/runtime owns execution, policy, receipts, evidence and evaluation.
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
        input: research,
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
    const run = await this.host.submitPlanned({
      id: objective.id,
      description: objective.description,
      successCriteria: [...objective.successCriteria],
    }, feasible.plan);

    return {
      run,
      catalogueVersion: feasible.catalogueVersion,
      assignments: feasible.assignments,
      assumptions: feasible.assumptions,
      unresolvedRisks: feasible.unresolvedRisks,
    };
  }
}
