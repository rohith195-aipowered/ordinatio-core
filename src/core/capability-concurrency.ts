import type { CapabilityResult } from "./types.js";

export interface CapabilityConcurrencyLimit {
  maxConcurrent: number;
  leaseDurationMs: number;
  recoveryGracePeriodMs: number;
}

export type CapabilityInvocationKind = "forward" | "compensation";
export type CapabilitySlotState = "reserved" | "active" | "quarantined" | "released";

export interface CapabilityInvocationIdentity {
  tenantId: string;
  capabilityId: string;
  capabilityVersion: string;
  runId: string;
  stepId: string;
  attempt: number;
  kind: CapabilityInvocationKind;
  receiptKey: string;
  payloadHash: string;
}

export interface CapabilityConcurrencyReceipt { attempt: number; status: "started" | "completed" | "uncertain" | "failed" | "reconciled"; result?: CapabilityResult; error?: string; }

export interface CapabilitySlotReservation extends CapabilityInvocationIdentity {
  slotId: string;
  fencingToken: string;
  state: CapabilitySlotState;
  leaseExpiresAt: string;
}

export type CapabilityReservationResult =
  | { status: "reserved" | "existing"; reservation: CapabilitySlotReservation }
  | { status: "limited"; active: number; maxConcurrent: number }
  | { status: "unconfigured" };

export type CapabilityRecoveryResult =
  | { status: "terminal"; outcome: "completed"; result: CapabilityResult }
  | { status: "terminal"; outcome: "failed"; error: string }
  | { status: "running" | "unknown"; detail?: string };

/** Optional provider-specific proof interface. A cancel request alone is not proof of termination. */
export interface CapabilityRecoveryAdapter {
  getInvocationStatus?(input: CapabilityInvocationIdentity): Promise<CapabilityRecoveryResult>;
  cancelInvocation?(input: CapabilityInvocationIdentity): Promise<{ acknowledged: boolean; executionStopped: boolean; detail?: string }>;
}

export type CapabilityTerminalOutcome =
  | { status: "completed"; result: CapabilityResult }
  | { status: "failed"; error: string }
  | { status: "reconciled"; outcome: "retry"; error: string };

export interface CapabilityConcurrencyStore {
  /** Trusted provisioning operation; policy changes serialize with reservations. */
  setPolicy(input: { tenantId: string; capabilityId: string; capabilityVersion: string; policy: CapabilityConcurrencyLimit; enabled?: boolean }): Promise<void>;
  reserve(input: CapabilityInvocationIdentity): Promise<CapabilityReservationResult>;
  getReceipt(input: { tenantId: string; receiptKey: string; attempt?: number }): Promise<CapabilityConcurrencyReceipt | null>;
  /** Atomically inserts the started receipt and changes reserved -> active. */
  activate(reservation: CapabilitySlotReservation): Promise<CapabilitySlotReservation>;
  /** Only reserved slots with no matching receipt may be released. */
  releaseReservation(reservation: CapabilitySlotReservation): Promise<boolean>;
  renew(reservation: CapabilitySlotReservation): Promise<CapabilitySlotReservation | null>;
  /** Atomically completes the receipt and changes active -> released. */
  complete(reservation: CapabilitySlotReservation, result: CapabilityResult): Promise<void>;
  /** Atomically marks the receipt uncertain and changes active -> quarantined. */
  quarantine(reservation: CapabilitySlotReservation, error: string): Promise<void>;
  /** Only an authenticated, authoritative reconciliation may release quarantined capacity. */
  reconcile(input: { reservation: CapabilitySlotReservation; operatorId: string; reason: string; outcome: CapabilityTerminalOutcome }): Promise<void>;
  recoverExpiredSlots(batchSize?: number): Promise<{ releasedReservations: number; quarantined: number }>;
}

export function validateCapabilityConcurrencyLimit(policy: CapabilityConcurrencyLimit): void {
  if (!policy ||
      !Number.isSafeInteger(policy.maxConcurrent) || policy.maxConcurrent < 1 || policy.maxConcurrent > 1_000 ||
      !Number.isSafeInteger(policy.leaseDurationMs) || policy.leaseDurationMs < 5_000 || policy.leaseDurationMs > 600_000 ||
      !Number.isSafeInteger(policy.recoveryGracePeriodMs) || policy.recoveryGracePeriodMs < 0 || policy.recoveryGracePeriodMs > 86_400_000) {
    throw new Error("Capability concurrency policy requires maxConcurrent 1..1000, leaseDurationMs 5000..600000, and recoveryGracePeriodMs 0..86400000.");
  }
}

function validateIdentity(input: CapabilityInvocationIdentity): void {
  for (const [name, value] of Object.entries({
    tenantId: input.tenantId, capabilityId: input.capabilityId, capabilityVersion: input.capabilityVersion,
    runId: input.runId, stepId: input.stepId, receiptKey: input.receiptKey, payloadHash: input.payloadHash,
  })) {
    if (typeof value !== "string" || !value.trim()) throw new Error(`A non-empty ${name} is required for capability concurrency.`);
  }
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) throw new Error("Capability invocation attempt must be a positive safe integer.");
  if (input.kind !== "forward" && input.kind !== "compensation") throw new Error("Invalid capability invocation kind.");
}

/** Deterministic in-process adapter for unit tests and local development only. */
export class MemoryCapabilityConcurrencyStore implements CapabilityConcurrencyStore {
  private readonly policies = new Map<string, CapabilityConcurrencyLimit & { enabled: boolean }>();
  private readonly slots = new Map<string, CapabilitySlotReservation>();
  private readonly invocationIndex = new Map<string, string>();
  private readonly receipts = new Map<string, Omit<CapabilityConcurrencyReceipt, "attempt">>();
  private readonly fences = new Map<string, bigint>();

  constructor(private readonly now: () => Date = () => new Date(), private readonly createId: () => string = () => crypto.randomUUID()) {}

  private policyKey(input: Pick<CapabilityInvocationIdentity, "tenantId" | "capabilityId" | "capabilityVersion">): string {
    return JSON.stringify([input.tenantId, input.capabilityId, input.capabilityVersion]);
  }
  private receiptIdentity(input: {tenantId:string;receiptKey:string;attempt:number}): string { return JSON.stringify([input.tenantId,input.receiptKey,input.attempt]); }
  private invocationKey(input: CapabilityInvocationIdentity): string {
    return JSON.stringify([input.tenantId, input.capabilityId, input.capabilityVersion, input.runId, input.stepId, input.attempt, input.kind]);
  }
  private assertReservation(reservation: CapabilitySlotReservation, states: CapabilitySlotState[]): CapabilitySlotReservation {
    const current = this.slots.get(reservation.slotId);
    if (!current || current.tenantId !== reservation.tenantId || current.fencingToken !== reservation.fencingToken ||
        current.attempt !== reservation.attempt || current.state !== reservation.state || !states.includes(current.state)) {
      throw new Error("Capability slot fencing token or state is stale.");
    }
    return current;
  }

  async setPolicy(input: { tenantId: string; capabilityId: string; capabilityVersion: string; policy: CapabilityConcurrencyLimit; enabled?: boolean }): Promise<void> {
    if (!input.tenantId.trim() || !input.capabilityId.trim() || !input.capabilityVersion.trim()) throw new Error("Tenant, capability and version are required for concurrency policy.");
    validateCapabilityConcurrencyLimit(input.policy);
    this.policies.set(this.policyKey(input), Object.freeze({ ...input.policy, enabled: input.enabled ?? true }));
  }

  async reserve(input: CapabilityInvocationIdentity): Promise<CapabilityReservationResult> {
    validateIdentity(input);
    const policy = this.policies.get(this.policyKey(input));
    if (!policy || !policy.enabled) return { status: "unconfigured" };
    const key = this.invocationKey(input);
    const priorId = this.invocationIndex.get(key);
    if (priorId) {
      const prior = this.slots.get(priorId)!;
      if (prior.payloadHash !== input.payloadHash || prior.receiptKey !== input.receiptKey) throw new Error("Capability invocation identity was reused with a different receipt or payload.");
      if (prior.state === "released") throw new Error("A released invocation reservation cannot be reused.");
      return { status: "existing", reservation: { ...prior } };
    }
    const policyKey = this.policyKey(input);
    const capacity = [...this.slots.values()].filter(slot => this.policyKey(slot) === policyKey && slot.state !== "released").length;
    if (capacity >= policy.maxConcurrent) return { status: "limited", active: capacity, maxConcurrent: policy.maxConcurrent };
    const nextFence = (this.fences.get(policyKey) ?? 0n) + 1n;
    this.fences.set(policyKey, nextFence);
    const reservation: CapabilitySlotReservation = {
      ...input, slotId: this.createId(), fencingToken: nextFence.toString(), state: "reserved",
      leaseExpiresAt: new Date(this.now().getTime() + policy.leaseDurationMs).toISOString(),
    };
    this.slots.set(reservation.slotId, reservation);
    this.invocationIndex.set(key, reservation.slotId);
    return { status: "reserved", reservation: { ...reservation } };
  }

  async recoverExpiredSlots(batchSize=100): Promise<{ releasedReservations: number; quarantined: number }> {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1_000) throw new Error("batchSize must be between 1 and 1000.");
    let releasedReservations=0, quarantined=0;
    const expired=[...this.slots.values()]
      .filter(slot => (slot.state === "reserved" || slot.state === "active") && Date.parse(slot.leaseExpiresAt) <= this.now().getTime())
      .sort((a,b)=>Date.parse(a.leaseExpiresAt)-Date.parse(b.leaseExpiresAt))
      .slice(0,batchSize);
    for (const slot of expired) {
      const receipt=this.receipts.get(this.receiptIdentity(slot));
      if (slot.state === "reserved" && !receipt) {
        slot.state="released";
        this.slots.set(slot.slotId,slot);
        releasedReservations++;
        continue;
      }
      if (slot.state === "active" || receipt) {
        if (receipt?.status === "started") this.receipts.set(this.receiptIdentity(slot),{status:"uncertain",error:"slot lease expired; provider termination unproven"});
        slot.state="quarantined";
        this.slots.set(slot.slotId,slot);
        quarantined++;
      }
    }
    return {releasedReservations,quarantined};
  }

  async getReceipt(input: { tenantId: string; receiptKey: string; attempt?: number }): Promise<CapabilityConcurrencyReceipt | null> {
    if (!input.tenantId.trim() || !input.receiptKey.trim() || (input.attempt !== undefined && (!Number.isSafeInteger(input.attempt) || input.attempt < 1))) throw new Error("Valid receipt identity is required.");
    if (input.attempt !== undefined) {
      const receipt = this.receipts.get(this.receiptIdentity({tenantId:input.tenantId,receiptKey:input.receiptKey,attempt:input.attempt}));
      return receipt ? { ...structuredClone(receipt), attempt: input.attempt } : null;
    }
    let latest: { attempt: number; receipt: Omit<CapabilityConcurrencyReceipt, "attempt"> } | undefined;
    for (const [key, receipt] of this.receipts) {
      const parsed = JSON.parse(key) as [string,string,number];
      if (parsed[0] === input.tenantId && parsed[1] === input.receiptKey && (!latest || parsed[2] > latest.attempt)) latest = { attempt: parsed[2], receipt };
    }
    return latest ? { ...structuredClone(latest.receipt), attempt: latest.attempt } : null;
  }

  async activate(reservation: CapabilitySlotReservation): Promise<CapabilitySlotReservation> {
    const current = this.assertReservation(reservation, ["reserved"]);
    if (Date.parse(current.leaseExpiresAt) <= this.now().getTime()) throw new Error("Capability reservation lease expired before activation.");
    const receiptIdentity = this.receiptIdentity(current);
    if (this.receipts.has(receiptIdentity)) throw new Error("A capability receipt already exists for this reservation.");
    this.receipts.set(receiptIdentity, { status: "started" });
    current.state = "active";
    this.slots.set(current.slotId, current);
    return { ...current };
  }

  async releaseReservation(reservation: CapabilitySlotReservation): Promise<boolean> {
    const current = this.assertReservation(reservation, ["reserved"]);
    if (this.receipts.has(this.receiptIdentity(current))) throw new Error("A reservation with a receipt cannot be released as unstarted.");
    current.state = "released";
    this.slots.set(current.slotId, current);
    return true;
  }

  async renew(reservation: CapabilitySlotReservation): Promise<CapabilitySlotReservation | null> {
    const current = this.assertReservation(reservation, ["active"]);
    const policy = this.policies.get(this.policyKey(current));
    if (!policy || Date.parse(current.leaseExpiresAt) <= this.now().getTime()) return null;
    current.leaseExpiresAt = new Date(this.now().getTime() + policy.leaseDurationMs).toISOString();
    this.slots.set(current.slotId, current);
    return { ...current };
  }

  async complete(reservation: CapabilitySlotReservation, result: CapabilityResult): Promise<void> {
    const current = this.assertReservation(reservation, ["active"]);
    if (Date.parse(current.leaseExpiresAt) <= this.now().getTime()) throw new Error("Capability slot lease expired; completion is fenced off.");
    const receipt = this.receipts.get(this.receiptIdentity(current));
    if (!receipt || receipt.status !== "started") throw new Error("Only a started capability receipt can be completed.");
    this.receipts.set(this.receiptIdentity(current), { status: "completed", result: structuredClone(result) });
    current.state = "released";
    this.slots.set(current.slotId, current);
  }

  async quarantine(reservation: CapabilitySlotReservation, error: string): Promise<void> {
    const current = this.assertReservation(reservation, ["active"]);
    const receipt = this.receipts.get(this.receiptIdentity(current));
    if (!receipt || !["started", "uncertain"].includes(receipt.status)) throw new Error("Only a started or uncertain capability receipt can be quarantined.");
    this.receipts.set(this.receiptIdentity(current), { status: "uncertain", error });
    current.state = "quarantined";
    this.slots.set(current.slotId, current);
  }

  async reconcile(input: { reservation: CapabilitySlotReservation; operatorId: string; reason: string; outcome: CapabilityTerminalOutcome }): Promise<void> {
    if (!input.operatorId.trim() || !input.reason.trim()) throw new Error("Authenticated operator identity and reconciliation reason are required.");
    const { reservation, outcome } = input;
    const current = this.assertReservation(reservation, ["quarantined"]);
    const receipt = this.receipts.get(this.receiptIdentity(current));
    if (!receipt || receipt.status !== "uncertain") throw new Error("Only an uncertain receipt can be authoritatively reconciled.");
    this.receipts.set(this.receiptIdentity(current), outcome.status === "completed"
      ? { status: "completed", result: structuredClone(outcome.result) }
      : outcome.status === "reconciled" && outcome.outcome === "retry"
        ? { status: "reconciled", error: outcome.error }
        : { status: "failed", error: outcome.error });
    current.state = "released";
    this.slots.set(current.slotId, current);
  }
}
