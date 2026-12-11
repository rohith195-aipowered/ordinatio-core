import { createHash } from "node:crypto";
import { canonicalJson } from "./plan-validator.js";

/** Stable SHA-256 hash over strict, Unicode-NFC-normalized canonical JSON. */
export function hashCapabilityPayload(input: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(input), "utf8").digest("hex");
}
