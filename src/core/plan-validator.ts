import { PlanValidationError } from "./errors.js";
import type { ExecutionPlan } from "./types.js";

/** Validate identifiers, dependency references, and acyclicity before execution. */
export function validatePlan(plan: ExecutionPlan): void {
  if (!plan.objectiveId.trim()) throw new PlanValidationError("Plan objectiveId is required.");
  if (plan.steps.length === 0) throw new PlanValidationError("Plan must contain at least one step.");

  const ids = new Set<string>();
  for (const step of plan.steps) {
    if (!step.id.trim()) throw new PlanValidationError("Every step must have an id.");
    if (!step.capability.trim()) throw new PlanValidationError(`Step ${step.id} must name a capability.`);
    if (ids.has(step.id)) throw new PlanValidationError(`Duplicate step id: ${step.id}`);
    ids.add(step.id);
  }

  for (const step of plan.steps) {
    for (const dependency of step.dependsOn) {
      if (!ids.has(dependency)) throw new PlanValidationError(`Step ${step.id} depends on unknown step ${dependency}.`);
      if (dependency === step.id) throw new PlanValidationError(`Step ${step.id} cannot depend on itself.`);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(plan.steps.map((step) => [step.id, step]));
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new PlanValidationError(`Dependency cycle detected at step ${id}.`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id)!.dependsOn) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const step of plan.steps) visit(step.id);
}
