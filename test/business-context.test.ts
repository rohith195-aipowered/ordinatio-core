import { describe, expect, it } from "vitest";
import { BusinessContextResolver, makeContextSnapshot } from "../src/core/business-context.js";
import { MemoryBusinessContextStore } from "../src/core/memory-business-context-store.js";

const fact = (overrides: Record<string, unknown> = {}) => ({
  entityType: "business",
  entityId: "acme",
  key: "legal_name",
  value: "Acme Limited",
  source: { type: "user" as const, reference: "onboarding:profile" },
  status: "verified" as const,
  recordedBy: "founder-1",
  ...overrides,
});

describe("Business Context foundation", () => {
  it("stores tenant-scoped facts with provenance and immutable versions", async () => {
    const store = new MemoryBusinessContextStore("tenant-a");
    const created = await store.createFact(fact());
    expect(created).toMatchObject({
      tenantId: "tenant-a", version: 1, status: "verified", current: true,
      source: { type: "user", reference: "onboarding:profile" },
    });

    const revised = await store.reviseFact(created.id, 1, fact({ value: "Acme Group Limited", source: { type: "external", reference: "https://registry.example/acme" } }));
    expect(revised.version).toBe(2);
    expect(revised.value).toBe("Acme Group Limited");
    await expect(store.reviseFact(created.id, 1, fact({ value: "stale write" }))).rejects.toThrow(/version conflict/);

    const history = await store.getFactHistory(created.id);
    expect(history.map((item) => [item.version, item.status, item.current])).toEqual([
      [1, "superseded", false], [2, "verified", true],
    ]);
  });

  it("does not promote agent assumptions to verified facts", async () => {
    const store = new MemoryBusinessContextStore("tenant-a");
    await expect(store.createFact(fact({
      source: { type: "agent", reference: "research-agent" },
    }))).rejects.toThrow(/cannot be verified/);
    const proposed = await store.createFact(fact({
      key: "market_size",
      value: 1000000,
      source: { type: "agent", reference: "research-agent" },
      status: "proposed",
    }));
    expect(proposed.status).toBe("proposed");
    expect(await store.listFacts()).toEqual([]);
    expect((await store.listFacts({ includeProposed: true })).map((item) => item.id)).toEqual([proposed.id]);
  });

  it("enforces permission-scoped retrieval and fails closed for explicit inaccessible IDs", async () => {
    const store = new MemoryBusinessContextStore("tenant-a");
    const secret = await store.createFact(fact({
      key: "supplier_terms",
      value: "Net 30",
      requiredPermissions: ["business.finance.read"],
    }));
    expect(await store.getFact(secret.id)).toBeNull();
    expect(await store.listFacts()).toEqual([]);
    expect((await store.listFacts({ permissions: ["business.finance.read"] })).map((item) => item.id)).toEqual([secret.id]);
    const resolver = new BusinessContextResolver(store, () => "snapshot-no-access");
    await expect(resolver.resolve({ factIds: [secret.id] })).rejects.toThrow(/inaccessible/);
  });

  it("persists a deterministic content hash and exact fact versions in context snapshots", async () => {
    const store = new MemoryBusinessContextStore("tenant-a");
    const created = await store.createFact(fact());
    const resolver = new BusinessContextResolver(store, () => "snapshot-1");
    const snapshot = await resolver.resolve({ runId: "run-1" });
    expect(snapshot).toMatchObject({ tenantId: "tenant-a", id: "snapshot-1", runId: "run-1" });
    expect(snapshot.facts).toHaveLength(1);
    expect(snapshot.facts[0]).toMatchObject({ id: created.id, version: 1, value: "Acme Limited" });
    expect((await store.getSnapshot(snapshot.id))?.contentHash).toBe(snapshot.contentHash);
    const altered = { ...snapshot, facts: [{ ...snapshot.facts[0]!, value: "tampered" }] };
    await expect(store.saveSnapshot(altered)).rejects.toThrow(/hash/);
  });

  it("rejects duplicate fact keys and invalid JSON values", async () => {
    const store = new MemoryBusinessContextStore("tenant-a");
    await store.createFact(fact());
    await expect(store.createFact(fact({ value: () => "not-json" }))).rejects.toThrow();
    await expect(store.createFact(fact())).rejects.toThrow(/already exists/);
  });

  it("does not allow a snapshot to cross tenant boundaries", async () => {
    const store = new MemoryBusinessContextStore("tenant-a");
    const other = makeContextSnapshot("tenant-b", []);
    await expect(store.saveSnapshot(other)).rejects.toThrow(/tenant/);
  });
});
