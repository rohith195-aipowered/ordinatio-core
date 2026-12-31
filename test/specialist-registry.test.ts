import { describe, expect, it } from "vitest";
import { CapabilityRegistry, type CapabilityRegistration } from "../src/core/capability-registry.js";
import { SpecialistCatalogue, type SpecialistDefinition } from "../src/intelligence/specialist-catalogue.js";
import { SpecialistRegistry } from "../src/intelligence/specialist-registry.js";
import type { SpecialistContract } from "../src/intelligence/specialist-contract.js";

const capability = (overrides: Partial<CapabilityRegistration> = {}): CapabilityRegistration => ({
  id: "research.market_brief",
  version: "1.1.0",
  description: "Produce a source-linked market brief.",
  risk: "low",
  requiredPermissions: ["research.web.read"],
  sideEffect: "read_only",
  idempotencySupport: "native",
  timeoutMs: 30_000,
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  outputSchema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"], additionalProperties: false },
  async execute() { return { summary: "Research complete", output: { summary: "Verified brief" } }; },
  ...overrides,
});

const definition: SpecialistDefinition = {
  id: "research",
  version: "1.1.0",
  domain: "research_and_strategy",
  description: "Researches defined business questions.",
  capabilityBindings: [{ capabilityId: "research.market_brief", capabilityVersion: "1.1.0" }],
  executionMode: "runtime_capability",
};

const contract: SpecialistContract = {
  schemaVersion: 1,
  specialistId: "research",
  specialistVersion: "1.1.0",
  role: "Research and Strategy Specialist",
  responsibilities: ["Gather relevant sources", "Synthesize evidence-linked findings"],
  outOfScope: ["Publish content", "Contact prospects", "Make business commitments"],
  permissionCeiling: ["research.web.read"],
  dataAccess: { readScopes: ["business.profile.read"], writeScopes: [] },
  execution: {
    mode: "core_capability_only",
    maxTaskDurationMs: 60_000,
    cancellationRequired: true,
    retryAuthority: "core_policy_only",
  },
  verification: {
    requirements: ["Every material finding references supporting sources"],
    completionAuthority: "core_evidence_and_evaluation",
  },
  failureHandling: {
    supportedStates: ["needs_clarification", "blocked", "failed", "partially_completed"],
    escalationRequiredFor: ["blocked", "failed"],
  },
};

function registry(input: {
  capability?: CapabilityRegistration;
  enabled?: boolean;
  specialist?: SpecialistDefinition;
  specialistContract?: SpecialistContract;
} = {}) {
  const catalogue = new SpecialistCatalogue("1.0.0", [input.specialist ?? definition]);
  return new SpecialistRegistry({
    catalogue,
    capabilityRegistry: new CapabilityRegistry([input.capability ?? capability()]),
    contracts: [input.specialistContract ?? contract],
    enabledSpecialists: input.enabled === false ? [] : [{ specialistId: "research", specialistVersion: "1.1.0" }],
  });
}

describe("GAP-016 specialist contract and registry", () => {
  it("resolves an exact enabled specialist and its exact Core capability metadata", () => {
    const resolved = registry().resolveCapability(
      { specialistId: "research", specialistVersion: "1.1.0" },
      "research.market_brief",
      "1.1.0",
    );
    expect(resolved.specialist.contract.role).toBe("Research and Strategy Specialist");
    expect(resolved.capability.requiredPermissions).toEqual(["research.web.read"]);
    expect(Object.isFrozen(resolved.specialist.contract)).toBe(true);
    expect(() => registry().resolve({ specialistId: "research", specialistVersion: "2.0.0" })).toThrow(/not enabled/);
  });

  it("rejects specialist contracts without a matching catalogue identity", () => {
    expect(() => registry({
      specialistContract: { ...contract, specialistVersion: "2.0.0" },
    })).toThrow(/has no matching contract/);
  });

  it("rejects stale capability bindings and capabilities outside the permission ceiling", () => {
    expect(() => registry({ capability: capability({ version: "1.2.0" }) })).toThrow(/not registered/);
    expect(() => registry({
      capability: capability({ requiredPermissions: ["research.web.read", "customer.write"] }),
    })).toThrow(/does not permit capability permissions/);
  });

  it("rejects capability timeouts above the specialist task-duration ceiling", () => {
    expect(() => registry({
      capability: capability({ timeoutMs: 90_000 }),
      specialistContract: { ...contract, execution: { ...contract.execution, maxTaskDurationMs: 60_000 } },
    })).toThrow(/exceeds specialist/);
  });

  it("rejects a capability assignment not bound to the exact specialist version", () => {
    expect(() => registry().resolveCapability(
      { specialistId: "research", specialistVersion: "1.1.0" },
      "research.market_brief",
      "1.0.0",
    )).toThrow(/not bound/);
  });

  it("fails closed for tenant-disabled specialists", () => {
    expect(() => registry({ enabled: false }).resolve({
      specialistId: "research", specialistVersion: "1.1.0",
    })).toThrow(/not enabled/);
  });

  it("rejects contract attempts to weaken Core execution and verification authority", () => {
    expect(() => registry({
      specialistContract: {
        ...contract,
        execution: { ...contract.execution, retryAuthority: "specialist" as never },
      },
    })).toThrow(/Core-capability-only, cancellable, and Core-policy-retried/);
    expect(() => registry({
      specialistContract: {
        ...contract,
        verification: { ...contract.verification, completionAuthority: "specialist_response" as never },
      },
    })).toThrow(/Core evidence and evaluation/);
  });

  it("does not expose a capability execution function through registry metadata", () => {
    const resolved = registry().resolveCapability(
      { specialistId: "research", specialistVersion: "1.1.0" },
      "research.market_brief",
      "1.1.0",
    );
    expect("execute" in resolved.capability).toBe(false);
  });
});
