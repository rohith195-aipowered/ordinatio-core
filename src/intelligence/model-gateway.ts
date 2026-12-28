import { createHash } from "node:crypto";
import { canonicalJson, cloneAndFreezeJson } from "../core/plan-validator.js";
import {
  DuplicateIntelligenceRequestError,
  IntelligenceAuditPersistenceError,
  IntelligenceBudgetExceededError,
  IntelligenceBudgetPolicyError,
  IntelligenceModelTimeoutError,
  IntelligenceProviderCallError,
  IntelligenceRequestConflictError,
} from "./errors.js";
import type {
  IntelligenceAuditEvent,
  IntelligenceCallOutcome,
  IntelligenceModelOperation,
  IntelligenceRequestReservation,
  IntelligenceRequestSettlement,
  IntelligenceResultCheckpoint,
  IntelligenceUsageStore,
} from "./usage-store.js";

export {
  DuplicateIntelligenceRequestError,
  IntelligenceAuditPersistenceError,
  IntelligenceBudgetExceededError,
  IntelligenceBudgetPolicyError,
  IntelligenceModelTimeoutError,
  IntelligenceProviderCallError,
  IntelligenceRequestConflictError,
} from "./errors.js";
export type {
  IntelligenceAuditEvent,
  IntelligenceCallOutcome,
  IntelligenceModelOperation,
  IntelligenceRequestReservation,
  IntelligenceRequestSettlement,
  IntelligenceResultCheckpoint,
  IntelligenceUsageStore,
} from "./usage-store.js";



export interface IntelligenceModelContext {
  tenantId: string;
  principalId: string;
  correlationId: string;
  /** Stable across retries of the same logical operation. */
  requestId: string;
}

export interface IntelligenceBudgetPolicy {
  policyId: string;
  policyVersion: string;
  windowId: string;
  allowedModels: string[];
  modelByOperation: Record<IntelligenceModelOperation, string>;
  promptVersionByOperation: Record<IntelligenceModelOperation, string>;
  maxRequests: number;
  maxCostMicros: number;
  tenantMaxRequests: number;
  tenantMaxCostMicros: number;
  maxRequestCostMicros: number;
  maxInputBytes: number;
  maxOutputBytes: number;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface IntelligenceModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  /** Provider-reported USD microdollars. Missing usage is charged at the reservation. */
  costMicros?: number;
}

export interface IntelligenceModelAdapter {
  readonly providerId: string;
  generate(input: {
    operation: IntelligenceModelOperation;
    model: string;
    promptVersion: string;
    payload: unknown;
    maxOutputTokens: number;
    maxCostMicros: number;
    signal: AbortSignal;
  }): Promise<{ output: unknown; usage?: IntelligenceModelUsage }>;
}

function requireString(value: unknown, label: string, max = 256): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${label} must be a non-empty string no longer than ${max} characters.`);
  }
}

function requireSafeInteger(value: unknown, label: string, minimum = 0): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new Error(`${label} must be a safe integer greater than or equal to ${minimum}.`);
  }
}

function validatePolicy(policy: IntelligenceBudgetPolicy): void {
  requireString(policy.policyId, "Intelligence policy id");
  requireString(policy.policyVersion, "Intelligence policy version");
  requireString(policy.windowId, "Intelligence budget window id");
  if (!Array.isArray(policy.allowedModels) || policy.allowedModels.length === 0 ||
      policy.allowedModels.some((model) => typeof model !== "string" || !model.trim()) ||
      new Set(policy.allowedModels).size !== policy.allowedModels.length) {
    throw new Error("Intelligence policy must allow at least one unique model.");
  }
  for (const operation of ["interpret_intent", "compose_objective", "propose_plan"] as const) {
    requireString(policy.modelByOperation[operation], `modelByOperation.${operation}`);
    requireString(policy.promptVersionByOperation[operation], `promptVersionByOperation.${operation}`);
    if (!policy.allowedModels.includes(policy.modelByOperation[operation])) {
      throw new Error(`Model ${policy.modelByOperation[operation]} is not in the intelligence allowlist.`);
    }
  }
  requireSafeInteger(policy.maxRequests, "Intelligence maxRequests", 1);
  requireSafeInteger(policy.maxCostMicros, "Intelligence principal maxCostMicros", 1);
  requireSafeInteger(policy.tenantMaxRequests, "Intelligence tenantMaxRequests", 1);
  requireSafeInteger(policy.tenantMaxCostMicros, "Intelligence tenantMaxCostMicros", 1);
  requireSafeInteger(policy.maxRequestCostMicros, "Intelligence maxRequestCostMicros", 1);
  requireSafeInteger(policy.maxInputBytes, "Intelligence maxInputBytes", 1);
  requireSafeInteger(policy.maxOutputBytes, "Intelligence maxOutputBytes", 1);
  requireSafeInteger(policy.maxOutputTokens, "Intelligence maxOutputTokens", 1);
  requireSafeInteger(policy.timeoutMs, "Intelligence timeoutMs", 1);
  if (policy.maxRequestCostMicros > policy.maxCostMicros || policy.maxRequestCostMicros > policy.tenantMaxCostMicros) {
    throw new Error("Per-request intelligence reservation cannot exceed the total window budget.");
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function requestKey(tenantId: string, requestId: string): string {
  return `${tenantId}\u0000${requestId}`;
}

/**
 * In-memory reference implementation for tests and local development.
 * Production hosts should use a durable tenant-RLS implementation.
 */
export class MemoryIntelligenceUsageStore implements IntelligenceUsageStore {
  private readonly windows = new Map<string, {
    policyId: string;
    policyVersion: string;
    maxRequests: number;
    maxCostMicros: number;
    requestCount: number;
    reservedCostMicros: number;
    settledCostMicros: number;
  }>();
  private readonly tenantWindows = new Map<string, {
    policyId: string;
    policyVersion: string;
    maxRequests: number;
    maxCostMicros: number;
    requestCount: number;
    reservedCostMicros: number;
    settledCostMicros: number;
  }>();
  private readonly requests = new Map<string, {
    reservation: IntelligenceRequestReservation;
    settlement?: IntelligenceRequestSettlement;
  }>();
  private readonly events: IntelligenceAuditEvent[] = [];
  private readonly checkpoints = new Map<string, IntelligenceResultCheckpoint>();

  async reserve(request: IntelligenceRequestReservation): Promise<void> {
    const key = requestKey(request.tenantId, request.requestId);
    if (this.requests.has(key)) throw new DuplicateIntelligenceRequestError("Intelligence request id has already been used; provider replay is forbidden.");
    const windowKey = `${request.tenantId}\u0000${request.principalId}\u0000${request.windowId}`;
    let window = this.windows.get(windowKey);
    if (!window) {
      window = {
        policyId: request.policyId,
        policyVersion: request.policyVersion,
        maxRequests: request.maxRequests,
        maxCostMicros: request.maxCostMicros,
        requestCount: 0,
        reservedCostMicros: 0,
        settledCostMicros: 0,
      };
      this.windows.set(windowKey, window);
    }
    const tenantWindowKey = `${request.tenantId}\u0000${request.windowId}`;
    let tenantWindow = this.tenantWindows.get(tenantWindowKey);
    if (!tenantWindow) {
      tenantWindow = {
        policyId: request.policyId,
        policyVersion: request.policyVersion,
        maxRequests: request.tenantMaxRequests,
        maxCostMicros: request.tenantMaxCostMicros,
        requestCount: 0,
        reservedCostMicros: 0,
        settledCostMicros: 0,
      };
      this.tenantWindows.set(tenantWindowKey, tenantWindow);
    }
    if (tenantWindow.policyId !== request.policyId || tenantWindow.policyVersion !== request.policyVersion ||
        tenantWindow.maxRequests !== request.tenantMaxRequests || tenantWindow.maxCostMicros !== request.tenantMaxCostMicros) {
      throw new IntelligenceBudgetPolicyError("Tenant intelligence budget policy changed inside an existing billing window.");
    }
    if (window.policyId !== request.policyId || window.policyVersion !== request.policyVersion ||
        window.maxRequests !== request.maxRequests || window.maxCostMicros !== request.maxCostMicros) {
      throw new IntelligenceBudgetPolicyError("Principal intelligence budget policy changed inside an existing billing window.");
    }
    if (tenantWindow.requestCount + 1 > tenantWindow.maxRequests) {
      throw new IntelligenceBudgetExceededError("Tenant intelligence request quota is exhausted for this billing window.");
    }
    if (tenantWindow.settledCostMicros + tenantWindow.reservedCostMicros + request.reservedCostMicros > tenantWindow.maxCostMicros) {
      throw new IntelligenceBudgetExceededError("Tenant intelligence spend ceiling would be exceeded by this request.");
    }
    if (window.requestCount + 1 > window.maxRequests) {
      throw new IntelligenceBudgetExceededError("Intelligence request quota is exhausted for this billing window.");
    }
    if (window.settledCostMicros + window.reservedCostMicros + request.reservedCostMicros > window.maxCostMicros) {
      throw new IntelligenceBudgetExceededError("Intelligence spend ceiling would be exceeded by this request.");
    }
    window.requestCount += 1;
    window.reservedCostMicros += request.reservedCostMicros;
    tenantWindow.requestCount += 1;
    tenantWindow.reservedCostMicros += request.reservedCostMicros;
    this.requests.set(key, { reservation: cloneAndFreezeJson(request) });
    this.events.push(cloneAndFreezeJson({
      event: "request_reserved",
      tenantId: request.tenantId,
      principalId: request.principalId,
      correlationId: request.correlationId,
      requestId: request.requestId,
      operation: request.operation,
      provider: request.provider,
      model: request.model,
      promptVersion: request.promptVersion,
      requestHash: request.requestHash,
      inputBytes: request.inputBytes,
      reservedCostMicros: request.reservedCostMicros,
      recordedAt: request.createdAt,
    }));
  }

  async settle(settlement: IntelligenceRequestSettlement): Promise<void> {
    const key = requestKey(settlement.tenantId, settlement.requestId);
    const request = this.requests.get(key);
    if (!request || request.reservation.principalId !== settlement.principalId) {
      throw new Error("Intelligence request reservation does not exist for this principal.");
    }
    if (request.settlement) {
      const existing = request.settlement;
      const same = existing.outcome === settlement.outcome &&
        existing.actualCostMicros === settlement.actualCostMicros &&
        existing.outputHash === settlement.outputHash &&
        existing.outputBytes === settlement.outputBytes &&
        existing.inputTokens === settlement.inputTokens &&
        existing.outputTokens === settlement.outputTokens;
      if (!same) {
        throw new IntelligenceRequestConflictError("Intelligence request has already been settled with a different result.");
      }
      return;
    }
    requireSafeInteger(settlement.actualCostMicros, "Actual intelligence cost");
    const reservation = request.reservation;
    const windowKey = `${reservation.tenantId}\u0000${reservation.principalId}\u0000${reservation.windowId}`;
    const window = this.windows.get(windowKey);
    const tenantWindow = this.tenantWindows.get(`${reservation.tenantId}\u0000${reservation.windowId}`);
    if (!window || window.reservedCostMicros < reservation.reservedCostMicros ||
        !tenantWindow || tenantWindow.reservedCostMicros < reservation.reservedCostMicros) {
      throw new Error("Intelligence budget reservation ledger is inconsistent.");
    }
    const principalSettled = window.settledCostMicros + settlement.actualCostMicros;
    const tenantSettled = tenantWindow.settledCostMicros + settlement.actualCostMicros;
    if (!Number.isSafeInteger(principalSettled) || !Number.isSafeInteger(tenantSettled)) {
      throw new Error("Intelligence settled-cost counter exceeded the safe integer range.");
    }
    window.reservedCostMicros -= reservation.reservedCostMicros;
    window.settledCostMicros = principalSettled;
    tenantWindow.reservedCostMicros -= reservation.reservedCostMicros;
    tenantWindow.settledCostMicros = tenantSettled;
    request.settlement = cloneAndFreezeJson(settlement);
    this.events.push(cloneAndFreezeJson({
      event: "request_settled",
      tenantId: reservation.tenantId,
      principalId: reservation.principalId,
      correlationId: reservation.correlationId,
      requestId: reservation.requestId,
      operation: reservation.operation,
      provider: reservation.provider,
      model: reservation.model,
      promptVersion: reservation.promptVersion,
      requestHash: reservation.requestHash,
      inputBytes: reservation.inputBytes,
      reservedCostMicros: reservation.reservedCostMicros,
      outcome: settlement.outcome,
      actualCostMicros: settlement.actualCostMicros,
      ...(settlement.outputHash ? { outputHash: settlement.outputHash } : {}),
      ...(settlement.outputBytes === undefined ? {} : { outputBytes: settlement.outputBytes }),
      ...(settlement.inputTokens === undefined ? {} : { inputTokens: settlement.inputTokens }),
      ...(settlement.outputTokens === undefined ? {} : { outputTokens: settlement.outputTokens }),
      recordedAt: settlement.completedAt,
    }));
  }

  async getResultCheckpoint(identity: { tenantId: string; principalId: string; requestId: string }): Promise<IntelligenceResultCheckpoint | null> {
    const checkpoint = this.checkpoints.get(requestKey(identity.tenantId, identity.requestId));
    if (!checkpoint || checkpoint.principalId !== identity.principalId) return null;
    return cloneAndFreezeJson(checkpoint);
  }

  async saveResultCheckpoint(checkpoint: IntelligenceResultCheckpoint): Promise<void> {
    const key = requestKey(checkpoint.tenantId, checkpoint.requestId);
    const reservation = this.requests.get(key)?.reservation;
    if (!reservation || reservation.principalId !== checkpoint.principalId ||
        reservation.operation !== checkpoint.operation || reservation.requestHash !== checkpoint.requestHash ||
        reservation.provider !== checkpoint.provider || reservation.model !== checkpoint.model) {
      throw new IntelligenceRequestConflictError("Model result checkpoint does not match its durable request reservation.");
    }
    const existing = this.checkpoints.get(key);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(checkpoint)) {
        throw new IntelligenceRequestConflictError("Model request already has a different durable result checkpoint.");
      }
      return;
    }
    this.checkpoints.set(key, cloneAndFreezeJson(checkpoint));
  }

  listAuditEvents(tenantId?: string): IntelligenceAuditEvent[] {
    return this.events
      .filter((event) => tenantId === undefined || event.tenantId === tenantId)
      .map((event) => cloneAndFreezeJson(event));
  }
}

/**
 * Provider-neutral gateway. It reserves quota/spend before every call and
 * writes hash/usage-only audit records; raw prompts and outputs are not stored.
 */
export class BudgetedIntelligenceModelGateway {
  private readonly providerId: string;

  constructor(
    private readonly adapter: IntelligenceModelAdapter,
    private readonly usageStore: IntelligenceUsageStore,
    private readonly resolvePolicy: (identity: { tenantId: string; principalId: string }) => Promise<IntelligenceBudgetPolicy>,
    private readonly now: () => Date = () => new Date(),
  ) {
    requireString(adapter.providerId, "Intelligence provider id");
    this.providerId = adapter.providerId;
  }

  async invoke(
    context: IntelligenceModelContext,
    operation: IntelligenceModelOperation,
    payload: unknown,
  ): Promise<{ output: unknown; requestHash: string; resultHash: string; provider: string; model: string }> {
    requireString(context.tenantId, "Intelligence tenant id");
    requireString(context.principalId, "Intelligence principal id");
    requireString(context.correlationId, "Intelligence correlation id");
    requireString(context.requestId, "Intelligence request id");
    const policy = cloneAndFreezeJson(await this.resolvePolicy({
      tenantId: context.tenantId,
      principalId: context.principalId,
    }));
    validatePolicy(policy);
    const model = policy.modelByOperation[operation];
    const promptVersion = policy.promptVersionByOperation[operation];
    const encodedInput = canonicalJson(payload);
    const inputBytes = Buffer.byteLength(encodedInput, "utf8");
    if (inputBytes > policy.maxInputBytes) throw new Error("Intelligence model input exceeds the configured byte limit.");
    const requestHash = sha256(canonicalJson({ operation, model, promptVersion, payload }));
    const createdAt = this.now().toISOString();

    // A durable checkpoint is authoritative for this deterministic request identity.
    // Recover and settle it before attempting a new reservation or provider call.
    let recovered: IntelligenceResultCheckpoint | null;
    try {
      recovered = operation === "interpret_intent"
        ? await this.usageStore.getResultCheckpoint({
            tenantId: context.tenantId,
            principalId: context.principalId,
            requestId: context.requestId,
          })
        : null;
    } catch {
      throw new IntelligenceAuditPersistenceError("Durable model-result checkpoint could not be read; provider replay is blocked.");
    }
    if (recovered) {
      if (recovered.operation !== operation || recovered.requestHash !== requestHash ||
          recovered.provider !== this.providerId || recovered.model !== model) {
        throw new IntelligenceRequestConflictError("Durable model-result checkpoint does not match the retried request.");
      }
      try {
        await this.usageStore.settle({
          tenantId: context.tenantId,
          principalId: context.principalId,
          requestId: context.requestId,
          outcome: "succeeded",
          actualCostMicros: recovered.actualCostMicros,
          outputHash: recovered.resultHash,
          outputBytes: recovered.outputBytes,
          ...(recovered.inputTokens === undefined ? {} : { inputTokens: recovered.inputTokens }),
          ...(recovered.outputTokens === undefined ? {} : { outputTokens: recovered.outputTokens }),
          completedAt: recovered.completedAt,
        });
      } catch {
        throw new IntelligenceAuditPersistenceError("Recovered model result exists, but usage settlement could not be confirmed.");
      }
      return {
        output: cloneAndFreezeJson(recovered.output),
        requestHash: recovered.requestHash,
        resultHash: recovered.resultHash,
        provider: recovered.provider,
        model: recovered.model,
      };
    }

    try {
      await this.usageStore.reserve({
      ...context,
      operation,
      provider: this.providerId,
      model,
      promptVersion,
      windowId: policy.windowId,
      policyId: policy.policyId,
      policyVersion: policy.policyVersion,
      requestHash,
      inputBytes,
      reservedCostMicros: policy.maxRequestCostMicros,
      maxRequests: policy.maxRequests,
      maxCostMicros: policy.maxCostMicros,
      tenantMaxRequests: policy.tenantMaxRequests,
      tenantMaxCostMicros: policy.tenantMaxCostMicros,
      createdAt,
      });
    } catch (error) {
      if (error instanceof IntelligenceBudgetExceededError ||
          error instanceof IntelligenceBudgetPolicyError ||
          error instanceof DuplicateIntelligenceRequestError ||
          error instanceof IntelligenceAuditPersistenceError) throw error;
      throw new IntelligenceAuditPersistenceError("Intelligence budget reservation and audit persistence failed.");
    }

    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let providerResult: { output: unknown; usage?: IntelligenceModelUsage };
    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new IntelligenceModelTimeoutError("Intelligence provider call exceeded its configured timeout."));
        }, policy.timeoutMs);
      });
      providerResult = await Promise.race([
        this.adapter.generate({
          operation,
          model,
          promptVersion,
          payload: cloneAndFreezeJson(payload),
          maxOutputTokens: policy.maxOutputTokens,
          maxCostMicros: policy.maxRequestCostMicros,
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);
    } catch (error) {
      const timedOut = error instanceof IntelligenceModelTimeoutError;
      try {
        await this.usageStore.settle({
          tenantId: context.tenantId,
          principalId: context.principalId,
          requestId: context.requestId,
          outcome: timedOut ? "timed_out" : "provider_error",
          actualCostMicros: policy.maxRequestCostMicros,
          completedAt: this.now().toISOString(),
        });
      } catch {
        throw new IntelligenceAuditPersistenceError("Provider call failed and conservative budget settlement could not be confirmed.");
      }
      if (timedOut) throw error;
      throw new IntelligenceProviderCallError();
    } finally {
      if (timeout) clearTimeout(timeout);
    }

    let encodedOutput: string;
    try {
      encodedOutput = canonicalJson(providerResult.output);
    } catch (error) {
      const actualCost = providerResult.usage?.costMicros ?? policy.maxRequestCostMicros;
      try {
        await this.usageStore.settle({
        tenantId: context.tenantId,
        principalId: context.principalId,
        requestId: context.requestId,
        outcome: "invalid_output",
        actualCostMicros: Number.isSafeInteger(actualCost) && actualCost >= 0 ? actualCost : policy.maxRequestCostMicros,
        completedAt: this.now().toISOString(),
        });
      } catch {
        throw new IntelligenceAuditPersistenceError("Invalid provider output was received but its usage settlement could not be confirmed.");
      }
      throw new Error(`Intelligence provider returned non-JSON output: ${error instanceof Error ? error.message : String(error)}`);
    }
    const outputBytes = Buffer.byteLength(encodedOutput, "utf8");
    const usage = providerResult.usage;
    const validUsage = usage === undefined ||
      ((usage.costMicros === undefined || (Number.isSafeInteger(usage.costMicros) && usage.costMicros >= 0)) &&
       (usage.inputTokens === undefined || (Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0)) &&
       (usage.outputTokens === undefined || (Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0)));
    const actualCost = usage?.costMicros ?? policy.maxRequestCostMicros;
    const resultHash = sha256(encodedOutput);
    const outputTokenLimitRespected = usage?.outputTokens === undefined ||
      usage.outputTokens <= policy.maxOutputTokens;
    const outputValid = validUsage && outputBytes <= policy.maxOutputBytes && outputTokenLimitRespected;
    const outcome: IntelligenceCallOutcome = !outputValid
      ? "invalid_output"
      : actualCost > policy.maxRequestCostMicros ? "budget_overrun" : "succeeded";

    // GAP-014C owns durable interpretation recovery. Later process stages remain
    // fail-closed until their objective/plan/Core submission has its own durable
    // end-to-end idempotency record; replaying them could submit twice.
    if (operation === "interpret_intent" && outputValid && actualCost <= policy.maxRequestCostMicros) {
      try {
        await this.usageStore.saveResultCheckpoint({
          tenantId: context.tenantId,
          principalId: context.principalId,
          requestId: context.requestId,
          operation,
          requestHash,
          provider: this.providerId,
          model,
          output: cloneAndFreezeJson(providerResult.output),
          resultHash,
          outputBytes,
          actualCostMicros: actualCost,
          ...(usage?.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
          ...(usage?.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
          completedAt: this.now().toISOString(),
        });
      } catch {
        // The reservation remains consumed and replay remains forbidden. Do not
        // pretend the provider result is recoverable if the checkpoint write failed.
        throw new IntelligenceAuditPersistenceError("Provider succeeded, but its durable result checkpoint could not be confirmed; automatic provider replay is blocked.");
      }
    }

    try {
      await this.usageStore.settle({
        tenantId: context.tenantId,
        principalId: context.principalId,
        requestId: context.requestId,
        outcome,
        actualCostMicros: validUsage ? actualCost : policy.maxRequestCostMicros,
        outputHash: resultHash,
        outputBytes,
        ...(usage?.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
        ...(usage?.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
        completedAt: this.now().toISOString(),
      });
    } catch {
      throw new IntelligenceAuditPersistenceError("Model usage was returned but its audit settlement could not be confirmed.");
    }
    if (!outputValid) {
      throw new Error(outputBytes > policy.maxOutputBytes
        ? "Intelligence provider output exceeds the configured byte limit."
        : !outputTokenLimitRespected
          ? "Intelligence provider output exceeds the configured token limit."
          : "Intelligence provider usage metadata is invalid.");
    }
    if (actualCost > policy.maxRequestCostMicros) {
      throw new IntelligenceBudgetExceededError("Provider-reported model cost exceeded the reserved per-request ceiling; further inference is blocked.");
    }
    return {
      output: cloneAndFreezeJson(providerResult.output),
      requestHash,
      resultHash,
      provider: this.providerId,
      model,
    };
  }
}

/** Stable UUID-shaped request identities make provider retries fail closed. */
export function deriveIntelligenceRequestId(
  tenantId: string,
  principalId: string,
  idempotencyKey: string,
  operation: IntelligenceModelOperation,
): string {
  requireString(tenantId, "Intelligence tenant id");
  requireString(principalId, "Intelligence principal id");
  requireString(idempotencyKey, "Intelligence idempotency key", 256);
  const hex = sha256(`${tenantId}\u0000${principalId}\u0000${idempotencyKey}\u0000${operation}`).slice(0, 32).split("");
  hex[12] = "8";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}
