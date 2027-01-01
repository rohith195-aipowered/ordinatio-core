import type { IntakePrincipal } from "../intelligence/intake-contracts.js";
import type { ProductionIntakeWorkflow } from "./production-intake-workflow.js";
import type { ProductionHost } from "./production-host.js";
import { ProductionExecutionWorker } from "./production-execution-worker.js";
import { ProductionRecoveryProjectionWorker } from "./production-recovery-projection-worker.js";
import { OperatorSagaResumeWorker } from "../core/operator-saga-resume-worker.js";

export type ProductionRuntimeComponent = "execution_worker" | "intake_reconciliation" | "recovery_projection" | "recovery_escalation" | "operator_saga_resume";

export interface ProductionRuntimeServiceOptions {
  production: ProductionHost;
  workflow: ProductionIntakeWorkflow;
  /** Must be derived from the same verified authentication context as the production host. */
  principal: IntakePrincipal;
  reconciliationIntervalMs?: number;
  escalationIntervalMs?: number;
  escalationBatchSize?: number;
  pollIntervalMs?: number;
  executionBatchSize?: number;
  projectionPollIntervalMs?: number;
  projectionBatchSize?: number;
  operatorResumeIntervalMs?: number;
  operatorResumeBatchSize?: number;
  onError(error: unknown, component: ProductionRuntimeComponent): void | Promise<void>;
}

/** Supervises existing Core execution, intake reconciliation, outbox projection and escalation loops. */
export class ProductionRuntimeService {
  private started = false;
  private stopped = false;
  private stopping = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private escalationTimer: ReturnType<typeof setTimeout> | null = null;
  private operatorResumeTimer: ReturnType<typeof setTimeout> | null = null;
  private reconciliationLoop: Promise<void> | null = null;
  private escalationLoop: Promise<void> | null = null;
  private operatorResumeLoop: Promise<void> | null = null;
  private readonly worker: ProductionExecutionWorker;
  private readonly projectionWorker: ProductionRecoveryProjectionWorker;
  private readonly operatorResumeWorker: OperatorSagaResumeWorker;
  private readonly operatorResumeIntervalMs: number;
  private readonly operatorResumeBatchSize: number;

  constructor(private readonly options: ProductionRuntimeServiceOptions) {
    const { production, principal } = options;
    if (principal.tenantId !== production.host.context.tenantId ||
        principal.principalId !== production.host.context.principalId) {
      throw new Error("Runtime service principal must match the verified production host identity.");
    }
    if (production.stores.intake.tenantId !== principal.tenantId ||
        production.stores.intakeReconciliation.tenantId !== principal.tenantId ||
        production.stores.outbox.tenantId !== principal.tenantId ||
        production.stores.recoveryProjections.tenantId !== principal.tenantId) {
      throw new Error("Runtime service stores must match the verified tenant.");
    }
    const interval = options.reconciliationIntervalMs ?? 5_000;
    const escalationInterval = options.escalationIntervalMs ?? 30_000;
    const escalationBatchSize = options.escalationBatchSize ?? 100;
    if (!Number.isSafeInteger(interval) || interval < 250 || interval > 300_000 ||
        !Number.isSafeInteger(escalationInterval) || escalationInterval < 1_000 || escalationInterval > 300_000 ||
        !Number.isSafeInteger(escalationBatchSize) || escalationBatchSize < 1 || escalationBatchSize > 1000) {
      throw new Error("Invalid reconciliation or escalation scheduling limits.");
    }
    this.operatorResumeIntervalMs = options.operatorResumeIntervalMs ?? 1_000;
    this.operatorResumeBatchSize = options.operatorResumeBatchSize ?? 10;
    if (!Number.isSafeInteger(this.operatorResumeIntervalMs) || this.operatorResumeIntervalMs < 250 || this.operatorResumeIntervalMs > 300_000 ||
        !Number.isSafeInteger(this.operatorResumeBatchSize) || this.operatorResumeBatchSize < 1 || this.operatorResumeBatchSize > 100) {
      throw new Error("Invalid operator saga-resume scheduling limits.");
    }
    if (production.stores.operatorActions.tenantId !== principal.tenantId) {
      throw new Error("Operator action ledger must match the verified tenant.");
    }
    this.operatorResumeWorker = production.createOperatorSagaResumeWorker();
    this.worker = new ProductionExecutionWorker({
      production, workerId: production.config.workerId,
      ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
      ...(options.executionBatchSize === undefined ? {} : { batchSize: options.executionBatchSize }),
      onError: (error) => options.onError(error, "execution_worker"),
    });
    this.projectionWorker = new ProductionRecoveryProjectionWorker({
      outbox: production.stores.outbox,
      projections: production.stores.recoveryProjections,
      workerId: production.config.workerId + ":recovery-projection",
      ...(options.projectionPollIntervalMs === undefined ? {} : { pollIntervalMs: options.projectionPollIntervalMs }),
      ...(options.projectionBatchSize === undefined ? {} : { batchSize: options.projectionBatchSize }),
      onError: (error) => options.onError(error, "recovery_projection"),
    });
  }

  start(): void {
    if (this.stopped) throw new Error("A stopped production runtime service cannot be restarted; create a fresh production host and service.");
    if (this.started) throw new Error("Production runtime service is already started.");
    this.stopping = false;
    this.worker.start();
    this.projectionWorker.start();
    this.started = true;
    this.scheduleReconciliation(0);
    this.scheduleEscalation(0);
    this.scheduleOperatorResume(0);
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.stopping = true;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.escalationTimer) clearTimeout(this.escalationTimer);
    if (this.operatorResumeTimer) clearTimeout(this.operatorResumeTimer);
    this.timer = null;
    this.escalationTimer = null;
    this.operatorResumeTimer = null;
    const stopResults = await Promise.allSettled([
      this.worker.stop(),
      this.projectionWorker.stop(),
      this.reconciliationLoop ?? Promise.resolve(),
      this.escalationLoop ?? Promise.resolve(),
      this.operatorResumeLoop ?? Promise.resolve(),
    ]);
    const failedStop = stopResults.find((result) => result.status === "rejected");
    let stopFailure: unknown = failedStop?.status === "rejected" ? failedStop.reason : undefined;
    try { await this.options.production.close(); }
    catch (error) { stopFailure ??= error; }
    finally { this.started = false; }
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
    try { await this.options.workflow.scheduler.runOnce(this.options.principal); }
    catch (error) { try { await this.options.onError(error, "intake_reconciliation"); } catch { /* keep supervising */ } }
  }

  private scheduleOperatorResume(delay: number): void {
    if (this.stopping) return;
    this.operatorResumeTimer = setTimeout(() => {
      this.operatorResumeLoop = this.runOperatorResumes().finally(() => {
        this.operatorResumeLoop = null;
        this.scheduleOperatorResume(this.operatorResumeIntervalMs);
      });
    }, delay);
  }

  private async runOperatorResumes(): Promise<void> {
    if (this.stopping) return;
    try {
      await this.operatorResumeWorker.processNext(
        this.options.production.config.workerId + ":operator-saga-resume",
        this.operatorResumeBatchSize,
      );
    } catch (error) {
      try { await this.options.onError(error, "operator_saga_resume"); } catch { /* keep supervising */ }
    }
  }

  private scheduleEscalation(delay: number): void {
    if (this.stopping) return;
    this.escalationTimer = setTimeout(() => {
      this.escalationLoop = this.runEscalations().finally(() => {
        this.escalationLoop = null;
        this.scheduleEscalation(this.options.escalationIntervalMs ?? 30_000);
      });
    }, delay);
  }

  private async runEscalations(): Promise<void> {
    if (this.stopping) return;
    try {
      await this.options.production.stores.recoveryProjections.evaluateEscalations(
        new Date(), this.options.escalationBatchSize ?? 100,
      );
    } catch (error) { try { await this.options.onError(error, "recovery_escalation"); } catch { /* keep supervising */ } }
  }
}
