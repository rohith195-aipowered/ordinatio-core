import type { ExecutionEvent, RunRecord } from "./types.js";

/**
 * Persist each run snapshot and its event atomically.
 * Implementations must serialize writes per run and reject sequence gaps.
 */
export interface ExecutionStore {
  saveRun(run: RunRecord, event: ExecutionEvent): Promise<void>;
  getRun(runId: string): Promise<RunRecord | null>;
  listRecoverableRuns(): Promise<RunRecord[]>;
  listEvents(runId: string): Promise<ExecutionEvent[]>;
}
