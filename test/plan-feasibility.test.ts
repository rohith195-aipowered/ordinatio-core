import { describe, expect, it, vi } from "vitest";
import { CapabilityRegistry, type CapabilityRegistration } from "../src/core/capability-registry.js";
import { assessIntelligencePlanFeasibility, type IntelligencePlanProposal } from "../src/intelligence/plan-feasibility.js";
import { SpecialistCatalogue, type SpecialistDefinition } from "../src/intelligence/specialist-catalogue.js";

function capability(overrides: Partial<CapabilityRegistration> = {}) {
  const execute = vi.fn(async () => ({ summary: "done", output: { accepted: true } }));
  const registration: CapabilityRegistration = {
    id: "research.brief",
    version: "1.2.0",
    description: "Prepare a research brief.",
    risk: "medium",
    requiredPermissions: ["research:read"],
    sideEffect: "read_only",
    idempotencySupport: "native",
    timeoutMs: 10_000,
    inputSchema: {
      type: "object",
      properties: { topic: { type: "string", minLength: 3 } },
      required: ["topic"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { accepted: { type: "boolean" } },
      required: ["accepted"],
      additionalProperties: false,
    },
    execute,
    ...overrides,
  };
  return { registration, execute };
}

const specialist = (overrides: Partial<SpecialistDefinition> = {}): SpecialistDefinition => ({
  id: "research.strategy",
  version: "1.0.0",
  domain: "Research & Strategy",
  description: "Plans and coordinates bounded research work.",
  executionMode: "runtime_capability",
  capabilityBindings: [{ capabilityId: "research.brief", capabilityVersion: "1.2.0" }],
  ...overrides,
});

const proposal = (overrides: Partial<IntelligencePlanProposal> = {}): IntelligencePlanProposal => ({
  schemaVersion: 1,
  objectiveId: "objective-1",
  rationale: "Prepare a bounded market research brief.",
  tasks: [{
    id: "research",
    specialistId: "research.strategy",
    specialistVersion: "1.0.0",
    description: "Research the target market.",
    capabilityId: "research.brief",
    capabilityVersion: "1.2.0",
    input: { topic: "Hyderabad home services" },
    dependsOn: [],
    expectedEvidence: ["A sourced competitor brief"],
    coversCriteria: ["Market brief delivered"],
  }],
  assumptions: [],
  unresolvedRisks: [],
  ...overrides,
});

function setup(definitions: SpecialistDefinition[] = [specialist()]) {
  const cap = capability();
  return {
    cap,
    catalogue: new SpecialistCatalogue("1.0.0", definitions),
    registry: new CapabilityRegistry([cap.registration]),
    enabledSpecialists: [{ specialistId: "research.strategy", specialistVersion: "1.0.0" }],
  };
}

describe("intelligence plan feasibility", () => {
  it("converts a feasible proposal into a Core plan using exact trusted capability metadata", () => {
    const state = setup();
    const result = assessIntelligencePlanFeasibility({
      proposal: proposal({ tasks: [{
        ...proposal().tasks[0]!,
        // Model-supplied values are deliberately not accepted as authoritative fields.
      }] }),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    });
    expect(result.catalogueVersion).toBe("1.0.0");
    expect(result.plan.steps[0]).toMatchObject({
      id: "research",
      capability: "research.brief",
      capabilityVersion: "1.2.0",
      risk: "medium",
      requiresApproval: false,
    });
    expect(result.assignments).toEqual([{
      taskId: "research",
      specialistId: "research.strategy",
      specialistVersion: "1.0.0",
      capabilityId: "research.brief",
      capabilityVersion: "1.2.0",
      expectedEvidence: ["A sourced competitor brief"],
      coversCriteria: ["Market brief delivered"],
    }]);
    expect(result.assumptions).toEqual([]);
    expect(result.unresolvedRisks).toEqual([]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.plan.steps[0]!.input)).toBe(true);
    expect(state.cap.execute).not.toHaveBeenCalled();
  });

  it("fails closed for disabled, unknown, and planning-only specialists", () => {
    const state = setup();
    const args = {
      proposal: proposal(),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
    };
    expect(() => assessIntelligencePlanFeasibility({
      ...args, enabledSpecialists: [],
    })).toThrow(/not enabled/);
    expect(() => assessIntelligencePlanFeasibility({
      ...args,
      proposal: proposal({ tasks: [{ ...proposal().tasks[0]!, specialistId: "unknown" }] }),
      enabledSpecialists: state.enabledSpecialists,
    })).toThrow(/not present/);

    const planningOnly = setup([specialist({
      executionMode: "planning_only",
      capabilityBindings: [],
    })]);
    expect(() => assessIntelligencePlanFeasibility({
      proposal: proposal(),
      expectedObjectiveId: "objective-1",
      catalogue: planningOnly.catalogue,
      capabilityRegistry: planningOnly.registry,
      enabledSpecialists: planningOnly.enabledSpecialists,
    })).toThrow(/planning_only/);
  });

  it("requires the specialist to own the exact capability ID and version binding", () => {
    const cap = capability();
    const olderVersion = { ...cap.registration, version: "1.1.0" };
    const catalogue = new SpecialistCatalogue("1.0.0", [specialist({
      capabilityBindings: [{ capabilityId: "research.brief", capabilityVersion: "1.1.0" }],
    })]);
    const registry = new CapabilityRegistry([cap.registration, olderVersion]);
    expect(() => assessIntelligencePlanFeasibility({
      proposal: proposal(),
      expectedObjectiveId: "objective-1",
      catalogue,
      capabilityRegistry: registry,
      enabledSpecialists: [{ specialistId: "research.strategy", specialistVersion: "1.0.0" }],
    })).toThrow(/not bound to capability/);
  });

  it("never silently resolves a missing capability version or an unknown capability", () => {
    const state = setup();
    const task = proposal().tasks[0]!;
    const unavailableVersion = setup([specialist({
      capabilityBindings: [{ capabilityId: "research.brief", capabilityVersion: "9.0.0" }],
    })]);
    expect(() => assessIntelligencePlanFeasibility({
      proposal: proposal({ tasks: [{ ...task, capabilityVersion: "9.0.0" }] }),
      expectedObjectiveId: "objective-1",
      catalogue: unavailableVersion.catalogue,
      capabilityRegistry: unavailableVersion.registry,
      enabledSpecialists: unavailableVersion.enabledSpecialists,
    })).toThrow(/not registered/);
    expect(() => assessIntelligencePlanFeasibility({
      proposal: proposal({ tasks: [{ ...task, capabilityId: "unknown.capability" }] }),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    })).toThrow(/not bound to capability/);
  });

  it("validates capability input against the exact registry schema", () => {
    const state = setup();
    const task = proposal().tasks[0]!;
    for (const input of [{}, { topic: 42 }, { topic: "ok", privileged: true }]) {
      expect(() => assessIntelligencePlanFeasibility({
        proposal: proposal({ tasks: [{ ...task, input }] }),
        expectedObjectiveId: "objective-1",
        catalogue: state.catalogue,
        capabilityRegistry: state.registry,
        enabledSpecialists: state.enabledSpecialists,
      })).toThrow();
    }
  });

  it("rejects malformed proposals, authority fields, mismatched objectives, and unconfirmed assumptions", () => {
    const state = setup();
    const args = {
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    };
    expect(() => assessIntelligencePlanFeasibility({
      ...args, proposal: { ...proposal(), tenantId: "attacker" },
    })).toThrow(/unsupported fields/);
    expect(() => assessIntelligencePlanFeasibility({
      ...args, proposal: proposal({ objectiveId: "other-objective" }),
    })).toThrow(/targets other-objective/);
    expect(() => assessIntelligencePlanFeasibility({
      ...args,
      proposal: proposal({ assumptions: [{
        id: "capital",
        statement: "The founder has enough capital.",
        rationale: "Inferred.",
        requiresConfirmation: true,
      }] }),
    })).toThrow(/requires confirmation/);
    expect(() => assessIntelligencePlanFeasibility({
      ...args, proposal: { ...proposal(), plan: {} },
    })).toThrow(/unsupported fields/);
  });

  it("rejects invalid task dependencies and cycles before conversion", () => {
    const state = setup();
    const first = proposal().tasks[0]!;
    const second = { ...first, id: "second", dependsOn: ["research"] };
    expect(() => assessIntelligencePlanFeasibility({
      proposal: proposal({ tasks: [{ ...first, dependsOn: ["missing"] }] }),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    })).toThrow(/unknown task/);
    expect(() => assessIntelligencePlanFeasibility({
      proposal: proposal({ tasks: [{ ...first, dependsOn: ["second"] }, second] }),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    })).toThrow(/cycle detected/);
  });

  it("rejects model-supplied risk, permissions, and other execution authority fields", () => {
    const state = setup();
    const task = { ...proposal().tasks[0]!, risk: "low", requiredPermissions: [] };
    expect(() => assessIntelligencePlanFeasibility({
      proposal: proposal({ tasks: [task as never] }),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    })).toThrow(/unsupported fields/);
  });

  it("rejects duplicate task IDs and empty evidence expectations", () => {
    const state = setup();
    const task = proposal().tasks[0]!;
    expect(() => assessIntelligencePlanFeasibility({
      proposal: proposal({ tasks: [task, task] }),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    })).toThrow(/duplicate task id/);
    expect(() => assessIntelligencePlanFeasibility({
      proposal: proposal({ tasks: [{ ...task, expectedEvidence: [] }] }),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    })).toThrow(/expectedEvidence/);
  });

  it("rejects hostile JSON values before reading task fields", () => {
    const state = setup();
    let getterCalled = false;
    const unsafe = {
      ...proposal(),
      get tenantId() { getterCalled = true; return "attacker"; },
    };
    expect(() => assessIntelligencePlanFeasibility({
      proposal: unsafe,
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    })).toThrow();
    expect(getterCalled).toBe(false);
  });
  it("rejects stale capability bindings anywhere in the static catalogue", () => {
    const state = setup([
      specialist(),
      specialist({
        id: "operations.coordination",
        version: "1.0.0",
        domain: "Business Operations",
        description: "Coordinates bounded workforce operations.",
        capabilityBindings: [{ capabilityId: "operations.schedule", capabilityVersion: "3.0.0" }],
      }),
    ]);
    expect(() => assessIntelligencePlanFeasibility({
      proposal: proposal(),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    })).toThrow(/No capability registered with id: operations.schedule/);
  });

  it("preserves non-blocking assumptions and unresolved risks for governed review", () => {
    const state = setup();
    const assumptions = [{
      id: "market-size",
      statement: "The initial serviceable market is concentrated in the selected area.",
      rationale: "A planning assumption pending research.",
      requiresConfirmation: false,
    }];
    const unresolvedRisks = ["Worker availability may constrain launch capacity."];
    const result = assessIntelligencePlanFeasibility({
      proposal: proposal({ assumptions, unresolvedRisks }),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    });
    expect(result.assumptions).toEqual(assumptions);
    expect(result.unresolvedRisks).toEqual(unresolvedRisks);
    expect(Object.isFrozen(result.assumptions[0])).toBe(true);
    expect(Object.isFrozen(result.unresolvedRisks)).toBe(true);
  });

  it("requires every objective success criterion to be covered by at least one task", () => {
    const state = setup();
    const args = {
      proposal: proposal(),
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    };
    expect(() => assessIntelligencePlanFeasibility({
      ...args, expectedCriteria: ["Market brief delivered", "Pricing model validated"],
    })).toThrow(/do not cover objective success criteria: Pricing model validated/);
    expect(() => assessIntelligencePlanFeasibility({
      ...args,
      proposal: proposal({ tasks: [{ ...proposal().tasks[0]!, coversCriteria: ["unrelated"] }] }),
      expectedCriteria: ["Market brief delivered"],
    })).toThrow(/unknown objective criterion/);
    expect(assessIntelligencePlanFeasibility({
      ...args, expectedCriteria: ["Market brief delivered"],
    }).assignments[0]?.coversCriteria).toEqual(["Market brief delivered"]);
  });

  it("preserves legacy proposal compatibility when criterion coverage is not requested", () => {
    const state = setup();
    const legacy = proposal();
    const { coversCriteria: _coverage, ...legacyTask } = legacy.tasks[0]!;
    const legacyProposal = proposal({ tasks: [legacyTask] as never });
    expect(assessIntelligencePlanFeasibility({
      proposal: legacyProposal,
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
    }).assignments[0]?.coversCriteria).toEqual([]);
    expect(() => assessIntelligencePlanFeasibility({
      proposal: legacyProposal,
      expectedObjectiveId: "objective-1",
      catalogue: state.catalogue,
      capabilityRegistry: state.registry,
      enabledSpecialists: state.enabledSpecialists,
      expectedCriteria: ["Market brief delivered"],
    })).toThrow(/do not cover objective success criteria/);
  });


  it("accepts a cross-specialist task graph with explicit dependency and complete objective coverage", () => {
    const research = capability();
    const operationsExecute = vi.fn(async () => ({ summary: "Operations plan prepared", output: { accepted: true } }));
    const operationsCapability: CapabilityRegistration = {
      ...research.registration,
      id: "operations.launch_plan",
      version: "1.0.0",
      description: "Prepare a bounded launch-readiness plan from completed research.",
      execute: operationsExecute,
    };
    const catalogue = new SpecialistCatalogue("1.1.0", [
      specialist(),
      specialist({
        id: "business.operations",
        version: "1.0.0",
        domain: "Business Operations",
        description: "Turns validated research into a bounded launch-readiness plan.",
        capabilityBindings: [{ capabilityId: "operations.launch_plan", capabilityVersion: "1.0.0" }],
      }),
    ]);
    const registry = new CapabilityRegistry([research.registration, operationsCapability]);
    const enabledSpecialists = [
      { specialistId: "research.strategy", specialistVersion: "1.0.0" },
      { specialistId: "business.operations", specialistVersion: "1.0.0" },
    ];
    const result = assessIntelligencePlanFeasibility({
      expectedObjectiveId: "objective-1",
      catalogue,
      capabilityRegistry: registry,
      enabledSpecialists,
      expectedCriteria: ["Market evidence assembled", "Launch-readiness plan prepared"],
      proposal: {
        schemaVersion: 1,
        objectiveId: "objective-1",
        rationale: "Use evidence gathering as an input to a separate launch-readiness workstream.",
        tasks: [
          {
            id: "research",
            specialistId: "research.strategy",
            specialistVersion: "1.0.0",
            description: "Assemble the market evidence needed for launch planning.",
            capabilityId: "research.brief",
            capabilityVersion: "1.2.0",
            input: { topic: "Hyderabad home services market" },
            dependsOn: [],
            expectedEvidence: ["Source-linked market evidence"],
            coversCriteria: ["Market evidence assembled"],
          },
          {
            id: "launch-plan",
            specialistId: "business.operations",
            specialistVersion: "1.0.0",
            description: "Prepare a launch-readiness plan using the completed market evidence.",
            capabilityId: "operations.launch_plan",
            capabilityVersion: "1.0.0",
            input: { topic: "Launch readiness based on market evidence" },
            dependsOn: ["research"],
            expectedEvidence: ["Bounded launch-readiness plan"],
            coversCriteria: ["Launch-readiness plan prepared"],
          },
        ],
        assumptions: [],
        unresolvedRisks: [],
      },
    });

    expect(result.catalogueVersion).toBe("1.1.0");
    expect(result.assignments).toMatchObject([
      { taskId: "research", specialistId: "research.strategy", capabilityId: "research.brief" },
      { taskId: "launch-plan", specialistId: "business.operations", capabilityId: "operations.launch_plan" },
    ]);
    expect(result.plan.steps).toMatchObject([
      { id: "research", dependsOn: [] },
      { id: "launch-plan", dependsOn: ["research"] },
    ]);
    expect(research.execute).not.toHaveBeenCalled();
    expect(operationsExecute).not.toHaveBeenCalled();
  });

});
