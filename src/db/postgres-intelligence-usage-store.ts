import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { canonicalJson } from "../core/plan-validator.js";
import { PostgresTenantTransactionRunner, type TenantSqlClient, type TenantSqlPool } from "./postgres-tenant-transaction.js";
import {
  DuplicateIntelligenceRequestError,
  IntelligenceAuditPersistenceError,
  IntelligenceBudgetExceededError,
  IntelligenceBudgetPolicyError,
  IntelligenceRequestConflictError,
} from "../intelligence/errors.js";
import type {
  IntelligenceAuditEvent,
  IntelligenceRequestReservation,
  IntelligenceRequestSettlement,
  IntelligenceResultCheckpoint,
  IntelligenceUsageStore,
} from "../intelligence/usage-store.js";


interface BudgetWindowRow {
  policy_id: string;
  policy_version: string;
  max_requests: string | number;
  max_cost_micros: string | number;
  request_count: string | number;
  reserved_cost_micros: string | number;
  settled_cost_micros: string | number;
}

interface RequestRow {
  state: "reserved" | "settled";
  outcome: IntelligenceRequestSettlement["outcome"] | null;
  actual_cost_micros: string | number | null;
  output_hash: string | null;
  output_bytes: number | null;
  input_tokens: string | number | null;
  output_tokens: string | number | null;
  completed_at: Date | string | null;
}

function integer(value: string | number, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Stored ${label} is outside the safe integer range.`);
  return parsed;
}

function requireString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string.`);
}

function auditPayload(event: IntelligenceAuditEvent): string {
  return canonicalJson(event);
}

/** Durable, tenant-RLS-backed quota reservations and hash/usage-only audit events. */
export class PostgresIntelligenceUsageStore implements IntelligenceUsageStore {
  private readonly transactions: PostgresTenantTransactionRunner;

  constructor(
    pool: TenantSqlPool,
    readonly tenantId: string,
    private readonly checkpointEncryptionKey?: Buffer,
  ) {
    requireString(tenantId, "Intelligence usage tenantId");
    if (checkpointEncryptionKey && checkpointEncryptionKey.length !== 32) {
      throw new Error("Intelligence checkpoint encryption key must contain exactly 32 bytes.");
    }
    this.transactions = new PostgresTenantTransactionRunner(pool, tenantId);
  }

  private requireCheckpointKey(): Buffer {
    if (!this.checkpointEncryptionKey) {
      throw new IntelligenceAuditPersistenceError("Durable model-result checkpoints require a configured 32-byte encryption key.");
    }
    return this.checkpointEncryptionKey;
  }

  private checkpointAad(checkpoint: Pick<IntelligenceResultCheckpoint, "tenantId" | "principalId" | "requestId" | "operation" | "requestHash" | "provider" | "model" | "resultHash" | "outputBytes" | "actualCostMicros" | "inputTokens" | "outputTokens" | "completedAt">): Buffer {
    return Buffer.from(canonicalJson({
      tenantId: checkpoint.tenantId,
      principalId: checkpoint.principalId,
      requestId: checkpoint.requestId,
      operation: checkpoint.operation,
      requestHash: checkpoint.requestHash,
      provider: checkpoint.provider,
      model: checkpoint.model,
      resultHash: checkpoint.resultHash,
      outputBytes: checkpoint.outputBytes,
      actualCostMicros: checkpoint.actualCostMicros,
      inputTokens: checkpoint.inputTokens ?? null,
      outputTokens: checkpoint.outputTokens ?? null,
      completedAt: checkpoint.completedAt,
    }), "utf8");
  }

  async getResultCheckpoint(identity: { tenantId: string; principalId: string; requestId: string }): Promise<IntelligenceResultCheckpoint | null> {
    if (identity.tenantId !== this.tenantId) throw new Error("Checkpoint tenant does not match the PostgreSQL usage store.");
    requireString(identity.principalId, "Checkpoint principalId");
    requireString(identity.requestId, "Checkpoint requestId");
    const key = this.requireCheckpointKey();
    return this.transactions.run(async (client) => {
      const result = await client.query<{
        principal_id: string; operation: IntelligenceResultCheckpoint["operation"];
        request_hash: string; provider: string; model: string; result_hash: string;
        output_bytes: string | number; actual_cost_micros: string | number;
        input_tokens: string | number | null; output_tokens: string | number | null;
        completed_at: Date | string; nonce: Buffer; ciphertext: Buffer; auth_tag: Buffer;
      }>(
        `SELECT principal_id,operation,request_hash,provider,model,result_hash,output_bytes,
                actual_cost_micros,input_tokens,output_tokens,completed_at,nonce,ciphertext,auth_tag
         FROM ordinatio_intelligence_result_checkpoints
         WHERE tenant_id=$1 AND request_id=$2::uuid AND principal_id=$3`,
        [this.tenantId, identity.requestId, identity.principalId],
      );
      const row = result.rows[0];
      if (!row) return null;
      const outputBytes = integer(row.output_bytes, "checkpoint output_bytes");
      const actualCostMicros = integer(row.actual_cost_micros, "checkpoint actual_cost_micros");
      const inputTokens = row.input_tokens === null ? undefined : integer(row.input_tokens, "checkpoint input_tokens");
      const outputTokens = row.output_tokens === null ? undefined : integer(row.output_tokens, "checkpoint output_tokens");
      const completedAt = new Date(row.completed_at).toISOString();
      const metadata = {
        tenantId: this.tenantId,
        principalId: row.principal_id,
        requestId: identity.requestId,
        operation: row.operation,
        requestHash: row.request_hash,
        provider: row.provider,
        model: row.model,
        resultHash: row.result_hash,
        outputBytes,
        actualCostMicros,
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        completedAt,
      };
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, row.nonce);
        decipher.setAAD(this.checkpointAad(metadata));
        decipher.setAuthTag(row.auth_tag);
        const plaintext = Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString("utf8");
        const output = JSON.parse(plaintext) as unknown;
        if (createHash("sha256").update(canonicalJson(output)).digest("hex") !== row.result_hash ||
            Buffer.byteLength(canonicalJson(output), "utf8") !== outputBytes) {
          throw new Error("Checkpoint output hash mismatch.");
        }
        return {
          ...metadata,
          output,
          outputBytes,
          actualCostMicros,
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
          completedAt,
        };
      } catch {
        throw new IntelligenceAuditPersistenceError("Durable model-result checkpoint authentication or integrity verification failed.");
      }
    });
  }

  async saveResultCheckpoint(checkpoint: IntelligenceResultCheckpoint): Promise<void> {
    if (checkpoint.tenantId !== this.tenantId) throw new Error("Checkpoint tenant does not match the PostgreSQL usage store.");
    requireString(checkpoint.principalId, "Checkpoint principalId");
    requireString(checkpoint.requestId, "Checkpoint requestId");
    const key = this.requireCheckpointKey();
    const plaintext = canonicalJson(checkpoint.output);
    if (createHash("sha256").update(plaintext).digest("hex") !== checkpoint.resultHash ||
        Buffer.byteLength(plaintext, "utf8") !== checkpoint.outputBytes ||
        !Number.isSafeInteger(checkpoint.actualCostMicros) || checkpoint.actualCostMicros < 0) {
      throw new IntelligenceRequestConflictError("Model result checkpoint output hash, byte count, or usage is invalid.");
    }
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(this.checkpointAad(checkpoint));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    try {
      await this.transactions.run(async (client) => {
        const reservation = await client.query<{
          principal_id: string; operation: IntelligenceResultCheckpoint["operation"];
          request_hash: string; provider: string; model: string;
        }>(
          `SELECT principal_id,operation,request_hash,provider,model
           FROM ordinatio_intelligence_requests
           WHERE tenant_id=$1 AND request_id=$2::uuid`,
          [this.tenantId, checkpoint.requestId],
        );
        const request = reservation.rows[0];
        if (!request || request.principal_id !== checkpoint.principalId ||
            request.operation !== checkpoint.operation || request.request_hash !== checkpoint.requestHash ||
            request.provider !== checkpoint.provider || request.model !== checkpoint.model) {
          throw new IntelligenceRequestConflictError("Model result checkpoint does not match its durable request reservation.");
        }
        await client.query(
          `INSERT INTO ordinatio_intelligence_result_checkpoints
           (tenant_id,request_id,principal_id,operation,request_hash,provider,model,result_hash,
            output_bytes,actual_cost_micros,input_tokens,output_tokens,completed_at,nonce,ciphertext,auth_tag)
           VALUES ($1,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           ON CONFLICT (tenant_id,request_id) DO NOTHING`,
          [this.tenantId, checkpoint.requestId, checkpoint.principalId, checkpoint.operation,
            checkpoint.requestHash, checkpoint.provider, checkpoint.model, checkpoint.resultHash,
            checkpoint.outputBytes, checkpoint.actualCostMicros, checkpoint.inputTokens ?? null,
            checkpoint.outputTokens ?? null, checkpoint.completedAt, nonce, ciphertext, authTag],
        );
        const existing = await client.query<{
          principal_id: string; operation: string; request_hash: string; provider: string;
          model: string; result_hash: string; output_bytes: string | number;
          actual_cost_micros: string | number; input_tokens: string | number | null;
          output_tokens: string | number | null; completed_at: Date | string;
        }>(
          `SELECT principal_id,operation,request_hash,provider,model,result_hash,
                  output_bytes,actual_cost_micros,input_tokens,output_tokens,completed_at
           FROM ordinatio_intelligence_result_checkpoints
           WHERE tenant_id=$1 AND request_id=$2::uuid`,
          [this.tenantId, checkpoint.requestId],
        );
        const row = existing.rows[0];
        if (!row || row.principal_id !== checkpoint.principalId || row.operation !== checkpoint.operation ||
            row.request_hash !== checkpoint.requestHash || row.provider !== checkpoint.provider ||
            row.model !== checkpoint.model || row.result_hash !== checkpoint.resultHash ||
            integer(row.output_bytes, "checkpoint output_bytes") !== checkpoint.outputBytes ||
            integer(row.actual_cost_micros, "checkpoint actual_cost_micros") !== checkpoint.actualCostMicros ||
            (row.input_tokens === null ? undefined : integer(row.input_tokens, "checkpoint input_tokens")) !== checkpoint.inputTokens ||
            (row.output_tokens === null ? undefined : integer(row.output_tokens, "checkpoint output_tokens")) !== checkpoint.outputTokens ||
            new Date(row.completed_at).toISOString() !== new Date(checkpoint.completedAt).toISOString()) {
          throw new IntelligenceRequestConflictError("Model request already has a different durable result checkpoint.");
        }
      });
    } catch (error) {
      if (error instanceof IntelligenceRequestConflictError || error instanceof IntelligenceAuditPersistenceError) throw error;
      throw new IntelligenceAuditPersistenceError("Durable model-result checkpoint could not be committed.");
    }
  }

  async reserve(request: IntelligenceRequestReservation): Promise<void> {
    if (request.tenantId !== this.tenantId) throw new Error("Intelligence request tenant does not match the PostgreSQL usage store.");
    requireString(request.principalId, "Intelligence principalId");
    requireString(request.windowId, "Intelligence windowId");
    requireString(request.policyId, "Intelligence policyId");
    requireString(request.policyVersion, "Intelligence policyVersion");
    requireString(request.requestId, "Intelligence requestId");
    if (!Number.isSafeInteger(request.reservedCostMicros) || request.reservedCostMicros <= 0 ||
        !Number.isSafeInteger(request.maxRequests) || request.maxRequests <= 0 ||
        !Number.isSafeInteger(request.maxCostMicros) || request.maxCostMicros <= 0 ||
        !Number.isSafeInteger(request.tenantMaxRequests) || request.tenantMaxRequests <= 0 ||
        !Number.isSafeInteger(request.tenantMaxCostMicros) || request.tenantMaxCostMicros <= 0 ||
        request.reservedCostMicros > request.maxCostMicros ||
        request.reservedCostMicros > request.tenantMaxCostMicros) {
      throw new Error("Intelligence budget reservation contains invalid numeric limits.");
    }
    const reservedEvent: IntelligenceAuditEvent = {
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
    };

    try {
    await this.transactions.run(async (client) => {
      await client.query(
        `INSERT INTO ordinatio_intelligence_tenant_budget_windows
         (tenant_id,window_id,policy_id,policy_version,max_requests,max_cost_micros)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (tenant_id,window_id) DO NOTHING`,
        [this.tenantId, request.windowId, request.policyId, request.policyVersion,
          request.tenantMaxRequests, request.tenantMaxCostMicros],
      );
      await client.query(
        `INSERT INTO ordinatio_intelligence_budget_windows
         (tenant_id,principal_id,window_id,policy_id,policy_version,max_requests,max_cost_micros)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (tenant_id,principal_id,window_id) DO NOTHING`,
        [this.tenantId, request.principalId, request.windowId, request.policyId, request.policyVersion,
          request.maxRequests, request.maxCostMicros],
      );
      const tenantSelected = await client.query<BudgetWindowRow>(
        `SELECT policy_id,policy_version,max_requests,max_cost_micros,request_count,
                reserved_cost_micros,settled_cost_micros
         FROM ordinatio_intelligence_tenant_budget_windows
         WHERE tenant_id=$1 AND window_id=$2
         FOR UPDATE`,
        [this.tenantId, request.windowId],
      );
      const tenantWindow = tenantSelected.rows[0];
      if (!tenantWindow) throw new Error("Tenant intelligence budget window could not be initialized.");
      if (tenantWindow.policy_id !== request.policyId || tenantWindow.policy_version !== request.policyVersion ||
          integer(tenantWindow.max_requests, "tenant max_requests") !== request.tenantMaxRequests ||
          integer(tenantWindow.max_cost_micros, "tenant max_cost_micros") !== request.tenantMaxCostMicros) {
        throw new IntelligenceBudgetPolicyError("Tenant intelligence budget policy changed inside an existing billing window.");
      }
      const selected = await client.query<BudgetWindowRow>(
        `SELECT policy_id,policy_version,max_requests,max_cost_micros,request_count,
                reserved_cost_micros,settled_cost_micros
         FROM ordinatio_intelligence_budget_windows
         WHERE tenant_id=$1 AND principal_id=$2 AND window_id=$3
         FOR UPDATE`,
        [this.tenantId, request.principalId, request.windowId],
      );
      const window = selected.rows[0];
      if (!window) throw new Error("Intelligence budget window could not be initialized.");
      if (window.policy_id !== request.policyId || window.policy_version !== request.policyVersion ||
          integer(window.max_requests, "max_requests") !== request.maxRequests ||
          integer(window.max_cost_micros, "max_cost_micros") !== request.maxCostMicros) {
        throw new IntelligenceBudgetPolicyError("Intelligence budget policy changed inside an existing billing window.");
      }
      const tenantRequestCount = integer(tenantWindow.request_count, "tenant request_count");
      const tenantReserved = integer(tenantWindow.reserved_cost_micros, "tenant reserved_cost_micros");
      const tenantSettled = integer(tenantWindow.settled_cost_micros, "tenant settled_cost_micros");
      if (tenantRequestCount + 1 > request.tenantMaxRequests) {
        throw new IntelligenceBudgetExceededError("Tenant intelligence request quota is exhausted for this billing window.");
      }
      if (tenantSettled + tenantReserved + request.reservedCostMicros > request.tenantMaxCostMicros) {
        throw new IntelligenceBudgetExceededError("Tenant intelligence spend ceiling would be exceeded by this request.");
      }
      const requestCount = integer(window.request_count, "request_count");
      const reserved = integer(window.reserved_cost_micros, "reserved_cost_micros");
      const settled = integer(window.settled_cost_micros, "settled_cost_micros");
      if (requestCount + 1 > request.maxRequests) {
        throw new IntelligenceBudgetExceededError("Intelligence request quota is exhausted for this billing window.");
      }
      if (settled + reserved + request.reservedCostMicros > request.maxCostMicros) {
        throw new IntelligenceBudgetExceededError("Intelligence spend ceiling would be exceeded by this request.");
      }
      await client.query(
        `INSERT INTO ordinatio_intelligence_requests
         (tenant_id,request_id,principal_id,correlation_id,window_id,operation,provider,model,
          prompt_version,policy_id,policy_version,request_hash,input_bytes,reserved_cost_micros,created_at)
         VALUES ($1,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [this.tenantId, request.requestId, request.principalId, request.correlationId, request.windowId,
          request.operation, request.provider, request.model, request.promptVersion, request.policyId,
          request.policyVersion, request.requestHash, request.inputBytes, request.reservedCostMicros, request.createdAt],
      );
      await client.query(
        `UPDATE ordinatio_intelligence_budget_windows
         SET request_count=request_count+1,
             reserved_cost_micros=reserved_cost_micros+$4,
             updated_at=NOW()
         WHERE tenant_id=$1 AND principal_id=$2 AND window_id=$3`,
        [this.tenantId, request.principalId, request.windowId, request.reservedCostMicros],
      );
      await client.query(
        `UPDATE ordinatio_intelligence_tenant_budget_windows
         SET request_count=request_count+1,
             reserved_cost_micros=reserved_cost_micros+$3,
             updated_at=NOW()
         WHERE tenant_id=$1 AND window_id=$2`,
        [this.tenantId, request.windowId, request.reservedCostMicros],
      );
      await client.query(
        `INSERT INTO ordinatio_intelligence_audit_events
         (tenant_id,request_id,sequence,event_type,payload,recorded_at)
         VALUES ($1,$2::uuid,1,'request_reserved',$3::jsonb,$4)`,
        [this.tenantId, request.requestId, auditPayload(reservedEvent), request.createdAt],
      );
    })
    } catch (error) {
      if (error instanceof IntelligenceBudgetExceededError || error instanceof IntelligenceBudgetPolicyError ||
          error instanceof DuplicateIntelligenceRequestError || error instanceof IntelligenceAuditPersistenceError) throw error;
      const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : "";
      if (code === "23505") throw new DuplicateIntelligenceRequestError("Intelligence request id has already been used; provider replay is forbidden.");
      throw new IntelligenceAuditPersistenceError("Intelligence budget reservation and audit persistence failed.");
    };
  }

  async settle(settlement: IntelligenceRequestSettlement): Promise<void> {
    if (settlement.tenantId !== this.tenantId) throw new Error("Intelligence settlement tenant does not match the PostgreSQL usage store.");
    requireString(settlement.principalId, "Intelligence settlement principalId");
    if (!Number.isSafeInteger(settlement.actualCostMicros) || settlement.actualCostMicros < 0) {
      throw new Error("Actual intelligence cost must be a non-negative safe integer.");
    }
    try {
    await this.transactions.run(async (client) => {
      // Lock order is always budget-window first, request row second. Reserve uses
      // the same order, preventing duplicate-request/settlement deadlocks.
      const identity = await client.query<{ principal_id: string; window_id: string }>(
        `SELECT principal_id,window_id FROM ordinatio_intelligence_requests
         WHERE tenant_id=$1 AND request_id=$2::uuid AND principal_id=$3`,
        [this.tenantId, settlement.requestId, settlement.principalId],
      );
      const requestIdentity = identity.rows[0];
      if (!requestIdentity) throw new Error("Intelligence request reservation does not exist.");

      const tenantWindow = await client.query<BudgetWindowRow>(
        `SELECT policy_id,policy_version,max_requests,max_cost_micros,request_count,
                reserved_cost_micros,settled_cost_micros
         FROM ordinatio_intelligence_tenant_budget_windows
         WHERE tenant_id=$1 AND window_id=$2
         FOR UPDATE`,
        [this.tenantId, requestIdentity.window_id],
      );
      if (!tenantWindow.rows[0]) throw new Error("Tenant intelligence budget window is missing during settlement.");
      const window = await client.query<BudgetWindowRow>(
        `SELECT policy_id,policy_version,max_requests,max_cost_micros,request_count,
                reserved_cost_micros,settled_cost_micros
         FROM ordinatio_intelligence_budget_windows
         WHERE tenant_id=$1 AND principal_id=$2 AND window_id=$3
         FOR UPDATE`,
        [this.tenantId, requestIdentity.principal_id, requestIdentity.window_id],
      );
      const budget = window.rows[0];
      if (!budget) throw new Error("Intelligence budget window is missing during settlement.");
      const locked = await client.query<RequestRow & {
        principal_id: string; window_id: string; reserved_cost_micros: string | number;
        correlation_id: string; operation: IntelligenceAuditEvent["operation"];
        provider: string; model: string; prompt_version: string; request_hash: string; input_bytes: number;
      }>(
        `SELECT state,outcome,actual_cost_micros,output_hash,output_bytes,input_tokens,output_tokens,completed_at,
                principal_id,window_id,reserved_cost_micros,correlation_id,operation,provider,model,
                prompt_version,request_hash,input_bytes
         FROM ordinatio_intelligence_requests
         WHERE tenant_id=$1 AND request_id=$2::uuid AND principal_id=$3
         FOR UPDATE`,
        [this.tenantId, settlement.requestId, settlement.principalId],
      );
      const request = locked.rows[0];
      if (!request) throw new Error("Intelligence request reservation disappeared during settlement.");
      if (request.state === "settled") {
        const same = request.outcome === settlement.outcome &&
          integer(request.actual_cost_micros ?? 0, "actual_cost_micros") === settlement.actualCostMicros &&
          request.output_hash === (settlement.outputHash ?? null) &&
          request.output_bytes === (settlement.outputBytes ?? null) &&
          integer(request.input_tokens ?? 0, "input_tokens") === (settlement.inputTokens ?? 0) &&
          integer(request.output_tokens ?? 0, "output_tokens") === (settlement.outputTokens ?? 0);
        if (same) return;
        throw new IntelligenceRequestConflictError("Intelligence request has already been settled with a different result.");
      }
      const reservation = integer(request.reserved_cost_micros, "reserved_cost_micros");
      const reserved = integer(budget.reserved_cost_micros, "reserved_cost_micros");
      if (reserved < reservation) throw new Error("Intelligence reserved-cost ledger is inconsistent.");
      await client.query(
        `UPDATE ordinatio_intelligence_requests
         SET state='settled',outcome=$3,actual_cost_micros=$4,output_hash=$5,
             output_bytes=$6,input_tokens=$7,output_tokens=$8,completed_at=$9
         WHERE tenant_id=$1 AND request_id=$2::uuid AND principal_id=$10`,
        [this.tenantId, settlement.requestId, settlement.outcome, settlement.actualCostMicros,
          settlement.outputHash ?? null, settlement.outputBytes ?? null, settlement.inputTokens ?? null,
          settlement.outputTokens ?? null, settlement.completedAt, settlement.principalId],
      );
      await client.query(
        `UPDATE ordinatio_intelligence_budget_windows
         SET reserved_cost_micros=reserved_cost_micros-$4,
             settled_cost_micros=settled_cost_micros+$5,
             updated_at=NOW()
         WHERE tenant_id=$1 AND principal_id=$2 AND window_id=$3`,
        [this.tenantId, request.principal_id, request.window_id, reservation, settlement.actualCostMicros],
      );
      await client.query(
        `UPDATE ordinatio_intelligence_tenant_budget_windows
         SET reserved_cost_micros=reserved_cost_micros-$3,
             settled_cost_micros=settled_cost_micros+$4,
             updated_at=NOW()
         WHERE tenant_id=$1 AND window_id=$2`,
        [this.tenantId, request.window_id, reservation, settlement.actualCostMicros],
      );
      const event: IntelligenceAuditEvent = {
        event: "request_settled",
        tenantId: this.tenantId,
        principalId: request.principal_id,
        correlationId: request.correlation_id,
        requestId: settlement.requestId,
        operation: request.operation,
        provider: request.provider,
        model: request.model,
        promptVersion: request.prompt_version,
        requestHash: request.request_hash,
        inputBytes: request.input_bytes,
        reservedCostMicros: reservation,
        outcome: settlement.outcome,
        actualCostMicros: settlement.actualCostMicros,
        ...(settlement.outputHash ? { outputHash: settlement.outputHash } : {}),
        ...(settlement.outputBytes === undefined ? {} : { outputBytes: settlement.outputBytes }),
        ...(settlement.inputTokens === undefined ? {} : { inputTokens: settlement.inputTokens }),
        ...(settlement.outputTokens === undefined ? {} : { outputTokens: settlement.outputTokens }),
        recordedAt: settlement.completedAt,
      };
      await client.query(
        `INSERT INTO ordinatio_intelligence_audit_events
         (tenant_id,request_id,sequence,event_type,payload,recorded_at)
         VALUES ($1,$2::uuid,2,'request_settled',$3::jsonb,$4)`,
        [this.tenantId, settlement.requestId, auditPayload(event), settlement.completedAt],
      );
    })
    } catch (error) {
      if (error instanceof IntelligenceAuditPersistenceError || error instanceof IntelligenceBudgetExceededError ||
          error instanceof IntelligenceBudgetPolicyError || error instanceof DuplicateIntelligenceRequestError ||
          error instanceof IntelligenceRequestConflictError) throw error;
      throw new IntelligenceAuditPersistenceError("Intelligence usage settlement and audit persistence failed.");
    };
  }

  async listAuditEvents(): Promise<IntelligenceAuditEvent[]> {
    return this.transactions.run(async (client: TenantSqlClient) => {
      const result = await client.query<{ payload: IntelligenceAuditEvent }>(
        `SELECT payload FROM ordinatio_intelligence_audit_events
         WHERE tenant_id=$1 ORDER BY recorded_at,request_id,sequence`,
        [this.tenantId],
      );
      return result.rows.map((row) => row.payload);
    });
  }
}
