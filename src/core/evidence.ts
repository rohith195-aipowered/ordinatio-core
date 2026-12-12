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
export type TrustedEvidenceVerifierKind = "independent" | "human";

export interface EvidenceVerificationPolicy {
  /** A verified artifact must have a verified decision from one of these trusted verifier classes. */
  allowedVerifierKinds: TrustedEvidenceVerifierKind[];
  /** Minimum distinct artifacts with qualifying verification required per satisfied criterion. */
  minimumVerifiedArtifactsPerCriterion: number;
  /** When omitted, every satisfied criterion requires verification. Otherwise only these objective criteria do. */
  requiredCriteria?: string[];
}

export interface EvidenceVerifierAdapter {
  identity: string;
  version?: string;
  kind: TrustedEvidenceVerifierKind;
  verify(artifact: EvidenceArtifact): Promise<{
    verdict: EvidenceVerdict;
    method: string;
    rationale: string;
  }>;
}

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
    mediaType: input.mediaType, payload: input.payload,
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
  if (input.verdict === "verified" && input.verifier.kind !== "independent" && input.verifier.kind !== "human") {
    throw new Error("Only independent or human verifiers may mark evidence verified.");
  }
  if (input.verdict === "verified" && input.verifier.identity === artifact.source.identity) {
    throw new Error("An evidence source cannot verify its own artifact.");
  }
}


export function validateEvidenceVerificationPolicy(policy: EvidenceVerificationPolicy): void {
  if (!Array.isArray(policy.allowedVerifierKinds) || policy.allowedVerifierKinds.length === 0) {
    throw new Error("Evidence verification policy must allow at least one trusted verifier kind.");
  }
  if (policy.allowedVerifierKinds.some((kind) => kind !== "independent" && kind !== "human")) {
    throw new Error("Evidence verification policy may only allow independent or human verifiers.");
  }
  if (new Set(policy.allowedVerifierKinds).size !== policy.allowedVerifierKinds.length) {
    throw new Error("Evidence verification policy contains duplicate verifier kinds.");
  }
  if (!Number.isSafeInteger(policy.minimumVerifiedArtifactsPerCriterion) || policy.minimumVerifiedArtifactsPerCriterion < 1) {
    throw new Error("minimumVerifiedArtifactsPerCriterion must be a positive safe integer.");
  }
  if (policy.requiredCriteria !== undefined && (!Array.isArray(policy.requiredCriteria) || policy.requiredCriteria.length === 0 ||
      policy.requiredCriteria.some((criterion) => typeof criterion !== "string" || !criterion.trim()) ||
      new Set(policy.requiredCriteria).size !== policy.requiredCriteria.length)) {
    throw new Error("Evidence verification requiredCriteria must contain at least one unique, non-empty criterion name.");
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

/**
 * Runs only host-configured trusted verifier adapters. Agent, provider, and runtime
 * identities are evidence sources, not independent verification authorities.
 */
export class EvidenceVerificationCoordinator {
  private readonly adapters: EvidenceVerifierAdapter[];

  constructor(
    private readonly store: EvidenceStore,
    private readonly tenantId: string,
    adapters: EvidenceVerifierAdapter[],
    private readonly now: () => Date = () => new Date(),
    private readonly createId: () => string = () => crypto.randomUUID(),
  ) {
    assertText(tenantId, "Evidence verifier tenantId");
    const identities = new Set<string>();
    for (const adapter of adapters) {
      assertText(adapter.identity, "Verifier adapter identity");
      if (adapter.kind !== "independent" && adapter.kind !== "human") {
        throw new Error("Only independent and human verifier adapters can be registered as trusted verifiers.");
      }
      if (identities.has(adapter.identity)) throw new Error("Verifier adapter identities must be unique.");
      identities.add(adapter.identity);
    }
    this.adapters = [...adapters];
  }

  assertCompatible(store: EvidenceStore, tenantId: string): void {
    if (store !== this.store || tenantId !== this.tenantId) {
      throw new Error("EvidenceVerificationCoordinator must use the same EvidenceStore and tenant as the orchestrator.");
    }
  }

  async verifyArtifact(runId: string, artifactId: string): Promise<EvidenceVerification[]> {
    const artifact = (await this.store.listArtifacts(runId)).find((item) => item.id === artifactId);
    if (!artifact || artifact.tenantId !== this.tenantId) {
      throw new Error("Evidence artifact was not found in the verifier tenant and run.");
    }
    const decisions: EvidenceVerification[] = [];
    const existing = await this.store.listVerifications(runId, artifactId);
    for (const adapter of this.adapters) {
      if (adapter.identity === artifact.source.identity) continue;
      const prior = existing.find((item) =>
        item.verifier.identity === adapter.identity && item.verifier.kind === adapter.kind &&
        item.verifier.version === adapter.version && item.artifactHash === artifact.contentHash,
      );
      if (prior) {
        decisions.push(prior);
        continue;
      }
      const result = await adapter.verify(clone(artifact));
      const decision: EvidenceVerificationInput = {
        id: this.createId(), tenantId: this.tenantId, runId, artifactId,
        artifactHash: artifact.contentHash, verdict: result.verdict,
        verifier: { kind: adapter.kind, identity: adapter.identity, ...(adapter.version ? { version: adapter.version } : {}) },
        method: result.method, rationale: result.rationale, checkedAt: this.now().toISOString(),
      };
      decisions.push(await this.store.appendVerification(decision));
    }
    return decisions;
  }
}

export type EvidenceVerificationSummaryStatus =
  | "not_applicable" | "untraceable" | "traceable" | "attested"
  | "partially_verified" | "independently_verified";

/**
 * A descriptive run-level view. "Attested" means each criterion has at least one
 * provider receipt, external observation, human confirmation, or runtime event;
 * a capability output alone is not an attestation.
 * "Independently verified" means each criterion has a current, hash-matched
 * verified decision from a trusted independent or human verifier. These labels
 * do not change execution state or substitute for the configured policy gate.
 */
export interface EvidenceVerificationSummary {
  status: EvidenceVerificationSummaryStatus;
  criterionCount: number;
  traceableCriteria: string[];
  attestedCriteria: string[];
  independentlyVerifiedCriteria: string[];
  untraceableCriteria: string[];
  evidenceArtifactCount: number;
  verifiedArtifactCount: number;
}

export function summarizeEvidenceVerification(input: {
  tenantId: string;
  runId: string;
  satisfiedCriteria: readonly string[];
  evidenceByCriterion?: Record<string, readonly string[]>;
  artifacts: readonly EvidenceArtifact[];
  verifications: readonly EvidenceVerification[];
}): EvidenceVerificationSummary {
  const criteria = [...new Set(input.satisfiedCriteria)];
  if (criteria.length === 0) {
    return {
      status: "not_applicable", criterionCount: 0, traceableCriteria: [],
      attestedCriteria: [], independentlyVerifiedCriteria: [], untraceableCriteria: [],
      evidenceArtifactCount: 0, verifiedArtifactCount: 0,
    };
  }

  const artifactsById = new Map(input.artifacts
    .filter((artifact) => artifact.tenantId === input.tenantId && artifact.runId === input.runId)
    .map((artifact) => [artifact.id, artifact]));
  const traceableCriteria: string[] = [];
  const attestedCriteria: string[] = [];
  const independentlyVerifiedCriteria: string[] = [];
  const untraceableCriteria: string[] = [];
  const referencedArtifactIds = new Set<string>();
  const verifiedArtifactIds = new Set<string>();

  for (const criterion of criteria) {
    const ids = input.evidenceByCriterion?.[criterion] ?? [];
    const criterionArtifacts = [...new Set(ids)]
      .map((id) => artifactsById.get(id))
      .filter((artifact): artifact is EvidenceArtifact => artifact !== undefined);
    for (const artifact of criterionArtifacts) referencedArtifactIds.add(artifact.id);

    if (ids.length === 0 || criterionArtifacts.length !== new Set(ids).size) {
      untraceableCriteria.push(criterion);
      continue;
    }
    traceableCriteria.push(criterion);

    const hasAttestation = criterionArtifacts.some((artifact) =>
      artifact.source.type === "provider_receipt" || artifact.source.type === "external_observation" ||
      artifact.source.type === "human_confirmation" || artifact.source.type === "runtime_event",
    );
    if (hasAttestation) attestedCriteria.push(criterion);

    const verified = criterionArtifacts.filter((artifact) => input.verifications.some((decision) =>
      decision.tenantId === artifact.tenantId &&
      decision.runId === input.runId &&
      decision.artifactId === artifact.id &&
      decision.artifactHash === artifact.contentHash &&
      decision.verdict === "verified" &&
      (decision.verifier.kind === "independent" || decision.verifier.kind === "human") &&
      decision.verifier.identity !== artifact.source.identity,
    ));
    if (verified.length > 0) {
      independentlyVerifiedCriteria.push(criterion);
      for (const artifact of verified) verifiedArtifactIds.add(artifact.id);
    }
  }

  let status: EvidenceVerificationSummaryStatus;
  if (untraceableCriteria.length > 0) status = "untraceable";
  else if (independentlyVerifiedCriteria.length === criteria.length) status = "independently_verified";
  else if (independentlyVerifiedCriteria.length > 0) status = "partially_verified";
  else if (attestedCriteria.length === criteria.length) status = "attested";
  else status = "traceable";

  return {
    status, criterionCount: criteria.length, traceableCriteria, attestedCriteria,
    independentlyVerifiedCriteria, untraceableCriteria,
    evidenceArtifactCount: referencedArtifactIds.size, verifiedArtifactCount: verifiedArtifactIds.size,
  };
}

