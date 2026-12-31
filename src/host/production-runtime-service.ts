import type { IntakePrincipal } from "../intelligence/intake-contracts.js";
import type { ProductionIntakeWorkflow } from "./production-intake-workflow.js";
import type { ProductionHost } from "./production-host.js";
import { ProductionExecutionWorker } from "./production-execution-worker.js";

export interface ProductionRuntimeServiceOptions {
  production: ProductionHost;
  workflow: ProductionIntakeWorkflow;
  /** Must be derived from the same verified authentication context as the production host. */
  principal: IntakePrincipal;
  reconciliationIntervalMs?: number;
  pollIntervalMs?: number;
  executionBatchSize?: number;
  onError(error: unknown, component: "execution_worker" | "intake_reconciliation"): void | Promise<void>;
}

/**
 * Supervises the existing Core execution worker and bounded intake reconciliation
 * scheduler in one process lifecycle. It owns timers only; durable state, leases,
 * execution, and reconciliation authority remain in Core/PostgreSQL.
 *
 * A stopped service is terminal because stop() closes the production host's pool.
 * Process restart must construct a fresh production host and runtime service.
 */
export class ProductionRuntimeService {
  private started = false;
  private stopped = false;
  private stopping = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private reconciliationLoop: Promise<void> | null = null;
  private readonly worker: ProductionExecutionWorker;

  constructor(private readonly options: ProductionRuntimeServiceOptions) {
    const { production, principal } = options;
    if (principal.tenantId !== production.host.context.tenantId ||
        principal.principalId !== production.host.context.principalId) {
      throw new Error("Runtime service principal must match the verified production host identity.");
    }
    if (production.stores.intake.tenantId !== principal.tenantId ||
        production.stores.intakeReconciliation.tenantId !== principal.tenantId) {
      throw new Error("Runtime service intake and reconciliation stores must match the verified tenant.");
    }
    const interval = options.reconciliationIntervalMs ?? 5_000;
    if (!Number.isSafeInteger(interval) || interval < 250 || interval > 300_000) {
      throw new Error("Reconciliation interval must be between 250 and 300000 milliseconds.");
    }
    this.worker = new ProductionExecutionWorker({
      production,
      workerId: production.config.workerId,
      ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
      ...(options.executionBatchSize === undefined ? {} : { batchSize: options.executionBatchSize }),
      onError: (error) => options.onError(error, "execution_worker"),
    });
  }

  start(): void {
    if (this.stopped) throw new Error("A stopped production runtime service cannot be restarted; create a fresh production host and service.");
    if (this.started) throw new Error("Production runtime service is already started.");
    this.stopping = false;
    this.worker.start();
    this.started = true;
    this.scheduleReconciliation(0);
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.stopping = true;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const stopResults = await Promise.allSettled([
      this.worker.stop(),
      this.reconciliationLoop ?? Promise.resolve(),
    ]);
    const failedStop = stopResults.find((result) => result.status === "rejected");
    let stopFailure: unknown = failedStop?.status === "rejected" ? failedStop.reason : undefined;
    try {
      await this.options.production.close();
    } catch (error) {
      stopFailure ??= error;
    } finally {
      this.started = false;
    }
    if (stopFailure !== undefined) throw stopFailure;
  }

  private scheduleReconciliation(delay: number): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.reconciliationLoop = this.runReconciliation().finally(() => {
        this.reconciliationLoop = null;
        this.scheduleReconciliation(this.options.reconciliationIntervalMs ?? 5_000);
      });
    }, delay);
  }

  private async runReconciliation(): Promise<void> {
    if (this.stopping) return;
    try {
      await this.options.workflow.scheduler.runOnce(this.options.principal);
    } catch (error) {
      try {
        await this.options.onError(error, "intake_reconciliation");
      } catch {
        // An observability callback must not terminate the supervised scheduler.
      }
    }
  }
}
