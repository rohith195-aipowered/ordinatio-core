import { describe, expect, it } from "vitest";
import { MemoryExecutionStore } from "../src/core/memory-execution-store.js";
import { normalizeExecutionEvent } from "../src/core/execution-event.js";
import type { RunRecord } from "../src/core/types.js";

function createRun(id: string): RunRecord {
  const timestamp = new Date().toISOString();
  return {
    schemaVersion: 1,
    id,
    objective: {
      tenantId: "tenant-a", id: `objective-${id}`, description: "Test durable event behavior",
      successCriteria: ["Persist event"], requestedBy: "test",
    },
    plan: { objectiveId: `objective-${id}`, rationale: "test", steps: [] },
    status: "running", steps: [], createdAt: timestamp, updatedAt: timestamp,
  };
}

describe("execution event envelope", () => {
  it("normalizes legacy events with schema, actor, subject, and recording time", () => {
    const event = normalizeExecutionEvent({
      id: "event-1", runId: "run-1", type: "run.created", occurredAt: new Date().toISOString(),
    });
    expect(event).toMatchObject({
      schemaVersion: 1, actor: { type: "runtime" }, subject: { type: "run", id: "run-1" },
    });
    expect(Number.isFinite(Date.parse(event.recordedAt!))).toBe(true);
  });

  it("rejects invalid actor, subject, payload, and unsupported schema metadata", () => {
    const base = { id: "event-1", runId: "run-1", type: "run.created" as const, occurredAt: new Date().toISOString() };
    expect(() => normalizeExecutionEvent({ ...base, actor: { type: "root" } as never })).toThrow(/actor type/i);
    expect(() => normalizeExecutionEvent({ ...base, subject: { type: "unknown", id: "x" } as never })).toThrow(/subject type/i);
    expect(() => normalizeExecutionEvent({ ...base, payload: { bad: Number.NaN } })).toThrow(/non-finite/i);
    expect(() => normalizeExecutionEvent({ ...base, schemaVersion: 2 as never })).toThrow(/schema version/i);
  });

  it("omits undefined object properties when normalizing JSON payloads", () => {
    const event = normalizeExecutionEvent({
      id: "event-undefined-object-value", runId: "run-1", type: "run.created", occurredAt: new Date().toISOString(),
      payload: { present: true, omitted: undefined },
    });
    expect(event.payload).toEqual({ present: true });
  });

  it("makes memory appends idempotent, rejects collisions, and does not consume sequence on retry", async () => {
    const store = new MemoryExecutionStore();
    const run = createRun("run-memory-idempotency");
    const event = { id: "stable-event", runId: run.id, type: "run.created" as const, occurredAt: new Date().toISOString() };
    const first = await store.appendRunEvent(run, event);
    const duplicate = await store.appendRunEvent(run, event);
    expect(duplicate).toEqual(first);
    await expect(store.appendRunEvent(run, { ...event, payload: { changed: true } })).rejects.toThrow(/event id collision/i);
    const next = await store.appendRunEvent(run, { ...event, id: "next-event", type: "run.started" });
    expect(next.sequence).toBe(2);
    expect((await store.listEvents(run.id)).map((item) => item.sequence)).toEqual([1, 2]);
  });

  it("rejects reuse of an event ID across runs and leaves failed appends untouched", async () => {
    const store = new MemoryExecutionStore();
    const firstRun = createRun("run-memory-a");
    const secondRun = createRun("run-memory-b");
    const event = { id: "global-event-id", runId: firstRun.id, type: "run.created" as const, occurredAt: new Date().toISOString() };
    await store.appendRunEvent(firstRun, event);
    await expect(store.appendRunEvent(secondRun, { ...event, runId: secondRun.id })).rejects.toThrow(/another run/i);
    await expect(store.appendRunEvent(secondRun, { ...event, id: "invalid-event", runId: secondRun.id, actor: { type: "invalid" } as never })).rejects.toThrow(/actor type/i);
    expect(await store.listEvents(secondRun.id)).toEqual([]);
  });
});
