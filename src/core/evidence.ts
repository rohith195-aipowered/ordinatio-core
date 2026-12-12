import { createHash } from "node:crypto";

export type EvidenceSourceType =
  | "agent_assertion" | "capability_output" | "provider_receipt"
  | "external_observation" | "human_confirmation" | "runtime_event";

export interface EvidenceSource {
  type: EvidenceSourceType;
  identity: string;
  version?: string;
  reference?: string;
}

export interface EvidenceArtifactInput {
  id: string;
  tenantId: string;
  runId: string;
  stepId?: string;
  attempt?: number;
  source: EvidenceSource;
  claim: string;
  mediaType: string;
  payload: Record<string, unknown>;
  observedAt: string;
}

export interface EvidenceArtifact extends EvidenceArtifactInput {
  recordedAt: string;
  contentHash: string;
}

export type EvidenceVerdict = "verified" | "rejected" | "inconclusive";
export type EvidenceVerifierKind = "independent" | "human" | "provider" | "runtime" | "agent";

export interface EvidenceVerificationInput {
  id: string;
  tenantId: string;
  runId: string;
  artifactId: string;
  artifactHash: string;
  verdict: EvidenceVerdict;
  verifier: { kind: EvidenceVerifierKind; identity: string; version?: string };
  method: string;
  rationale: string;
  checkedAt: string;
}

export interface EvidenceVerification extends EvidenceVerificationInput {
  recordedAt: string;
}

export interface EvidenceStore {
  appendArtifact(input: EvidenceArtifactInput): Promise<EvidenceArtifact>;
  appendVerification(input: EvidenceVerificationInput): Promise<EvidenceVerification>;
  listArtifacts(runId: string, stepId?: string): Promise<EvidenceArtifact[]>;
  listVerifications(runId: string, artifactId?: string): Promise<EvidenceVerification[]>;
}

function assertText(value: unknown, field: string): asserts value is string {
  if ( typeof value !== "string" || !value.trim()) throw new Error(`${field} must be a non-empty string.`);
}
function assertTimestamp(value: string, field: string): void {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${field} must be a valid timestamp.`);
}
function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Evidence payload numbers must be finite.");
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonicalize(item)]);
    return Object.fromEntries(entries);
  }
  throw new Error("Evidence payload must contain only JSON-compatible values.");
}

export function hashEvidenceContent(input: EvidenceArtifactInput): string {
  const canonical = canonicalize({
    tenantId: input.tenantId, runId: input.runId, stepId: input.stepId ?? null,
    attempt: input.attempt ?? null, source: input.source, claim: input.claim,
    mediaType: input.mediaType, payload: input.payload, observedAt: input.observedAt,
  });
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function validateEvidenceArtifact(input: EvidenceArtifactInput): void {
  assertText(input.id, "Evidence id");
  assertText(input.tenantId, "Evidence tenantId");
  assertText(input.runId, "Evidence runId");
  assertText(input.claim, "Evidence claim");
  assertText(input.mediaType, "Evidence mediaType");
  assertText(input.source?.identity, "Evidence source identity");
  if (!["agent_assertion", "capability_output", "provider_receipt", "external_observation", "human_confirmation", "runtime_event"].includes(input.source.type)) {
    throw new Error("Evidence source type is invalid.");
  }
  if (input.stepId !== undefined) assertText(input.stepId, "Evidence stepId");
  if (input.attempt !== undefined && (!Number.isSafeInteger(input.attempt) || input.attempt < 1)) {
    throw new Error("Evidence attempt must be a positive safe integer.");
  }
  assertTimestamp(input.observedAt, "Evidence observedAt");
  canonicalize(input.payload);
}

export function validateEvidenceVerification(input: EvidenceVerificationInput, artifact: EvidenceArtifact): void {
  assertText(input.id, "Verification id");
  assertText(input.tenantId, "Verification tenantId");
  assertText(input.runId, "Verification runId");
  assertText(input.artifactId, "Verification artifactId");
  assertText(input.artifactHash, "Verification artifactHash");
  assertText(input.verifier?.identity, "Verifier identity");
  assertText(input.method, "Verification method");
  assertText(input.rationale, "Verification rationale");
  assertTimestamp(input.checkedAt, "Verification checkedAt");
  if (!["verified", "rejected", "inconclusive"].includes(input.verdict)) throw new Error("Evidence verdict is invalid.");
  if (!["independent", "human", "provider", "runtime", "agent"].includes(input.verifier.kind)) {
    throw new Error("Evidence verifier kind is invalid.");
  }
  if (input.tenantId !== artifact.tenantId || input.runId !== artifact.runId ||
      input.artifactId !== artifact.id || input.artifactHash !== artifact.contentHash) {
    throw new Error("Verification must bind to the exact tenant, run, artifact, and content hash.");
  }
  if (input.verdict === "verified" && input.verifier.kind === "agent") {
    throw new Error("An agent assertion cannot independently verify evidence.");
  }
}

function clone<T>(value: T): T { return structuredClone(value); }

/** Development/test adapter. Artifacts and verification decisions are append-only. */
export class MemoryEvidenceStore implements EvidenceStore {
  private readonly artifacts = new Map<string, EvidenceArtifact>();
  private readonly verifications = new Map<string, EvidenceVerification>();

  constructor(private readonly tenantId: string, private readonly now: () => Date = () => new Date()) {
    assertText(tenantId, "Evidence store tenantId");
  }

  async appendArtifact(input: EvidenceArtifactInput): Promise<EvidenceArtifact> {
    validateEvidenceArtifact(input);
    if (input.tenantId !== this.tenantId) throw new Error("Evidence tenantId does not match the store tenant.");
    const key = `${input.runId}:${input.id}`;
    const contentHash = hashEvidenceContent(input);
    const existing = this.artifacts.get(key);
    if (existing) {
      if (existing.contentHash !== contentHash) throw new Error("Evidence artifact id already exists with different content.");
      return clone(existing);
    }
    const artifact: EvidenceArtifact = { ...clone(input), recordedAt: this.now().toISOString(), contentHash };
    this.artifacts.set(key, artifact);
    return clone(artifact);
  }

  async appendVerification(input: EvidenceVerificationInput): Promise<EvidenceVerification> {
    if (input.tenantId !== this.tenantId) throw new Error("Verification tenantId does not match the store tenant.");
    const artifact = this.artifacts.get(`${input.runId}:${input.artifactId}`);
    if (!artifact) throw new Error("Verification requires an evidence artifact in the same tenant and run.");
    validateEvidenceVerification(input, artifact);
    const key = `${input.runId}:${input.id}`;
    if (this.verifications.has(key)) throw new Error("Evidence verifications are immutable and cannot be overwritten.");
    const saved: EvidenceVerification = { ...clone(input), recordedAt: this.now().toISOString() };
    this.verifications.set(key, saved);
    return clone(saved);
  }

  async listArtifacts(runId: string, stepId?: string): Promise<EvidenceArtifact[]> {
    return [...this.artifacts.values()]
      .filter((item) => item.tenantId === this.tenantId && item.runId === runId && (stepId === undefined || item.stepId === stepId))
      .map(clone);
  }

  async listVerifications(runId: string, artifactId?: string): Promise<EvidenceVerification[]> {
    return [...this.verifications.values()]
      .filter((item) => item.tenantId === this.tenantId && item.runId === runId && (artifactId === undefined || item.artifactId === artifactId))
      .map(clone);
  }
}
