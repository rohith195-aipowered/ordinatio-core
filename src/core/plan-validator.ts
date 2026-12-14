import { PlanValidationError } from "./errors.js";
import type { ExecutionPlan, Objective, PlannedStep } from "./types.js";

export const MAX_PLAN_STEPS = 100;
export const MAX_JSON_DEPTH = 32;
export const MAX_JSON_NODES = 10_000;
export const MAX_PLAN_INPUT_BYTES = 256 * 1024;

function fail(message: string): never { throw new PlanValidationError(message); }
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function requiredString(value: unknown, label: string, max = 4_096): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    fail(`${label} must be a non-empty string no longer than ${max} characters.`);
  }
}

/** Validate and canonicalize a JSON value, rejecting JavaScript-only and ambiguous values. */
export function canonicalJson(value: unknown): string {
  let nodes = 0;
  const ancestors = new Set<object>();
  const visit = (item: unknown, depth: number): unknown => {
    nodes += 1;
    if (nodes > MAX_JSON_NODES) fail(`JSON value exceeds the ${MAX_JSON_NODES} node limit.`);
    if (depth > MAX_JSON_DEPTH) fail(`JSON value exceeds the maximum depth of ${MAX_JSON_DEPTH}.`);
    if (item === null || typeof item === "boolean") return item;
    if (typeof item === "string") return item.normalize("NFC");
    if (typeof item === "number") {
      if (!Number.isFinite(item)) fail("JSON numbers must be finite.");
      return Object.is(item, -0) ? 0 : item;
    }
    if (typeof item !== "object") fail(`Unsupported JSON value type: ${typeof item}.`);
    if (ancestors.has(item)) fail("JSON values cannot contain circular references.");
    ancestors.add(item);
    try {
      if (Array.isArray(item)) {
        const output: unknown[] = [];
        for (let index = 0; index < item.length; index += 1) {
          if (!Object.prototype.hasOwnProperty.call(item, index)) fail("Sparse arrays are not valid JSON input.");
          output.push(visit(item[index], depth + 1));
        }
        if (Object.getOwnPropertySymbols(item).length > 0 ||
            Reflect.ownKeys(item).some((key) => key !== "length" &&
              (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length))) {
          fail("Arrays cannot contain custom properties.");
        }
        return output;
      }
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) fail("JSON objects must have a plain object prototype.");
      if (Object.getOwnPropertySymbols(item).length > 0) fail("JSON objects cannot contain symbol keys.");
      const descriptors = Object.getOwnPropertyDescriptors(item);
      const normalizedEntries = Object.keys(descriptors).map((key) => ({ key, normalizedKey: key.normalize("NFC"), descriptor: descriptors[key]! }));
      normalizedEntries.sort((left, right) => left.normalizedKey < right.normalizedKey ? -1 : left.normalizedKey > right.normalizedKey ? 1 : 0);
      const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const normalizedKeys = new Set<string>();
      for (const { normalizedKey, descriptor } of normalizedEntries) {
        if (!descriptor.enumerable || !("value" in descriptor)) fail("JSON objects cannot contain accessors or non-enumerable properties.");
        if (normalizedKeys.has(normalizedKey)) fail("JSON object keys collide after Unicode NFC normalization.");
        normalizedKeys.add(normalizedKey);
        output[normalizedKey] = visit(descriptor.value, depth + 1);
      }
      return output;
    } finally { ancestors.delete(item); }
  };
  return JSON.stringify(visit(value, 0));
}

export function cloneAndFreezeJson<T>(value: T): T {
  const serialized = canonicalJson(value);
  const clone = JSON.parse(serialized) as T;
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== "object" || Object.isFrozen(item)) return;
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(clone);
  return clone;
}

export function validateObjective(value: unknown): asserts value is Objective {
  if (!isRecord(value)) fail("Objective must be an object.");
  requiredString(value.tenantId, "Objective tenantId", 256);
  requiredString(value.id, "Objective id", 256);
  requiredString(value.description, "Objective description");
  requiredString(value.requestedBy, "Objective requestedBy", 256);
  if (!Array.isArray(value.successCriteria) || value.successCriteria.length === 0 ||
      value.successCriteria.some((criterion) => typeof criterion !== "string" || !criterion.trim())) {
    fail("Objective must contain at least one non-empty success criterion.");
  }
  if (value.successCriteria.length > 100) fail("Objective cannot contain more than 100 success criteria.");
  if (value.constraints !== undefined && (!Array.isArray(value.constraints) ||
      value.constraints.some((item) => typeof item !== "string" || !item.trim()))) {
    fail("Objective constraints must be an array of non-empty strings.");
  }
  if (value.context !== undefined && !isRecord(value.context)) fail("Objective context must be a JSON object.");
  if (value.context !== undefined && Buffer.byteLength(canonicalJson(value.context), "utf8") > MAX_PLAN_INPUT_BYTES) {
    fail(`Objective context exceeds the maximum serialized size of ${MAX_PLAN_INPUT_BYTES} bytes.`);
  }
  if (value.provenance !== undefined) {
    if (!isRecord(value.provenance)) fail("Objective provenance must be a JSON object.");
    if (Buffer.byteLength(canonicalJson(value.provenance), "utf8") > 64 * 1024) {
      fail("Objective provenance exceeds the maximum serialized size of 65536 bytes.");
    }
  }
}

export function validatePlan(value: unknown, expectedObjectiveId?: string): asserts value is ExecutionPlan {
  if (!isRecord(value)) fail("Planner output must be an object.");
  requiredString(value.objectiveId, "Plan objectiveId", 256);
  if (expectedObjectiveId !== undefined && value.objectiveId !== expectedObjectiveId) {
    fail(`Planner returned a plan for ${value.objectiveId}, expected ${expectedObjectiveId}.`);
  }
  requiredString(value.rationale, "Plan rationale");
  if (!Array.isArray(value.steps) || value.steps.length === 0) fail("Plan must contain at least one step.");
  if (value.steps.length > MAX_PLAN_STEPS) fail(`Plan cannot contain more than ${MAX_PLAN_STEPS} steps.`);

  const ids = new Set<string>();
  for (const candidate of value.steps) {
    if (!isRecord(candidate)) fail("Every plan step must be an object.");
    const step = candidate as unknown as PlannedStep;
    requiredString(step.id, "Step id", 256);
    requiredString(step.description, `Step ${step.id} description`);
    requiredString(step.capability, `Step ${step.id} capability`, 256);
    if (step.capabilityVersion !== undefined) requiredString(step.capabilityVersion, `Step ${step.id} capabilityVersion`, 128);
    if (ids.has(step.id)) fail(`Duplicate step id: ${step.id}`);
    ids.add(step.id);
    if (!isRecord(step.input)) fail(`Step ${step.id} input must be a JSON object.`);
    if (!Array.isArray(step.dependsOn) || step.dependsOn.some((dependency) => typeof dependency !== "string" || !dependency.trim())) {
      fail(`Step ${step.id} dependsOn must be an array of non-empty step ids.`);
    }
    if (new Set(step.dependsOn).size !== step.dependsOn.length) fail(`Step ${step.id} contains duplicate dependencies.`);
    if (step.risk !== "low" && step.risk !== "medium" && step.risk !== "high") fail(`Step ${step.id} has an invalid risk level.`);
    if (typeof step.requiresApproval !== "boolean") fail(`Step ${step.id} requiresApproval must be a boolean.`);
    canonicalJson(step.input);
  }

  for (const candidate of value.steps) {
    const step = candidate as unknown as PlannedStep;
    for (const dependency of step.dependsOn) {
      if (!ids.has(dependency)) fail(`Step ${step.id} depends on unknown step ${dependency}.`);
      if (dependency === step.id) fail(`Step ${step.id} cannot depend on itself.`);
    }
  }

  const byId = new Map((value.steps as PlannedStep[]).map((step) => [step.id, step]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) fail(`Dependency cycle detected at step ${id}.`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id)!.dependsOn) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);

  const encoded = canonicalJson(value);
  if (Buffer.byteLength(encoded, "utf8") > MAX_PLAN_INPUT_BYTES) {
    fail(`Plan exceeds the maximum serialized size of ${MAX_PLAN_INPUT_BYTES} bytes.`);
  }
}
