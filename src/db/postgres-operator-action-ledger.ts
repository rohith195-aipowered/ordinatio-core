import type { TenantSqlClient } from "./postgres-tenant-transaction.js";

export type OperatorActionType = "reconcile_forward_step" | "reconcile_compensation" | "resume_saga";
export interface OperatorActionIdentity {
  idempotencyKey: string;
  actionType: OperatorActionType;
  principalId: string;
  targetRunId: string;
  targetSubjectId?: string;
  requestSchemaVersion: number;
  requestHash: string;
}
export interface OperatorActionResponse { status: number; payload: Record<string, unknown>; }
export interface OperatorSagaOperationRecord {
  operationId: string; idempotencyKey: string; actionType: OperatorActionType;
  principalId: string; targetRunId: string; targetSubjectId: string | null;
  state: "accepted" | "in_progress" | "completed" | "rejected" | "failed";
  responseStatus: number | null; responsePayload: Record<string, unknown> | null;
  operationResultStatus: number | null; operationResultPayload: Record<string, unknown> | null;
  claimGeneration: number; resultEventIds: string[]; availableAt: string | null;
}
export type OperatorActionClaim =
  | { kind: "claimed" }
  | { kind: "replay"; response: OperatorActionResponse }
  | { kind: "in_progress"; operationId: string; response: OperatorActionResponse }
  | { kind: "response_expired" }
  | { kind: "conflict" };

interface LedgerRow {
  action_type: OperatorActionType; principal_id: string; target_run_id: string;
  target_subject_id: string | null; request_schema_version: number; request_hash: string;
  state: "accepted" | "in_progress" | "completed" | "rejected" | "failed";
  response_status: number | null; response_payload: Record<string, unknown> | null;
  response_redacted_at: Date | string | null; operation_id: string | null;
}

/** Transaction-aware idempotency ledger. Every method uses the caller's transaction. */
export class PostgresOperatorActionLedger {
  constructor(readonly tenantId: string) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for the operator action ledger.");
  }

  async claim(client: TenantSqlClient, identity: OperatorActionIdentity): Promise<OperatorActionClaim> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identity.idempotencyKey)) {
      throw new Error("A client-generated UUID idempotency key is required.");
    }
    if (!identity.principalId.trim() || !identity.targetRunId.trim() ||
        !Number.isSafeInteger(identity.requestSchemaVersion) || identity.requestSchemaVersion < 1 ||
        !/^[a-f0-9]{64}$/i.test(identity.requestHash)) {
      throw new Error("A valid operator action identity and SHA-256 request hash are required.");
    }
    const inserted = await client.query<{ idempotency_key: string }>(
      `INSERT INTO ordinatio_operator_action_idempotency
       (tenant_id,idempotency_key,action_type,principal_id,target_run_id,target_subject_id,
        request_schema_version,request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id,idempotency_key) DO NOTHING
       RETURNING idempotency_key`,
      [this.tenantId,identity.idempotencyKey,identity.actionType,identity.principalId,identity.targetRunId,
        identity.targetSubjectId ?? null,identity.requestSchemaVersion,identity.requestHash],
    );
    if (inserted.rows.length === 1) return { kind: "claimed" };
    const selected = await client.query<LedgerRow>(
      `SELECT action_type,principal_id,target_run_id,target_subject_id,request_schema_version,
              request_hash,state,response_status,response_payload,response_redacted_at,operation_id
       FROM ordinatio_operator_action_idempotency
       WHERE tenant_id=$1 AND idempotency_key=$2 FOR UPDATE`,
      [this.tenantId,identity.idempotencyKey],
    );
    const row = selected.rows[0];
    if (!row) throw new Error("Operator idempotency record disappeared during claim.");
    // Redaction has precedence over request comparison: a tombstone is never a cache miss.
    if (row.response_redacted_at !== null) return { kind: "response_expired" };
    if (row.request_hash !== identity.requestHash || row.action_type !== identity.actionType ||
        row.principal_id !== identity.principalId || row.target_run_id !== identity.targetRunId ||
        row.target_subject_id !== (identity.targetSubjectId ?? null) ||
        row.request_schema_version !== identity.requestSchemaVersion) return { kind: "conflict" };
    if (row.state === "in_progress" || row.state === "accepted") {
      if (!row.operation_id || row.response_status === null || !row.response_payload) {
        throw new Error("An in-progress operator action is missing its durable operation receipt.");
      }
      return { kind: "in_progress", operationId: row.operation_id,
        response: { status: row.response_status, payload: row.response_payload } };
    }
    if (row.response_status === null || !row.response_payload) {
      throw new Error("A terminal operator action is missing its original response.");
    }
    return { kind: "replay", response: { status: row.response_status, payload: row.response_payload } };
  }

  async complete(client: TenantSqlClient, idempotencyKey: string, response: OperatorActionResponse,
    eventIds: readonly string[], state: "completed" | "rejected" | "failed" = "completed"): Promise<void> {
    if (!Number.isSafeInteger(response.status) || response.status < 100 || response.status > 599 ||
        eventIds.some((id) => typeof id !== "string" || !id.trim())) {
      throw new Error("A valid safe response and journal event references are required.");
    }
    const updated = await client.query(
      `UPDATE ordinatio_operator_action_idempotency
       SET state=$3,response_status=$4,response_payload=$5::jsonb,result_event_ids=$6::jsonb,
           available_at=NULL,blocked_after_event_sequence=NULL,updated_at=NOW()
       WHERE tenant_id=$1 AND idempotency_key=$2 AND state IN ('accepted','in_progress')
         AND response_redacted_at IS NULL
       RETURNING idempotency_key`,
      [this.tenantId,idempotencyKey,state,response.status,JSON.stringify(response.payload),JSON.stringify(eventIds)],
    );
    if (updated.rows.length !== 1) throw new Error("Operator action could not be completed under its claimed idempotency key.");
  }

  async getOperation(client: TenantSqlClient, operationId: string): Promise<OperatorSagaOperationRecord | null> {
    const result = await client.query<{
      operation_id:string;idempotency_key:string;action_type:OperatorActionType;principal_id:string;
      target_run_id:string;target_subject_id:string|null;state:OperatorSagaOperationRecord["state"];
      response_status:number|null;response_payload:Record<string,unknown>|null;
      operation_result_status:number|null;operation_result_payload:Record<string,unknown>|null;
      claim_generation:number|string;result_event_ids:string[]|null;available_at:Date|string|null;
    }>(
      `SELECT operation_id,idempotency_key,action_type,principal_id,target_run_id,target_subject_id,state,
              response_status,response_payload,operation_result_status,operation_result_payload,claim_generation,result_event_ids,available_at
       FROM ordinatio_operator_action_idempotency
       WHERE tenant_id=$1 AND operation_id=$2`,
      [this.tenantId,operationId],
    );
    const row=result.rows[0];
    return row ? {
      operationId:row.operation_id,idempotencyKey:row.idempotency_key,actionType:row.action_type,
      principalId:row.principal_id,targetRunId:row.target_run_id,targetSubjectId:row.target_subject_id,
      state:row.state,responseStatus:row.response_status,responsePayload:row.response_payload,
      operationResultStatus:row.operation_result_status,operationResultPayload:row.operation_result_payload,
      claimGeneration:Number(row.claim_generation),resultEventIds:row.result_event_ids??[],
      availableAt:row.available_at===null?null:new Date(row.available_at).toISOString(),
    } : null;
  }

  async listRunnableOperations(client: TenantSqlClient, limit=50): Promise<string[]> {
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new Error("Operation batch limit must be between 1 and 100.");
    const result=await client.query<{operation_id:string}>(
      `SELECT operation_id FROM ordinatio_operator_action_idempotency
       WHERE tenant_id=$1 AND action_type='resume_saga' AND state='in_progress'
         AND operation_id IS NOT NULL AND available_at IS NOT NULL AND available_at<=NOW()\n         AND (lease_expires_at IS NULL OR lease_expires_at<=NOW())
       ORDER BY updated_at,operation_id LIMIT $2`,
      [this.tenantId,limit],
    );
    return result.rows.map(row=>row.operation_id);
  }

  async wakeCompletedOperations(client: TenantSqlClient): Promise<number> {
    const result = await client.query<{ operation_id: string }>(
      `UPDATE ordinatio_operator_action_idempotency AS action
       SET available_at=NOW(),blocked_after_event_sequence=NULL,updated_at=NOW()
       WHERE action.tenant_id=$1 AND action.action_type='resume_saga'
         AND action.state='in_progress' AND action.available_at IS NULL
         AND action.lease_owner IS NULL
         AND EXISTS(
           SELECT 1 FROM ordinatio_execution_events event
           WHERE event.tenant_id=action.tenant_id AND event.run_id=action.target_run_id
             AND event.event_type='saga.completed'
             AND event.payload->>'operationId'=action.operation_id::text AND event.payload->>'status'='compensated'
         )
       RETURNING action.operation_id`,
      [this.tenantId],
    );
    return result.rows.length;
  }

  async releaseOperationLease(client: TenantSqlClient,idempotencyKey:string,workerId:string,claimGeneration:number):Promise<boolean>{
    const result=await client.query(
      `UPDATE ordinatio_operator_action_idempotency
       SET lease_owner=NULL,lease_expires_at=NULL,available_at=NOW(),blocked_after_event_sequence=NULL,updated_at=NOW()
       WHERE tenant_id=$1 AND idempotency_key=$2 AND lease_owner=$3 AND claim_generation=$4
         AND state='in_progress'
       RETURNING idempotency_key`,
      [this.tenantId,idempotencyKey,workerId,claimGeneration],
    );
    return result.rows.length===1;
  }

  async blockOperation(client: TenantSqlClient,idempotencyKey:string,workerId:string,
    claimGeneration:number,attemptStartSequence:number):Promise<boolean>{
    if(!Number.isSafeInteger(attemptStartSequence)||attemptStartSequence<0)throw new Error("A valid saga attempt journal checkpoint is required.");
    const result=await client.query(
      `UPDATE ordinatio_operator_action_idempotency AS action
       SET lease_owner=NULL,lease_expires_at=NULL,
           available_at=CASE WHEN EXISTS(
             SELECT 1 FROM ordinatio_execution_events event
             WHERE event.tenant_id=action.tenant_id AND event.run_id=action.target_run_id
               AND event.sequence>$5
               AND (event.event_type IN ('operator.saga_resume_requested','saga.compensation.reconciled','saga.compensation.retry_authorized') OR (event.event_type='saga.completed' AND event.payload->>'operationId'=action.operation_id::text AND event.payload->>'status'='compensated'))
           ) THEN NOW() ELSE NULL END,
           blocked_after_event_sequence=CASE WHEN EXISTS(
             SELECT 1 FROM ordinatio_execution_events event
             WHERE event.tenant_id=action.tenant_id AND event.run_id=action.target_run_id
               AND event.sequence>$5
               AND (event.event_type IN ('operator.saga_resume_requested','saga.compensation.reconciled','saga.compensation.retry_authorized') OR (event.event_type='saga.completed' AND event.payload->>'operationId'=action.operation_id::text AND event.payload->>'status'='compensated'))
           ) THEN NULL ELSE $5 END,
           updated_at=NOW()
       WHERE action.tenant_id=$1 AND action.idempotency_key=$2 AND action.lease_owner=$3
         AND action.claim_generation=$4 AND action.state='in_progress'
       RETURNING action.idempotency_key`,
      [this.tenantId,idempotencyKey,workerId,claimGeneration,attemptStartSequence],
    );
    return result.rows.length===1;
  }

  async lockParkedOperationsForRun(client: TenantSqlClient,runId:string):Promise<void>{
    await client.query(
      `SELECT idempotency_key FROM ordinatio_operator_action_idempotency
       WHERE tenant_id=$1 AND target_run_id=$2 AND action_type='resume_saga'
         AND state='in_progress' AND available_at IS NULL AND lease_owner IS NULL
       ORDER BY idempotency_key FOR UPDATE`,
      [this.tenantId,runId],
    );
  }

  async wakeOperationsForRun(client: TenantSqlClient,runId:string):Promise<number>{
    const result=await client.query<{operation_id:string}>(
      `UPDATE ordinatio_operator_action_idempotency AS action
       SET available_at=NOW(),blocked_after_event_sequence=NULL,updated_at=NOW()
       WHERE action.tenant_id=$1 AND action.target_run_id=$2 AND action.action_type='resume_saga'
         AND action.state='in_progress' AND action.lease_owner IS NULL AND action.available_at IS NULL
         AND EXISTS(
           SELECT 1 FROM ordinatio_execution_events event
           WHERE event.tenant_id=action.tenant_id AND event.run_id=action.target_run_id
             AND event.sequence>action.blocked_after_event_sequence
             AND (event.event_type IN ('operator.saga_resume_requested','saga.compensation.reconciled','saga.compensation.retry_authorized') OR (event.event_type='saga.completed' AND event.payload->>'operationId'=action.operation_id::text AND event.payload->>'status'='compensated'))
         )
       RETURNING action.operation_id`,
      [this.tenantId,runId],
    );
    return result.rows.length;
  }

  async claimOperation(client: TenantSqlClient, idempotencyKey: string, workerId: string, leaseMs: number): Promise<number | null> {
    if (!workerId.trim() || !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 600000) {
      throw new Error("A worker identity and lease duration between 1000 and 600000 milliseconds are required.");
    }
    const result = await client.query<{ claim_generation: number | string }>(
      `UPDATE ordinatio_operator_action_idempotency
       SET claim_generation=claim_generation+1,lease_owner=$3,
           lease_expires_at=NOW()+($4*INTERVAL '1 millisecond'),updated_at=NOW()
       WHERE tenant_id=$1 AND idempotency_key=$2 AND state='in_progress' AND available_at IS NOT NULL AND available_at<=NOW()
         AND (lease_expires_at IS NULL OR lease_expires_at<=NOW())
       RETURNING claim_generation`,
      [this.tenantId,idempotencyKey,workerId,leaseMs],
    );
    return result.rows[0] ? Number(result.rows[0].claim_generation) : null;
  }

  async renewOperationLease(client: TenantSqlClient, idempotencyKey: string, workerId: string,
    claimGeneration: number, leaseMs: number): Promise<boolean> {
    if (!Number.isSafeInteger(claimGeneration) || claimGeneration < 1 ||
        !Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 600000) {
      throw new Error("A valid claim generation and lease duration are required.");
    }
    const result = await client.query(
      `UPDATE ordinatio_operator_action_idempotency
       SET lease_expires_at=GREATEST(NOW()+($5*INTERVAL '1 millisecond'),lease_expires_at+INTERVAL '1 millisecond'),
           updated_at=NOW()
       WHERE tenant_id=$1 AND idempotency_key=$2 AND lease_owner=$3 AND claim_generation=$4
         AND state='in_progress' AND lease_expires_at>NOW()
       RETURNING idempotency_key`,
      [this.tenantId,idempotencyKey,workerId,claimGeneration,leaseMs],
    );
    return result.rows.length === 1;
  }

  async completeOperation(client: TenantSqlClient, idempotencyKey: string, workerId: string,
    claimGeneration: number, response: OperatorActionResponse, eventIds: readonly string[],
    state: "completed" | "rejected" | "failed" = "completed"): Promise<boolean> {
    if (!Number.isSafeInteger(response.status) || response.status < 100 || response.status > 599 ||
        eventIds.some((id) => typeof id !== "string" || !id.trim())) {
      throw new Error("A valid terminal operation response and journal references are required.");
    }
    const result = await client.query(
      `UPDATE ordinatio_operator_action_idempotency
       SET state=$5,operation_result_status=$6,operation_result_payload=$7::jsonb,result_event_ids=result_event_ids || $8::jsonb,
           lease_owner=NULL,lease_expires_at=NULL,available_at=NULL,blocked_after_event_sequence=NULL,updated_at=NOW()
       WHERE tenant_id=$1 AND idempotency_key=$2 AND lease_owner=$3 AND claim_generation=$4
         AND state='in_progress' AND lease_expires_at>NOW() AND response_redacted_at IS NULL
       RETURNING idempotency_key`,
      [this.tenantId,idempotencyKey,workerId,claimGeneration,state,response.status,
        JSON.stringify(response.payload),JSON.stringify(eventIds)],
    );
    return result.rows.length === 1;
  }

  async acceptOperation(client: TenantSqlClient, idempotencyKey: string, operationId: string,
    response: OperatorActionResponse, eventIds: readonly string[] = []): Promise<void> {
    if (!operationId.trim() || !Number.isSafeInteger(response.status) || !response.payload) {
      throw new Error("A stable operation ID and accepted response are required.");
    }
    const updated = await client.query(
      `UPDATE ordinatio_operator_action_idempotency
       SET state='in_progress',operation_id=$3,response_status=$4,response_payload=$5::jsonb,result_event_ids=$6::jsonb,available_at=NOW(),blocked_after_event_sequence=NULL,updated_at=NOW(),claim_generation=claim_generation+1
       WHERE tenant_id=$1 AND idempotency_key=$2 AND state='accepted'
         AND response_redacted_at IS NULL
       RETURNING idempotency_key`,
      [this.tenantId,idempotencyKey,operationId,response.status,JSON.stringify(response.payload),JSON.stringify(eventIds)],
    );
    if (updated.rows.length !== 1) throw new Error("Operator saga operation could not be durably accepted.");
  }
}
