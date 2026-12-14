import { canonicalJson, cloneAndFreezeJson } from "../core/plan-validator.js";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

export interface SpecialistCapabilityBinding {
  capabilityId: string;
  capabilityVersion: string;
}

/**
 * Application routing metadata only. Capability execution contracts and all
 * security-sensitive execution metadata remain owned by CapabilityRegistry.
 */
export interface SpecialistDefinition {
  id: string;
  version: string;
  domain: string;
  description: string;
  capabilityBindings: SpecialistCapabilityBinding[];
  executionMode: "planning_only" | "runtime_capability";
}

export interface SpecialistIdentity {
  specialistId: string;
  specialistVersion: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireString(value: unknown, label: string, max = 512): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${label} must be a non-empty string no longer than ${max} characters.`);
  }
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`${label} contains unsupported fields: ${unknown.join(", ")}.`);
}

function validateDefinition(value: unknown, index: number): asserts value is SpecialistDefinition {
  const label = `specialists[${index}]`;
  if (!isPlainRecord(value)) throw new Error(`${label} must be a plain object.`);
  exactKeys(value, ["id", "version", "domain", "description", "capabilityBindings", "executionMode"], label);
  requireString(value.id, `${label}.id`, 128);
  requireString(value.version, `${label}.version`, 128);
  if (!SEMVER.test(value.version)) throw new Error(`${label}.version must be an exact semantic version.`);
  requireString(value.domain, `${label}.domain`, 128);
  requireString(value.description, `${label}.description`, 2_000);
  if (value.executionMode !== "planning_only" && value.executionMode !== "runtime_capability") {
    throw new Error(`${label}.executionMode is unsupported.`);
  }
  if (!Array.isArray(value.capabilityBindings) || value.capabilityBindings.length > 100) {
    throw new Error(`${label}.capabilityBindings must contain at most 100 bindings.`);
  }
  if (value.executionMode === "runtime_capability" && value.capabilityBindings.length === 0) {
    throw new Error(`${label} runtime_capability specialists must declare at least one exact capability binding.`);
  }
  if (value.executionMode === "planning_only" && value.capabilityBindings.length !== 0) {
    throw new Error(`${label} planning_only specialists cannot declare runtime capability bindings.`);
  }
  const bindings = new Set<string>();
  for (const [bindingIndex, candidate] of value.capabilityBindings.entries()) {
    const bindingLabel = `${label}.capabilityBindings[${bindingIndex}]`;
    if (!isPlainRecord(candidate)) throw new Error(`${bindingLabel} must be a plain object.`);
    exactKeys(candidate, ["capabilityId", "capabilityVersion"], bindingLabel);
    requireString(candidate.capabilityId, `${bindingLabel}.capabilityId`, 256);
    requireString(candidate.capabilityVersion, `${bindingLabel}.capabilityVersion`, 128);
    if (!SEMVER.test(candidate.capabilityVersion)) {
      throw new Error(`${bindingLabel}.capabilityVersion must be an exact semantic version.`);
    }
    const key = `${candidate.capabilityId}@${candidate.capabilityVersion}`;
    if (bindings.has(key)) throw new Error(`${label} contains duplicate capability binding ${key}.`);
    bindings.add(key);
  }
}

export class SpecialistCatalogue {
  readonly version: string;
  private readonly definitions = new Map<string, SpecialistDefinition>();

  constructor(version: string, definitions: SpecialistDefinition[]) {
    requireString(version, "Specialist catalogue version", 128);
    if (!SEMVER.test(version)) throw new Error("Specialist catalogue version must be a semantic version.");
    if (!Array.isArray(definitions) || definitions.length === 0 || definitions.length > 100) {
      throw new Error("Specialist catalogue must contain between 1 and 100 definitions.");
    }
    // Validate the complete input before reading any definition fields.
    canonicalJson(definitions);
    const identities = new Set<string>();
    definitions.forEach((definition, index) => {
      validateDefinition(definition, index);
      const identity = `${definition.id}@${definition.version}`;
      if (identities.has(identity)) throw new Error(`Specialist ${identity} is already defined in this catalogue.`);
      identities.add(identity);
      this.definitions.set(identity, cloneAndFreezeJson(definition));
    });
    this.version = version;
    Object.freeze(this);
  }

  resolve(id: string, version: string): SpecialistDefinition {
    requireString(id, "Specialist id", 128);
    requireString(version, "Specialist version", 128);
    if (!SEMVER.test(version)) throw new Error("Specialist resolution requires an exact semantic version.");
    const definition = this.definitions.get(`${id}@${version}`);
    if (!definition) throw new Error(`Specialist ${id}@${version} is not present in catalogue ${this.version}.`);
    return definition;
  }

  list(): SpecialistDefinition[] {
    return [...this.definitions.values()].map((definition) => cloneAndFreezeJson(definition));
  }
}

/** Validate the trusted tenant enablement overlay; it never mutates the static catalogue. */
export function validateSpecialistEnablement(
  catalogue: SpecialistCatalogue,
  enabled: readonly SpecialistIdentity[],
): ReadonlySet<string> {
  if (!Array.isArray(enabled) || enabled.length > 100) {
    throw new Error("Enabled specialist overlay must be an array of at most 100 identities.");
  }
  canonicalJson(enabled);
  const identities = new Set<string>();
  for (const [index, candidate] of enabled.entries()) {
    const label = `enabledSpecialists[${index}]`;
    if (!isPlainRecord(candidate)) throw new Error(`${label} must be a plain object.`);
    exactKeys(candidate, ["specialistId", "specialistVersion"], label);
    requireString(candidate.specialistId, `${label}.specialistId`, 128);
    requireString(candidate.specialistVersion, `${label}.specialistVersion`, 128);
    const definition = catalogue.resolve(candidate.specialistId, candidate.specialistVersion);
    const identity = `${definition.id}@${definition.version}`;
    if (identities.has(identity)) throw new Error(`Enabled specialist overlay contains duplicate ${identity}.`);
    identities.add(identity);
  }
  return identities;
}
