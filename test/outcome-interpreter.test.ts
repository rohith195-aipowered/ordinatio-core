import { describe, expect, it } from "vitest";
import { hashEvidenceContent, type EvidenceArtifactInput, type EvidenceVerificationInput } from "../src/core/evidence.js";
import type { ExecutionEvent, RunRecord } from "../src/core/types.js";
import { interpretRunOutcome } from "../src/intelligence/outcome-interpreter.js";

const timestamp = "2026-12-22T08:00:00.000Z";

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  const objective = {
    tenantId: "tenant-a",
    id: "objective-a",
    description: "Prepare a market research brief.",
    successCriteria: ["Market brief delivered"],
    requestedBy: "founder-a",
  };
  const step = {
    id: "research",
    description: "Research the local market.",
    capability: "research.brief",
    capabilityVersion: "1.0.0",
    input: { topic: "cleaning services" },
    dependsOn: [],
    risk: "low" as const,
    requiresApproval: false,
  };
  return {
    schemaVersion: 1,
    id: "run-a",
    objective,
    plan: { objectiveId: objective.id, rationale: "Research the market.", steps: [step] },
    status: "succeeded",
    steps: [{ step, status: "succeeded", result: { output: { count: 3 }, summary: "Research returned three sources." } }],
    createdAt: timestamp,
    updatedAt: timestamp,
    evaluation: {
      passed: true,
      satisfiedCriteria: ["Market brief delivered"],
      unmetCriteria: [],
      explanation: "The brief was produced.",
      evidenceByCriterion: { "Market brief delivered": ["evidence-a"] },
    },
    ...overrides,
  };
}

const artifact: EvidenceArtifactInput = {
  id: "evidence-a",
  tenantId: "tenant-a",
  runId: "run-a",
  stepId: "research",
  attempt: 1,
  source: { type: "provider_receipt", identity: "research-provider", version: "1" },
  claim: "The research provider returned three source documents.",
  mediaType: "application/json",
  payload: { sourceCount: 3 },
  observedAt: timestamp,
};

const verification = (overrides: Partial<EvidenceVerificationInput> = {}): EvidenceVerificationInput => ({
  id: "verification-a",
  tenantId: "tenant-a",
  runId: "run-a",
  artifactId: "evidence-a",
  artifactHash: hashEvidenceContent(artifact),
  verdict: "verified",
  verifier: { kind: "independent", identity: "independent-checker" },
  method: "Source URL and publication metadata cross-check.",
  rationale: "The cited sources were independently accessible and matched the recorded claims.",
  checkedAt: timestamp,
  ...overrides,
});

const event: ExecutionEvent = {
  id: "event-a",
  runId: "run-a",
  sequence: 1,
  type: "run.created",
  occurredAt: timestamp,
};

describe("interpretRunOutcome", () => {
  it("reports evaluated completion separately from independent verification", () => {
    const result = interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun(),
      events: [event],
      artifacts: [],
      verifications: [],
    });

    expect(result.status).toBe("completed");
    expect(result.canReportEvaluatedCompletion).toBe(true);
    expect(result.canReportIndependentlyVerifiedCompletion).toBe(false);
    expect(result.evidence.status).toBe("untraceable");
    expect(result.summary).toContain("lack traceable evidence");
  });

  it("reports independently verified completion only for hash-matched independent evidence", () => {
    const result = interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun(),
      events: [event],
      artifacts: [{ ...artifact, contentHash: hashEvidenceContent(artifact), recordedAt: timestamp }],
      verifications: [{ ...verification(), recordedAt: timestamp }],
    });

    expect(result.status).toBe("completed");
    expect(result.evidence.status).toBe("independently_verified");
    expect(result.canReportIndependentlyVerifiedCompletion).toBe(true);
    expect(result.summary).toContain("independently verified evidence");
  });

  it("distinguishes partially verified evidence from fully verified completion", () => {
    const secondArtifact: EvidenceArtifactInput = {
      ...artifact,
      id: "evidence-b",
      source: { type: "capability_output", identity: "research-capability", version: "1" },
      claim: "The second criterion has traceable capability output.",
      payload: { checked: true },
    };
    const objective = makeRun().objective;
    const run = makeRun({
      objective: { ...objective, successCriteria: ["Market brief delivered", "Pricing assumptions reviewed"] },
      evaluation: {
        passed: true,
        satisfiedCriteria: ["Market brief delivered", "Pricing assumptions reviewed"],
        unmetCriteria: [],
        explanation: "Both criteria have supporting artifacts.",
        evidenceByCriterion: {
          "Market brief delivered": ["evidence-a"],
          "Pricing assumptions reviewed": ["evidence-b"],
        },
      },
    });
    const result = interpretRunOutcome({
      tenantId: "tenant-a",
      run,
      events: [event],
      artifacts: [
        { ...artifact, contentHash: hashEvidenceContent(artifact), recordedAt: timestamp },
        { ...secondArtifact, contentHash: hashEvidenceContent(secondArtifact), recordedAt: timestamp },
      ],
      verifications: [{ ...verification(), recordedAt: timestamp }],
    });

    expect(result.evidence.status).toBe("partially_verified");
    expect(result.canReportEvaluatedCompletion).toBe(true);
    expect(result.canReportIndependentlyVerifiedCompletion).toBe(false);
    expect(result.summary).toContain("some, but not all");
  });

  it("does not report completion when evaluation fails", () => {
    const result = interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun({
        evaluation: {
          passed: false,
          satisfiedCriteria: [],
          unmetCriteria: ["Market brief delivered"],
          explanation: "No qualifying brief was produced.",
        },
      }),
      events: [event],
      artifacts: [],
      verifications: [],
    });

    expect(result.status).toBe("evaluation_failed");
    expect(result.canReportEvaluatedCompletion).toBe(false);
    expect(result.summary).toContain("did not pass");
  });

  it("distinguishes a failed objective evaluation from a capability execution failure", () => {
    const result = interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun({
        status: "failed",
        evaluation: {
          passed: false,
          satisfiedCriteria: [],
          unmetCriteria: ["Market brief delivered"],
          explanation: "The required brief was not delivered.",
        },
      }),
      events: [event],
      artifacts: [],
      verifications: [],
    });

    expect(result.status).toBe("evaluation_failed");
    expect(result.canReportEvaluatedCompletion).toBe(false);
    expect(result.summary).toContain("objective evaluation did not pass");
  });

  it("does not accept a passing evaluation that omits objective success criteria", () => {
    const result = interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun({
        evaluation: {
          passed: true,
          satisfiedCriteria: [],
          unmetCriteria: [],
          explanation: "The evaluator returned pass without accounting for the criterion.",
        },
      }),
      events: [event],
      artifacts: [],
      verifications: [],
    });

    expect(result.status).toBe("evaluation_failed");
    expect(result.canReportEvaluatedCompletion).toBe(false);
    expect(result.summary).toContain("does not account for every objective success criterion");
  });

  it("does not report completion when the run was interrupted", () => {
    const result = interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun({ status: "interrupted" }),
      events: [event],
      artifacts: [],
      verifications: [],
    });

    expect(result.status).toBe("interrupted");
    expect(result.canReportEvaluatedCompletion).toBe(false);
    expect(result.summary).toContain("require reconciliation");
  });

  it("reports approval and progress from the authoritative run snapshot", () => {
    const run = makeRun({
      status: "awaiting_approval",
      steps: [
        { step: makeRun().plan.steps[0]!, status: "succeeded" },
        { step: { ...makeRun().plan.steps[0]!, id: "second" }, status: "pending" },
      ],
    });
    const result = interpretRunOutcome({
      tenantId: "tenant-a",
      run,
      events: [event, { ...event, id: "event-b", sequence: 2, type: "run.awaiting_approval" }],
      artifacts: [],
      verifications: [],
    });

    expect(result.status).toBe("awaiting_approval");
    expect(result.progress).toMatchObject({
      totalSteps: 2,
      completedSteps: 1,
      pendingSteps: 1,
      settledSteps: 1,
      settledPercent: 50,
    });
    expect(result.lastEventType).toBe("run.awaiting_approval");
  });

  it("rejects events and evidence from another run or tenant", () => {
    expect(() => interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun(),
      events: [{ ...event, runId: "run-b" }],
      artifacts: [],
      verifications: [],
    })).toThrow("must belong to the inspected run");

    expect(() => interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun(),
      events: [event],
      artifacts: [{ ...artifact, tenantId: "tenant-b", contentHash: hashEvidenceContent(artifact), recordedAt: timestamp }],
      verifications: [],
    })).toThrow("trusted tenant and inspected run");
  });

  it("does not infer evaluation success when evaluation is absent", () => {
    const run = makeRun();
    delete run.evaluation;
    const result = interpretRunOutcome({
      tenantId: "tenant-a",
      run,
      events: [event],
      artifacts: [],
      verifications: [],
    });

    expect(result.status).toBe("evaluation_unavailable");
    expect(result.canReportEvaluatedCompletion).toBe(false);
  });

  it("rejects evidence payloads that do not match their recorded content hash", () => {
    expect(() => interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun(),
      events: [event],
      artifacts: [{
        ...artifact,
        payload: { sourceCount: 999 },
        contentHash: hashEvidenceContent(artifact),
        recordedAt: timestamp,
      }],
      verifications: [],
    })).toThrow("does not match its recorded hash");
  });

  it("rejects verification records that do not bind to a listed artifact hash", () => {
    expect(() => interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun(),
      events: [event],
      artifacts: [{ ...artifact, contentHash: hashEvidenceContent(artifact), recordedAt: timestamp }],
      verifications: [{ ...verification({ artifactHash: "0".repeat(64) }), recordedAt: timestamp }],
    })).toThrow("exact content hash");
  });

  it("rejects duplicate event sequence numbers", () => {
    expect(() => interpretRunOutcome({
      tenantId: "tenant-a",
      run: makeRun(),
      events: [event, { ...event, id: "event-b" }],
      artifacts: [],
      verifications: [],
    })).toThrow("unique positive sequence numbers");
  });
});
