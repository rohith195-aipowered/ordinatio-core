import { describe, expect, it } from "vitest";
import { MemoryEvidenceStore, hashEvidenceContent, type EvidenceArtifactInput, type EvidenceVerificationInput } from "../src/core/evidence.js";

const artifact: EvidenceArtifactInput = {
  id: "evidence-1", tenantId: "tenant-a", runId: "run-a", stepId: "research", attempt: 1,
  source: { type: "provider_receipt", identity: "search-provider", version: "v1" },
  claim: "A provider returned three source documents.", mediaType: "application/json",
  payload: { count: 3, ids: ["a", "b", "c"] }, observedAt: "2026-12-12T10:00:00.000Z",
};
const verification = (overrides: Partial<EvidenceVerificationInput> = {}): EvidenceVerificationInput => ({
  id: "verification-1", tenantId: "tenant-a", runId: "run-a", artifactId: "evidence-1",
  artifactHash: hashEvidenceContent(artifact), verdict: "verified",
  verifier: { kind: "independent", identity: "source-checker", version: "1" },
  method: "fetch-and-compare", rationale: "All three referenced documents were retrieved and matched.",
  checkedAt: "2026-12-12T10:01:00.000Z", ...overrides,
});

describe("Evidence contract", () => {
  it("hashes canonical payloads independent of object key order", () => {
    expect(hashEvidenceContent(artifact)).toBe(hashEvidenceContent({ ...artifact, payload: { ids: ["a", "b", "c"], count: 3 } }));
  });
  it("records immutable tenant-scoped evidence and lists by run/step", async () => {
    const store = new MemoryEvidenceStore("tenant-a");
    const saved = await store.appendArtifact(artifact);
    expect(saved.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(await store.listArtifacts("run-a", "research")).toEqual([saved]);
    const replay = await store.appendArtifact({ ...artifact, observedAt: "2026-12-12T10:05:00.000Z" });
    expect(replay).toEqual(saved);
    await expect(store.appendArtifact({ ...artifact, payload: { count: 4 } })).rejects.toThrow(/different content/);
    await expect(store.appendArtifact({ ...artifact, id: "foreign", tenantId: "tenant-b" })).rejects.toThrow(/tenant/);
  });
  it("binds verification to the exact artifact content hash", async () => {
    const store = new MemoryEvidenceStore("tenant-a");
    const saved = await store.appendArtifact(artifact);
    await expect(store.appendVerification(verification({ artifactHash: "0".repeat(64) }))).rejects.toThrow(/exact tenant/);
    const checked = await store.appendVerification(verification());
    expect(checked.verdict).toBe("verified");
    expect(await store.listVerifications("run-a", saved.id)).toEqual([checked]);
  });
  it("does not allow an agent to mark its own assertion verified", async () => {
    const store = new MemoryEvidenceStore("tenant-a");
    const assertion = { ...artifact, source: { type: "agent_assertion" as const, identity: "research-agent" } };
    const saved = await store.appendArtifact(assertion);
    await expect(store.appendVerification(verification({
      artifactHash: saved.contentHash, verifier: { kind: "agent", identity: "research-agent" },
    }))).rejects.toThrow(/cannot independently verify/);
  });
  it("keeps rejected and inconclusive assessments as append-only history", async () => {
    const store = new MemoryEvidenceStore("tenant-a");
    const saved = await store.appendArtifact(artifact);
    await store.appendVerification(verification({ artifactHash: saved.contentHash }));
    await store.appendVerification(verification({
      id: "verification-2", artifactHash: saved.contentHash, verdict: "inconclusive",
      rationale: "A source became temporarily unavailable.",
    }));
    expect((await store.listVerifications("run-a", saved.id)).map((item) => item.verdict))
      .toEqual(["verified", "inconclusive"]);
  });
});
