import { describe, expect, it } from "vitest";
import { assertCurrentRunSnapshot, CURRENT_RUN_SNAPSHOT_VERSION, upgradeRunSnapshot } from "../src/core/snapshot.js";
import type { RunRecord } from "../src/core/types.js";

const current: RunRecord = {
  schemaVersion: 1,
  id: "snapshot-run",
  objective: { tenantId: "tenant-a", id: "objective", description: "Test", successCriteria: ["Done"], requestedBy: "test" },
  plan: { objectiveId: "objective", rationale: "test", steps: [] },
  status: "interrupted",
  steps: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("run snapshot versioning", () => {
  it("declares the current schema version on new snapshots", () => {
    expect(CURRENT_RUN_SNAPSHOT_VERSION).toBe(1);
    expect(() => assertCurrentRunSnapshot(current)).not.toThrow();
  });

  it("upgrades an unversioned legacy snapshot in memory", () => {
    const { schemaVersion: _version, ...legacy } = current;
    expect(upgradeRunSnapshot(legacy).schemaVersion).toBe(1);
  });

  it("rejects snapshots from a newer runtime version", () => {
    expect(() => upgradeRunSnapshot({ ...current, schemaVersion: 99 })).toThrow(/newer than this runtime supports/i);
  });

  it("rejects inconsistent database and embedded version metadata", () => {
    expect(() => upgradeRunSnapshot(current, 2)).toThrow(/inconsistent/i);
  });

  it("rejects malformed snapshots", () => {
    expect(() => upgradeRunSnapshot(null)).toThrow(/must be an object/i);
  });
});
