import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "./plan-validator.js";

export type BusinessFactSourceType = "user" | "external" | "agent" | "system";
export type BusinessFactStatus = "proposed" | "verified" | "rejected" | "superseded";

export interface BusinessFactInput {
  entityType: string;
  entityId: string;
  key: string;
  value: unknown;
  source: { type: BusinessFactSourceType; reference?: string };
  status: Exclude<BusinessFactStatus, "superseded">;
  recordedBy: string;
  requiredPermissions?: string[];
}

export interface BusinessFact {
  tenantId: string;
  id: string;
  entityType: string;
  entityId: string;
  key: string;
  version: number;
  value: unknown;
  source: { type: BusinessFactSourceType; reference?: string };
  status: BusinessFactStatus;
  recordedBy: string;
  requiredPermissions: string[];
  createdAt: string;
  /** False means a later immutable version superseded this one. */
  current: boolean;
}

export interface BusinessFactQuery {
  entityType?: string;
  entityId?: string;
  key?: string;
  factIds?: string[];
  permissions?: string[];
  includeProposed?: boolean;
}

export interface ContextSnapshot {
  tenantId: string;
  id: string;
  contentHash: string;
  facts: BusinessFact[];
  permissions: string[];
  createdAt: string;
  runId?: string;
}

export interface ContextSnapshotQuery extends BusinessFactQuery {
  /** Optional exact fact IDs. Missing, rejected, or inaccessible facts fail closed. */
  factIds?: string[];
  runId?: string;
}

/**
 * Narrow selector output from a trusted application adapter. It cannot carry
 * tenant identity, permissions, status overrides, proposed-fact inclusion, or
 * snapshot/run identifiers.
 */
export type BusinessContextSelection =
  | {
      /** Exact fact IDs. An empty list intentionally selects no facts. */
      factIds: string[];
    }
  | {
      /** Structured alternative; all three fields identify one exact business fact. */
      entityType: string;
      entityId: string;
      key: string;
    };

/** Validate selector output before combining it with trusted authorization. */
export function validateBusinessContextSelection(value: unknown): BusinessContextSelection {
  let serialized: string;
  try {
    serialized = canonicalJson(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid JSON value";
    throw new Error(`Business Context selection is not valid JSON data: ${message}`);
  }
  if (Buffer.byteLength(serialized, "utf8") > 32_768) {
    throw new Error("Business Context selection exceeds the payload limit.");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new Error("Business Context selection must be a plain object.");
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set(["factIds", "entityType", "entityId", "key"]);
  const unknown = Object.keys(record).filter((key) => !allowed.has(key));
  if (unknown.length) throw new Error(`Business Context selection contains unsupported fields: ${unknown.join(", ")}.`);

  if (record.factIds !== undefined) {
    if (!Array.isArray(record.factIds) || record.factIds.length > 100 ||
        record.factIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 256) ||
        new Set(record.factIds).size !== record.factIds.length) {
      throw new Error("Business Context selection factIds must contain at most 100 unique non-empty IDs.");
    }
    if (record.entityType !== undefined || record.entityId !== undefined || record.key !== undefined) {
      throw new Error("Business Context selection must use exact factIds or structured entity filters, not both.");
    }
    return Object.freeze({ factIds: [...record.factIds] as string[] });
  }

  if (typeof record.entityType !== "string" || !record.entityType.trim() || record.entityType.length > 100 ||
      typeof record.entityId !== "string" || !record.entityId.trim() || record.entityId.length > 256 ||
      typeof record.key !== "string" || !record.key.trim() || record.key.length > 200) {
    throw new Error("Business Context selection requires exact factIds or an exact entityType, entityId, and key tuple.");
  }
  return Object.freeze({ entityType: record.entityType, entityId: record.entityId, key: record.key });
}

export interface BusinessContextStore {
  readonly tenantId: string;
  createFact(input: BusinessFactInput): Promise<BusinessFact>;
  reviseFact(factId: string, expectedVersion: number, input: BusinessFactInput): Promise<BusinessFact>;
  getFact(factId: string, permissions?: string[]): Promise<BusinessFact | null>;
  getFactHistory(factId: string, permissions?: string[]): Promise<BusinessFact[]>;
  listFacts(query?: BusinessFactQuery): Promise<BusinessFact[]>;
  saveSnapshot(snapshot: ContextSnapshot): Promise<ContextSnapshot>;
  getSnapshot(snapshotId: string): Promise<ContextSnapshot | null>;
}

function requiredString(value: unknown, label: string, max = 256): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${label} must be a non-empty string of at most ${max} characters.`);
}

export function validateBusinessFactInput(input: BusinessFactInput): void {
  requiredString(input.entityType, "entityType", 100);
  requiredString(input.entityId, "entityId");
  requiredString(input.key, "key", 200);
  requiredString(input.recordedBy, "recordedBy");
  if (!input.source || !["user", "external", "agent", "system"].includes(input.source.type)) {
    throw new Error("A valid business fact source type is required.");
  }
  if (input.source.reference !== undefined) requiredString(input.source.reference, "source.reference", 2048);
  if (!["proposed", "verified", "rejected"].includes(input.status)) throw new Error("Invalid business fact status.");
  if (input.status === "verified" && input.source.type === "agent") {
    throw new Error("Agent-originated facts cannot be verified at ingestion; an authorized verifier must verify them.");
  }
  const permissions = input.requiredPermissions ?? [];
  if (!Array.isArray(permissions) || permissions.some((item) => typeof item !== "string" || !item.trim()) ||
      new Set(permissions).size !== permissions.length) {
    throw new Error("requiredPermissions must contain unique non-empty strings.");
  }
  canonicalJson(input.value);
}

export function canonicalFactValue(value: unknown): unknown {
  return JSON.parse(canonicalJson(value)) as unknown;
}

export function factIsVisible(fact: BusinessFact, permissions: string[] = []): boolean {
  const granted = new Set(permissions);
  return fact.requiredPermissions.every((permission) => granted.has(permission));
}

function snapshotHash(snapshot: Pick<ContextSnapshot, "tenantId" | "id" | "facts" | "permissions" | "createdAt" | "runId">): string {
  const payload = {
    tenantId: snapshot.tenantId,
    id: snapshot.id,
    permissions: snapshot.permissions,
    facts: snapshot.facts.map((fact) => ({
      tenantId: fact.tenantId, id: fact.id, entityType: fact.entityType, entityId: fact.entityId,
      key: fact.key, version: fact.version, value: fact.value, source: fact.source,
      status: fact.status, recordedBy: fact.recordedBy, requiredPermissions: fact.requiredPermissions,
      createdAt: fact.createdAt, current: fact.current,
    })),
    createdAt: snapshot.createdAt,
    ...(snapshot.runId ? { runId: snapshot.runId } : {}),
  };
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

export function validateContextSnapshot(snapshot: ContextSnapshot, tenantId: string): void {
  requiredString(snapshot.id, "snapshot.id");
  requiredString(snapshot.createdAt, "snapshot.createdAt");
  if (!Number.isFinite(Date.parse(snapshot.createdAt))) throw new Error("Context snapshot timestamp is invalid.");
  if (snapshot.runId !== undefined) requiredString(snapshot.runId, "snapshot.runId");
  if (!Array.isArray(snapshot.permissions) ||
      snapshot.permissions.some((permission) => typeof permission !== "string" || !permission.trim()) ||
      new Set(snapshot.permissions).size !== snapshot.permissions.length) {
    throw new Error("Context snapshot permissions must be unique non-empty strings.");
  }
  if (snapshot.tenantId !== tenantId || snapshot.facts.some((fact) => fact.tenantId !== tenantId)) {
    throw new Error("Context snapshot tenant identity is invalid.");
  }
  if (snapshot.facts.some((fact) => !factIsVisible(fact, snapshot.permissions))) throw new Error("Context snapshot contains facts outside its recorded permission scope.");
  if (snapshotHash(snapshot) !== snapshot.contentHash) throw new Error("Context snapshot content hash is invalid.");
}

export function makeContextSnapshot(
  tenantId: string,
  facts: BusinessFact[],
  options: { id?: string; runId?: string; permissions?: string[]; now?: () => Date } = {},
): ContextSnapshot {
  requiredString(tenantId, "tenantId");
  if (options.runId !== undefined) requiredString(options.runId, "runId");
  const ordered = [...facts].sort((a, b) =>
    a.entityType.localeCompare(b.entityType) || a.entityId.localeCompare(b.entityId) ||
    a.key.localeCompare(b.key) || a.id.localeCompare(b.id),
  );
  const snapshot: ContextSnapshot = {
    tenantId, id: options.id ?? randomUUID(), contentHash: "", facts: structuredClone(ordered),
    permissions: [...(options.permissions ?? [])].sort(),
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
    ...(options.runId ? { runId: options.runId } : {}),
  };
  snapshot.contentHash = snapshotHash(snapshot);
  return snapshot;
}

/** Resolves authorized business facts and persists the exact immutable context used by a task. */
export class BusinessContextChangedError extends Error {
  constructor() {
    super("Business Context changed between governed planning and execution submission.");
    this.name = "BusinessContextChangedError";
  }
}

export function hashBusinessContextContent(
  snapshot: Pick<ContextSnapshot, "tenantId" | "facts" | "permissions">,
): string {
  return createHash("sha256").update(canonicalJson({
    tenantId: snapshot.tenantId,
    facts: snapshot.facts,
    permissions: [...snapshot.permissions].sort(),
  })).digest("hex");
}

export class BusinessContextResolver {
  constructor(private readonly store: BusinessContextStore, private readonly createId: () => string = randomUUID) {}

  /** Resolve authorized facts without persisting a run snapshot. */
  async preview(query: ContextSnapshotQuery = {}): Promise<ContextSnapshot> {
    const facts = await this.store.listFacts(query);
    if (query.factIds) {
      const found = new Set(facts.map((fact) => fact.id));
      const missing = query.factIds.filter((id) => !found.has(id));
      if (missing.length) throw new Error("One or more requested facts are missing, rejected, or inaccessible.");
    }
    const snapshot = makeContextSnapshot(this.store.tenantId, facts, {
      id: this.createId(),
      permissions: query.permissions ?? [],
      ...(query.runId ? { runId: query.runId } : {}),
    });
    validateContextSnapshot(snapshot, this.store.tenantId);
    return snapshot;
  }

  /** Re-resolve facts, optionally compare them to planning-time content, then persist. */
  async resolve(query: ContextSnapshotQuery = {}, expectedContentHash?: string): Promise<ContextSnapshot> {
    const snapshot = await this.preview(query);
    if (expectedContentHash !== undefined) {
      if (!/^[0-9a-f]{64}$/.test(expectedContentHash) ||
          hashBusinessContextContent(snapshot) !== expectedContentHash) {
        throw new BusinessContextChangedError();
      }
    }
    return this.store.saveSnapshot(snapshot);
  }
}
