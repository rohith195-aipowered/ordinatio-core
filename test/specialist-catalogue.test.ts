import { describe, expect, it } from "vitest";
import {
  SpecialistCatalogue,
  validateSpecialistEnablement,
  type SpecialistDefinition,
} from "../src/intelligence/specialist-catalogue.js";

const runtimeSpecialist = (): SpecialistDefinition => ({
  id: "research.strategy",
  version: "1.0.0",
  domain: "Research & Strategy",
  description: "Produces bounded market and competitor research tasks.",
  executionMode: "runtime_capability",
  capabilityBindings: [{ capabilityId: "research.brief", capabilityVersion: "1.2.0" }],
});

describe("versioned specialist catalogue", () => {
  it("resolves only exact specialist identities and returns immutable metadata", () => {
    const catalogue = new SpecialistCatalogue("1.0.0", [runtimeSpecialist()]);
    const resolved = catalogue.resolve("research.strategy", "1.0.0");
    expect(resolved.capabilityBindings[0]).toEqual({
      capabilityId: "research.brief",
      capabilityVersion: "1.2.0",
    });
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved.capabilityBindings)).toBe(true);
    expect(() => catalogue.resolve("research.strategy", "2.0.0")).toThrow(/not present/);
    expect(() => catalogue.resolve("research.strategy", "")).toThrow(/non-empty/);
  });

  it("keeps the backing catalogue map inaccessible at runtime", () => {
    const catalogue = new SpecialistCatalogue("1.0.0", [runtimeSpecialist()]);
    expect(Object.isFrozen(catalogue)).toBe(true);
    expect(Object.hasOwn(catalogue, "definitions")).toBe(false);
    expect(Reflect.get(catalogue, "definitions")).toBeUndefined();
    expect(catalogue.resolve("research.strategy", "1.0.0").id).toBe("research.strategy");
  });

  it("rejects duplicate specialist identities and duplicate exact capability bindings", () => {
    const definition = runtimeSpecialist();
    expect(() => new SpecialistCatalogue("1.0.0", [definition, definition])).toThrow(/already defined/);
    expect(() => new SpecialistCatalogue("1.0.0", [{
      ...definition,
      capabilityBindings: [...definition.capabilityBindings, ...definition.capabilityBindings],
    }])).toThrow(/duplicate capability binding/);
  });

  it("requires exact semver bindings and valid execution-mode binding shapes", () => {
    const base = runtimeSpecialist();
    expect(() => new SpecialistCatalogue("latest", [base])).toThrow(/catalogue version must be a semantic version/);
    expect(() => new SpecialistCatalogue("1.0.0", [{ ...base, capabilityBindings: [{ capabilityId: "x", capabilityVersion: "latest" }] }])).toThrow(/exact semantic version/);
    expect(() => new SpecialistCatalogue("1.0.0", [{ ...base, capabilityBindings: [] }])).toThrow(/at least one exact capability binding/);
    expect(() => new SpecialistCatalogue("1.0.0", [{
      ...base, executionMode: "planning_only",
    }])).toThrow(/planning_only specialists cannot declare/);
  });

  it("rejects unknown metadata fields rather than shadowing capability security metadata", () => {
    expect(() => new SpecialistCatalogue("1.0.0", [{
      ...runtimeSpecialist(),
      requiredPermissions: ["admin"],
      risk: "low",
    } as SpecialistDefinition])).toThrow(/unsupported fields/);
  });

  it("validates a trusted tenant enablement overlay against exact catalogue versions", () => {
    const catalogue = new SpecialistCatalogue("1.0.0", [runtimeSpecialist()]);
    const enabled = validateSpecialistEnablement(catalogue, [{
      specialistId: "research.strategy",
      specialistVersion: "1.0.0",
    }]);
    expect(enabled.has("research.strategy@1.0.0")).toBe(true);
    expect(() => validateSpecialistEnablement(catalogue, [{
      specialistId: "research.strategy",
      specialistVersion: "2.0.0",
    }])).toThrow(/not present/);
    expect(() => validateSpecialistEnablement(catalogue, [
      { specialistId: "research.strategy", specialistVersion: "1.0.0" },
      { specialistId: "research.strategy", specialistVersion: "1.0.0" },
    ])).toThrow(/duplicate/);
    expect(() => validateSpecialistEnablement(catalogue, [{
      specialistId: "research.strategy",
      specialistVersion: "1.0.0",
      permissions: ["admin"],
    } as never])).toThrow(/unsupported fields/);
  });

  it("rejects JavaScript-only catalogue input before reading definitions", () => {
    let getterCalled = false;
    const unsafe = {
      id: "research.strategy",
      version: "1.0.0",
      domain: "Research",
      description: "Research",
      executionMode: "runtime_capability",
      capabilityBindings: [{ capabilityId: "research.brief", capabilityVersion: "1.2.0" }],
      get risk() { getterCalled = true; return "low"; },
    };
    expect(() => new SpecialistCatalogue("1.0.0", [unsafe] as never)).toThrow();
    expect(getterCalled).toBe(false);
  });
});
