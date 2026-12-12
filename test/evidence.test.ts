import { describe, expect, it } from "vitest";
import { MemoryEvidenceStore, hashEvidenceContent, summarizeEvidenceVerification, validateEvidenceVerificationPolicy, type EvidenceArtifactInput, type EvidenceVerificationInput } from "../src/core/evidence.js";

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
    }))).rejects.toThrow(/Only independent or human/);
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

  it("runs trusted verification adapters once and reuses their durable decision on replay", async () => {
    const store = new MemoryEvidenceStore("tenant-a");
    const saved = await store.appendArtifact(artifact);
    const coordinator = new (await import("../src/core/evidence.js")).EvidenceVerificationCoordinator(
      store, "tenant-a",
      [{
        identity: "independent-checker", kind: "independent",
        async verify() {
          return { verdict: "verified", method: "source-retrieval", rationale: "Source independently retrieved and matched." };
        },
      }],
      () => new Date("2026-12-12T10:02:00.000Z"),
      () => "verification-1",
    );
    const first = await coordinator.verifyArtifact("run-a", saved.id);
    const replay = await coordinator.verifyArtifact("run-a", saved.id);
    expect(first).toHaveLength(1);
    expect(replay).toEqual(first);
    expect(await store.listVerifications("run-a", saved.id)).toHaveLength(1);
    const versioned = new (await import("../src/core/evidence.js")).EvidenceVerificationCoordinator(
      store, "tenant-a",
      [{
        identity: "independent-checker", version: "v2", kind: "independent",
        async verify() {
          return { verdict: "verified", method: "source-retrieval-v2", rationale: "Rechecked with verifier version 2." };
        },
      }],
      () => new Date("2026-12-12T10:03:00.000Z"),
      () => "verification-2",
    );
    await versioned.verifyArtifact("run-a", saved.id);
    expect(await store.listVerifications("run-a", saved.id)).toHaveLength(2);
  });

  it("rejects provider/runtime/agent classes and source self-verification for verified verdicts", async () => {
    const store = new MemoryEvidenceStore("tenant-a");
    const saved = await store.appendArtifact(artifact);
    const base = {
      id: "verification-1", tenantId: "tenant-a", runId: "run-a", artifactId: saved.id,
      artifactHash: saved.contentHash, verdict: "verified" as const,
      method: "check", rationale: "Checked.", checkedAt: "2026-12-12T10:02:00.000Z",
    };
    await expect(store.appendVerification({
      ...base, verifier: { kind: "provider", identity: "other-provider" },
    })).rejects.toThrow(/Only independent or human/);
    await expect(store.appendVerification({
      ...base, verifier: { kind: "independent", identity: artifact.source.identity },
    })).rejects.toThrow(/cannot verify its own/);
  });


  it("rejects empty, duplicate, or untrusted criterion verification policies", () => {
    expect(() => validateEvidenceVerificationPolicy({
      allowedVerifierKinds: ["independent"], minimumVerifiedArtifactsPerCriterion: 1, requiredCriteria: [],
    })).toThrow(/at least one unique/);
    expect(() => validateEvidenceVerificationPolicy({
      allowedVerifierKinds: ["independent"], minimumVerifiedArtifactsPerCriterion: 1,
      requiredCriteria: ["Publish", "Publish"],
    })).toThrow(/at least one unique/);
    expect(() => validateEvidenceVerificationPolicy({
      allowedVerifierKinds: ["provider" as unknown as "independent"], minimumVerifiedArtifactsPerCriterion: 1,
    })).toThrow(/only allow independent or human/);
  });


  it("summarizes run evidence as traceable, attested, and independently verified without conflating the states", async () => {
    const store = new MemoryEvidenceStore("tenant-a");
    const saved = await store.appendArtifact(artifact);
    const traceable = summarizeEvidenceVerification({
      tenantId: "tenant-a", runId: "run-a", satisfiedCriteria: ["Research is complete"],
      evidenceByCriterion: { "Research is complete": [saved.id] },
      artifacts: [saved], verifications: [],
    });
    expect(traceable.status).toBe("attested");
    expect(traceable.traceableCriteria).toEqual(["Research is complete"]);
    expect(traceable.independentlyVerifiedCriteria).toEqual([]);

    const capabilityStore = new MemoryEvidenceStore("tenant-a");
    const capabilityOnly = await capabilityStore.appendArtifact({
      ...artifact, id: "capability-only", source: { type: "capability_output", identity: "research-agent" },
    });
    const capabilitySummary = summarizeEvidenceVerification({
      tenantId: "tenant-a", runId: "run-a", satisfiedCriteria: ["Research is complete"],
      evidenceByCriterion: { "Research is complete": [capabilityOnly.id] },
      artifacts: [capabilityOnly], verifications: [],
    });
    expect(capabilitySummary.status).toBe("traceable");

    const checked = await store.appendVerification(verification());
    const verified = summarizeEvidenceVerification({
      tenantId: "tenant-a", runId: "run-a", satisfiedCriteria: ["Research is complete"],
      evidenceByCriterion: { "Research is complete": [saved.id] },
      artifacts: [saved], verifications: [checked],
    });
    expect(verified.status).toBe("independently_verified");
    expect(verified.verifiedArtifactCount).toBe(1);

    const unverifiedArtifact = await store.appendArtifact({
      ...artifact, id: "evidence-2", claim: "The launch checklist is prepared.",
      source: { type: "provider_receipt", identity: "launch-system" },
    });
    const partiallyVerified = summarizeEvidenceVerification({
      tenantId: "tenant-a", runId: "run-a",
      satisfiedCriteria: ["Research is complete", "Launch is ready"],
      evidenceByCriterion: {
        "Research is complete": [saved.id],
        "Launch is ready": [unverifiedArtifact.id],
      },
      artifacts: [saved, unverifiedArtifact], verifications: [checked],
    });
    expect(partiallyVerified.status).toBe("partially_verified");
    expect(partiallyVerified.independentlyVerifiedCriteria).toEqual(["Research is complete"]);

    const missing = summarizeEvidenceVerification({
      tenantId: "tenant-a", runId: "run-a", satisfiedCriteria: ["Research is complete", "Launch is ready"],
      evidenceByCriterion: { "Research is complete": [saved.id] },
      artifacts: [saved], verifications: [checked],
    });
    expect(missing.status).toBe("untraceable");
    expect(missing.untraceableCriteria).toEqual(["Launch is ready"]);

    const wrongRun = summarizeEvidenceVerification({
      tenantId: "tenant-a", runId: "another-run", satisfiedCriteria: ["Research is complete"],
      evidenceByCriterion: { "Research is complete": [saved.id] },
      artifacts: [saved], verifications: [checked],
    });
    expect(wrongRun.status).toBe("untraceable");
  });

});
