import { createHash } from "node:crypto";

/** Stable JSON encoding so object key order cannot change a logical step's payload hash. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}

export function hashCapabilityPayload(input: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(canonicalize(input))).digest("hex");
}
