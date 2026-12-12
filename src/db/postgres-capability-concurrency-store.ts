import type {
  CapabilityConcurrencyLimit, CapabilityConcurrencyStore, CapabilityInvocationIdentity,
  CapabilityReservationResult, CapabilitySlotReservation, CapabilityTerminalOutcome,
} from "../core/capability-concurrency.js";
import { validateCapabilityConcurrencyLimit } from "../core/capability-concurrency.js";
import { PostgresTenantTransactionRunner, type TenantSqlClient, type TenantSqlPool } from "./postgres-tenant-transaction.js";
import type { CapabilityResult } from "../core/types.js";

interface PolicyRow {
  max_concurrent: number;
  lease_duration_ms: number;
  recovery_grace_period_ms: number;
  enabled: boolean;
}
interface SlotRow {
  slot_id: string; tenant_id: string; capability_id: string; capability_version: string;
  run_id: string; step_id: string; attempt: number; invocation_kind: "forward" | "compensation";
  receipt_key: string; payload_hash: string; fencing_token: string;
  state: "reserved" | "active" | "quarantined" | "released"; lease_expires_at: Date;
}

/**
 * PostgreSQL-backed capability slot and receipt lifecycle.
 * Every paired slot/receipt transition shares one transaction and tenant RLS context.
 */
export class PostgresCapabilityConcurrencyStore implements CapabilityConcurrencyStore {
  private readonly transactions: PostgresTenantTransactionRunner;

  constructor(private readonly pool: TenantSqlPool, readonly tenantId: string) {
    this.transactions = new PostgresTenantTransactionRunner(pool, tenantId);
  }

  private assertTenant(tenantId: string): void {
    if (tenantId !== this.tenantId) throw new Error("Capability concurrency tenant mismatch.");
  }

  private async lockPolicy(client: TenantSqlClient, input: Pick<CapabilityInvocationIdentity, "tenantId" | "capabilityId" | "capabilityVersion">): Promise<PolicyRow | null> {
    const result = await client.query<PolicyRow>(
      `SELECT max_concurrent, lease_duration_ms, recovery_grace_period_ms, enabled
       FROM ordinatio_capability_concurrency_policies
       WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3
       FOR UPDATE`,
      [input.tenantId, input.capabilityId, input.capabilityVersion],
    );
    return result.rows[0] ?? null;
  }

  private mapSlot(row: SlotRow): CapabilitySlotReservation {
    return {
      tenantId: row.tenant_id, capabilityId: row.capability_id, capabilityVersion: row.capability_version,
      runId: row.run_id, stepId: row.step_id, attempt: Number(row.attempt), kind: row.invocation_kind,
      receiptKey: row.receipt_key, payloadHash: row.payload_hash, slotId: row.slot_id,
      fencingToken: String(row.fencing_token), state: row.state as "reserved" | "active" | "quarantined",
      leaseExpiresAt: row.lease_expires_at.toISOString(),
    };
  }

  private async lockSlot(client: TenantSqlClient, reservation: CapabilitySlotReservation): Promise<SlotRow> {
    const result = await client.query<SlotRow>(
      `SELECT * FROM ordinatio_execution_slots
       WHERE slot_id=$1 AND tenant_id=$2 AND capability_id=$3 AND capability_version=$4
         AND run_id=$5 AND step_id=$6 AND attempt=$7 AND invocation_kind=$8
       FOR UPDATE`,
      [reservation.slotId, this.tenantId, reservation.capabilityId, reservation.capabilityVersion,
        reservation.runId, reservation.stepId, reservation.attempt, reservation.kind],
    );
    const row = result.rows[0];
    if (!row || String(row.fencing_token) !== reservation.fencingToken || row.receipt_key !== reservation.receiptKey ||
        row.payload_hash !== reservation.payloadHash) throw new Error("Capability slot fencing token or invocation identity is stale.");
    return row;
  }

  async setPolicy(input: { tenantId: string; capabilityId: string; capabilityVersion: string; policy: CapabilityConcurrencyLimit; enabled?: boolean }): Promise<void> {
    this.assertTenant(input.tenantId);
    if (!input.capabilityId.trim() || !input.capabilityVersion.trim()) throw new Error("Capability and version are required for concurrency policy.");
    validateCapabilityConcurrencyLimit(input.policy);
    await this.transactions.run(async client => {
      await client.query(
        `INSERT INTO ordinatio_capability_concurrency_policies
          (tenant_id, capability_id, capability_version, max_concurrent, lease_duration_ms, recovery_grace_period_ms, enabled, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
         ON CONFLICT (tenant_id, capability_id, capability_version)
         DO UPDATE SET max_concurrent=EXCLUDED.max_concurrent, lease_duration_ms=EXCLUDED.lease_duration_ms,
           recovery_grace_period_ms=EXCLUDED.recovery_grace_period_ms, enabled=EXCLUDED.enabled, updated_at=NOW()`,
        [this.tenantId, input.capabilityId, input.capabilityVersion, input.policy.maxConcurrent,
          input.policy.leaseDurationMs, input.policy.recoveryGracePeriodMs, input.enabled ?? true],
      );
      await client.query(
        `SELECT 1 FROM ordinatio_capability_concurrency_policies
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3 FOR UPDATE`,
        [this.tenantId, input.capabilityId, input.capabilityVersion],
      );
    });
  }

  async reserve(input: CapabilityInvocationIdentity): Promise<CapabilityReservationResult> {
    this.assertTenant(input.tenantId);
    if (![input.capabilityId,input.capabilityVersion,input.runId,input.stepId,input.receiptKey,input.payloadHash].every(v=>typeof v==="string"&&v.trim()) ||
        !Number.isSafeInteger(input.attempt) || input.attempt < 1) throw new Error("Invalid capability invocation identity.");
    return this.transactions.run(async client => {
      const policy = await this.lockPolicy(client, input);
      if (!policy || !policy.enabled) return { status: "unconfigured" } as const;

      const existing = await client.query<SlotRow>(
        `SELECT * FROM ordinatio_execution_slots
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3 AND run_id=$4 AND step_id=$5 AND attempt=$6 AND invocation_kind=$7
         FOR UPDATE`,
        [this.tenantId,input.capabilityId,input.capabilityVersion,input.runId,input.stepId,input.attempt,input.kind],
      );
      const prior = existing.rows[0];
      if (prior) {
        if (prior.payload_hash !== input.payloadHash || prior.receipt_key !== input.receiptKey) {
          throw new Error("Capability invocation identity was reused with a different receipt or payload.");
        }
        if (prior.state === "released") throw new Error("A released invocation reservation cannot be reused.");
        return { status: "existing", reservation: this.mapSlot(prior) } as const;
      }

      const count = await client.query<{ capacity: string }>(
        `SELECT COUNT(*)::text AS capacity FROM ordinatio_execution_slots
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3
           AND state IN ('reserved','active','quarantined')`,
        [this.tenantId,input.capabilityId,input.capabilityVersion],
      );
      const capacity = Number(count.rows[0]?.capacity ?? "0");
      if (capacity >= policy.max_concurrent) return { status: "limited", active: capacity, maxConcurrent: policy.max_concurrent } as const;

      const fence = await client.query<{ next_fencing_token: string }>(
        `UPDATE ordinatio_capability_concurrency_policies
         SET next_fencing_token=next_fencing_token+1, updated_at=NOW()
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3
         RETURNING next_fencing_token::text`,
        [this.tenantId,input.capabilityId,input.capabilityVersion],
      );
      const token = fence.rows[0]?.next_fencing_token;
      if (!token) throw new Error("Could not allocate capability fencing token.");
      const inserted = await client.query<SlotRow>(
        `INSERT INTO ordinatio_execution_slots
          (slot_id,tenant_id,capability_id,capability_version,run_id,step_id,attempt,invocation_kind,
           receipt_key,payload_hash,fencing_token,state,lease_expires_at,recovery_grace_period_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::bigint,'reserved',
           NOW()+($12*INTERVAL '1 millisecond'),$13)
         RETURNING *`,
        [crypto.randomUUID(),this.tenantId,input.capabilityId,input.capabilityVersion,input.runId,input.stepId,input.attempt,
          input.kind,input.receiptKey,input.payloadHash,token,policy.lease_duration_ms,policy.recovery_grace_period_ms],
      );
      return { status: "reserved", reservation: this.mapSlot(inserted.rows[0]!) } as const;
    });
  }

  async activate(reservation: CapabilitySlotReservation): Promise<CapabilitySlotReservation> {
    return this.transactions.run(async client => {
      const policy = await this.lockPolicy(client, reservation);
      if (!policy?.enabled) throw new Error("Capability concurrency policy is missing or disabled; activation fails closed.");
      const slot = await this.lockSlot(client, reservation);
      if (slot.state !== "reserved") throw new Error(`Cannot activate a capability slot in ${slot.state} state.`);
      const receipt = await client.query(
        `INSERT INTO ordinatio_capability_receipts
          (tenant_id,logical_key,attempt,run_id,step_id,payload_hash,status)
         VALUES ($1,$2,$3,$4,$5,$6,'started') ON CONFLICT (tenant_id,logical_key,attempt) DO NOTHING
         RETURNING logical_key`,
        [this.tenantId,slot.receipt_key,slot.attempt,slot.run_id,slot.step_id,slot.payload_hash],
      );
      if (receipt.rows.length !== 1) throw new Error("A capability receipt already exists for this invocation; refusing provider execution.");
      const updated = await client.query<SlotRow>(
        `UPDATE ordinatio_execution_slots SET state='active',activated_at=NOW()
         WHERE slot_id=$1 AND tenant_id=$2 AND fencing_token=$3::bigint AND state='reserved' RETURNING *`,
        [slot.slot_id,this.tenantId,slot.fencing_token],
      );
      if (!updated.rows[0]) throw new Error("Capability slot activation lost its reservation.");
      return this.mapSlot(updated.rows[0]);
    });
  }

  async releaseReservation(reservation: CapabilitySlotReservation): Promise<boolean> {
    return this.transactions.run(async client => {
      await this.lockPolicy(client,reservation);
      const slot = await this.lockSlot(client,reservation);
      if (slot.state === "released") return false;
      if (slot.state !== "reserved") throw new Error("Only an unactivated reservation may be released.");
      const receipt = await client.query(
        "SELECT 1 FROM ordinatio_capability_receipts WHERE tenant_id=$1 AND logical_key=$2 AND attempt=$3",
        [this.tenantId,slot.receipt_key,slot.attempt],
      );
      if (receipt.rows.length) throw new Error("A reservation with a receipt cannot be released as unstarted.");
      await client.query(
        `UPDATE ordinatio_execution_slots SET state='released',released_at=NOW(),terminal_reason='pre-invocation admission denied'
         WHERE slot_id=$1 AND tenant_id=$2 AND fencing_token=$3::bigint AND state='reserved'`,
        [slot.slot_id,this.tenantId,slot.fencing_token],
      );
      return true;
    });
  }

  async renew(reservation: CapabilitySlotReservation): Promise<CapabilitySlotReservation | null> {
    return this.transactions.run(async client => {
      const policy = await this.lockPolicy(client,reservation);
      if (!policy?.enabled) return null;
      const slot = await this.lockSlot(client,reservation);
      if (slot.state !== "active") return null;
      const updated = await client.query<SlotRow>(
        `UPDATE ordinatio_execution_slots SET lease_expires_at=NOW()+($4*INTERVAL '1 millisecond')
         WHERE slot_id=$1 AND tenant_id=$2 AND fencing_token=$3::bigint AND state='active' AND lease_expires_at>NOW()
         RETURNING *`,
        [slot.slot_id,this.tenantId,slot.fencing_token,policy.lease_duration_ms],
      );
      return updated.rows[0] ? this.mapSlot(updated.rows[0]) : null;
    });
  }

  async complete(reservation: CapabilitySlotReservation, result: CapabilityResult): Promise<void> {
    await this.finish(reservation,{status:"completed",result});
  }

  async quarantine(reservation: CapabilitySlotReservation, error: string): Promise<void> {
    await this.transactions.run(async client => {
      await this.lockPolicy(client,reservation);
      const slot = await this.lockSlot(client,reservation);
      if (slot.state !== "active") throw new Error("Only an active capability slot can be quarantined.");
      const updated = await client.query(
        `UPDATE ordinatio_capability_receipts SET status='uncertain',error=$4,updated_at=NOW()
         WHERE tenant_id=$1 AND logical_key=$2 AND attempt=$3 AND status IN ('started','uncertain') RETURNING logical_key`,
        [this.tenantId,slot.receipt_key,slot.attempt,error],
      );
      if (!updated.rows.length) throw new Error("Only a started or uncertain receipt can be quarantined.");
      await client.query(
        `UPDATE ordinatio_execution_slots SET state='quarantined',quarantined_at=NOW(),terminal_reason=$4
         WHERE slot_id=$1 AND tenant_id=$2 AND fencing_token=$3::bigint AND state='active'`,
        [slot.slot_id,this.tenantId,slot.fencing_token,error],
      );
    });
  }

  async reconcile(input: { reservation: CapabilitySlotReservation; operatorId: string; reason: string; outcome: CapabilityTerminalOutcome }): Promise<void> {
    if (!input.operatorId.trim() || !input.reason.trim()) throw new Error("Authenticated operator identity and reconciliation reason are required.");
    await this.finish(input.reservation,input.outcome,true,input.operatorId,input.reason);
  }

  private async finish(reservation: CapabilitySlotReservation, outcome: CapabilityTerminalOutcome, reconciled=false, operatorId?: string, reason?: string): Promise<void> {
    await this.transactions.run(async client => {
      await this.lockPolicy(client,reservation);
      const slot = await this.lockSlot(client,reservation);
      const expectedState = reconciled ? "quarantined" : "active";
      if (slot.state !== expectedState) throw new Error(`Cannot finalize capability slot in ${slot.state} state.`);
      const completed = outcome.status === "completed" || (outcome.status === "reconciled" && outcome.outcome === "completed");
      const result = completed ? outcome.result : undefined;
      const error = completed ? null : outcome.error;
      const receiptStatus = reconciled ? "reconciled" : completed ? "completed" : "failed";
      const update = await client.query(
        `UPDATE ordinatio_capability_receipts SET status=$4,result=$5::jsonb,error=$6,updated_at=NOW()
         WHERE tenant_id=$1 AND logical_key=$2 AND attempt=$3 AND status IN ('started','uncertain') RETURNING logical_key`,
        [this.tenantId,slot.receipt_key,slot.attempt,receiptStatus,result ? JSON.stringify(result) : null,error],
      );
      if (!update.rows.length) throw new Error("Capability receipt is not in a finalizable state.");
      await client.query(
        `UPDATE ordinatio_execution_slots SET state='released',released_at=NOW(),terminal_reason=$4,
           reconciled_by=$5,reconciled_at=CASE WHEN $5::text IS NULL THEN NULL ELSE NOW() END
         WHERE slot_id=$1 AND tenant_id=$2 AND fencing_token=$3::bigint AND state=$6`,
        [slot.slot_id,this.tenantId,slot.fencing_token,reason ?? (error ?? "terminal outcome confirmed"),operatorId ?? null,expectedState],
      );
    });
  }

  /** Reaper: reserved/no-receipt slots are released; expired active slots become quarantined, never released. */
  async recoverExpiredSlots(batchSize=100): Promise<{ releasedReservations: number; quarantined: number }> {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1_000) throw new Error("batchSize must be between 1 and 1000.");
    return this.transactions.run(async client => {
      // Candidate discovery is intentionally unlocked. Every mutation then follows
      // the global lock order: policy row before slot row before receipt row.
      const candidates = await client.query<{slot_id:string;capability_id:string;capability_version:string}>(
        `SELECT slot_id,capability_id,capability_version FROM ordinatio_execution_slots
         WHERE tenant_id=$1 AND state IN ('reserved','active') AND lease_expires_at<=NOW()
         ORDER BY lease_expires_at LIMIT $2`,
        [this.tenantId,batchSize],
      );
      let releasedReservations=0, quarantined=0;
      for (const candidate of candidates.rows) {
        await this.lockPolicy(client,{tenantId:this.tenantId,capabilityId:candidate.capability_id,capabilityVersion:candidate.capability_version});
        const locked = await client.query<SlotRow>(
          "SELECT * FROM ordinatio_execution_slots WHERE slot_id=$1 AND tenant_id=$2 FOR UPDATE",
          [candidate.slot_id,this.tenantId],
        );
        const slot=locked.rows[0];
        if (!slot || !["reserved","active"].includes(slot.state)) continue;
        const receipt = await client.query<{status:string}>(
          "SELECT status FROM ordinatio_capability_receipts WHERE tenant_id=$1 AND logical_key=$2 AND attempt=$3 FOR UPDATE",
          [this.tenantId,slot.receipt_key,slot.attempt],
        );
        if (slot.state === "reserved" && receipt.rows.length === 0) {
          await client.query(
            "UPDATE ordinatio_execution_slots SET state='released',released_at=NOW(),terminal_reason='expired reservation with no receipt' WHERE slot_id=$1 AND state='reserved' AND lease_expires_at<=NOW()",
            [slot.slot_id],
          );
          releasedReservations++;
          continue;
        }
        if (slot.state === "active" || receipt.rows.length > 0) {
          if (receipt.rows[0]?.status === "started") {
            await client.query(
              "UPDATE ordinatio_capability_receipts SET status='uncertain',error='slot lease expired; provider termination unproven',updated_at=NOW() WHERE tenant_id=$1 AND logical_key=$2 AND attempt=$3 AND status='started'",
              [this.tenantId,slot.receipt_key,slot.attempt],
            );
          }
          await client.query(
            "UPDATE ordinatio_execution_slots SET state='quarantined',quarantined_at=NOW(),terminal_reason='lease expired; provider termination unproven' WHERE slot_id=$1 AND state IN ('reserved','active') AND lease_expires_at<=NOW()",
            [slot.slot_id],
          );
          quarantined++;
        }
      }
      return {releasedReservations,quarantined};
    });
  }rt type {
  CapabilityConcurrencyLimit, CapabilityConcurrencyStore, CapabilityInvocationIdentity,
  CapabilityReservationResult, CapabilitySlotReservation, CapabilityTerminalOutcome,
} from "../core/capability-concurrency.js";
import { validateCapabilityConcurrencyLimit } from "../core/capability-concurrency.js";
import { PostgresTenantTransactionRunner, type TenantSqlClient, type TenantSqlPool } from "./postgres-tenant-transaction.js";
import type { CapabilityResult } from "../core/types.js";

interface PolicyRow {
  max_concurrent: number;
  lease_duration_ms: number;
  recovery_grace_period_ms: number;
  enabled: boolean;
}
interface SlotRow {
  slot_id: string; tenant_id: string; capability_id: string; capability_version: string;
  run_id: string; step_id: string; attempt: number; invocation_kind: "forward" | "compensation";
  receipt_key: string; payload_hash: string; fencing_token: string;
  state: "reserved" | "active" | "quarantined" | "released"; lease_expires_at: Date;
}

/**
 * PostgreSQL-backed capability slot and receipt lifecycle.
 * Every paired slot/receipt transition shares one transaction and tenant RLS context.
 */
export class PostgresCapabilityConcurrencyStore implements CapabilityConcurrencyStore {
  private readonly transactions: PostgresTenantTransactionRunner;

  constructor(private readonly pool: TenantSqlPool, readonly tenantId: string) {
    this.transactions = new PostgresTenantTransactionRunner(pool, tenantId);
  }

  private assertTenant(tenantId: string): void {
    if (tenantId !== this.tenantId) throw new Error("Capability concurrency tenant mismatch.");
  }

  private async lockPolicy(client: TenantSqlClient, input: Pick<CapabilityInvocationIdentity, "tenantId" | "capabilityId" | "capabilityVersion">): Promise<PolicyRow | null> {
    const result = await client.query<PolicyRow>(
      `SELECT max_concurrent, lease_duration_ms, recovery_grace_period_ms, enabled
       FROM ordinatio_capability_concurrency_policies
       WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3
       FOR UPDATE`,
      [input.tenantId, input.capabilityId, input.capabilityVersion],
    );
    return result.rows[0] ?? null;
  }

  private mapSlot(row: SlotRow): CapabilitySlotReservation {
    return {
      tenantId: row.tenant_id, capabilityId: row.capability_id, capabilityVersion: row.capability_version,
      runId: row.run_id, stepId: row.step_id, attempt: Number(row.attempt), kind: row.invocation_kind,
      receiptKey: row.receipt_key, payloadHash: row.payload_hash, slotId: row.slot_id,
      fencingToken: String(row.fencing_token), state: row.state as "reserved" | "active" | "quarantined",
      leaseExpiresAt: row.lease_expires_at.toISOString(),
    };
  }

  private async lockSlot(client: TenantSqlClient, reservation: CapabilitySlotReservation): Promise<SlotRow> {
    const result = await client.query<SlotRow>(
      `SELECT * FROM ordinatio_execution_slots
       WHERE slot_id=$1 AND tenant_id=$2 AND capability_id=$3 AND capability_version=$4
         AND run_id=$5 AND step_id=$6 AND attempt=$7 AND invocation_kind=$8
       FOR UPDATE`,
      [reservation.slotId, this.tenantId, reservation.capabilityId, reservation.capabilityVersion,
        reservation.runId, reservation.stepId, reservation.attempt, reservation.kind],
    );
    const row = result.rows[0];
    if (!row || String(row.fencing_token) !== reservation.fencingToken || row.receipt_key !== reservation.receiptKey ||
        row.payload_hash !== reservation.payloadHash) throw new Error("Capability slot fencing token or invocation identity is stale.");
    return row;
  }

  async setPolicy(input: { tenantId: string; capabilityId: string; capabilityVersion: string; policy: CapabilityConcurrencyLimit; enabled?: boolean }): Promise<void> {
    this.assertTenant(input.tenantId);
    if (!input.capabilityId.trim() || !input.capabilityVersion.trim()) throw new Error("Capability and version are required for concurrency policy.");
    validateCapabilityConcurrencyLimit(input.policy);
    await this.transactions.run(async client => {
      await client.query(
        `INSERT INTO ordinatio_capability_concurrency_policies
          (tenant_id, capability_id, capability_version, max_concurrent, lease_duration_ms, recovery_grace_period_ms, enabled, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
         ON CONFLICT (tenant_id, capability_id, capability_version)
         DO UPDATE SET max_concurrent=EXCLUDED.max_concurrent, lease_duration_ms=EXCLUDED.lease_duration_ms,
           recovery_grace_period_ms=EXCLUDED.recovery_grace_period_ms, enabled=EXCLUDED.enabled, updated_at=NOW()`,
        [this.tenantId, input.capabilityId, input.capabilityVersion, input.policy.maxConcurrent,
          input.policy.leaseDurationMs, input.policy.recoveryGracePeriodMs, input.enabled ?? true],
      );
      await client.query(
        `SELECT 1 FROM ordinatio_capability_concurrency_policies
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3 FOR UPDATE`,
        [this.tenantId, input.capabilityId, input.capabilityVersion],
      );
    });
  }

  async reserve(input: CapabilityInvocationIdentity): Promise<CapabilityReservationResult> {
    this.assertTenant(input.tenantId);
    if (![input.capabilityId,input.capabilityVersion,input.runId,input.stepId,input.receiptKey,input.payloadHash].every(v=>typeof v==="string"&&v.trim()) ||
        !Number.isSafeInteger(input.attempt) || input.attempt < 1) throw new Error("Invalid capability invocation identity.");
    return this.transactions.run(async client => {
      const policy = await this.lockPolicy(client, input);
      if (!policy || !policy.enabled) return { status: "unconfigured" } as const;

      const existing = await client.query<SlotRow>(
        `SELECT * FROM ordinatio_execution_slots
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3 AND run_id=$4 AND step_id=$5 AND attempt=$6 AND invocation_kind=$7
         FOR UPDATE`,
        [this.tenantId,input.capabilityId,input.capabilityVersion,input.runId,input.stepId,input.attempt,input.kind],
      );
      const prior = existing.rows[0];
      if (prior) {
        if (prior.payload_hash !== input.payloadHash || prior.receipt_key !== input.receiptKey) {
          throw new Error("Capability invocation identity was reused with a different receipt or payload.");
        }
        if (prior.state === "released") throw new Error("A released invocation reservation cannot be reused.");
        return { status: "existing", reservation: this.mapSlot(prior) } as const;
      }

      const count = await client.query<{ capacity: string }>(
        `SELECT COUNT(*)::text AS capacity FROM ordinatio_execution_slots
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3
           AND state IN ('reserved','active','quarantined')`,
        [this.tenantId,input.capabilityId,input.capabilityVersion],
      );
      const capacity = Number(count.rows[0]?.capacity ?? "0");
      if (capacity >= policy.max_concurrent) return { status: "limited", active: capacity, maxConcurrent: policy.max_concurrent } as const;

      const fence = await client.query<{ next_fencing_token: string }>(
        `UPDATE ordinatio_capability_concurrency_policies
         SET next_fencing_token=next_fencing_token+1, updated_at=NOW()
         WHERE tenant_id=$1 AND capability_id=$2 AND capability_version=$3
         RETURNING next_fencing_token::text`,
        [this.tenantId,input.capabilityId,input.capabilityVersion],
      );
      const token = fence.rows[0]?.next_fencing_token;
      if (!token) throw new Error("Could not allocate capability fencing token.");
      const inserted = await client.query<SlotRow>(
        `INSERT INTO ordinatio_execution_slots
          (slot_id,tenant_id,capability_id,capability_version,run_id,step_id,attempt,invocation_kind,
           receipt_key,payload_hash,fencing_token,state,lease_expires_at,recovery_grace_period_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::bigint,'reserved',
           NOW()+($12*INTERVAL '1 millisecond'),$13)
         RETURNING *`,
        [crypto.randomUUID(),this.tenantId,input.capabilityId,input.capabilityVersion,input.runId,input.stepId,input.attempt,
          input.kind,input.receiptKey,input.payloadHash,token,policy.lease_duration_ms,policy.recovery_grace_period_ms],
      );
      return { status: "reserved", reservation: this.mapSlot(inserted.rows[0]!) } as const;
    });
  }

  async activate(reservation: CapabilitySlotReservation): Promise<CapabilitySlotReservation> {
    return this.transactions.run(async client => {
      const policy = await this.lockPolicy(client, reservation);
      if (!policy?.enabled) throw new Error("Capability concurrency policy is missing or disabled; activation fails closed.");
      const slot = await this.lockSlot(client, reservation);
      if (slot.state !== "reserved") throw new Error(`Cannot activate a capability slot in ${slot.state} state.`);
      const receipt = await client.query(
        `INSERT INTO ordinatio_capability_receipts
          (tenant_id,logical_key,attempt,run_id,step_id,payload_hash,status)
         VALUES ($1,$2,$3,$4,$5,$6,'started') ON CONFLICT (tenant_id,logical_key,attempt) DO NOTHING
         RETURNING logical_key`,
        [this.tenantId,slot.receipt_key,slot.attempt,slot.run_id,slot.step_id,slot.payload_hash],
      );
      if (receipt.rows.length !== 1) throw new Error("A capability receipt already exists for this invocation; refusing provider execution.");
      const updated = await client.query<SlotRow>(
        `UPDATE ordinatio_execution_slots SET state='active',activated_at=NOW()
         WHERE slot_id=$1 AND tenant_id=$2 AND fencing_token=$3::bigint AND state='reserved' RETURNING *`,
        [slot.slot_id,this.tenantId,slot.fencing_token],
      );
      if (!updated.rows[0]) throw new Error("Capability slot activation lost its reservation.");
      return this.mapSlot(updated.rows[0]);
    });
  }

  async releaseReservation(reservation: CapabilitySlotReservation): Promise<boolean> {
    return this.transactions.run(async client => {
      await this.lockPolicy(client,reservation);
      const slot = await this.lockSlot(client,reservation);
      if (slot.state === "released") return false;
      if (slot.state !== "reserved") throw new Error("Only an unactivated reservation may be released.");
      const receipt = await client.query(
        "SELECT 1 FROM ordinatio_capability_receipts WHERE tenant_id=$1 AND logical_key=$2 AND attempt=$3",
        [this.tenantId,slot.receipt_key,slot.attempt],
      );
      if (receipt.rows.length) throw new Error("A reservation with a receipt cannot be released as unstarted.");
      await client.query(
        `UPDATE ordinatio_execution_slots SET state='released',released_at=NOW(),terminal_reason='pre-invocation admission denied'
         WHERE slot_id=$1 AND tenant_id=$2 AND fencing_token=$3::bigint AND state='reserved'`,
        [slot.slot_id,this.tenantId,slot.fencing_token],
      );
      return true;
    });
  }

  async renew(reservation: CapabilitySlotReservation): Promise<CapabilitySlotReservation | null> {
    return this.transactions.run(async client => {
      const policy = await this.lockPolicy(client,reservation);
      if (!policy?.enabled) return null;
      const slot = await this.lockSlot(client,reservation);
      if (slot.state !== "active") return null;
      const updated = await client.query<SlotRow>(
        `UPDATE ordinatio_execution_slots SET lease_expires_at=NOW()+($4*INTERVAL '1 millisecond')
         WHERE slot_id=$1 AND tenant_id=$2 AND fencing_token=$3::bigint AND state='active' AND lease_expires_at>NOW()
         RETURNING *`,
        [slot.slot_id,this.tenantId,slot.fencing_token,policy.lease_duration_ms],
      );
      return updated.rows[0] ? this.mapSlot(updated.rows[0]) : null;
    });
  }

  async complete(reservation: CapabilitySlotReservation, result: CapabilityResult): Promise<void> {
    await this.finish(reservation,{status:"completed",result});
  }

  async quarantine(reservation: CapabilitySlotReservation, error: string): Promise<void> {
    await this.transactions.run(async client => {
      await this.lockPolicy(client,reservation);
      const slot = await this.lockSlot(client,reservation);
      if (slot.state !== "active") throw new Error("Only an active capability slot can be quarantined.");
      const updated = await client.query(
        `UPDATE ordinatio_capability_receipts SET status='uncertain',error=$4,updated_at=NOW()
         WHERE tenant_id=$1 AND logical_key=$2 AND attempt=$3 AND status IN ('started','uncertain') RETURNING logical_key`,
        [this.tenantId,slot.receipt_key,slot.attempt,error],
      );
      if (!updated.rows.length) throw new Error("Only a started or uncertain receipt can be quarantined.");
      await client.query(
        `UPDATE ordinatio_execution_slots SET state='quarantined',quarantined_at=NOW(),terminal_reason=$4
         WHERE slot_id=$1 AND tenant_id=$2 AND fencing_token=$3::bigint AND state='active'`,
        [slot.slot_id,this.tenantId,slot.fencing_token,error],
      );
    });
  }

  async reconcile(input: { reservation: CapabilitySlotReservation; operatorId: string; reason: string; outcome: CapabilityTerminalOutcome }): Promise<void> {
    if (!input.operatorId.trim() || !input.reason.trim()) throw new Error("Authenticated operator identity and reconciliation reason are required.");
    await this.finish(input.reservation,input.outcome,true,input.operatorId,input.reason);
  }

  private async finish(reservation: CapabilitySlotReservation, outcome: CapabilityTerminalOutcome, reconciled=false, operatorId?: string, reason?: string): Promise<void> {
    await this.transactions.run(async client => {
      await this.lockPolicy(client,reservation);
      const slot = await this.lockSlot(client,reservation);
      const expectedState = reconciled ? "quarantined" : "active";
      if (slot.state !== expectedState) throw new Error(`Cannot finalize capability slot in ${slot.state} state.`);
      const completed = outcome.status === "completed" || (outcome.status === "reconciled" && outcome.outcome === "completed");
      const result = completed ? outcome.result : undefined;
      const error = completed ? null : outcome.error;
      const receiptStatus = reconciled ? "reconciled" : completed ? "completed" : "failed";
      const update = await client.query(
        `UPDATE ordinatio_capability_receipts SET status=$4,result=$5::jsonb,error=$6,updated_at=NOW()
         WHERE tenant_id=$1 AND logical_key=$2 AND attempt=$3 AND status IN ('started','uncertain') RETURNING logical_key`,
        [this.tenantId,slot.receipt_key,slot.attempt,receiptStatus,result ? JSON.stringify(result) : null,error],
      );
      if (!update.rows.length) throw new Error("Capability receipt is not in a finalizable state.");
      await client.query(
        `UPDATE ordinatio_execution_slots SET state='released',released_at=NOW(),terminal_reason=$4,
           reconciled_by=$5,reconciled_at=CASE WHEN $5::text IS NULL THEN NULL ELSE NOW() END
         WHERE slot_id=$1 AND tenant_id=$2 AND fencing_token=$3::bigint AND state=$6`,
        [slot.slot_id,this.tenantId,slot.fencing_token,reason ?? (error ?? "terminal outcome confirmed"),operatorId ?? null,expectedState],
      );
    });
  }

  /** Reaper: reserved/no-receipt slots are released; expired active slots become quarantined, never released. */
  async recoverExpiredSlots(batchSize=100): Promise<{ releasedReservations: number; quarantined: number }> {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1_000) throw new Error("batchSize must be between 1 and 1000.");
    return this.transactions.run(async client => {
      const expired = await client.query<SlotRow>(
        `SELECT * FROM ordinatio_execution_slots
         WHERE tenant_id=$1 AND state IN ('reserved','active') AND lease_expires_at<=NOW()
         ORDER BY lease_expires_at LIMIT $2 FOR UPDATE SKIP LOCKED`,
        [this.tenantId,batchSize],
      );
      let releasedReservations=0, quarantined=0;
      for (const slot of expired.rows) {
        await this.lockPolicy(client,slot);
        const receipt = await client.query<{status:string}>(
          "SELECT status FROM ordinatio_capability_receipts WHERE tenant_id=$1 AND logical_key=$2 AND attempt=$3 FOR UPDATE",
          [this.tenantId,slot.receipt_key,slot.attempt],
        );
        if (slot.state === "reserved" && receipt.rows.length === 0) {
          await client.query(
            "UPDATE ordinatio_execution_slots SET state='released',released_at=NOW(),terminal_reason='expired reservation with no receipt' WHERE slot_id=$1 AND state='reserved'",
            [slot.slot_id],
          );
          releasedReservations++;
          continue;
        }
        if (slot.state === "active" || receipt.rows.length > 0) {
          if (receipt.rows[0]?.status === "started") {
            await client.query(
              "UPDATE ordinatio_capability_receipts SET status='uncertain',error='slot lease expired; provider termination unproven',updated_at=NOW() WHERE tenant_id=$1 AND logical_key=$2 AND attempt=$3 AND status='started'",
              [this.tenantId,slot.receipt_key,slot.attempt],
            );
          }
          await client.query(
            "UPDATE ordinatio_execution_slots SET state='quarantined',quarantined_at=NOW(),terminal_reason='lease expired; provider termination unproven' WHERE slot_id=$1 AND state IN ('reserved','active')",
            [slot.slot_id],
          );
          quarantined++;
        }
      }
      return {releasedReservations,quarantined};
    });
  }
}
