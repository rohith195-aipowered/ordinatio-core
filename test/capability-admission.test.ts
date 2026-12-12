import { describe, expect, it } from "vitest";
import { MemoryCapabilityAdmissionStore, validateCapabilityRateLimit } from "../src/core/capability-admission.js";

describe("Capability admission", () => {
  it("admits only the configured number of calls in a tenant/capability window", async () => {
    const store = new MemoryCapabilityAdmissionStore();
    const input = {
      tenantId: "tenant-a", capabilityId: "mail.send", capabilityVersion: "1.0.0",
      windowStartMs: 60_000, policy: { maxCalls: 2, windowMs: 60_000 },
    };
    expect(await store.consume(input)).toEqual({ admitted: true, remaining: 1 });
    expect(await store.consume(input)).toEqual({ admitted: true, remaining: 0 });
    expect(await store.consume(input)).toEqual({ admitted: false, remaining: 0 });
  });

  it("isolates tenants, versions, and fixed windows", async () => {
    const store = new MemoryCapabilityAdmissionStore();
    const input = {
      tenantId: "tenant-a", capabilityId: "mail.send", capabilityVersion: "1.0.0",
      windowStartMs: 60_000, policy: { maxCalls: 1, windowMs: 60_000 },
    };
    expect((await store.consume(input)).admitted).toBe(true);
    expect((await store.consume({ ...input, tenantId: "tenant-b" })).admitted).toBe(true);
    expect((await store.consume({ ...input, capabilityVersion: "2.0.0" })).admitted).toBe(true);
    expect((await store.consume({ ...input, windowStartMs: 120_000 })).admitted).toBe(true);
  });

  it("rejects policy mutation within an active window", async () => {
    const store = new MemoryCapabilityAdmissionStore();
    const input = {
      tenantId: "tenant-a", capabilityId: "mail.send", capabilityVersion: "1.0.0",
      windowStartMs: 0, policy: { maxCalls: 1, windowMs: 60_000 },
    };
    await store.consume(input);
    await expect(store.consume({ ...input, policy: { maxCalls: 2, windowMs: 60_000 } }))
      .rejects.toThrow(/policy changed/);
  });

  it("validates bounded rate-limit policies", () => {
    expect(() => validateCapabilityRateLimit({ maxCalls: 0, windowMs: 1_000 })).toThrow();
    expect(() => validateCapabilityRateLimit({ maxCalls: 1, windowMs: 86_400_001 })).toThrow();
    expect(() => validateCapabilityRateLimit({ maxCalls: 2_147_483_648, windowMs: 1_000 })).toThrow();
    expect(() => validateCapabilityRateLimit({ maxCalls: 1, windowMs: 1_000 })).not.toThrow();
  });
});
