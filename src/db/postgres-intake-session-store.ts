import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "../core/plan-validator.js";
import { PostgresTenantTransactionRunner, type TenantSqlPool } from "./postgres-tenant-transaction.js";
import {
  assertIntakeTransition,
  INTAKE_SCHEMA_VERSION,
  type IntakeCommand,
  type IntakeConversation,
  type IntakePrincipal,
  type IntakeSnapshot,
  type IntakeStatus,
  type IntakeTurn,
  type IntakeSessionStore,
} from "../intelligence/intake-contracts.js";
import {
  validateIntakeCommand,
  validateIntakeConversation,
  validateIntakePrincipal,
  validateIntakeSnapshot,
  validateIntakeTurn,
} from "../intelligence/intake-validation.js";

interface ConversationRow {
  conversation_id: string; schema_version: number; tenant_id: string; principal_id: string;
  status: IntakeStatus; revision: string | number; next_turn_sequence: string | number; turn_count: number; content_bytes: number; snapshot: IntakeSnapshot;
  submitted_run_id: string | null; submitted_objective_id: string | null; blocked_code: string | null;
  created_at: Date | string; updated_at: Date | string; start_request_hash?: string | null;
}
interface TurnRow {
  turn_id: string; conversation_id: string; sequence: string | number; actor: IntakeTurn["actor"];
  kind: IntakeTurn["kind"]; content: string | null; question_id: string | null; answer: IntakeTurn["answer"];
  supersedes_turn_id: string | null; idempotency_key: string; created_at: Date | string;
}
interface CommandRow { payload_hash: string; result: IntakeStoreAppliedResult; }
interface TurnInput {
  id?: string; actor: IntakeTurn["actor"]; kind: IntakeTurn["kind"]; content?: string;
  questionId?: string; answer?: IntakeTurn["answer"]; supersedesTurnId?: string;
}
export interface IntakeStoreAppliedResult {
  conversation: IntakeConversation;
  turn?: IntakeTurn;
}
export type IntakeStoreCommandResult =
  | { outcome: "applied" | "replayed"; result: IntakeStoreAppliedResult }
  | { outcome: "conflict"; currentRevision: number }
  | { outcome: "not_found" };

export interface ApplyIntakeStoreCommand {
  principal: IntakePrincipal;
  conversationId: string;
  command: IntakeCommand;
  nextStatus: IntakeStatus;
  snapshot: IntakeSnapshot;
  turn?: TurnInput;
  submittedRunId?: string;
  submittedObjectiveId?: string;
  blockedCode?: string;
}

/** PostgreSQL-backed, tenant- and principal-scoped durable intake store. */
export class PostgresIntakeSessionStore implements IntakeSessionStore {
  private readonly transactions: PostgresTenantTransactionRunner;

  constructor(private readonly pool: TenantSqlPool, readonly tenantId: string) {
    if (!tenantId.trim()) throw new Error("A trusted tenantId is required for intake storage.");
    this.transactions = new PostgresTenantTransactionRunner(pool, tenantId);
  }

  private run<T>(principal: IntakePrincipal, operation: (client: import("./postgres-tenant-transaction.js").TenantSqlClient) => Promise<T>): Promise<T> {
    this.assertPrincipal(principal);
    return this.transactions.run(async (client) => {
      await client.query("SELECT set_config('ordinatio.principal_id',$1,true)", [principal.principalId]);
      return operation(client);
    });
  }

  private assertPrincipal(principal: IntakePrincipal): void {
    validateIntakePrincipal(principal);
    if (principal.tenantId !== this.tenantId) throw new Error("Intake principal tenant does not match the store tenant.");
  }

  private mapConversation(row: ConversationRow): IntakeConversation {
    const conversation: IntakeConversation = {
      id: row.conversation_id, schemaVersion: INTAKE_SCHEMA_VERSION, tenantId: row.tenant_id,
      principalId: row.principal_id, status: row.status, revision: Number(row.revision),
      createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
      ...(row.submitted_run_id ? { submittedRunId: row.submitted_run_id } : {}),
      ...(row.submitted_objective_id ? { submittedObjectiveId: row.submitted_objective_id } : {}),
      ...(row.blocked_code ? { blockedCode: row.blocked_code } : {}),
    };
    validateIntakeConversation(conversation);
    return conversation;
  }

  private mapTurn(row: TurnRow): IntakeTurn {
    const turn: IntakeTurn = {
      id: row.turn_id, conversationId: row.conversation_id, sequence: Number(row.sequence),
      actor: row.actor, kind: row.kind, idempotencyKey: row.idempotency_key,
      createdAt: new Date(row.created_at).toISOString(),
      ...(row.content === null ? {} : { content: row.content }),
      ...(row.question_id === null ? {} : { questionId: row.question_id }),
      ...(row.answer == null ? {} : { answer: row.answer }),
      ...(row.supersedes_turn_id === null ? {} : { supersedesTurnId: row.supersedes_turn_id }),
    };
    validateIntakeTurn(turn);
    return turn;
  }

  async createConversation(
    principal: IntakePrincipal,
    options: { conversationId?: string; startRequestHash?: string } = {},
  ): Promise<IntakeConversation> {
    this.assertPrincipal(principal);
    const now = new Date().toISOString();
    const id = options.conversationId ?? randomUUID();
    const startRequestHash = options.startRequestHash ?? null;
    if (startRequestHash !== null && !/^[0-9a-f]{64}$/.test(startRequestHash)) {
      throw new Error("startRequestHash must be a lowercase SHA-256 digest.");
    }
    const snapshot: IntakeSnapshot = {
      schemaVersion: INTAKE_SCHEMA_VERSION, revision: 1,
      activeQuestionIds: [], answeredQuestionIds: [], unresolvedConflicts: [], answers: [],
    };
    validateIntakeSnapshot(snapshot);
    return this.run(principal, async (client) => {
      await client.query(
        `INSERT INTO ordinatio_intake_conversations
         (tenant_id,principal_id,conversation_id,schema_version,status,revision,next_turn_sequence,turn_count,content_bytes,snapshot,start_request_hash,created_at,updated_at)
         VALUES ($1,$2,$3,1,'collecting',1,1,0,0,$4::jsonb,$5,$6,$6)
         ON CONFLICT (tenant_id,principal_id,conversation_id) DO NOTHING`,
        [this.tenantId, principal.principalId, id, canonicalJson(snapshot), startRequestHash, now],
      );
      const result = await client.query<ConversationRow>(
        `SELECT conversation_id,schema_version,tenant_id,principal_id,status,revision,next_turn_sequence,turn_count,content_bytes,snapshot,
                submitted_run_id,submitted_objective_id,blocked_code,created_at,updated_at,start_request_hash
         FROM ordinatio_intake_conversations
         WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3`,
        [this.tenantId, principal.principalId, id],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Intake conversation insert or recovery returned no row.");
      if (startRequestHash !== null && row.start_request_hash !== startRequestHash) {
        throw new Error("Intake start idempotency key was reused with a different request payload.");
      }
      return this.mapConversation(row);
    });
  }

  async getConversation(principal: IntakePrincipal, conversationId: string): Promise<IntakeConversation | null> {
    this.assertPrincipal(principal);
    const result = await this.run(principal, (client) => client.query<ConversationRow>(
      `SELECT conversation_id,schema_version,tenant_id,principal_id,status,revision,next_turn_sequence,turn_count,content_bytes,snapshot,
              submitted_run_id,submitted_objective_id,blocked_code,created_at,updated_at
       FROM ordinatio_intake_conversations
       WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3`,
      [this.tenantId, principal.principalId, conversationId],
    ));
    return result.rows[0] ? this.mapConversation(result.rows[0]) : null;
  }

  async getSnapshot(principal: IntakePrincipal, conversationId: string): Promise<IntakeSnapshot | null> {
    this.assertPrincipal(principal);
    const result = await this.run(principal, (client) => client.query<{ snapshot: IntakeSnapshot }>(
      `SELECT snapshot FROM ordinatio_intake_conversations
       WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3`,
      [this.tenantId, principal.principalId, conversationId],
    ));
    const snapshot = result.rows[0]?.snapshot;
    if (!snapshot) return null;
    validateIntakeSnapshot(snapshot);
    return snapshot;
  }

  async listTurns(principal: IntakePrincipal, conversationId: string): Promise<IntakeTurn[]> {
    this.assertPrincipal(principal);
    const result = await this.run(principal, (client) => client.query<TurnRow>(
      `SELECT turn_id,conversation_id,sequence,actor,kind,content,question_id,answer,
              supersedes_turn_id,idempotency_key,created_at
       FROM ordinatio_intake_turns
       WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3
       ORDER BY sequence ASC`,
      [this.tenantId, principal.principalId, conversationId],
    ));
    return result.rows.map((row) => this.mapTurn(row));
  }

  async applyCommand(input: ApplyIntakeStoreCommand): Promise<IntakeStoreCommandResult> {
    this.assertPrincipal(input.principal);
    validateIntakeCommand(input.command);
    validateIntakeSnapshot(input.snapshot);
    if (input.snapshot.revision !== input.command.expectedRevision + 1) {
      throw new Error("Intake snapshot revision must be exactly the next conversation revision.");
    }
    const payloadHash = createHash("sha256").update(canonicalJson({
      command: input.command, nextStatus: input.nextStatus, snapshot: input.snapshot,
      turn: input.turn ?? null, submittedRunId: input.submittedRunId ?? null,
      submittedObjectiveId: input.submittedObjectiveId ?? null, blockedCode: input.blockedCode ?? null,
    })).digest("hex");

    return this.run(input.principal, async (client) => {
      const selected = await client.query<ConversationRow>(
        `SELECT conversation_id,schema_version,tenant_id,principal_id,status,revision,next_turn_sequence,turn_count,content_bytes,snapshot,
                submitted_run_id,submitted_objective_id,blocked_code,created_at,updated_at
         FROM ordinatio_intake_conversations
         WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3
         FOR UPDATE`,
        [this.tenantId, input.principal.principalId, input.conversationId],
      );
      const current = selected.rows[0];
      if (!current) return { outcome: "not_found" };

      const prior = await client.query<CommandRow>(
        `SELECT payload_hash,result FROM ordinatio_intake_commands
         WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3 AND idempotency_key=$4`,
        [this.tenantId, input.principal.principalId, input.conversationId, input.command.idempotencyKey],
      );
      if (prior.rows[0]) {
        if (prior.rows[0].payload_hash !== payloadHash) {
          throw new Error("Intake idempotency key was reused with a different canonical payload.");
        }
        return { outcome: "replayed", result: prior.rows[0].result };
      }

      const currentRevision = Number(current.revision);
      if (currentRevision !== input.command.expectedRevision) {
        return { outcome: "conflict", currentRevision };
      }
      assertIntakeTransition(current.status, input.nextStatus);

      const now = new Date().toISOString();
      let turn: IntakeTurn | undefined;
      if (input.turn) {
        turn = {
          id: input.turn.id ?? randomUUID(), conversationId: input.conversationId,
          sequence: Number(current.next_turn_sequence),
          actor: input.turn.actor, kind: input.turn.kind, idempotencyKey: input.command.idempotencyKey,
          createdAt: now,
          ...(input.turn.content === undefined ? {} : { content: input.turn.content }),
          ...(input.turn.questionId === undefined ? {} : { questionId: input.turn.questionId }),
          ...(input.turn.answer === undefined ? {} : { answer: input.turn.answer }),
          ...(input.turn.supersedesTurnId === undefined ? {} : { supersedesTurnId: input.turn.supersedesTurnId }),
        };
        validateIntakeTurn(turn);
      }
      const nextTurnCount = Number(current.turn_count) + (turn ? 1 : 0);
      const nextContentBytes = Number(current.content_bytes) +
        (turn ? Buffer.byteLength(canonicalJson(turn), "utf8") : 0);
      if (nextTurnCount > 500) throw new Error("Intake conversation exceeds the 500-turn limit.");
      if (nextContentBytes > 1024 * 1024) throw new Error("Intake conversation exceeds the 1 MiB aggregate turn-data limit.");
      if (turn) {
        await client.query(
          `INSERT INTO ordinatio_intake_turns
           (tenant_id,principal_id,conversation_id,turn_id,sequence,actor,kind,content,question_id,answer,supersedes_turn_id,idempotency_key,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13)`,
          [this.tenantId, input.principal.principalId, input.conversationId, turn.id, turn.sequence,
            turn.actor, turn.kind, turn.content ?? null, turn.questionId ?? null,
            turn.answer === undefined ? null : canonicalJson(turn.answer), turn.supersedesTurnId ?? null,
            turn.idempotencyKey, turn.createdAt],
        );
      }

      const updated = await client.query<ConversationRow>(
        `UPDATE ordinatio_intake_conversations
         SET status=$4,revision=revision+1,next_turn_sequence=next_turn_sequence+$5,
             snapshot=$6::jsonb,turn_count=turn_count+$11,content_bytes=content_bytes+$12,submitted_run_id=COALESCE($7,submitted_run_id),
             submitted_objective_id=COALESCE($8,submitted_objective_id),
             blocked_code=COALESCE($9,blocked_code),updated_at=$10
         WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3
         RETURNING conversation_id,schema_version,tenant_id,principal_id,status,revision,snapshot,
                   submitted_run_id,submitted_objective_id,blocked_code,created_at,updated_at`,
        [this.tenantId, input.principal.principalId, input.conversationId, input.nextStatus,
          turn ? 1 : 0, canonicalJson(input.snapshot), input.submittedRunId ?? null,
          input.submittedObjectiveId ?? null, input.blockedCode ?? null, now, turn ? 1 : 0, turn ? Buffer.byteLength(canonicalJson(turn), 'utf8') : 0],
      );
      const updatedRow = updated.rows[0];
      if (!updatedRow) throw new Error("Intake conversation disappeared during a locked command.");
      if (input.nextStatus === "submission_pending" && input.command.type === "confirm_submission") {
        const draftHash = input.command.payload.draftHash;
        const objectiveId = input.submittedObjectiveId;
        if (typeof draftHash !== "string" || !/^[0-9a-f]{64}$/.test(draftHash) ||
            typeof objectiveId !== "string" || !objectiveId.trim()) {
          throw new Error("A valid reviewed draft hash and objective identity are required to enqueue reconciliation.");
        }
        await client.query(
          `INSERT INTO ordinatio_intake_submission_reconciliations
           (tenant_id,principal_id,conversation_id,objective_id,confirmation_idempotency_key,confirmed_revision,draft_hash,status,attempt,created_at,updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'not_started',0,$8,$8)
           ON CONFLICT (tenant_id,principal_id,conversation_id) DO NOTHING`,
          [this.tenantId,input.principal.principalId,input.conversationId,objectiveId,
            input.command.idempotencyKey,input.command.expectedRevision+1,draftHash,now],
        );
        const queued = await client.query<{objective_id:string;confirmation_idempotency_key:string;confirmed_revision:string|number;draft_hash:string}>(
          `SELECT objective_id,confirmation_idempotency_key,confirmed_revision,draft_hash
           FROM ordinatio_intake_submission_reconciliations
           WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3 FOR UPDATE`,
          [this.tenantId,input.principal.principalId,input.conversationId],
        );
        const row = queued.rows[0];
        if (!row || row.objective_id !== objectiveId || row.confirmation_idempotency_key !== input.command.idempotencyKey ||
            Number(row.confirmed_revision) !== input.command.expectedRevision+1 || row.draft_hash !== draftHash) {
          throw new Error("Existing reconciliation work conflicts with the newly confirmed intake identity.");
        }
      }
      const result: IntakeStoreAppliedResult = {
        conversation: this.mapConversation(updatedRow),
        ...(turn ? { turn } : {}),
      };
      await client.query(
        `INSERT INTO ordinatio_intake_commands
         (tenant_id,principal_id,conversation_id,idempotency_key,payload_hash,result,created_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
        [this.tenantId, input.principal.principalId, input.conversationId,
          input.command.idempotencyKey, payloadHash, canonicalJson(result), now],
      );
      return { outcome: "applied", result };
    });
  }

  /** Explicit owner-scoped privacy/retention deletion; dependent turns and receipts cascade. */
  async deleteConversation(principal: IntakePrincipal, conversationId: string): Promise<boolean> {
    this.assertPrincipal(principal);
    const result = await this.run(principal, (client) => client.query(
      `DELETE FROM ordinatio_intake_conversations
       WHERE tenant_id=$1 AND principal_id=$2 AND conversation_id=$3
       RETURNING conversation_id`,
      [this.tenantId, principal.principalId, conversationId],
    ));
    return result.rows.length === 1;
  }
}
