import { canonicalJson, cloneAndFreezeJson } from "../core/plan-validator.js";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

export type SpecialistFailureState =
  | "needs_clarification"
  | "blocked"
  | "failed"
  | "partially_completed";

export interface SpecialistContract {
  schemaVersion: 1;
  specialistId: string;
  specialistVersion: string;
  role: string;
  responsibilities: string[];
  outOfScope: string[];
  /** Upper bound declared by the specialist; capability grants remain authoritative. */
  permissionCeiling: string[];
  dataAccess: {
    readScopes: string[];
    writeScopes: string[];
  };
  execution: {
    mode: "core_capability_only";
    maxTaskDurationMs: number;
    cancellationRequired: true;
    retryAuthority: "core_policy_only";
  };
  verification: {
    requirements: string[];
    completionAuthority: "core_evidence_and_evaluation";
  };
  failureHandling: {
    supportedStates: SpecialistFailureState[];
    escalationRequiredFor: SpecialistFailureState[];
  };
}

export interface SpecialistContractInput {
  contract: SpecialistContract;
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

function requireText(value: unknown, label: string, max = 512): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${label} must be a non-empty string no longer than ${max} characters.`);
  }
}

function stringList(value: unknown, label: string, max: number, allowEmpty = false): asserts value is string[] {
  if (!Array.isArray(value) || value.length > max || (!allowEmpty && value.length === 0) ||
      value.some((item) => typeof item !== "string" || !item.trim() || item.length > 512) ||
      new Set(value).size !== value.length) {
    throw new Error(`${label} must contain ${allowEmpty ? "at most" : "1 to"} ${max} unique non-empty strings.`);
  }
}

/** Strict, immutable specialist responsibility and execution-boundary contract. */
export function validateSpecialistContract(value: unknown): SpecialistContract {
  if (!isPlainRecord(value)) throw new Error("Specialist contract must be a plain object.");
  canonicalJson(value);
  exactKeys(value, [
    "schemaVersion", "specialistId", "specialistVersion", "role", "responsibilities",
    "outOfScope", "permissionCeiling", "dataAccess", "execution", "verification", "failureHandling",
  ], "Specialist contract");
  if (value.schemaVersion !== 1) throw new Error("Specialist contract schemaVersion must be 1.");
  requireText(value.specialistId, "Specialist contract specialistId", 128);
  requireText(value.specialistVersion, "Specialist contract specialistVersion", 128);
  if (!SEMVER.test(value.specialistVersion)) throw new Error("Specialist contract specialistVersion must be an exact semantic version.");
  requireText(value.role, "Specialist role", 256);
  stringList(value.responsibilities, "Specialist responsibilities", 30);
  stringList(value.outOfScope, "Specialist outOfScope", 30, true);
  stringList(value.permissionCeiling, "Specialist permissionCeiling", 100, true);

  const dataAccess = value.dataAccess;
  if (!isPlainRecord(dataAccess)) throw new Error("Specialist dataAccess must be an object.");
  exactKeys(dataAccess, ["readScopes", "writeScopes"], "Specialist dataAccess");
  stringList(dataAccess.readScopes, "Specialist dataAccess.readScopes", 100, true);
  stringList(dataAccess.writeScopes, "Specialist dataAccess.writeScopes", 100, true);

  const execution = value.execution;
  if (!isPlainRecord(execution)) throw new Error("Specialist execution must be an object.");
  exactKeys(execution, ["mode", "maxTaskDurationMs", "cancellationRequired", "retryAuthority"], "Specialist execution");
  if (execution.mode !== "core_capability_only" || execution.cancellationRequired !== true ||
      execution.retryAuthority !== "core_policy_only") {
    throw new Error("Specialist execution must remain Core-capability-only, cancellable, and Core-policy-retried.");
  }
  if (!Number.isSafeInteger(execution.maxTaskDurationMs) ||
      (execution.maxTaskDurationMs as number) < 1 || (execution.maxTaskDurationMs as number) > 900_000) {
    throw new Error("Specialist maxTaskDurationMs must be between 1 and 900000.");
  }

  const verification = value.verification;
  if (!isPlainRecord(verification)) throw new Error("Specialist verification must be an object.");
  exactKeys(verification, ["requirements", "completionAuthority"], "Specialist verification");
  stringList(verification.requirements, "Specialist verification.requirements", 30);
  if (verification.completionAuthority !== "core_evidence_and_evaluation") {
    throw new Error("Specialist completion must be established by Core evidence and evaluation.");
  }

  const failureHandling = value.failureHandling;
  if (!isPlainRecord(failureHandling)) throw new Error("Specialist failureHandling must be an object.");
  exactKeys(failureHandling, ["supportedStates", "escalationRequiredFor"], "Specialist failureHandling");
  const states: SpecialistFailureState[] = [
    "needs_clarification", "blocked", "failed", "partially_completed",
  ];
  stringList(failureHandling.supportedStates, "Specialist failureHandling.supportedStates", states.length);
  stringList(failureHandling.escalationRequiredFor, "Specialist failureHandling.escalationRequiredFor", states.length, true);
  const supportedStates = failureHandling.supportedStates;
  const escalationRequiredFor = failureHandling.escalationRequiredFor;
  for (const state of [...supportedStates, ...escalationRequiredFor]) {
    if (!states.includes(state as SpecialistFailureState)) throw new Error(`Unsupported specialist failure state: ${String(state)}.`);
  }
  if (escalationRequiredFor.some((state) => !supportedStates.includes(state))) {
    throw new Error("Specialist escalation states must also be supported failure states.");
  }

  return cloneAndFreezeJson(value) as unknown as SpecialistContract;
}
