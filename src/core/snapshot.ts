import type { RunRecord } from "./types.js";

/** Latest durable RunRecord snapshot format understood by this runtime. */
export const CURRENT_RUN_SNAPSHOT_VERSION = 1 as const;

/**
 * Upgrade a persisted snapshot before it enters the execution runtime.
 * Unversioned snapshots are the original v0 format and are upgraded in memory.
 * Unknown future versions fail closed rather than being interpreted incorrectly.
 */
export function upgradeRunSnapshot(value: unknown, storedVersion?: number): RunRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Persisted run snapshot must be an object.");
  }
  const snapshot = value as Record<string, unknown>;
  const embeddedVersion = snapshot.schemaVersion;
  const version = storedVersion ?? (embeddedVersion === undefined ? 0 : embeddedVersion);
  if (!Number.isSafeInteger(version) || (version as number) < 0) {
    throw new Error("Persisted run snapshot has an invalid schema version.");
  }
  if (embeddedVersion !== undefined && embeddedVersion !== version) {
    throw new Error("Persisted run snapshot version metadata is inconsistent.");
  }
  if ((version as number) > CURRENT_RUN_SNAPSHOT_VERSION) {
    throw new Error(`Run snapshot version ${version} is newer than this runtime supports (maximum ${CURRENT_RUN_SNAPSHOT_VERSION}).`);
  }
  if (version === 0) return { ...snapshot, schemaVersion: 1 } as unknown as RunRecord;
  if (version === 1) return snapshot as unknown as RunRecord;
  throw new Error(`No upgrader is registered for run snapshot version ${version}.`);
}

export function assertCurrentRunSnapshot(run: RunRecord): void {
  if (run.schemaVersion !== CURRENT_RUN_SNAPSHOT_VERSION) {
    throw new Error(`Run snapshot must use schema version ${CURRENT_RUN_SNAPSHOT_VERSION}.`);
  }
}
