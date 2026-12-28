import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresIntakeSessionStore } from "../src/db/postgres-intake-session-store.js";
import type { IntakePrincipal, IntakeSnapshot } from "../src/intelligence/intake-contracts.js";

const connectionString = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connectionString);

integration("PostgresIntakeSessionStore integration", () => {
  const adminPool = new Pool({ connectionString });
  let appPool: Pool;
  let store: PostgresIntakeSessionStore;
  const tenantId = `intake-test-${randomUUID()}`;
  const principal: IntakePrincipal = { tenantId, principalId: "founder-a" };

  beforeAll(async () => {
    const role = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname='ordinatio_app'");
    if (role.rows.length === 0) await adminPool.query("CREATE ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    else await adminPool.query("ALTER ROLE ordinatio_app LOGIN PASSWORD 'ordinatio_app'");
    await adminPool.query("GRANT USAGE ON SCHEMA public TO ordinatio_app");
    await adminPool.query(await readFile("src/db/migrations/019_durable_intake_conversations.sql", "utf8"));
    await adminPool.query(await readFile("src/db/migrations/020_intake_start_idempotency.sql", "utf8"));
    const appUrl = new URL(connectionString!);
    appUrl.username = "ordinatio_app";
    appUrl.password = "ordinatio_app";
    appPool = new Pool({ connectionString: appUrl.toString() });
    store = new PostgresIntakeSessionStore(appPool, tenantId);
  });

  afterAll(async () => {
    if (appPool) await appPool.end();
    await adminPool.end();
  });

  const snapshot = (revision: number): IntakeSnapshot => ({
    schemaVersion: 1, revision, activeQuestionIds: [], answeredQuestionIds: [],
    unresolvedConflicts: [], answers: [],
  });
  const command = (key: string, revision: number, message: string) => ({
    idempotencyKey: key, expectedRevision: revision, type: "append_message" as const,
    payload: { message },
  });
  const turn = (message: string) => ({ actor: "founder" as const, kind: "message" as const, content: message });

  it("recovers the same conversation for an identical start key and rejects changed start payloads", async () => {
    const conversationId = randomUUID();
    const startRequestHash = "a".repeat(64);
    const first = await store.createConversation(principal, { conversationId, startRequestHash });
    const replay = await store.createConversation(principal, { conversationId, startRequestHash });
    expect(replay.id).toBe(first.id);
    await expect(store.createConversation(principal, {
      conversationId,
      startRequestHash: "b".repeat(64),
    })).rejects.toThrow(/different request payload/);
  });

  it("creates durable sessions and resumes ordered turns after a new store instance", async () => {
    const conversation = await store.createConversation(principal);
    expect(conversation).toMatchObject({ tenantId, principalId: principal.principalId, status: "collecting", revision: 1 });
    const applied = await store.applyCommand({
      principal, conversationId: conversation.id,
      command: command("turn-1", 1, "Launch a cleaning service"),
      nextStatus: "collecting", snapshot: snapshot(2), turn: turn("Launch a cleaning service"),
    });
    expect(applied.outcome).toBe("applied");
    if (applied.outcome !== "applied") throw new Error("Expected command to apply.");
    expect(applied.result.conversation.revision).toBe(2);
    expect(applied.result.turn?.sequence).toBe(1);

    const restartedStore = new PostgresIntakeSessionStore(appPool, tenantId);
    expect((await restartedStore.getConversation(principal, conversation.id))?.revision).toBe(2);
    expect(await restartedStore.listTurns(principal, conversation.id)).toMatchObject([
      { sequence: 1, content: "Launch a cleaning service", actor: "founder" },
    ]);
  });

  it("replays identical commands without duplicate turns and rejects key reuse with a changed payload", async () => {
    const conversation = await store.createConversation(principal);
    const input = {
      principal, conversationId: conversation.id,
      command: command("idempotent-turn", 1, "My launch city is Hyderabad"),
      nextStatus: "collecting" as const, snapshot: snapshot(2),
      turn: turn("My launch city is Hyderabad"),
    };
    expect((await store.applyCommand(input)).outcome).toBe("applied");
    const replay = await store.applyCommand(input);
    expect(replay.outcome).toBe("replayed");
    expect(await store.listTurns(principal, conversation.id)).toHaveLength(1);
    await expect(store.applyCommand({
      ...input, command: command("idempotent-turn", 1, "My launch city is Pune"),
    })).rejects.toThrow(/different canonical payload/);
  });

  it("rejects stale revisions without overwriting a newer snapshot", async () => {
    const conversation = await store.createConversation(principal);
    await store.applyCommand({
      principal, conversationId: conversation.id, command: command("first", 1, "First"),
      nextStatus: "collecting", snapshot: snapshot(2), turn: turn("First"),
    });
    const stale = await store.applyCommand({
      principal, conversationId: conversation.id, command: command("stale", 1, "Stale"),
      nextStatus: "collecting", snapshot: snapshot(2), turn: turn("Stale"),
    });
    expect(stale).toEqual({ outcome: "conflict", currentRevision: 2 });
    expect(await store.listTurns(principal, conversation.id)).toHaveLength(1);
  });

  it("serializes concurrent commands using the same expected revision", async () => {
    const conversation = await store.createConversation(principal);
    const outcomes = await Promise.all([
      store.applyCommand({ principal, conversationId: conversation.id, command: command("race-a", 1, "A"), nextStatus: "collecting", snapshot: snapshot(2), turn: turn("A") }),
      store.applyCommand({ principal, conversationId: conversation.id, command: command("race-b", 1, "B"), nextStatus: "collecting", snapshot: snapshot(2), turn: turn("B") }),
    ]);
    expect(outcomes.filter((result) => result.outcome === "applied")).toHaveLength(1);
    expect(outcomes.filter((result) => result.outcome === "conflict")).toHaveLength(1);
    expect(await store.listTurns(principal, conversation.id)).toHaveLength(1);
  });

  it("isolates every operation by tenant and principal", async () => {
    const conversation = await store.createConversation(principal);
    const otherPrincipal = { tenantId, principalId: "founder-b" };
    expect(await store.getConversation(otherPrincipal, conversation.id)).toBeNull();
    expect(await store.listTurns(otherPrincipal, conversation.id)).toEqual([]);
    const otherTenantStore = new PostgresIntakeSessionStore(appPool, `${tenantId}-other`);
    expect(await otherTenantStore.getConversation({ tenantId: `${tenantId}-other`, principalId: "founder-a" }, conversation.id)).toBeNull();
    await expect(store.getConversation({ tenantId: "forged-tenant", principalId: "founder-a" }, conversation.id)).rejects.toThrow(/does not match/);
  });

  it("enforces aggregate turn-data limits and database append-only protections", async () => {
    const conversation = await store.createConversation(principal);
    let revision = 1;
    for (let i = 0; i < 51; i += 1) {
      const message = "x".repeat(20_000);
      const result = await store.applyCommand({
        principal, conversationId: conversation.id,
        command: command(`bounded-${i}`, revision, message),
        nextStatus: "collecting", snapshot: snapshot(revision + 1), turn: turn(message),
      });
      expect(result.outcome).toBe("applied");
      revision += 1;
    }
    await expect(store.applyCommand({
      principal, conversationId: conversation.id,
      command: command("aggregate-overflow", revision, "x".repeat(20_000)),
      nextStatus: "collecting", snapshot: snapshot(revision + 1), turn: turn("x".repeat(20_000)),
    })).rejects.toThrow(/1 MiB aggregate/);
    expect((await store.getConversation(principal, conversation.id))?.revision).toBe(revision);
    await expect(appPool.query(
      "UPDATE ordinatio_intake_turns SET content='tampered' WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3",
      [tenantId, principal.principalId, conversation.id],
    )).rejects.toThrow();
  });

  it("rejects malformed nested snapshot data before persistence", async () => {
    const conversation = await store.createConversation(principal);
    const malformed = { ...snapshot(2), answers: [{ questionId: "q1", value: "yes", provenance: "model", sourceTurnId: "turn-1" }] } as unknown as IntakeSnapshot;
    await expect(store.applyCommand({
      principal, conversationId: conversation.id, command: command("bad-answer", 1, "x"),
      nextStatus: "collecting", snapshot: malformed,
    })).rejects.toThrow(/provenance must be founder/);
    expect((await store.getConversation(principal, conversation.id))?.revision).toBe(1);
  });

  it("enforces lifecycle transitions and explicit owner-scoped retention deletion", async () => {
    const conversation = await store.createConversation(principal);
    await expect(store.applyCommand({
      principal, conversationId: conversation.id,
      command: { idempotencyKey: "bad-transition", expectedRevision: 1, type: "append_message", payload: { message: "x" } },
      nextStatus: "submitted", snapshot: snapshot(2),
    })).rejects.toThrow(/Invalid intake transition/);
    expect(await store.deleteConversation({ tenantId, principalId: "founder-b" }, conversation.id)).toBe(false);
    expect(await store.deleteConversation(principal, conversation.id)).toBe(true);
    expect(await store.getConversation(principal, conversation.id)).toBeNull();
    expect(await store.deleteConversation(principal, conversation.id)).toBe(false);
  });
});
