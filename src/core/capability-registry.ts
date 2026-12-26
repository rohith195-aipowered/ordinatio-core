import type { Capability, CapabilityResult, RiskLevel } from "./types.js";
import { validateCapabilityRateLimit, type CapabilityRateLimit } from "./capability-admission.js";
import { validateCapabilityConcurrencyLimit, type CapabilityConcurrencyLimit } from "./capability-concurrency.js";
import { canonicalJson, cloneAndFreezeJson } from "./plan-validator.js";

export type CapabilityValueType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";

/** Deliberately small JSON Schema subset supported by the first registry version. */
export interface CapabilityValueSchema {
  type: CapabilityValueType;
  description?: string;
  enum?: unknown[];
  properties?: Record<string, CapabilityValueSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: CapabilityValueSchema;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}

export type CapabilitySideEffect = "read_only" | "reversible" | "irreversible";
export type CapabilityIdempotency = "native" | "adapter_managed" | "unsupported";

export interface CapabilityRegistration extends Capability {
  /** Immutable semantic version of this capability contract and implementation. */
  version: string;
  inputSchema: CapabilityValueSchema;
  outputSchema: CapabilityValueSchema;
  sideEffect: CapabilitySideEffect;
  idempotencySupport: CapabilityIdempotency;
  /** Maximum provider cost for one invocation, in USD microdollars. Required when budgets are enabled. */
  maxCostMicros?: number;
  /** Trusted maximum provider usage quantities reserved before invocation. */
  maxUsageUnits?: Array<{ unit: string; quantity: number }>;
  /** Maximum execution duration advertised to the runtime, in milliseconds. */
  timeoutMs: number;
  /** A separately registered capability that compensates this operation, when available. */
  compensationCapability?: string;
  /** Optional trusted per-tenant fixed-window admission limit. */
  rateLimit?: CapabilityRateLimit;
  /** Optional trusted per-tenant concurrency ceiling for this exact version. */
  concurrencyLimit?: CapabilityConcurrencyLimit;
}

function fail(path: string, message: string): never {
  throw new Error(`Capability contract violation at ${path}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateSchemaDefinition(schema: unknown, path: string, depth = 0): asserts schema is CapabilityValueSchema {
  if (!isRecord(schema)) throw new Error(`Invalid capability schema at ${path}: expected an object.`);
  if (depth > 16) throw new Error(`Capability schema at ${path} exceeds the maximum depth.`);
  const allowed = new Set([
    "type", "description", "enum", "properties", "required", "additionalProperties", "items",
    "minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems",
  ]);
  for (const key of Object.keys(schema)) {
    if (!allowed.has(key)) throw new Error(`Unsupported capability schema keyword at ${path}: ${key}.`);
  }
  const types: CapabilityValueType[] = ["object", "array", "string", "number", "integer", "boolean", "null"];
  if (!types.includes(schema.type as CapabilityValueType)) throw new Error(`Capability schema at ${path} requires a supported type.`);
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) throw new Error(`Capability schema enum at ${path} must be a non-empty array.`);
    for (const value of schema.enum) canonicalJson(value);
  }
  if (schema.type === "object") {
    if (schema.properties !== undefined && !isRecord(schema.properties)) throw new Error(`Capability schema properties at ${path} must be an object.`);
    if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((item) => typeof item !== "string" || !item.trim()))) {
      throw new Error(`Capability schema required at ${path} must contain non-empty strings.`);
    }
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") {
      throw new Error(`Capability schema additionalProperties at ${path} must be boolean.`);
    }
    for (const [key, child] of Object.entries((schema.properties ?? {}) as Record<string, unknown>)) {
      if (!key.trim()) throw new Error(`Capability schema at ${path} contains an empty property name.`);
      validateSchemaDefinition(child, `${path}.properties.${key}`, depth + 1);
    }
    for (const key of (schema.required ?? []) as string[]) {
      if (!(key in ((schema.properties ?? {}) as Record<string, unknown>))) {
        throw new Error(`Capability schema required property ${key} is not declared at ${path}.`);
      }
    }
  }
  if (schema.type === "array") {
    if (!schema.items) throw new Error(`Capability array schema at ${path} requires items.`);
    validateSchemaDefinition(schema.items, `${path}.items`, depth + 1);
  }
  for (const key of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    const value = schema[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) throw new Error(`Capability schema ${key} at ${path} must be a non-negative integer.`);
  }
  for (const key of ["minimum", "maximum"] as const) {
    const value = schema[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) throw new Error(`Capability schema ${key} at ${path} must be finite.`);
  }
  const minLength = schema.minLength as number | undefined;
  const maxLength = schema.maxLength as number | undefined;
  const minItems = schema.minItems as number | undefined;
  const maxItems = schema.maxItems as number | undefined;
  const minimum = schema.minimum as number | undefined;
  const maximum = schema.maximum as number | undefined;
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) throw new Error(`Capability schema length bounds are inverted at ${path}.`);
  if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) throw new Error(`Capability schema item bounds are inverted at ${path}.`);
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) throw new Error(`Capability schema numeric bounds are inverted at ${path}.`);
}

function matchesType(value: unknown, type: CapabilityValueType): boolean {
  switch (type) {
    case "object": return isRecord(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
  }
}

export function validateCapabilityValue(value: unknown, schema: CapabilityValueSchema, path = "$"): void {
  if (!matchesType(value, schema.type)) fail(path, `expected ${schema.type}.`);
  if (schema.enum && !schema.enum.some((candidate) => canonicalJson(candidate) === canonicalJson(value))) fail(path, "value is not in the allowed enum.");
  if (schema.type === "object") {
    const object = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) if (!(key in object)) fail(`${path}.${key}`, "required property is missing.");
    for (const [key, child] of Object.entries(object)) {
      const propertySchema = properties[key];
      if (!propertySchema) {
        if (schema.additionalProperties !== true) fail(`${path}.${key}`, "additional property is not allowed.");
      } else validateCapabilityValue(child, propertySchema, `${path}.${key}`);
    }
  } else if (schema.type === "array") {
    const items = value as unknown[];
    if (schema.minItems !== undefined && items.length < schema.minItems) fail(path, `must contain at least ${schema.minItems} items.`);
    if (schema.maxItems !== undefined && items.length > schema.maxItems) fail(path, `must contain at most ${schema.maxItems} items.`);
    items.forEach((item, index) => validateCapabilityValue(item, schema.items!, `${path}[${index}]`));
  } else if (schema.type === "string") {
    const string = value as string;
    if (schema.minLength !== undefined && string.length < schema.minLength) fail(path, `must contain at least ${schema.minLength} characters.`);
    if (schema.maxLength !== undefined && string.length > schema.maxLength) fail(path, `must contain at most ${schema.maxLength} characters.`);
  } else if (schema.type === "number" || schema.type === "integer") {
    const number = value as number;
    if (schema.minimum !== undefined && number < schema.minimum) fail(path, `must be at least ${schema.minimum}.`);
    if (schema.maximum !== undefined && number > schema.maximum) fail(path, `must be at most ${schema.maximum}.`);
  }
}

export class CapabilityRegistry {
  private readonly registrations = new Map<string, CapabilityRegistration[]>();

  constructor(registrations: CapabilityRegistration[]) {
    for (const registration of registrations) this.register(registration);
  }

  register(registration: CapabilityRegistration): void {
    if (!registration.id.trim() || !registration.description.trim()) throw new Error("Capability id and description are required.");
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/.test(registration.version)) {
      throw new Error(`Capability ${registration.id} must use a semantic version.`);
    }
    if (!["read_only", "reversible", "irreversible"].includes(registration.sideEffect)) throw new Error(`Capability ${registration.id} has an invalid side-effect classification.`);
    if (!["native", "adapter_managed", "unsupported"].includes(registration.idempotencySupport)) throw new Error(`Capability ${registration.id} has an invalid idempotency classification.`);
    if (registration.maxCostMicros !== undefined && (!Number.isSafeInteger(registration.maxCostMicros) || registration.maxCostMicros < 0)) {
      throw new Error(`Capability ${registration.id} maxCostMicros must be a non-negative safe integer.`);
    }
    if (registration.maxCostMicros !== undefined && (!Number.isSafeInteger(registration.maxCostMicros) || registration.maxCostMicros < 0)) {
      throw new Error(`Capability ${registration.id} maxCostMicros must be a non-negative safe integer.`);
    }
    if (!Number.isSafeInteger(registration.timeoutMs) || registration.timeoutMs < 1 || registration.timeoutMs > 900_000) {
      throw new Error(`Capability ${registration.id} timeoutMs must be between 1 and 900000.`);
    }
    if (registration.sideEffect === "irreversible" && registration.risk !== "high") {
      throw new Error(`Irreversible capability ${registration.id} must declare high risk.`);
    }
    if (registration.sideEffect === "irreversible" && registration.idempotencySupport === "unsupported") {
      // Allowed, but explicitly visible in metadata; the policy engine must account for the risk.
    }
    if (registration.maxUsageUnits !== undefined) {
      if (!Array.isArray(registration.maxUsageUnits) || registration.maxUsageUnits.length > 20) throw new Error(`Capability ${registration.id} maxUsageUnits must contain at most 20 entries.`);
      const seenUsageUnits = new Set<string>();
      for (const [index, item] of registration.maxUsageUnits.entries()) {
        if (!item || typeof item.unit !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(item.unit)) throw new Error(`Capability ${registration.id} maxUsageUnits[${index}] has an invalid unit identifier.`);
        if (!Number.isSafeInteger(item.quantity) || item.quantity < 0) throw new Error(`Capability ${registration.id} maxUsageUnits[${index}] quantity must be a non-negative safe integer.`);
        if (seenUsageUnits.has(item.unit)) throw new Error(`Capability ${registration.id} maxUsageUnits contains duplicate unit ${item.unit}.`);
        seenUsageUnits.add(item.unit);
      }
    }
    if (registration.rateLimit) validateCapabilityRateLimit(registration.rateLimit);
    if (registration.concurrencyLimit) validateCapabilityConcurrencyLimit(registration.concurrencyLimit);
    validateSchemaDefinition(registration.inputSchema, `${registration.id}.inputSchema`);
    validateSchemaDefinition(registration.outputSchema, `${registration.id}.outputSchema`);
    const existing = this.registrations.get(registration.id) ?? [];
    if (existing.some((item) => item.version === registration.version)) throw new Error(`Capability ${registration.id}@${registration.version} is already registered.`);
    const safe = Object.freeze({
      ...registration,
      inputSchema: cloneAndFreezeJson(registration.inputSchema),
      outputSchema: cloneAndFreezeJson(registration.outputSchema),
      ...(registration.maxUsageUnits ? { maxUsageUnits: cloneAndFreezeJson(registration.maxUsageUnits) } : {}),
      requiredPermissions: Object.freeze([...(registration.requiredPermissions ?? [])]),
      ...(registration.rateLimit ? { rateLimit: Object.freeze({ ...registration.rateLimit }) } : {}),
      ...(registration.concurrencyLimit ? { concurrencyLimit: Object.freeze({ ...registration.concurrencyLimit }) } : {}),
    }) as CapabilityRegistration;
    this.registrations.set(registration.id, [...existing, safe].sort((a, b) => a.version.localeCompare(b.version)));
  }

  resolve(id: string, version?: string): CapabilityRegistration {
    const versions = this.registrations.get(id);
    if (!versions?.length) throw new Error(`No capability registered with id: ${id}`);
    if (version) {
      const exact = versions.find((item) => item.version === version);
      if (!exact) throw new Error(`Capability ${id}@${version} is not registered.`);
      return exact;
    }
    if (versions.length !== 1) throw new Error(`Capability ${id} has multiple versions; the plan must specify capabilityVersion.`);
    return versions[0]!;
  }

  validateInput(capability: CapabilityRegistration, input: Record<string, unknown>): void {
    validateCapabilityValue(input, capability.inputSchema, `capability.${capability.id}.input`);
  }

  validateResult(capability: CapabilityRegistration, result: CapabilityResult): void {
    if (!result || typeof result.summary !== "string" || !result.summary.trim() || !isRecord(result.output)) {
      fail(`capability.${capability.id}.result`, "result must contain an object output and a non-empty summary.");
    }
    validateCapabilityValue(result.output, capability.outputSchema, `capability.${capability.id}.output`);
    if (result.usage !== undefined) {
      const usage = result.usage as unknown;
      if (!isRecord(usage) || Object.keys(usage).some((key) => key !== "costMicros" && key !== "units") ||
          !Number.isSafeInteger(usage.costMicros) || (usage.costMicros as number) < 0) {
        fail(`capability.${capability.id}.result.usage`, "usage must contain a non-negative safe integer costMicros and optional units.");
      }
      if (usage.units !== undefined) {
        if (!Array.isArray(usage.units) || usage.units.length > 20) {
          fail(`capability.${capability.id}.result.usage.units`, "units must contain at most 20 entries.");
        }
        const seen = new Set<string>();
        for (const [index, raw] of usage.units.entries()) {
          if (!isRecord(raw) || Object.keys(raw).length !== 2 ||
              typeof raw.unit !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(raw.unit) ||
              !Number.isSafeInteger(raw.quantity) || (raw.quantity as number) < 0) {
            fail(`capability.${capability.id}.result.usage.units[${index}]`, "each unit requires a lowercase identifier and non-negative safe integer quantity.");
          }
          if (seen.has(raw.unit as string)) {
            fail(`capability.${capability.id}.result.usage.units[${index}]`, "unit identifiers must be unique.");
          }
          seen.add(raw.unit as string);
        }
      }
    }
  }

  list(): Array<Omit<CapabilityRegistration, "execute">> {
    return [...this.registrations.values()].flat().map(({ execute: _execute, ...metadata }) => structuredClone(metadata));
  }
}
