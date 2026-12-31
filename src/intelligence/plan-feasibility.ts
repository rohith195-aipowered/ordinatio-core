import {
  canonicalJson,
  cloneAndFreezeJson,
  validatePlan,
  MAX_PLAN_STEPS,
} from "../core/plan-validator.js";
import { CapabilityRegistry } from "../core/capability-registry.js";
import type { ExecutionPlan, PlannedStep } from "../core/types.js";
import type { ExplicitAssumption } from "./intent-contracts.js";
import {
  SpecialistCatalogue,
  validateSpecialistEnablement,
  type SpecialistIdentity,
} from "./specialist-catalogue.js";
import type { SpecialistRegistry } from "./specialist-registry.js";

const MAX_PROPOSAL_BYTES = 256 * 1024;
const MAX_TEXT_ITEMS = 50;
const MAX_EVIDENCE_ITEMS = 20;

export interface IntelligencePlanTaskProposal {
  id: string;
  specialistId: string;
  specialistVersion: string;
  description: string;
  capabilityId: string;
  capabilityVersion: string;
  input: Record<string, unknown>;
  dependsOn: string[];
  expectedEvidence: string[];
  coversCriteria?: string[];
}

export interface IntelligencePlanProposal {
  schemaVersion: 1;
  objectiveId: string;
  rationale: string;
  tasks: IntelligencePlanTaskProposal[];
  assumptions: ExplicitAssumption[];
  unresolvedRisks: string[];
}

export interface FeasibleTaskAssignment {
  taskId: string;
  specialistId: string;
  specialistVersion: string;
  capabilityId: string;
  capabilityVersion: string;
  expectedEvidence: string[];
  coversCriteria: string[];
}

export interface FeasibleIntelligencePlan {
  catalogueVersion: string;
  plan: ExecutionPlan;
  assignments: FeasibleTaskAssignment[];
  /** Non-blocking assumptions and unresolved risks remain visible to the caller. */
  assumptions: ExplicitAssumption[];
  unresolvedRisks: string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`${label} contains unsupported fields: ${unknown.join(", ")}.`);
}

function requireString(value: unknown, label: string, max = 4_096): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${label} must be a non-empty string no longer than ${max} characters.`);
  }
}

function validateStringList(value: unknown, label: string, maxItems: number, allowEmpty = false): asserts value is string[] {
  if (!Array.isArray(value) || value.length > maxItems || (!allowEmpty && value.length === 0) ||
      value.some((item) => typeof item !== "string" || !item.trim() || item.length > 2_000) ||
      new Set(value).size !== value.length) {
    throw new Error(`${label} must contain ${allowEmpty ? "at most" : "between 1 and"} ${maxItems} unique non-empty strings.`);
  }
}

function validateAssumption(value: unknown, index: number): asserts value is ExplicitAssumption {
  const label = `assumptions[${index}]`;
  if (!isPlainRecord(value)) throw new Error(`${label} must be a plain object.`);
  exactKeys(value, ["id", "statement", "rationale", "requiresConfirmation"], label);
  requireString(value.id, `${label}.id`, 128);
  requireString(value.statement, `${label}.statement`);
  requireString(value.rationale, `${label}.rationale`);
  if (typeof value.requiresConfirmation !== "boolean") throw new Error(`${label}.requiresConfirmation must be boolean.`);
  if (value.requiresConfirmation) throw new Error(`${label} requires confirmation and cannot enter a feasible ready plan.`);
}

function validateProposal(value: unknown, expectedObjectiveId: string): asserts value is IntelligencePlanProposal {
  if (!isPlainRecord(value)) throw new Error("Intelligence plan proposal must be a plain object.");
  const encoded = canonicalJson(value);
  if (Buffer.byteLength(encoded, "utf8") > MAX_PROPOSAL_BYTES) {
    throw new Error(`Intelligence plan proposal exceeds the ${MAX_PROPOSAL_BYTES}-byte limit.`);
  }
  exactKeys(value, ["schemaVersion", "objectiveId", "rationale", "tasks", "assumptions", "unresolvedRisks"], "Intelligence plan proposal");
  if (value.schemaVersion !== 1) throw new Error("Intelligence plan proposal schemaVersion must be 1.");
  requireString(value.objectiveId, "Intelligence plan proposal objectiveId", 256);
  if (value.objectiveId !== expectedObjectiveId) {
    throw new Error(`Intelligence plan proposal targets ${value.objectiveId}, expected ${expectedObjectiveId}.`);
  }
  requireString(value.rationale, "Intelligence plan proposal rationale");
  if (!Array.isArray(value.tasks) || value.tasks.length === 0 || value.tasks.length > MAX_PLAN_STEPS) {
    throw new Error(`Intelligence plan proposal must contain between 1 and ${MAX_PLAN_STEPS} tasks.`);
  }
  const taskIds = new Set<string>();
  for (const [index, candidate] of value.tasks.entries()) {
    const label = `tasks[${index}]`;
    if (!isPlainRecord(candidate)) throw new Error(`${label} must be a plain object.`);
    exactKeys(candidate, [
      "id", "specialistId", "specialistVersion", "description",
      "capabilityId", "capabilityVersion", "input", "dependsOn", "expectedEvidence", "coversCriteria",
    ], label);
    for (const field of ["id", "specialistId", "specialistVersion", "description", "capabilityId", "capabilityVersion"] as const) {
      requireString(candidate[field], `${label}.${field}`, field === "description" ? 4_096 : 256);
    }
    const taskId = candidate.id as string;
    if (taskIds.has(taskId)) throw new Error(`Intelligence plan proposal contains duplicate task id ${taskId}.`);
    taskIds.add(taskId);
    if (!isPlainRecord(candidate.input)) throw new Error(`${label}.input must be a plain JSON object.`);
    canonicalJson(candidate.input);
    const dependencies = candidate.dependsOn;
    validateStringList(dependencies, `${label}.dependsOn`, MAX_PLAN_STEPS, true);
    if (dependencies.includes(taskId)) throw new Error(`${label} cannot depend on itself.`);
    validateStringList(candidate.expectedEvidence, `${label}.expectedEvidence`, MAX_EVIDENCE_ITEMS);
    if (candidate.coversCriteria !== undefined) {
      validateStringList(candidate.coversCriteria, `${label}.coversCriteria`, MAX_TEXT_ITEMS);
    }
  }
  for (const [index, candidate] of value.tasks.entries()) {
    const task = candidate as IntelligencePlanTaskProposal;
    for (const dependency of task.dependsOn) {
      if (!taskIds.has(dependency)) throw new Error(`Task ${task.id} depends on unknown task ${dependency}.`);
    }
  }
  if (!Array.isArray(value.assumptions) || value.assumptions.length > MAX_TEXT_ITEMS) {
    throw new Error(`Intelligence plan assumptions must contain at most ${MAX_TEXT_ITEMS} entries.`);
  }
  const assumptionIds = new Set<string>();
  value.assumptions.forEach((assumption, index) => {
    validateAssumption(assumption, index);
    if (assumptionIds.has(assumption.id)) throw new Error(`Intelligence plan contains duplicate assumption id ${assumption.id}.`);
    assumptionIds.add(assumption.id);
  });
  validateStringList(value.unresolvedRisks, "Intelligence plan unresolvedRisks", MAX_TEXT_ITEMS, true);
}

function assertAcyclic(tasks: readonly IntelligencePlanTaskProposal[]): void {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error(`Intelligence plan dependency cycle detected at task ${id}.`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id)!.dependsOn) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) visit(task.id);
}

/**
 * Deterministic trust boundary between an untrusted specialist plan proposal
 * and the existing Core ExecutionPlan. It never executes a capability.
 */
export function assessIntelligencePlanFeasibility(input: {
  proposal: unknown;
  expectedObjectiveId: string;
  catalogue: SpecialistCatalogue;
  capabilityRegistry: CapabilityRegistry;
  enabledSpecialists: readonly SpecialistIdentity[];
  /** Optional GAP-016 registry enforces the specialist contract as well as catalogue binding. */
  specialistRegistry?: SpecialistRegistry;
  /** Exact objective success criteria that the task graph must cover. */
  expectedCriteria?: readonly string[];
}): FeasibleIntelligencePlan {
  requireString(input.expectedObjectiveId, "Expected objective id", 256);
  validateProposal(input.proposal, input.expectedObjectiveId);
  const proposal = input.proposal;
  // A static catalogue is a versioned configuration artifact: reject stale
  // bindings anywhere in it, not only the binding selected by this proposal.
  for (const specialist of input.catalogue.list()) {
    for (const binding of specialist.capabilityBindings) {
      input.capabilityRegistry.resolve(binding.capabilityId, binding.capabilityVersion);
    }
  }
  const enabled = validateSpecialistEnablement(input.catalogue, input.enabledSpecialists);
  assertAcyclic(proposal.tasks);
  if (input.expectedCriteria !== undefined) {
    validateStringList([...input.expectedCriteria], "Expected objective criteria", MAX_TEXT_ITEMS);
    const expected = new Set(input.expectedCriteria);
    const covered = new Set<string>();
    for (const task of proposal.tasks) {
      for (const criterion of task.coversCriteria ?? []) {
        if (!expected.has(criterion)) throw new Error(`Task ${task.id} references unknown objective criterion: ${criterion}.`);
        covered.add(criterion);
      }
    }
    const missing = [...expected].filter((criterion) => !covered.has(criterion));
    if (missing.length) throw new Error(`Plan tasks do not cover objective success criteria: ${missing.join(", ")}.`);
  }

  const assignments: FeasibleTaskAssignment[] = [];
  const steps: PlannedStep[] = proposal.tasks.map((task) => {
    const specialist = input.catalogue.resolve(task.specialistId, task.specialistVersion);
    const identity = `${specialist.id}@${specialist.version}`;
    if (!enabled.has(identity)) throw new Error(`Specialist ${identity} is not enabled for this tenant.`);
    if (specialist.executionMode !== "runtime_capability") {
      throw new Error(`Specialist ${identity} is planning_only and cannot own a runtime execution task.`);
    }
    if (!specialist.capabilityBindings.some((binding) =>
      binding.capabilityId === task.capabilityId && binding.capabilityVersion === task.capabilityVersion)) {
      throw new Error(`Specialist ${identity} is not bound to capability ${task.capabilityId}@${task.capabilityVersion}.`);
    }
    if (input.specialistRegistry) {
      input.specialistRegistry.resolveCapability(
        { specialistId: specialist.id, specialistVersion: specialist.version },
        task.capabilityId,
        task.capabilityVersion,
      );
    }
    const capability = input.capabilityRegistry.resolve(task.capabilityId, task.capabilityVersion);
    input.capabilityRegistry.validateInput(capability, task.input);
    assignments.push({
      taskId: task.id,
      specialistId: specialist.id,
      specialistVersion: specialist.version,
      capabilityId: capability.id,
      capabilityVersion: capability.version,
      expectedEvidence: [...task.expectedEvidence],
      coversCriteria: [...(task.coversCriteria ?? [])],
    });
    return {
      id: task.id,
      description: task.description,
      capability: capability.id,
      capabilityVersion: capability.version,
      input: cloneAndFreezeJson(task.input),
      dependsOn: [...task.dependsOn],
      // These fields are compatibility hints only. Core derives effective risk,
      // permissions, side effects, and approval from trusted registry/policy data.
      risk: capability.risk ?? "high",
      requiresApproval: false,
    };
  });

  const plan: ExecutionPlan = {
    objectiveId: proposal.objectiveId,
    rationale: proposal.rationale,
    steps,
  };
  validatePlan(plan, input.expectedObjectiveId);
  return cloneAndFreezeJson({
    catalogueVersion: input.catalogue.version,
    plan,
    assignments,
    assumptions: proposal.assumptions,
    unresolvedRisks: [...proposal.unresolvedRisks],
  });
}
