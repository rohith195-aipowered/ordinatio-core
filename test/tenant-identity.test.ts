import { describe, expect, it } from "vitest";
import { resolveTenantContext } from "../src/core/tenant-identity.js";

describe("trusted tenant identity resolution", () => {
  it("resolves only a tenant included in verified identity claims", () => {
    expect(resolveTenantContext(
      { subject: "user-1", tenantIds: ["tenant-a", "tenant-b"] },
      "tenant-b",
    )).toEqual({ principalId: "user-1", tenantId: "tenant-b" });
  });

  it("rejects tenant IDs not present in verified membership claims", () => {
    expect(() => resolveTenantContext(
      { subject: "user-1", tenantIds: ["tenant-a"] },
      "tenant-b",
    )).toThrow(/not a member/i);
  });

  it("rejects empty identity and tenant values", () => {
    expect(() => resolveTenantContext({ subject: " ", tenantIds: ["tenant-a"] }, "tenant-a")).toThrow(/subject/i);
    expect(() => resolveTenantContext({ subject: "user-1", tenantIds: ["tenant-a"] }, " ")).toThrow(/tenantId/i);
  });
});
