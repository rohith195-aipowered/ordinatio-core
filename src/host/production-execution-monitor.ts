import type { PostgresExecutionStore } from "../db/postgres-execution-store.js";
import type { ExecutionEvent, RunRecord, RunStatus, StepStatus } from "../core/types.js";

export interface ProductionRunProgress {
  tenantId: string;
  runId: string;
  objectiveId: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  progressPercent: number;
  steps: {
    total: number;
    pending: number;
    running: number;
    succeeded: number;
    failed: number;
    skipped: number;
    interrupted: number;
  };
  stepProgress: Array<{ stepId: string; status: StepStatus; attempt: number }>;
  recovery: {
    state: "not_required" | "attention_required";
    reasons: Array<"run_failed" | "run_interrupted" | "step_failed" | "step_interrupted">;
    automaticRetry: false;
  };
  journal: { lastEventSequence: number; lastEventId: string | null };
}

export interface ProductionRunEvent {
  id: string;
  sequence: number;
  type: ExecutionEvent["type"];
  occurredAt: string;
  actor?: ExecutionEvent["actor"];
  subject?: ExecutionEvent["subject"];
  stepId?: string;
  correlationId?: string;
  causationId?: string;
}

export interface ProductionRunEventPage {
  runId: string;
  events: ProductionRunEvent[];
  hasMore: boolean;
  nextAfterSequence: number | null;
  journalSequence: number;
}

/**
 * Read-only tenant-scoped view of durable run progress and journal history.
 * It intentionally omits step inputs/results and event payloads. Recovery signals
 * are advisory only: no uncertain external effect is retried or reconciled here.
 */
export class ProductionExecutionMonitor {
  constructor(
    private readonly execution: Pick<PostgresExecutionStore,
      "tenantId" | "getRun" | "getJournalCheckpoint" | "listEventsPage">,
    readonly tenantId: string,
  ) {
    if (!tenantId.trim() || execution.tenantId !== tenantId) {
      throw new Error("Production execution monitor and execution store must share one trusted tenant.");
    }
  }

  async getRunProgress(runId: string): Promise<ProductionRunProgress | null> {
    if (!runId.trim()) throw new Error("A run identity is required.");
    const run = await this.execution.getRun(runId);
    if (!run) return null;
    if (run.objective.tenantId !== this.tenantId) {
      throw new Error("Persisted run tenant does not match the production monitor tenant.");
    }
    const checkpoint = await this.execution.getJournalCheckpoint(runId);
    const counts = countSteps(run);
    const terminal = run.status === "succeeded" || run.status === "rejected";
    const progressPercent = counts.total === 0
      ? (terminal ? 100 : 0)
      : Math.floor(((counts.succeeded + counts.skipped) / counts.total) * 100);
    const reasons: ProductionRunProgress["recovery"]["reasons"] = [];
    if (run.status === "failed") reasons.push("run_failed");
    if (run.status === "interrupted") reasons.push("run_interrupted");
    if (run.steps.some((step) => step.status === "failed")) reasons.push("step_failed");
    if (run.steps.some((step) => step.status === "interrupted")) reasons.push("step_interrupted");
    return {
      tenantId: this.tenantId,
      runId: run.id,
      objectiveId: run.objective.id,
      status: run.status,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      progressPercent,
      steps: counts,
      stepProgress: run.steps.map((record) => ({
        stepId: record.step.id,
        status: record.status,
        attempt: record.attempt ?? 1,
      })),
      recovery: {
        state: reasons.length ? "attention_required" : "not_required",
        reasons,
        automaticRetry: false,
      },
      journal: { lastEventSequence: checkpoint.sequence, lastEventId: checkpoint.eventId },
    };
  }

  async getRunEvents(runId: string, afterSequence = 0, limit = 50): Promise<ProductionRunEventPage | null> {
    if (!runId.trim()) throw new Error("A run identity is required.");
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      throw new Error("Event cursor must be a non-negative integer.");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("Event page limit must be between 1 and 100.");
    }
    const run = await this.execution.getRun(runId);
    if (!run) return null;
    if (run.objective.tenantId !== this.tenantId) {
      throw new Error("Persisted run tenant does not match the production monitor tenant.");
    }
    const page = await this.execution.listEventsPage(runId, afterSequence, limit);
    const checkpoint = await this.execution.getJournalCheckpoint(runId);
    if (afterSequence > checkpoint.sequence) {
      throw new Error("Event cursor cannot be ahead of the durable journal checkpoint.");
    }
    return {
      runId,
      events: page.events.map(toSafeEvent),
      hasMore: page.hasMore,
      nextAfterSequence: page.nextAfterSequence,
      journalSequence: checkpoint.sequence,
    };
  }
}

function countSteps(run: RunRecord): ProductionRunProgress["steps"] {
  const counts = {
    total: run.steps.length, pending: 0, running: 0, succeeded: 0,
    failed: 0, skipped: 0, interrupted: 0,
  };
  for (const record of run.steps) counts[record.status] += 1;
  return counts;
}

function toSafeEvent(event: ExecutionEvent): ProductionRunEvent {
  return {
    id: event.id,
    sequence: event.sequence,
    type: event.type,
    occurredAt: event.occurredAt,
    ...(event.actor ? { actor: event.actor } : {}),
    ...(event.subject ? { subject: event.subject } : {}),
    ...(event.stepId ? { stepId: event.stepId } : {}),
    ...(event.correlationId ? { correlationId: event.correlationId } : {}),
    ...(event.causationId ? { causationId: event.causationId } : {}),
  };
}
