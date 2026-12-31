import type { ExecutionOutboxStore } from "../core/execution-outbox.js";
import type { RecoveryProjectionStore } from "../core/recovery-projection.js";

/** Bounded, single-flight outbox consumer. Projection commits precede acknowledgement. */
export interface ProductionRecoveryProjectionWorkerOptions {
  outbox: ExecutionOutboxStore;
  projections: RecoveryProjectionStore;
  workerId: string;
  batchSize?: number;
  leaseMs?: number;
  retryDelayMs?: number;
  pollIntervalMs?: number;
  onError(error: unknown, workerId: string): void | Promise<void>;
}

export class ProductionRecoveryProjectionWorker {
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly retryDelayMs: number;
  private readonly pollIntervalMs: number;
  private running = false;
  private stopping = false;
  private loop: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private wake: (() => void) | null = null;

  constructor(private readonly options: ProductionRecoveryProjectionWorkerOptions) {
    if (!options.workerId.trim() || !options.projections.tenantId.trim()) {
      throw new Error("Projection worker requires a worker identity and tenant-bound projection store.");
    }
    this.batchSize = options.batchSize ?? 50;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.retryDelayMs = options.retryDelayMs ?? 5_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    if (!Number.isSafeInteger(this.batchSize) || this.batchSize < 1 || this.batchSize > 500 ||
        !Number.isSafeInteger(this.leaseMs) || this.leaseMs < 1_000 || this.leaseMs > 600_000 ||
        !Number.isSafeInteger(this.retryDelayMs) || this.retryDelayMs < 0 || this.retryDelayMs > 86_400_000 ||
        !Number.isSafeInteger(this.pollIntervalMs) || this.pollIntervalMs < 100 || this.pollIntervalMs > 60_000 ||
        typeof options.onError !== "function") {
      throw new Error("Invalid recovery projection worker limits or error handler.");
    }
  }

  get isRunning(): boolean { return this.running && !this.stopping; }

  async processBatch(): Promise<number> {
    const claims = await this.options.outbox.claimOutboxBatch(this.options.workerId, this.batchSize, this.leaseMs);
    let acknowledged = 0;
    for (const claim of claims) {
      if (claim.tenantId !== this.options.projections.tenantId) {
        await this.report(new Error("Outbox claim tenant does not match the recovery projection tenant."));
        continue;
      }
      // Projection failure and acknowledgement failure have different recovery semantics.
      // Only a failed projection is eligible for an explicit retry. If projection commits
      // but acknowledgement fails, leave the claim to expire: redelivery is idempotent
      // and retryOutbox must not be called with a misleading projection-failure reason.
      try {
        await this.options.projections.applyOutboxClaim(claim);
      } catch (error) {
        try {
          await this.options.outbox.retryOutbox(claim, this.retryDelayMs, "recovery_projection_apply_failed");
        } catch (retryError) {
          await this.report(retryError);
        }
        await this.report(error);
        continue;
      }

      try {
        if (await this.options.outbox.acknowledgeOutbox(claim)) {
          acknowledged++;
        } else {
          await this.report(new Error("Recovery projection claim acknowledgement was rejected or fenced."));
        }
      } catch (error) {
        await this.report(error);
      }
    }
    return acknowledged;
  }

  start(): void {
    if (this.running) throw new Error("Recovery projection worker is already running.");
    this.stopping = false;
    this.running = true;
    this.loop = this.runLoop().finally(() => {
      this.running = false;
      this.loop = null;
    });
  }

  async stop(): Promise<void> {
    if (!this.running || !this.loop) return;
    this.stopping = true;
    this.wake?.();
    await this.loop;
  }

  private async runLoop(): Promise<void> {
    while (!this.stopping) {
      try { await this.processBatch(); } catch (error) { await this.report(error); }
      if (!this.stopping) await this.waitForNextPoll();
    }
  }

  private async report(error: unknown): Promise<void> {
    try { await this.options.onError(error, this.options.workerId); } catch { /* supervision survives observer failure */ }
  }

  private waitForNextPoll(): Promise<void> {
    return new Promise(resolve => {
      const finish = () => {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.wake = null;
        resolve();
      };
      this.wake = finish;
      this.timer = setTimeout(finish, this.pollIntervalMs);
    });
  }
}
