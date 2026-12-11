import {
  canonicalFactValue, factIsVisible, validateBusinessFactInput, validateContextSnapshot,
  type BusinessContextStore, type BusinessFact, type BusinessFactInput,
  type BusinessFactQuery, type ContextSnapshot,
} from "./business-context.js";
import { canonicalJson } from "./plan-validator.js";

function clone<T>(value: T): T { return structuredClone(value); }

/** Development/test adapter. A store instance is permanently scoped to one tenant. */
export class MemoryBusinessContextStore implements BusinessContextStore {
  private readonly facts = new Map<string, BusinessFact[]>();
  private readonly snapshots = new Map<string, ContextSnapshot>();

  constructor(readonly tenantId: string, private readonly now: () => Date = () => new Date()) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for business context storage.");
  }

  private latest(id: string): BusinessFact | null {
    const versions = this.facts.get(id);
    return versions?.length ? versions[versions.length - 1]! : null;
  }

  async createFact(input: BusinessFactInput): Promise<BusinessFact> {
    validateBusinessFactInput(input);
    if ([...this.facts.values()].some((versions) => {
      const fact = versions[0]!;
      return fact.entityType === input.entityType && fact.entityId === input.entityId && fact.key === input.key;
    })) throw new Error("A business fact already exists for this entity and key.");
    const id = crypto.randomUUID();
    const fact: BusinessFact = {
      tenantId: this.tenantId, id, entityType: input.entityType, entityId: input.entityId,
      key: input.key, version: 1, value: canonicalFactValue(input.value),
      source: clone(input.source), status: input.status, recordedBy: input.recordedBy,
      requiredPermissions: [...(input.requiredPermissions ?? [])].sort(),
      createdAt: this.now().toISOString(), current: true,
    };
    this.facts.set(id, [fact]);
    return clone(fact);
  }

  async reviseFact(factId: string, expectedVersion: number, input: BusinessFactInput): Promise<BusinessFact> {
    validateBusinessFactInput(input);
    const current = this.latest(factId);
    if (!current) throw new Error("Business fact not found.");
    if (current.version !== expectedVersion) throw new Error("Business fact version conflict; reload before revising.");
    if (current.entityType !== input.entityType || current.entityId !== input.entityId || current.key !== input.key) {
      throw new Error("A fact revision cannot change its entity identity or key.");
    }
    if (input.status === "verified" && input.source.type === "agent") {
      throw new Error("Agent-originated facts cannot be verified without an independent verifier.");
    }
    const next: BusinessFact = {
      ...current, version: current.version + 1, value: canonicalFactValue(input.value),
      source: clone(input.source), status: input.status, recordedBy: input.recordedBy,
      requiredPermissions: [...(input.requiredPermissions ?? [])].sort(),
      createdAt: this.now().toISOString(), current: true,
    };
    this.facts.set(factId, [...this.facts.get(factId)!, next]);
    return clone(next);
  }

  async getFact(factId: string, permissions: string[] = []): Promise<BusinessFact | null> {
    const fact = this.latest(factId);
    if (!fact || fact.status === "rejected" || !factIsVisible(fact, permissions)) return null;
    return clone(fact);
  }

  async getFactHistory(factId: string, permissions: string[] = []): Promise<BusinessFact[]> {
    const versions = this.facts.get(factId) ?? [];
    if (!versions.length || versions.some((fact) => !factIsVisible(fact, permissions))) return [];
    return versions.map((fact, index) => clone({
      ...fact, current: index === versions.length - 1,
      status: index === versions.length - 1 ? fact.status : "superseded",
    }));
  }

  async listFacts(query: BusinessFactQuery = {}): Promise<BusinessFact[]> {
    const permissions = query.permissions ?? [];
    const selected: BusinessFact[] = [];
    for (const versions of this.facts.values()) {
      const fact = versions[versions.length - 1]!;
      if (fact.status === "rejected" || (!query.includeProposed && fact.status !== "verified")) continue;
      if (query.entityType && fact.entityType !== query.entityType) continue;
      if (query.entityId && fact.entityId !== query.entityId) continue;
      if (query.key && fact.key !== query.key) continue;
      if (query.factIds && !query.factIds.includes(fact.id)) continue;
      if (!factIsVisible(fact, permissions)) continue;
      selected.push(clone(fact));
    }
    return selected.sort((a, b) => a.entityType.localeCompare(b.entityType) || a.entityId.localeCompare(b.entityId) || a.key.localeCompare(b.key));
  }

  async saveSnapshot(snapshot: ContextSnapshot): Promise<ContextSnapshot> {
    validateContextSnapshot(snapshot, this.tenantId);
    for (const fact of snapshot.facts) {
      const versions = this.facts.get(fact.id) ?? [];
      const index = versions.findIndex((item) => item.version === fact.version);
      if (index < 0) throw new Error("Context snapshot references a fact version that does not exist.");
      const stored = {
        ...versions[index]!,
        status: index === versions.length - 1 ? versions[index]!.status : "superseded",
        current: index === versions.length - 1,
      };
      if (canonicalJson(stored) !== canonicalJson(fact)) {
        throw new Error("Context snapshot fact content does not match its persisted version.");
      }
    }
    if (this.snapshots.has(snapshot.id)) throw new Error("Context snapshot ID already exists.");
    this.snapshots.set(snapshot.id, clone(snapshot));
    return clone(snapshot);
  }

  async getSnapshot(snapshotId: string): Promise<ContextSnapshot | null> {
    const snapshot = this.snapshots.get(snapshotId);
    return snapshot ? clone(snapshot) : null;
  }
}
