import { MissingCapabilityError } from "./errors.js";
import { validatePlan } from "./plan-validator.js";
import type {
  ApprovalGate, Capability, CapabilityResult, Evaluator, ExecutionContext,
  ExecutionPlan, Objective, Planner, RunRecord, StepRecord,
} from "./types.js";

export interface OrchestratorDependencies {
  planner: Planner;
  evaluator: Evaluator;
  capabilities: Capability[];
  approvalGate: ApprovalGate;
  now?: () => Date;
  createId?: () => string;
}

/**
 * Provider-agnostic runtime: objective -> plan -> approval -> capabilities -> evaluation.
 * It executes ready steps in dependency order and never invokes an unapproved gated step.
 */
export class Orchestrator {
  private readonly capabilities: Map<string, Capability>;
  private readonly now: () => Date;
  private readonly createId: () => string;

  constructor(private readonly dependencies: OrchestratorDependencies) {
    this.capabilities = new Map(dependencies.capabilities.map((capability) => [capability.id, capability]));
    this.now = dependencies.now ?? (() => new Date());
    this.createId = dependencies.createId ?? (() => crypto.randomUUID());
  }

  async run(objective: Objective): Promise<RunRecord> {
    this.assertObjective(objective);
    const plan = await this.dependencies.planner.createPlan(objective);
    if (plan.objectiveId !== objective.id) {
      throw new Error(`Planner returned a plan for ${plan.objectiveId}, expected ${objective.id}.`);
    }
    validatePlan(plan);

    const timestamp = this.now().toISOString();
    const records: StepRecord[] = plan.steps.map((step) => ({ step, status: "pending" }));
    const run: RunRecord = {
      id: this.createId(), objective, plan, status: "planned", steps: records,
      createdAt: timestamp, updatedAt: timestamp,
    };

    const gatedSteps = plan.steps.filter((step) => step.requiresApproval || step.risk === "high");
    if (gatedSteps.length > 0) {
      run.status = "awaiting_approval";
      run.updatedAt = this.now().toISOString();
      if (!(await this.dependencies.approvalGate.requestApproval(run, gatedSteps))) {
        run.status = "rejected";
        run.updatedAt = this.now().toISOString();
        return run;
      }
    }

    run.status = "running";
    const completed = new Map<string, CapabilityResult>();
    const recordsById = new Map(records.map((record) => [record.step.id, record]));

    try {
      let remaining = records.filter((record) => record.status === "pending");
      while (remaining.length > 0) {
        const ready = remaining.filter((record) =>
          record.step.dependsOn.every((id) => recordsById.get(id)?.status === "succeeded"),
        );
        const blocked = remaining.filter((record) =>
          record.step.dependsOn.some((id) => {
            const status = recordsById.get(id)?.status;
            return status === "failed" || status === "skipped";
          }),
        );

        for (const record of blocked) record.status = "skipped";
        remaining = remaining.filter((record) => !blocked.includes(record));
        if (remaining.length === 0) break;
        if (ready.length === 0) {
          throw new Error("Execution stalled: no pending step is ready to run.");
        }

        // Stable, sequential execution keeps behavior predictable in the first runtime slice.
        const record = ready[0]!;
        const capability = this.capabilities.get(record.step.capability);
        if (!capability) throw new MissingCapabilityError(record.step.capability);

        record.status = "running";
        const context: ExecutionContext = { objective, plan, completedSteps: completed };
        const result = await capability.execute(record.step.input, context);
        completed.set(record.step.id, result);
        record.result = result;
        record.status = "succeeded";
        remaining = remaining.filter((item) => item !== record);
      }

      const evaluation = await this.dependencies.evaluator.evaluate(objective, plan, completed);
      run.evaluation = evaluation;
      run.status = evaluation.passed ? "succeeded" : "failed";
    } catch (error) {
      const active = records.find((record) => record.status === "running");
      if (active) {
        active.status = "failed";
        active.error = error instanceof Error ? error.message : String(error);
      } else {
        const firstPending = records.find((record) => record.status === "pending");
        if (firstPending) {
          firstPending.status = "failed";
          firstPending.error = error instanceof Error ? error.message : String(error);
        }
      }
      for (const record of records) {
        if (record.status === "pending") record.status = "skipped";
      }
      run.status = "failed";
    }

    run.updatedAt = this.now().toISOString();
    return run;
  }

  private assertObjective(objective: Objective): void {
    if (!objective.id.trim() || !objective.description.trim() || !objective.requestedBy.trim()) {
      throw new Error("Objective id, description, and requestedBy are required.");
    }
    if (objective.successCriteria.length === 0 || objective.successCriteria.some((criterion) => !criterion.trim())) {
      throw new Error("At least one non-empty success criterion is required.");
    }
  }
}
