import type { RunRecord } from "../core/types.js";
import type { ProductionHost } from "./production-host.js";

export interface ProductionExecutionWorkerOptions {
  /** A started, tenant-scoped production host. Core remains the execution authority. */
  production: Pick<ProductionHost, "host" | "config">;
  /** Unique, deployment-configured worker identity for operational attribution. */
  workerId: string;
  /** Delay between bounded polling batches. */
  pollIntervalMs?: number;
  /** Maximum runs claimed by one polling batch. */
  batchSize?: number;
  /** Receives execution/poll errors; an error never silently terminates the loop. */
  onError(error: unknown, workerId: string): void | Promise<void>;
}

/**
 * Long-running, single-flight poller for a started production host.
 *
 * It deliberately owns no execution state: each tick delegates to host.executeNext(),
 * whose Core WorkerRuntime performs lease acquisition, recovery, fencing and execution.
 * A process restart therefore resumes from PostgreSQL rather than this loop's memory.
 */
export class ProductionExecutionWorker {
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private running = false;
  private stopping = false;
  private loop: Promise<void> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private wake: (() => void) | null = null;

  constructor(private readonly options: ProductionExecutionWorkerOptions) {
    if (!options.workerId.trim() || options.workerId.length > 200) {
      throw new Error("A valid production execution worker identity is required.");
    }
    if (options.production.config.workerId !== options.workerId) {\n      throw new Error("Worker identity must match the production host configuration.");\n    }\n    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.batchSize = options.batchSize ?? 5;
    if (!Number.isSafeInteger(this.pollIntervalMs) || this.pollIntervalMs < 100 || this.pollIntervalMs > 60000) {
      throw new Error("Production worker poll interval must be between 100 and 60000 milliseconds.");
    }
    if (!Number.isSafeInteger(this.batchSize) || this.batchSize < 1 || this.batchSize > 100) {
      throw new Error("Production worker batch size must be between 1 and 100.");
    }
    if (typeof options.onError !== "function") {
      throw new Error("A production worker error handler is required.");
    }
  }

  get isRunning(): boolean {
    return this.running && !this.stopping;
  }

  /** Starts the background loop and returns immediately. Startup recovery belongs to the host. */
  start(): void {
    if (this.running) throw new Error("Production execution worker is already running.");
    this.stopping = false;
    this.running = true;
    this.loop = this.runLoop().finally(() => {
      this.running = false;
      this.stopping = false;
      this.loop = null;
    });
  }

  /**
   * Stops claiming new runs and waits for the current executeNext call to finish.
   * In-flight Core execution is not force-cancelled; its durable lease/recovery
   * protocol remains responsible for interruption and restart safety.
   */
  async stop(): Promise<void> {
    if (!this.running || !this.loop) return;
    this.stopping = true;
    this.wake?.();
    await this.loop;
  }

  private async runLoop(): Promise<void> {
    while (!this.stopping) {
      let processed = 0;
      try {
        while (!this.stopping && processed < this.batchSize) {
          const run = await this.options.production.host.executeNext();
          if (!run) break;
          processed += 1;
        }
      } catch (error) {
        try {
          await this.options.onError(error, this.options.workerId);
        } catch {
          // An observability callback must not take down the durable worker loop.
        }
      }
      if (!this.stopping) await this.waitForNextPoll();
    }
  }

  private waitForNextPoll(): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        if (this.wakeTimer) clearTimeout(this.wakeTimer);
        this.wakeTimer = null;
        this.wake = null;
        resolve();
      };
      this.wake = finish;
      this.wakeTimer = setTimeout(finish, this.pollIntervalMs);
    });
  }
}
