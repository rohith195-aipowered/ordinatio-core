import {
  hashEvidenceContent,
  summarizeEvidenceVerification,
  type EvidenceArtifact,
  type EvidenceVerification,
  type EvidenceVerificationSummary,
} from "../core/evidence.js";
import type {
  ExecutionEvent,
  RunRecord,
  StepRecord,
} from "../core/types.js";

export type InterpretedOutcomeStatus =
  | "not_started"
  | "awaiting_approval"
  | "in_progress"
  | "interrupted"
  | "failed"
  | "rejected"
  | "completed"
  | "evaluation_failed"
  | "evaluation_unavailable";

export interface InterpretedStep {
  id: string;
  description: string;
  capability: string;
  status: StepRecord["status"];
}

export interface OutcomeProgress {
  totalSteps: number;
  completedSteps: number;
  failedSteps: number;
  interruptedSteps: number;
  runningSteps: number;
  pendingSteps: number;
  skippedSteps: number;
  settledSteps: number;
  settledPercent: number;
}

export interface OutcomeInterpretation {
  schemaVersion: 1;
  runId: string;
  objectiveId: string;
  status: InterpretedOutcomeStatus;
  executionStatus: RunRecord["status"];
  summary: string;
  progress: OutcomeProgress;
  steps: InterpretedStep[];
  evaluation: null | {
    passed: boolean;
    satisfiedCriteria: string[];
    unmetCriteria: string[];
    explanation: string;
  };
  evidence: EvidenceVerificationSummary;
  canReportEvaluatedCompletion: boolean;
  canReportIndependentlyVerifiedCompletion: boolean;
  eventCount: number;
  lastEventSequence: number | null;
  lastEventType: ExecutionEvent["type"] | null;
  lastEventAt: string | null;
}

/**
 * Build a deterministic, evidence-aware view of an authoritative Core run.
 *
 * This function does not call a model and never infers execution state from
 * event prose. The RunRecord is authoritative; events are used only as
 * chronological observability metadata. Evidence verification is descriptive
 * and does not alter Core execution state or policy decisions.
 */
export function interpretRunOutcome(input: {
  tenantId: string;
  run: RunRecord;
  events: readonly ExecutionEvent[];
  artifacts: readonly EvidenceArtifact[];
  verifications: readonly EvidenceVerification[];
}): OutcomeInterpretation {
  const { tenantId, run } = input;
  if (typeof tenantId !== "string" || !tenantId.trim()) {
    throw new Error("A trusted tenantId is required for outcome interpretation.");
  }
  if (!run || typeof run !== "object" || run.objective.tenantId !== tenantId) {
    throw new Error("Run tenant does not match the trusted outcome interpretation tenant.");
  }
  if (!run.id.trim() || !run.objective.id.trim() || run.plan.objectiveId !== run.objective.id) {
    throw new Error("Run identity or objective binding is invalid.");
  }

  const eventSequences = new Set<number>();
  const orderedEvents = [...input.events].sort((a, b) => a.sequence - b.sequence);
  for (const event of orderedEvents) {
    if (event.runId !== run.id) {
      throw new Error("Outcome events must belong to the inspected run.");
    }
    if (!Number.isSafeInteger(event.sequence) || event.sequence < 1 || eventSequences.has(event.sequence)) {
      throw new Error("Outcome events must have unique positive sequence numbers.");
    }
    eventSequences.add(event.sequence);
  }

  const artifactsById = new Map<string, EvidenceArtifact>();
  for (const artifact of input.artifacts) {
    if (artifact.tenantId !== tenantId || artifact.runId !== run.id) {
      throw new Error("Outcome evidence artifacts must belong to the trusted tenant and inspected run.");
    }
    if (artifactsById.has(artifact.id)) {
      throw new Error("Outcome evidence artifact identifiers must be unique.");
    }
    const { recordedAt: _recordedAt, contentHash, ...artifactInput } = artifact;
    if (hashEvidenceContent(artifactInput) !== contentHash) {
      throw new Error("Outcome evidence artifact content does not match its recorded hash.");
    }
    artifactsById.set(artifact.id, artifact);
  }
  const verificationIds = new Set<string>();
  for (const verification of input.verifications) {
    if (verification.tenantId !== tenantId || verification.runId !== run.id) {
      throw new Error("Outcome evidence verifications must belong to the trusted tenant and inspected run.");
    }
    if (verificationIds.has(verification.id)) {
      throw new Error("Outcome evidence verification identifiers must be unique.");
    }
    verificationIds.add(verification.id);
    const artifact = artifactsById.get(verification.artifactId);
    if (!artifact || verification.artifactHash !== artifact.contentHash) {
      throw new Error("Outcome evidence verifications must reference a listed artifact with its exact content hash.");
    }
  }

  const counts = {
    totalSteps: run.steps.length,
    completedSteps: 0,
    failedSteps: 0,
    interruptedSteps: 0,
    runningSteps: 0,
    pendingSteps: 0,
    skippedSteps: 0,
  };
  const steps = run.steps.map((record): InterpretedStep => {
    switch (record.status) {
      case "succeeded": counts.completedSteps += 1; break;
      case "failed": counts.failedSteps += 1; break;
      case "interrupted": counts.interruptedSteps += 1; break;
      case "running": counts.runningSteps += 1; break;
      case "pending": counts.pendingSteps += 1; break;
      case "skipped": counts.skippedSteps += 1; break;
    }
    return {
      id: record.step.id,
      description: record.step.description,
      capability: record.step.capability,
      status: record.status,
    };
  });
  const settledSteps = counts.completedSteps + counts.failedSteps + counts.skippedSteps;
  const progress: OutcomeProgress = {
    ...counts,
    settledSteps,
    settledPercent: counts.totalSteps === 0 ? 0 : Math.floor((settledSteps / counts.totalSteps) * 100),
  };

  const evaluation = run.evaluation
    ? {
        passed: run.evaluation.passed,
        satisfiedCriteria: [...run.evaluation.satisfiedCriteria],
        unmetCriteria: [...run.evaluation.unmetCriteria],
        explanation: run.evaluation.explanation,
      }
    : null;
  const evidence = summarizeEvidenceVerification({
    tenantId,
    runId: run.id,
    satisfiedCriteria: evaluation?.satisfiedCriteria ?? [],
    ...(run.evaluation?.evidenceByCriterion
      ? { evidenceByCriterion: run.evaluation.evidenceByCriterion }
      : {}),
    artifacts: input.artifacts,
    verifications: input.verifications,
  });

  const objectiveCriteria = new Set(run.objective.successCriteria);
  const satisfiedCriteria = new Set(evaluation?.satisfiedCriteria ?? []);
  const unmetCriteria = new Set(evaluation?.unmetCriteria ?? []);
  const evaluationAccountsForEveryCriterion =
    objectiveCriteria.size > 0 &&
    satisfiedCriteria.size === (evaluation?.satisfiedCriteria.length ?? 0) &&
    unmetCriteria.size === (evaluation?.unmetCriteria.length ?? 0) &&
    [...satisfiedCriteria].every((criterion) => objectiveCriteria.has(criterion) && !unmetCriteria.has(criterion)) &&
    [...unmetCriteria].every((criterion) => objectiveCriteria.has(criterion)) &&
    [...objectiveCriteria].every((criterion) => satisfiedCriteria.has(criterion));
  const evaluationPasses = evaluation?.passed === true &&
    evaluationAccountsForEveryCriterion &&
    (evaluation?.unmetCriteria.length ?? 0) === 0;

  let status: InterpretedOutcomeStatus;
  let summary: string;
  switch (run.status) {
    case "planned":
      status = "not_started";
      summary = "The objective is recorded, but execution has not started.";
      break;
    case "awaiting_approval":
      status = "awaiting_approval";
      summary = "Execution is paused while the required approval is pending.";
      break;
    case "running":
      status = "in_progress";
      summary = "Execution is in progress.";
      break;
    case "interrupted":
      status = "interrupted";
      summary = "Execution was interrupted. Uncertain external effects require reconciliation before they can be safely retried.";
      break;
    case "failed":
      if (evaluation?.passed === false) {
        status = "evaluation_failed";
        summary = "Execution reached a terminal state, but the objective evaluation did not pass. Unmet criteria remain.";
      } else {
        status = "failed";
        summary = "Execution failed. The objective is not reported as completed.";
      }
      break;
    case "rejected":
      status = "rejected";
      summary = "Execution was rejected by governance. The objective is not reported as completed.";
      break;
    case "succeeded":
      if (evaluationPasses) {
        status = "completed";
        if (evidence.status === "independently_verified") {
          summary = "Execution completed, evaluation passed, and every satisfied criterion has independently verified evidence.";
        } else if (evidence.status === "attested") {
          summary = "Execution completed and evaluation passed. Evidence is attested, but not independently verified.";
        } else if (evidence.status === "partially_verified") {
          summary = "Execution completed and evaluation passed. Evidence is independently verified for some, but not all, satisfied criteria.";
        } else if (evidence.status === "traceable") {
          summary = "Execution completed and evaluation passed. Evidence is traceable, but not independently verified.";
        } else if (evidence.status === "untraceable") {
          summary = "Execution completed and evaluation passed, but one or more satisfied criteria lack traceable evidence.";
        } else {
          summary = "Execution completed and evaluation passed. No evidence verification classification is applicable.";
        }
      } else if (evaluation) {
        status = "evaluation_failed";
        summary = evaluation.passed
          ? "The evaluator marked the run as passed, but its result does not account for every objective success criterion. Completion cannot be confirmed."
          : "Execution reached a succeeded runtime state, but the objective evaluation did not pass. Unmet criteria remain.";
      } else {
        status = "evaluation_unavailable";
        summary = "Execution reached a succeeded runtime state, but no evaluation is available. Objective completion cannot be confirmed.";
      }
      break;
  }

  const lastEvent = orderedEvents.at(-1);
  const canReportEvaluatedCompletion = run.status === "succeeded" && evaluationPasses;
  return {
    schemaVersion: 1,
    runId: run.id,
    objectiveId: run.objective.id,
    status,
    executionStatus: run.status,
    summary,
    progress,
    steps,
    evaluation,
    evidence,
    canReportEvaluatedCompletion,
    canReportIndependentlyVerifiedCompletion:
      canReportEvaluatedCompletion && evidence.status === "independently_verified",
    eventCount: orderedEvents.length,
    lastEventSequence: lastEvent?.sequence ?? null,
    lastEventType: lastEvent?.type ?? null,
    lastEventAt: lastEvent ? (lastEvent.recordedAt ?? lastEvent.occurredAt) : null,
  };
}
