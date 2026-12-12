import { describe, expect, it } from "vitest";
import { MemoryCapabilityConcurrencyStore } from "../src/core/capability-concurrency.js";

const identity = {
  tenantId: "tenant-a", capabilityId: "payments.charge", capabilityVersion: "1.0.0",
  runId: "run-1", stepId: "charge", attempt: 1, kind: "forward" as const,
  receiptKey: "run-1:charge", payloadHash: "payload-hash",
};
const policy = { maxConcurrent: 1, leaseDurationMs: 30_000, recoveryGracePeriodMs: 60_000 };
const result = { output: { id: "provider-1" }, summary: "charged" };

describe("Capability concurrency lifecycle", () => {
  it("reserves capacity idempotently and enforces the per-version ceiling", async () => {
    const store = new MemoryCapabilityConcurrencyStore();
    await store.setPolicy({ tenantId: identity.tenantId, capabilityId: identity.capabilityId, capabilityVersion: identity.capabilityVersion, policy });
    const first = await store.reserve(identity);
    expect(first.status).toBe("reserved");
    if (first.status !== "reserved") throw new Error("expected reservation");
    expect((await store.reserve(identity)).status).toBe("existing");
    expect((await store.reserve({ ...identity, runId: "run-2", receiptKey: "run-2:charge" })).status).toBe("limited");
  });

  it("activates with a receipt, then atomically completes and releases capacity", async () => {
    const store = new MemoryCapabilityConcurrencyStore();
    await store.setPolicy({ tenantId: identity.tenantId, capabilityId: identity.capabilityId, capabilityVersion: identity.capabilityVersion, policy });
    const reserved = await store.reserve(identity);
    if (reserved.status !== "reserved") throw new Error("expected reservation");
    const active = await store.activate(reserved.reservation);
    expect(active.state).toBe("active");
    await store.complete(active, result);
    expect((await store.reserve({ ...identity, runId: "run-2", receiptKey: "run-2:charge" })).status).toBe("reserved");
  });

  it("quarantines uncertainty and keeps capacity consumed until operator reconciliation", async () => {
    const store = new MemoryCapabilityConcurrencyStore();
    await store.setPolicy({ tenantId: identity.tenantId, capabilityId: identity.capabilityId, capabilityVersion: identity.capabilityVersion, policy });
    const reserved = await store.reserve(identity);
    if (reserved.status !== "reserved") throw new Error("expected reservation");
    const active = await store.activate(reserved.reservation);
    await store.quarantine(active, "provider response lost");
    expect((await store.reserve({ ...identity, runId: "run-2", receiptKey: "run-2:charge" })).status).toBe("limited");
    await expect(store.reconcile({ reservation: { ...active, state: "quarantined" }, operatorId: "", reason: "verified", outcome: { status: "failed", error: "not applied" } })).rejects.toThrow(/operator identity/);
    await store.reconcile({ reservation: { ...active, state: "quarantined" }, operatorId: "operator-1", reason: "Provider confirms no charge occurred", outcome: { status: "failed", error: "not applied" } });
    expect((await store.reserve({ ...identity, runId: "run-2", receiptKey: "run-2:charge" })).status).toBe("reserved");
  });

  it("cannot release a reservation after a receipt exists or accept a stale fencing token", async () => {
    const store = new MemoryCapabilityConcurrencyStore();
    await store.setPolicy({ tenantId: identity.tenantId, capabilityId: identity.capabilityId, capabilityVersion: identity.capabilityVersion, policy });
    const reserved = await store.reserve(identity);
    if (reserved.status !== "reserved") throw new Error("expected reservation");
    const active = await store.activate(reserved.reservation);
    await expect(store.releaseReservation(reserved.reservation)).rejects.toThrow(/fencing token or state is stale/);
    await expect(store.complete({ ...active, fencingToken: "999" }, result)).rejects.toThrow(/stale/);
  });

  it("releases expired reservations without receipts but quarantines expired active work", async () => {
    let clock = new Date("2026-12-12T00:00:00.000Z");
    const store = new MemoryCapabilityConcurrencyStore(() => clock);
    await store.setPolicy({ tenantId: identity.tenantId, capabilityId: identity.capabilityId, capabilityVersion: identity.capabilityVersion, policy });
    const reserved = await store.reserve({ ...identity, runId: "reserved-run", receiptKey: "reserved-run:charge" });
    if (reserved.status !== "reserved") throw new Error("expected reservation");
    const activeReservation = await store.reserve({ ...identity, runId: "active-run", receiptKey: "active-run:charge" });
    if (activeReservation.status !== "limited") {
      // Increase capacity for this independent recovery fixture.
      await store.setPolicy({ tenantId: identity.tenantId, capabilityId: identity.capabilityId, capabilityVersion: identity.capabilityVersion, policy: { ...policy, maxConcurrent: 2 } });
    }
    const activeReserved = activeReservation.status === "reserved" ? activeReservation : await store.reserve({ ...identity, runId: "active-run", receiptKey: "active-run:charge" });
    if (activeReserved.status !== "reserved") throw new Error("expected active reservation");
    const active = await store.activate(activeReserved.reservation);
    clock = new Date(clock.getTime() + 31_000);
    expect(await store.recoverExpiredSlots()).toEqual({ releasedReservations: 1, quarantined: 1 });
    expect(await store.getReceipt({ tenantId: identity.tenantId, receiptKey: "active-run:charge", attempt: 1 })).toMatchObject({ status: "uncertain" });
    expect((await store.reserve({ ...identity, runId: "next-run", receiptKey: "next-run:charge" })).status).toBe("limited");
  });

  it("fails closed when no matching trusted policy is provisioned", async () => {
    const store = new MemoryCapabilityConcurrencyStore();
    expect(await store.reserve(identity)).toEqual({ status: "unconfigured" });
  });
});
