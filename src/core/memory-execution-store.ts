import type { ExecutionStore } from "./execution-store.js";
import type { ExecutionEvent, RunRecord } from "./types.js";

/** Development/test adapter. Data is intentionally lost when the process exits. */
export class MemoryExecutionStore implements ExecutionStore {
  private readonly runs = new Map<string, RunRecord>();
  private readonly events = new Map<string, ExecutionEvent[]>();

  async saveRun(run: RunRecord, event: ExecutionEvent): Promise<void> {
    if (event.runId !== run.id) throw new Error("Event runId must match the run snapshot.");
    const current = this.events.get(run.id) ?? [];
    const expected = current.length + 1;
    if (event.runId !== run.id || event.sequence !== expected) {
      throw new Error(`Invalid event sequence for run ${run.id}; expected ${expected}.`);
    }
    this.runs.set(run.id, structuredClone(run));
    this.events.set(run.id, [...current, structuredClone(event)]);
  }
  async getRun(runId: string): Promise<RunRecord | null> {
    const run = this.runs.get(runId);
    return run ? structuredClone(run) : null;
  }
  async listRecoverableRuns(): Promise<RunRecord[]> {
    return [...this.runs.values()]
      .filter((run) => run.status === "running" || run.status === "awaiting_approval")
      .map((run) => structuredClone(run));
  }
  async listEvents(runId: string): Promise<ExecutionEvent[]> {
    return structuredClone(this.events.get(runId) ?? []);
  }
}
