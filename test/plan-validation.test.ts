import { describe, expect, it } from "vitest";
import { canonicalJson, cloneAndFreezeJson, validateObjective, validatePlan } from "../src/core/plan-validator.js";
import type { ExecutionPlan, Objective } from "../src/core/types.js";

const objective: Objective = {
  tenantId: "tenant-a", id: "objective-a", description: "Complete work",
  successCriteria: ["Done"], requestedBy: "user-a",
};
const validPlan: ExecutionPlan = {
  objectiveId: objective.id, rationale: "A valid plan",
  steps: [{
    id: "step-a", description: "Perform work", capability: "work.perform",
    input: { nested: { value: 1 } }, dependsOn: [], risk: "low", requiresApproval: false,
  }],
};

describe("untrusted objective and plan validation", () => {
  it("accepts a valid objective and plan", () => {
    expect(() => validateObjective(objective)).not.toThrow();
    expect(() => validatePlan(validPlan, objective.id)).not.toThrow();
  });

  it("rejects malformed objective fields and invalid context", () => {
    expect(() => validateObjective({ ...objective, tenantId: " " })).toThrow(/tenantId/);
    expect(() => validateObjective({ ...objective, successCriteria: [] })).toThrow(/success criterion/);
    expect(() => validateObjective({ ...objective, context: [] })).toThrow(/context/);
    expect(() => validateObjective({ ...objective, context: { value: Number.NaN } })).toThrow(/finite/);
  });

  it("rejects malformed plan structure, flags, and dependency arrays", () => {
    expect(() => validatePlan({ ...validPlan, rationale: " " })).toThrow(/rationale/);
    expect(() => validatePlan({ ...validPlan, steps: [{ ...validPlan.steps[0], dependsOn: "step-a" }] })).toThrow(/dependsOn/);
    expect(() => validatePlan({ ...validPlan, steps: [{ ...validPlan.steps[0], risk: "critical" }] })).toThrow(/risk/);
    expect(() => validatePlan({ ...validPlan, steps: [{ ...validPlan.steps[0], requiresApproval: "false" }] })).toThrow(/boolean/);
    expect(() => validatePlan({ ...validPlan, steps: [{ ...validPlan.steps[0], dependsOn: ["step-a", "step-a"] }] })).toThrow(/duplicate dependencies/);
  });

  it("rejects unknown dependency references and cycles", () => {
    expect(() => validatePlan({ ...validPlan, steps: [{ ...validPlan.steps[0], dependsOn: ["missing"] }] })).toThrow(/unknown step/);
    expect(() => validatePlan({
      ...validPlan,
      steps: [
        { ...validPlan.steps[0], id: "a", dependsOn: ["b"] },
        { ...validPlan.steps[0], id: "b", dependsOn: ["a"] },
      ],
    })).toThrow(/cycle/);
  });

  it("rejects non-JSON values, cycles, sparse arrays, and non-plain objects", () => {
    expect(() => canonicalJson({ value: undefined })).toThrow(/Unsupported/);
    expect(() => canonicalJson({ value: Number.POSITIVE_INFINITY })).toThrow(/finite/);
    expect(() => canonicalJson({ value: 1n })).toThrow(/Unsupported/);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => canonicalJson(circular)).toThrow(/circular/);
    const sparse = new Array(2);
    expect(() => canonicalJson(sparse)).toThrow(/Sparse/);
    expect(() => canonicalJson({ date: new Date() })).toThrow(/plain object/);
    expect(() => canonicalJson({ fn() {} })).toThrow(/Unsupported/);
  });

  it("normalizes Unicode and sorts keys deterministically", () => {
    expect(canonicalJson({ z: 1, e\u0301: "e\u0301" })).toBe(canonicalJson({ "é": "é", z: 1 }));
  });

  it("clones and deeply freezes values without freezing caller-owned objects", () => {
    const original = { nested: { value: 1 } };
    const safe = cloneAndFreezeJson(original);
    expect(safe).not.toBe(original);
    expect(Object.isFrozen(safe)).toBe(true);
    expect(Object.isFrozen(safe.nested)).toBe(true);
    expect(Object.isFrozen(original)).toBe(false);
  });

  it("enforces plan size and step-count limits", () => {
    expect(() => validatePlan({
      ...validPlan,
      steps: Array.from({ length: 101 }, (_, index) => ({ ...validPlan.steps[0], id: `step-${index}` })),
    })).toThrow(/more than 100/);
    expect(() => validatePlan({
      ...validPlan,
      steps: [{ ...validPlan.steps[0], input: { payload: "x".repeat(270_000) } }],
    })).toThrow(/serialized size/);
  });
});
