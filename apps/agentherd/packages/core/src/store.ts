import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { StatementSync } from "node:sqlite";
import { DatabaseSync } from "node:sqlite";
import type { Decision, Item, MessageRef, Rule, View } from "@agentherd/protocol";
import { redact } from "@agentherd/rules";
import { headTail } from "./cut-text.ts";
import type {
  HerderEventRecord,
  HerderFoldRecord,
  HerderPromptRecord,
  HerderRequestRecord,
  HerderTurnRole,
} from "./herder-port.ts";
import { HERDER_REQUESTS_READ_MAX, HerderStore } from "./herder-store.ts";
import { MailboxStore, moveWatchesIntoMailbox } from "./mailbox-store.ts";
import {
  deleteDroppedProfileFields,
  ftsQuery,
  MEMORY_EXAMPLE_VECTORS_SQL,
  MEMORY_TABLES_SQL,
  MemoryStore,
} from "./memory-store.ts";
import { ACTIONS_TABLE_SQL, ActionStore } from "./outside-actions.ts";
import {
  absent,
  newTransfer,
  type PiTransfer,
  recoverable,
  transferKey,
  validPid,
} from "./pi-transfer.ts";
import {
  type AuditRow,
  type DecisionRow,
  type SessionRow,
  type StoredItem,
  toAuditRow,
  toDecisionRow,
  toRule,
  toSessionRow,
  toStoredItem,
} from "./store-rows.ts";
import {
  HERDER_LOG_TABLE_SQL,
  HERDER_REQUESTS_V16_SQL,
  HERDER_TABLES_SQL,
  HERDER_TURNS_TABLE_SQL,
  INTAKE_WATCHES_TABLE_SQL,
  LATEST_SCHEMA_VERSION,
  LEGACY_HERDER_STATE_KEY,
  MAIL_WATCHES_TABLE_SQL,
  MAILBOX_TABLES_SQL,
  MAILBOX_V19_COLUMNS,
  MESSAGE_TASKS_TABLE_SQL,
  OUTBOX_TABLE_SQL,
  OWNER_CARDS_TABLE_SQL,
  PR_WATCHES_TABLE_SQL,
  SCHEDULES_TABLE_SQL,
  SCHEMA_SQL,
  STATE_TABLE_SQL,
  TASK_ALLOWED_STEPS_SQL,
  TASK_WORKSPACE_SQL,
  TASKS_TABLE_SQL,
  TRANSCRIPT_TABLE_SQL,
} from "./store-schema.ts";
import type { Task } from "./tasks.ts";
import { pendingTextKey, releaseKey, remoteTurnKey } from "./weixin-text-state.ts";
import type { TaskWorkspace } from "./workspace.ts";

export type { AuditRow, DecisionRow, SessionRow, StoredItem } from "./store-rows.ts";

/** One line of a task's conversation. */
export interface TranscriptEntry {
  id: number;
  at: string;
  /** prompt: what AgentHerd sent the agent; agent: its reply; tool: a tool call; note: an event. */
  role: "prompt" | "agent" | "tool" | "note";
  text: string;
  /** Tool calls only: pending, in_progress, completed or failed. */
  status?: string;
}

/** Entries kept per task; older ones are dropped. */
export const TRANSCRIPT_MAX_ENTRIES = 2000;
/** Characters kept per entry. */
export const TRANSCRIPT_MAX_CHARS = 20_000;

export interface StoreOptions {
  secrets?: Record<string, string>;
}

/** Persisted interruption IDs shared by the host and one-off runners (ADR 0040). */
export const INTERRUPTED_STATE = "tasks.interrupted";
const OPEN_HOST_PI = "open-host-pi:";
const ONE_OFF = "one-off:";
const RESUME_NOTICE = "tasks.resume-notice";

interface TextSnapshot {
  transfer?: string;
  updatedAt: string;
  endedAt: string;
  cwd: string;
  model: string;
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly secrets: Record<string, string> | undefined;
  /** The Herder's long-term memory (ADR 0038). */
  readonly memory: MemoryStore;
  /** The Herder's conversation and context (ADR 0095). */
  readonly herder: HerderStore;
  /** The Herder's mailbox (ADR 0099). */
  readonly mailbox: MailboxStore;
  /** Outside actions of tasks (ADR 0115). */
  readonly actions: ActionStore;

  private readonly stmtUpsertSession: StatementSync;
  private readonly stmtGetSession: StatementSync;
  private readonly stmtInsertItem: StatementSync;
  private readonly stmtGetItem: StatementSync;
  private readonly stmtOpenItems: StatementSync;
  private readonly stmtInsertDecision: StatementSync;
  private readonly stmtDecisionsFor: StatementSync;
  private readonly stmtInsertRule: StatementSync;
  private readonly stmtListRules: StatementSync;
  private readonly stmtDeleteRule: StatementSync;
  private readonly stmtInsertAudit: StatementSync;
  private readonly stmtAuditRows: StatementSync;
  private readonly stmtAuditRowsByKind: StatementSync;
  private readonly stmtGetState: StatementSync;
  private readonly stmtSetState: StatementSync;
  private readonly stmtDeleteState: StatementSync;

  private constructor(path: string, options?: StoreOptions) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") {
      // WAL before anything is written, and the schema below in one transaction: every table
      // committed on its own was a separate disk flush, seconds on a slow disk (Windows CI).
      this.db.exec("PRAGMA journal_mode = WAL");
    }
    this.secrets = options?.secrets;
    if (path !== ":memory:") this.backUpBeforeUpgrade(path);

    this.db.exec("BEGIN");
    try {
      this.migrate();
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      this.db.close();
      throw error;
    }
    this.memory = new MemoryStore(this.db, this.secrets);
    this.herder = new HerderStore(this.db);
    this.mailbox = new MailboxStore(this.db);
    this.actions = new ActionStore(this.db, this.secrets);
    this.stmtUpsertSession = this.db.prepare(
      `INSERT OR REPLACE INTO sessions(id, profile_id, cwd, state, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT value_json FROM state WHERE key = ?) IS ?`,
    );
    this.stmtGetSession = this.db.prepare(
      "SELECT id, profile_id, cwd, state, created_at, updated_at FROM sessions WHERE id = ?",
    );
    this.stmtInsertItem = this.db.prepare(
      "INSERT INTO items(id, session_id, profile_id, cwd, kind, state, tool_call_json, title, body, risk, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.stmtGetItem = this.db.prepare(
      "SELECT id, session_id, profile_id, cwd, kind, state, tool_call_json, title, body, risk, created_at, decided_at, message_ref_json FROM items WHERE id = ?",
    );
    this.stmtOpenItems = this.db.prepare(
      "SELECT id, session_id, profile_id, cwd, kind, state, tool_call_json, title, body, risk, created_at, decided_at, message_ref_json FROM items WHERE state = 'open' ORDER BY created_at, rowid",
    );
    this.stmtInsertDecision = this.db.prepare(
      "INSERT INTO decisions(item_id, action, text, source, reason, confidence, risk, rule_id, owner_id, precedents_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.stmtDecisionsFor = this.db.prepare(
      "SELECT item_id, action, text, source, reason, confidence, risk, rule_id, owner_id, precedents_json, created_at FROM decisions WHERE item_id = ? ORDER BY rowid",
    );
    this.stmtInsertRule = this.db.prepare(
      "INSERT INTO rules(id, action, match_json, created_by, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    this.stmtListRules = this.db.prepare(
      "SELECT id, action, match_json, created_by, created_at FROM rules ORDER BY rowid",
    );
    this.stmtDeleteRule = this.db.prepare("DELETE FROM rules WHERE id = ?");
    this.stmtInsertAudit = this.db.prepare(
      "INSERT INTO audit(at, kind, data_json) VALUES (?, ?, ?)",
    );
    this.stmtAuditRows = this.db.prepare("SELECT id, at, kind, data_json FROM audit ORDER BY id");
    this.stmtAuditRowsByKind = this.db.prepare(
      "SELECT id, at, kind, data_json FROM audit WHERE kind = ? ORDER BY id",
    );
    this.stmtGetState = this.db.prepare("SELECT value_json FROM state WHERE key = ?");
    this.stmtSetState = this.db.prepare(
      "INSERT OR REPLACE INTO state(key, value_json, updated_at) VALUES (?, ?, ?)",
    );
    this.stmtDeleteState = this.db.prepare("DELETE FROM state WHERE key = ?");
  }

  static open(path: string, options?: StoreOptions): Store {
    return new Store(path, options);
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }

  upsertSession(row: SessionRow, owner?: string): boolean {
    const result = this.stmtUpsertSession.run(
      row.id,
      row.profileId,
      row.cwd,
      row.state,
      row.createdAt,
      row.updatedAt,
      ONE_OFF + row.id,
      owner === undefined ? null : JSON.stringify(owner),
    );
    return result.changes === 1;
  }

  /** An exit callback may outlive the runner that registered it. */
  markExitedActions(id: string, at: string, owner?: string): number {
    let changed = 0;
    this.transaction(() => {
      if (this.getState(ONE_OFF + id) === owner) changed = this.actions.unsureStarted(at, id);
    }, true);
    return changed;
  }

  getSession(id: string): SessionRow | undefined {
    const row = this.stmtGetSession.get(id);
    return row === undefined ? undefined : toSessionRow(row);
  }

  insertItem(item: Item): void {
    this.stmtInsertItem.run(
      item.id,
      item.sessionId,
      item.profileId,
      item.cwd,
      item.kind,
      item.state,
      item.toolCall === undefined ? null : redact(JSON.stringify(item.toolCall), this.secrets),
      redact(item.title, this.secrets),
      redact(item.body, this.secrets),
      item.risk,
      item.createdAt,
    );
  }

  updateItem(
    id: string,
    patch: {
      state?: Item["state"];
      decidedAt?: string;
      messageRef?: MessageRef;
      risk?: Item["risk"];
    },
  ): void {
    const sets: string[] = [];
    const args: string[] = [];
    if (patch.state !== undefined) {
      sets.push("state = ?");
      args.push(patch.state);
    }
    if (patch.decidedAt !== undefined) {
      sets.push("decided_at = ?");
      args.push(patch.decidedAt);
    }
    if (patch.messageRef !== undefined) {
      sets.push("message_ref_json = ?");
      args.push(JSON.stringify(patch.messageRef));
    }
    if (patch.risk !== undefined) {
      sets.push("risk = ?");
      args.push(patch.risk);
    }
    if (sets.length === 0) {
      return;
    }
    args.push(id);
    this.db.prepare(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`).run(...args);
  }

  getItem(id: string): StoredItem | undefined {
    const row = this.stmtGetItem.get(id);
    return row === undefined ? undefined : toStoredItem(row);
  }

  openItems(): StoredItem[] {
    return this.stmtOpenItems.all().map(toStoredItem);
  }

  insertDecision(
    decision: Decision,
    extra: { ruleId?: string; ownerId?: string; createdAt: string },
  ): void {
    this.stmtInsertDecision.run(
      decision.itemId,
      decision.action,
      decision.text === undefined ? null : redact(decision.text, this.secrets),
      decision.source,
      redact(decision.reason, this.secrets),
      decision.confidence,
      decision.risk,
      extra.ruleId ?? null,
      extra.ownerId ?? null,
      JSON.stringify(decision.precedents),
      extra.createdAt,
    );
  }

  decisionsFor(itemId: string): DecisionRow[] {
    return this.stmtDecisionsFor.all(itemId).map(toDecisionRow);
  }

  /** Newest first. */
  recentSessions(limit = 20): SessionRow[] {
    return this.db
      .prepare("SELECT * FROM sessions ORDER BY updated_at DESC, rowid DESC LIMIT ?")
      .all(limit)
      .map(toSessionRow);
  }

  /** Newest first. */
  recentDecisions(limit = 20): DecisionRow[] {
    return this.db
      .prepare("SELECT * FROM decisions ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit)
      .map(toDecisionRow);
  }

  insertRule(rule: Rule): void {
    this.stmtInsertRule.run(
      rule.id,
      rule.action,
      JSON.stringify(rule.match),
      rule.createdBy,
      rule.createdAt,
    );
  }

  listRules(): Rule[] {
    return this.stmtListRules.all().map(toRule);
  }

  deleteRule(id: string): boolean {
    const result = this.stmtDeleteRule.run(id);
    return Number(result.changes) > 0;
  }

  audit(kind: string, data: Record<string, unknown>, at?: string): void {
    this.stmtInsertAudit.run(
      at ?? new Date().toISOString(),
      kind,
      redact(JSON.stringify(data), this.secrets),
    );
  }

  auditRows(kind?: string): AuditRow[] {
    const rows = kind === undefined ? this.stmtAuditRows.all() : this.stmtAuditRowsByKind.all(kind);
    return rows.map(toAuditRow);
  }

  /** The newest `limit` rows whose kind starts with `prefix` (e.g. "herder."), oldest first. */
  auditRowsLike(prefix: string, limit: number): AuditRow[] {
    const rows = this.db
      .prepare(
        "SELECT id, at, kind, data_json FROM audit WHERE substr(kind, 1, ?) = ? ORDER BY id DESC LIMIT ?",
      )
      .all(prefix.length, prefix, limit);
    return rows.map(toAuditRow).reverse();
  }

  /** Adds a line to a task's conversation (secrets redacted). */
  addTranscript(
    taskId: string,
    role: TranscriptEntry["role"],
    text: string,
    tool?: { id: string; status?: string },
  ): void {
    const cut = headTail(text, TRANSCRIPT_MAX_CHARS, "the rest was not kept");
    this.db
      .prepare(
        "INSERT INTO transcript(task_id, at, role, text, tool_call_id, status) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        taskId,
        new Date().toISOString(),
        role,
        redact(cut, this.secrets),
        tool?.id ?? null,
        tool?.status ?? null,
      );
  }

  /** Sets the status of a tool call already in the conversation. */
  setToolStatus(taskId: string, toolCallId: string, status: string): void {
    this.db
      .prepare("UPDATE transcript SET status = ? WHERE task_id = ? AND tool_call_id = ?")
      .run(status, taskId, toolCallId);
  }

  /** The last {@link TRANSCRIPT_MAX_ENTRIES} lines of a task's conversation, oldest first. */
  transcript(taskId: string): TranscriptEntry[] {
    const rows = this.db
      .prepare(
        "SELECT id, at, role, text, status FROM transcript WHERE task_id = ? ORDER BY id DESC LIMIT ?",
      )
      .all(taskId, TRANSCRIPT_MAX_ENTRIES);
    return rows.reverse().map((r) => {
      const e: TranscriptEntry = {
        id: Number(r.id),
        at: String(r.at),
        role: r.role as TranscriptEntry["role"],
        text: String(r.text),
      };
      if (typeof r.status === "string") e.status = r.status;
      return e;
    });
  }

  /** Adds a line of the Herder's conversation with the owner (secrets redacted). */
  addHerderTurn(role: HerderTurnRole, text: string, taskId?: string): void {
    const cut = headTail(text, TRANSCRIPT_MAX_CHARS, "the rest was not kept");
    this.db
      .prepare("INSERT INTO herder_turns(at, role, text, task_id) VALUES (?, ?, ?, ?)")
      .run(new Date().toISOString(), role, redact(cut, this.secrets), taskId ?? null);
  }

  /**
   * Keeps a card sent to the owner in its latest form (ADR 0072): the first call adds it, later
   * calls with the same ref replace its view. Only the newest `OWNER_CARDS_KEEP` are kept.
   */
  putOwnerCard(ref: string, view: View, taskId?: string): void {
    const now = new Date().toISOString();
    const json = redact(JSON.stringify(view), this.secrets);
    this.db
      .prepare(
        `INSERT INTO owner_cards(ref, at, updated_at, kind, task_id, view_json) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(ref) DO UPDATE SET updated_at = excluded.updated_at, view_json = excluded.view_json,
           task_id = COALESCE(excluded.task_id, owner_cards.task_id)`,
      )
      .run(ref, now, now, view.kind, taskId ?? null, json);
    this.db
      .prepare(
        "DELETE FROM owner_cards WHERE ref NOT IN (SELECT ref FROM owner_cards ORDER BY at DESC, rowid DESC LIMIT ?)",
      )
      .run(OWNER_CARDS_KEEP);
  }

  /** The cards sent to the owner since `since` (ISO time), oldest first, at most `limit`. */
  ownerCards(limit = 100, since = ""): OwnerCard[] {
    const rows = this.db
      .prepare(
        "SELECT ref, at, updated_at, task_id, view_json FROM owner_cards WHERE at >= ? ORDER BY at DESC, rowid DESC LIMIT ?",
      )
      .all(since, limit);
    return rows.reverse().map((r) => ({
      ref: String(r.ref),
      at: String(r.at),
      updatedAt: String(r.updated_at),
      ...(r.task_id === null ? {} : { taskId: String(r.task_id) }),
      view: JSON.parse(String(r.view_json)) as View,
    }));
  }

  /** Keeps one request to the Herder's model (ADR 0093, 0095); all are kept. */
  addHerderRequest(r: HerderRequestRecord): void {
    this.herder.addRequest(r);
  }

  /** Requests since `since` (an ISO time), oldest first, at most `limit` of the newest. */
  herderRequests(since: string, limit = HERDER_REQUESTS_READ_MAX): HerderRequestRecord[] {
    return this.herder.requests(since, limit);
  }

  /** Every fold of the Herder's conversation ever kept, in the order they were made (ADR 0095). */
  herderFolds(): HerderFoldRecord[] {
    return this.herder.folds();
  }

  /** Saves the context engine's bookkeeping under `key` and the folds that changed, together. */
  saveHerderContext(key: string, state: unknown, folds: readonly HerderFoldRecord[]): void {
    this.transaction(() => {
      this.setState(key, state);
      this.herder.putFolds(folds);
    });
  }

  addHerderEvent(kind: string, data: Record<string, unknown>, round?: number): void {
    this.herder.addEvent(kind, data, round);
  }

  herderEvents(since: string, limit?: number): HerderEventRecord[] {
    return this.herder.events(since, limit);
  }

  putHerderPrompt(prompt: HerderPromptRecord): void {
    this.herder.putPrompt(prompt);
  }

  /** The last `limit` lines of the Herder's conversation, oldest first. */
  herderTurns(limit = 100): HerderTurn[] {
    const rows = this.db
      .prepare("SELECT id, at, role, text, task_id FROM herder_turns ORDER BY id DESC LIMIT ?")
      .all(limit);
    return rows.reverse().map(toHerderTurn);
  }

  /** Up to `limit` lines of the Herder's conversation after line `afterId`, oldest first. */
  herderTurnsAfter(afterId: number, limit = 100): HerderTurn[] {
    const rows = this.db
      .prepare(
        "SELECT id, at, role, text, task_id FROM herder_turns WHERE id > ? ORDER BY id LIMIT ?",
      )
      .all(afterId, limit);
    return rows.map(toHerderTurn);
  }

  /** Lines of the Herder's conversation that contain the words of `query`, newest first. */
  searchHerderTurns(query: string, limit = 10): HerderTurn[] {
    const match = ftsQuery(query);
    if (match === "") return [];
    const rows = this.db
      .prepare(
        "SELECT t.id, t.at, t.role, t.text, t.task_id FROM herder_turns_fts f JOIN herder_turns t ON t.id = f.rowid WHERE herder_turns_fts MATCH ? ORDER BY bm25(herder_turns_fts) LIMIT ?",
      )
      .all(match, limit);
    return rows.map(toHerderTurn);
  }

  /** Restored tasks are a bounded window. Check the entire history for Pi aliases. */
  ownsTextSession(id: string, session: string): boolean {
    const rows = this.db
      .prepare(
        "SELECT id, profile_id, agent_session_id FROM tasks WHERE agent_session_id = ? COLLATE NOCASE LIMIT 2",
      )
      .all(session);
    return (
      rows.length === 1 &&
      rows[0]?.id === id &&
      rows[0].profile_id === "pi" &&
      rows[0].agent_session_id === session
    );
  }

  /** A board refresh may persist endedAt while the bridge is still closing. */
  beginPiShutdown(id: string): string | undefined {
    let ticket: string | undefined;
    this.transaction(() => {
      if (this.getState(releaseKey(id)) !== undefined) return;
      ticket = randomUUID();
      this.setState(releaseKey(id), ticket);
    });
    return ticket;
  }

  confirmPiShutdown(id: string, session: string | undefined, ticket: string): boolean {
    let confirmed = false;
    this.transaction(() => {
      if (this.getState(releaseKey(id)) !== ticket) return;
      if (session === undefined) {
        // Startup may fail before the first native session ID is issued.
        const row = this.task(id);
        if (
          !row ||
          row.profileId !== "pi" ||
          row.agentSessionId !== undefined ||
          row.endedAt !== undefined
        )
          return;
      } else if (!this.ownsTextSession(id, session)) return;
      this.deleteState(releaseKey(id));
      confirmed = true;
    });
    return confirmed;
  }

  isOneOff(id: string): boolean {
    return this.getState(ONE_OFF + id) !== undefined;
  }

  private matchesTextSnapshot(id: string, session: string, snapshot: TextSnapshot): boolean {
    const row = this.task(id);
    return (
      !!row &&
      !row.failed &&
      !!row.endedAt &&
      row.endedAt === snapshot.endedAt &&
      row.task.stage === "done" &&
      row.task.updatedAt === snapshot.updatedAt &&
      row.cwd === snapshot.cwd &&
      row.task.model === snapshot.model &&
      this.matchesPiTransfer(id, snapshot.transfer) &&
      !this.isOneOff(id) &&
      !this.db
        .prepare("SELECT 1 FROM items WHERE session_id = ? AND state = 'open' LIMIT 1")
        .get(id) &&
      this.ownsTextSession(id, session)
    );
  }

  matchesPiTransfer(id: string, token?: string): boolean {
    const claim = this.getState<PiTransfer>(transferKey(id));
    return token === undefined
      ? claim === undefined
      : claim?.task === id &&
          claim.token === token &&
          claim.host === process.pid &&
          claim.settled === false;
  }

  /** A shutdown ticket alone cannot distinguish recovery from a live transfer. */
  claimPiTransfer(id: string, group?: number, restoring?: StoredTask): string | undefined {
    let token: string | undefined;
    this.transaction(() => {
      const key = transferKey(id);
      const row = this.task(id);
      if (this.getState(key) !== undefined || this.isOneOff(id)) return;
      if (
        restoring &&
        (!row ||
          row.profileId !== "pi" ||
          row.endedAt !== undefined ||
          row.task.startedAt !== restoring.task.startedAt ||
          row.task.updatedAt !== restoring.task.updatedAt ||
          row.agentSessionId !== restoring.agentSessionId)
      )
        return;
      const record = newTransfer(id, row?.agentSessionId, row?.task.startedAt, group);
      this.setState(key, record);
      token = record.token;
    }, true);
    return token;
  }

  private readonly unrecordedGroups = new Map<string, number>();

  /** Persist the launch gap before spawn. Only this launch can register its private group. */
  piLaunch(id: string, token: string): { onPiGate: () => void; onPiGroup: (pid: number) => void } {
    const change = (group: number | "starting" | "gated") => {
      this.transaction(() => {
        const key = transferKey(id);
        const record = this.getState<PiTransfer>(key);
        if (
          !record ||
          record.token !== token ||
          record.host !== process.pid ||
          record.settled ||
          (group === "starting"
            ? record.group !== null && (!validPid(record.group) || !absent(-record.group))
            : group === "gated"
              ? record.group !== "starting"
              : (record.group !== "gated" && record.group !== "starting") || !validPid(group))
        )
          throw Error("Pi transfer ownership changed");
        this.setState(key, { ...record, group });
      }, true);
    };
    // A client without the gate callback must never leave recoverable pre-spawn evidence.
    if (process.platform !== "win32") change("starting");
    return {
      onPiGate: () => change("gated"),
      onPiGroup: (pid) => {
        this.unrecordedGroups.set(token, pid);
        change(pid);
        this.unrecordedGroups.delete(token);
      },
    };
  }

  // A failed COMMIT can leave a live host holding a claim it already relinquished.
  // Retry only this exact local token, never a replacement writer.
  private readonly pendingPiReleases = new Map<string, string>();

  releasePiTransfer(id: string, claim: string): void {
    try {
      this.transaction(() => {
        const key = transferKey(id);
        const record = this.getState<PiTransfer>(key);
        if (!record || record.token !== claim || record.host !== process.pid) return;
        const group = this.unrecordedGroups.get(claim) ?? record.group;
        if (validPid(group) && !absent(-group)) {
          this.setState(key, { ...record, group, settled: true });
          return;
        }
        this.deleteState(key);
      }, true);
    } catch (error) {
      this.pendingPiReleases.set(id, claim);
      throw error;
    }
    this.unrecordedGroups.delete(claim);
    if (this.pendingPiReleases.get(id) === claim) this.pendingPiReleases.delete(id);
  }

  retryPiRelease(id: string): void {
    const token = this.pendingPiReleases.get(id);
    if (token) this.releasePiTransfer(id, token);
  }

  piTransferIds(): string[] {
    return this.db
      .prepare("SELECT key FROM state WHERE key GLOB 'pi.transfer:*'")
      .all()
      .map((row) => String(row.key).slice(transferKey("").length));
  }

  /** Return only claims actually recovered by this host. */
  recoverPiTransfers(only?: string): string[] {
    const recovered: string[] = [];
    for (const id of only === undefined ? this.piTransferIds() : [only]) {
      const key = transferKey(id);
      this.retryPiRelease(id);
      const candidate = this.getState<PiTransfer>(key);
      if (!candidate || (!candidate.settled && candidate.host === process.pid)) continue;
      // Avoid taking the writer lock on each poll of a live foreign group.
      const snapshot = this.task(id);
      if (
        snapshot?.profileId !== "pi" ||
        !recoverable(candidate, id, snapshot.agentSessionId ?? null, snapshot.task.startedAt)
      )
        continue;
      this.transaction(() => {
        const record = this.getState<PiTransfer>(key);
        const row = this.task(id);
        if (
          !record ||
          record.token !== candidate.token ||
          !row ||
          row.profileId !== "pi" ||
          this.isOneOff(id) ||
          (row.agentSessionId !== undefined && !this.ownsTextSession(id, row.agentSessionId)) ||
          !recoverable(record, id, row.agentSessionId ?? null, row.task.startedAt)
        )
          return;
        if (row.agentSessionId && this.getState(releaseKey(id)) === undefined)
          this.setState(releaseKey(id), randomUUID());
        // A group may disappear after the startup-wide action sweep.
        const unsure = this.actions.unsureStarted(new Date().toISOString(), id);
        this.deleteState(key);
        this.audit("pi.transfer.recovered", { taskId: id, unsure });
        recovered.push(id);
      }, true);
    }
    return recovered;
  }

  /** A previous shutdown ticket requires the same snapshot checks as a fresh load. */
  beginDesktopReopen(id: string, session: string, version: string, endedAt: string) {
    const snapshot = { id, session, version, endedAt };
    let prior: unknown;
    const fresh = randomUUID();
    this.transaction(() => {
      prior = this.getState(releaseKey(id));
      if (
        !this.matchesDesktopReopen(snapshot) ||
        (prior !== undefined && (typeof prior !== "string" || !prior))
      )
        throw Error("desktop session changed before reopen");
      if (prior === undefined) this.setState(releaseKey(id), fresh);
    }, true);
    return {
      ...snapshot,
      ticket: typeof prior === "string" ? prior : fresh,
      recovery: prior !== undefined,
    };
  }

  private matchesDesktopReopen(snapshot: {
    id: string;
    session: string;
    version: string;
    endedAt: string;
  }): boolean {
    const { id, session, version, endedAt } = snapshot;
    const row = this.task(id);
    return (
      row?.endedAt === endedAt &&
      row.task.updatedAt === version &&
      !this.isOneOff(id) &&
      this.ownsTextSession(id, session)
    );
  }

  checkDesktopReopen(snapshot: ReturnType<Store["beginDesktopReopen"]>): void {
    this.transaction(() => {
      if (
        !this.matchesDesktopReopen(snapshot) ||
        this.getState(releaseKey(snapshot.id)) !== snapshot.ticket
      )
        throw Error("desktop session changed before registration");
    }, true);
  }

  finishDesktopReopen(id: string, session: string, ticket: string): void {
    this.transaction(() => {
      const row = this.task(id);
      if (
        !row ||
        row.endedAt !== undefined ||
        this.isOneOff(id) ||
        !this.ownsTextSession(id, session) ||
        this.getState(releaseKey(id)) !== ticket
      )
        throw Error("desktop session registration not confirmed");
      this.deleteState(releaseKey(id));
    }, true);
  }

  /** Fence a closed session before the isolated bridge opens its history. */
  beginTextLoad(id: string, session: string, snapshot: TextSnapshot): string | undefined {
    let ticket: string | undefined;
    this.transaction(() => {
      if (
        this.getState(releaseKey(id)) !== undefined ||
        this.getState(pendingTextKey(id)) !== undefined ||
        !this.matchesTextSnapshot(id, session, snapshot)
      )
        return;
      ticket = randomUUID();
      this.setState(releaseKey(id), ticket);
    }, true);
    return ticket;
  }

  /** Reserve before sending. An interrupted attempt never stores the prompt. */
  reserveTextTurn(id: string, session: string, snapshot: TextSnapshot, releaseId?: string): string {
    const reservation = randomUUID();
    this.transaction(() => {
      if (
        this.getState(pendingTextKey(id)) !== undefined ||
        this.getState(releaseKey(id)) !== releaseId ||
        !this.matchesTextSnapshot(id, session, snapshot)
      )
        throw Error("text handoff not settled");
      if (releaseId !== undefined) this.deleteState(releaseKey(id));
      this.setState(remoteTurnKey(id), true);
      this.setState(pendingTextKey(id), reservation);
      this.audit("weixin.text.attempt", { taskId: id });
    });
    return reservation;
  }

  /** Capture only the markers this owner turn is allowed to reconcile. */
  desktopReturnGuard(id: string): string | undefined {
    const rows = this.db
      .prepare("SELECT key, value_json, updated_at FROM state WHERE key IN (?, ?, ?) ORDER BY key")
      .all(pendingTextKey(id), remoteTurnKey(id), releaseKey(id));
    return rows.length ? JSON.stringify(rows) : undefined;
  }

  finishDesktopReturn(
    id: string,
    session: string,
    version: string,
    report: string,
    guard: string | undefined,
  ): void {
    this.transaction(() => {
      const row = this.task(id);
      if (
        !guard ||
        this.desktopReturnGuard(id) !== guard ||
        this.isOneOff(id) ||
        !row ||
        row.failed ||
        row.endedAt !== undefined ||
        row.task.stage !== "done" ||
        row.task.updatedAt !== version ||
        row.task.lastReport !== redact(report, this.secrets) ||
        !this.ownsTextSession(id, session)
      )
        throw Error("desktop return not confirmed");
      this.deleteState(pendingTextKey(id));
      this.deleteState(remoteTurnKey(id));
      this.deleteState(releaseKey(id));
      this.audit("weixin.text.desktop-return", { taskId: id });
    });
  }

  /** Commit both sides of the remote exchange only after a verified end of turn. */
  saveTextReply(
    id: string,
    session: string,
    snapshot: TextSnapshot,
    text: string,
    reply: string,
    stamp: string,
    reservation: string,
  ): string {
    const report = redact(reply, this.secrets);
    this.transaction(() => {
      if (!reservation || this.getState(pendingTextKey(id)) !== reservation)
        throw Error("stale text turn");
      if (
        this.getState(releaseKey(id)) !== undefined ||
        !this.matchesTextSnapshot(id, session, snapshot)
      )
        throw Error("task changed");
      this.deleteState(pendingTextKey(id));
      const result = this.db
        .prepare(
          "UPDATE tasks SET last_report=?, updated_at=? WHERE id=? AND updated_at=? AND stage='done' AND ended_at IS NOT NULL",
        )
        .run(report, stamp, id, snapshot.updatedAt);
      if (result.changes !== 1) throw Error("task changed");
      this.addTranscript(id, "prompt", text);
      this.addTranscript(id, "agent", reply);
      this.audit("weixin.text.done", { taskId: id });
    });
    return report;
  }

  /** Saves a task as it is now (secrets redacted). */
  saveTask(
    t: StoredTask,
    source?: "host" | { oneOff: string },
    token?: string,
    snapshot?: { version: string; ended: string | null; session: string | null },
  ): void {
    const owner = typeof source === "object" ? source.oneOff : undefined;
    if (t.profileId !== "pi") {
      this.writeTask(t, owner);
      return;
    }
    this.transaction(() => {
      if (source === "host") {
        const key = transferKey(t.task.id);
        const claim = this.getState<PiTransfer>(key);
        if (claim !== undefined || token !== undefined) {
          if (!token || claim?.token !== token || claim.host !== process.pid || claim.settled)
            throw Error("Pi task writer changed");
          if (claim.session !== (t.agentSessionId ?? null) || claim.started !== t.task.startedAt)
            this.setState(key, {
              ...claim,
              session: t.agentSessionId ?? null,
              started: t.task.startedAt,
            });
        }
        if (snapshot) {
          const prior = this.task(t.task.id);
          if (
            !prior ||
            prior.task.updatedAt !== snapshot.version ||
            (prior.endedAt ?? null) !== snapshot.ended ||
            (prior.agentSessionId ?? null) !== snapshot.session
          )
            throw Error("Pi board snapshot changed");
        }
      }
      this.writeTask(t, owner);
      const key = OPEN_HOST_PI + t.task.id;
      if (source === "host" && t.endedAt === undefined && t.agentSessionId)
        this.setState(key, [t.agentSessionId, t.task.startedAt]);
      else this.deleteState(key);
    }, true);
  }

  /** Check the reservation in the write itself, including delayed board refreshes. */
  private writeTask(t: StoredTask, owner?: string): void {
    const r = (v: string) => redact(v, this.secrets);
    const result = this.db
      .prepare(
        `INSERT OR REPLACE INTO tasks(id, title, project, cwd, profile_id, agent, model, stage, last_report,
          started_at, updated_at, ended_at, ended_why, failed, agent_session_id, automatic_decisions_json,
          workspace_json, allowed_steps_json)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE (SELECT value_json FROM state WHERE key = ?) IS ?`,
      )
      .run(
        t.task.id,
        r(t.task.title),
        t.task.project,
        t.cwd,
        t.profileId,
        t.task.agent,
        t.task.model ?? null,
        t.task.stage,
        r(t.task.lastReport),
        t.task.startedAt,
        t.task.updatedAt,
        t.endedAt ?? null,
        t.endedWhy === undefined ? null : r(t.endedWhy),
        t.failed ? 1 : 0,
        t.agentSessionId ?? null,
        r(JSON.stringify(t.task.automaticDecisions)),
        t.workspace === undefined ? null : JSON.stringify(t.workspace),
        t.task.allowedSteps === undefined ? null : JSON.stringify(t.task.allowedSteps),
        ONE_OFF + t.task.id,
        owner === undefined ? null : JSON.stringify(owner),
      );
    if (result.changes !== 1) throw Error("task runner ownership changed");
  }

  /** Remembers that a message the owner can reply to is about a task (ADR 0043). */
  linkMessage(messageId: string, taskId: string, at = new Date()): void {
    this.db
      .prepare("INSERT OR REPLACE INTO message_tasks(message_id, task_id, at) VALUES (?, ?, ?)")
      .run(messageId, taskId, at.toISOString());
  }

  /** Keeps a message for the owner until the channel took it. */
  addOutbox(row: OutboxRow): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO outbox(id, view_json, task_id, attempts, next_at, created_at, error) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.id,
        JSON.stringify(row.view),
        row.taskId ?? null,
        row.attempts,
        row.nextAt,
        row.createdAt,
        row.error ?? null,
      );
  }

  /** A late failure must not recreate a withdrawn row or overwrite a newer retry. */
  updatePendingOutbox(row: OutboxRow, retry?: { error: string; nextAt: string }): boolean {
    const condition = `WHERE id = ? AND attempts = ? AND next_at = ?
      AND NOT EXISTS (SELECT 1 FROM state WHERE key = 'outbox.receipt:' || outbox.id)`;
    const expected = [row.id, row.attempts, row.nextAt] as const;
    const result =
      retry === undefined
        ? this.db.prepare(`DELETE FROM outbox ${condition}`).run(...expected)
        : this.db
            .prepare(
              `UPDATE outbox SET attempts = attempts + 1, next_at = ?, error = ? ${condition}`,
            )
            .run(retry.nextAt, retry.error, ...expected);
    return result.changes > 0;
  }

  /** Messages the channel has not taken yet, oldest first. */
  outbox(ids?: ReadonlySet<string>): OutboxRow[] {
    if (ids?.size === 0) return [];
    const where = ids ? " WHERE id IN (SELECT value FROM json_each(?))" : "";
    return this.db
      .prepare(`SELECT * FROM outbox${where} ORDER BY created_at, rowid`)
      .all(...(ids ? [JSON.stringify([...ids])] : []))
      .map((r) => ({
        id: String(r.id),
        view: JSON.parse(String(r.view_json)) as View,
        ...(r.task_id === null ? {} : { taskId: String(r.task_id) }),
        attempts: Number(r.attempts),
        nextAt: String(r.next_at),
        createdAt: String(r.created_at),
        ...(r.error === null ? {} : { error: String(r.error) }),
      }));
  }

  /** Saves how far AgentHerd has read a pull request a task opened. */
  savePrWatch(watch: PrWatch): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO pr_watches(key, task_id, data_json, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(prKey(watch), watch.taskId, JSON.stringify(watch), new Date().toISOString());
  }

  /** Pull requests followed, oldest first. */
  prWatches(): PrWatch[] {
    return this.db
      .prepare("SELECT data_json FROM pr_watches ORDER BY rowid")
      .all()
      .map((r) => JSON.parse(String(r.data_json)) as PrWatch);
  }

  deletePrWatch(watch: Pick<PrWatch, "repo" | "number">): void {
    this.db.prepare("DELETE FROM pr_watches WHERE key = ?").run(prKey(watch));
  }

  /** A confirmed send must never lose its reply link between two independent commits. */
  confirmOutbox(row: OutboxRow, ref: MessageRef | null): void {
    this.transaction(() => {
      if (row.taskId !== undefined && typeof ref?.id === "string")
        this.linkMessage(ref.id, row.taskId);
      this.deleteOutbox(row.id);
      this.deleteState(`outbox.receipt:${row.id}`);
    }, true);
  }

  /** The channel took the message, or it was given up. */
  deleteOutbox(id: string): void {
    this.db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
  }

  /** The task a message is about, if AgentHerd sent it for one. */
  taskOfMessage(messageId: string): string | undefined {
    // A persisted receipt may still be waiting for the normal reply link to be repaired.
    const row = this.db
      .prepare(`SELECT task_id FROM outbox o JOIN state s ON s.key = 'outbox.receipt:' || o.id
        WHERE o.task_id IS NOT NULL AND json_extract(s.value_json, '$.id') = ?
        UNION ALL SELECT task_id FROM message_tasks WHERE message_id = ? LIMIT 1`)
      .get(messageId, messageId);
    return row === undefined ? undefined : String(row.task_id);
  }

  /** Register before launching a one-off task. Only its runner can release the record. */
  reserveOneOff(id: string, owner: string): void {
    this.transaction(() => {
      if (this.task(id) || this.getState(ONE_OFF + id) !== undefined)
        throw Error("task already registered");
      this.setState(ONE_OFF + id, owner);
    }, true);
  }

  /** A missing end record never proves that the runner has finished. */
  releaseOneOff(owner: string): void {
    this.db
      .prepare(`DELETE FROM state WHERE key GLOB ? AND value_json = ?
      AND EXISTS (SELECT 1 FROM tasks WHERE id = substr(state.key, ?) AND ended_at IS NOT NULL)`)
      .run(ONE_OFF + "*", JSON.stringify(owner), ONE_OFF.length + 1);
  }

  /** Apply the exclusion before the board limit and on explicit interruption lookups. */
  hostTasks(limit: number, id?: string): StoredTask[] {
    const filter = id === undefined ? "" : "id = ? AND";
    return this.db
      .prepare(`SELECT * FROM tasks WHERE ${filter}
      NOT EXISTS (SELECT 1 FROM state WHERE key = ? || tasks.id)
      AND (ended_at IS NOT NULL OR NOT EXISTS
        (SELECT 1 FROM state WHERE key = 'pi.transfer:' || tasks.id))
      ORDER BY updated_at DESC LIMIT ?`)
      .all(...(id === undefined ? [] : [id]), ONE_OFF, limit)
      .map(toStoredTask);
  }

  /** Only a matching desktop snapshot can extend the normal restoration window. */
  oldHostPi(exclude: readonly string[], limit: number): StoredTask[] {
    if (limit <= 0) return [];
    return this.db
      .prepare(`SELECT t.* FROM tasks t JOIN state s ON s.key = ? || t.id
      WHERE t.profile_id = 'pi' AND t.ended_at IS NULL
        AND s.value_json = json_array(t.agent_session_id, t.started_at)
        AND NOT EXISTS (SELECT 1 FROM state WHERE key = ? || t.id)
        AND NOT EXISTS (SELECT 1 FROM state WHERE key = 'pi.transfer:' || t.id)
        AND t.id NOT IN (SELECT value FROM json_each(?))
      ORDER BY t.updated_at ASC, t.id ASC LIMIT ?`)
      .all(OPEN_HOST_PI, ONE_OFF, JSON.stringify(exclude), limit)
      .map(toStoredTask);
  }

  recoverHostActions(at: string): number {
    return this.actions.unsureHostStarted(at, ONE_OFF);
  }

  /** The `limit` most recently updated tasks, newest first. */
  tasks(limit = 50): StoredTask[] {
    return this.db
      .prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?")
      .all(limit)
      .map(toStoredTask);
  }

  /** One saved task. */
  task(id: string): StoredTask | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
    return row === undefined ? undefined : toStoredTask(row);
  }

  /** Serialize the read and write across connections sharing this database. */
  queueInterrupted(ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.transaction(() => {
      const prior = this.getState<string[]>(INTERRUPTED_STATE) ?? [];
      this.setState(INTERRUPTED_STATE, [...new Set([...prior, ...ids])]);
    }, true);
  }

  /** Claim only the IDs in this host's startup snapshot that fit one notice. */
  takeInterrupted(
    available: readonly string[],
    limit: number,
    stage: (ids: string[]) => void,
  ): void {
    const eligible = new Set(available);
    const taken = new Set<string>();
    this.transaction(() => {
      const prior = this.getState<string[]>(INTERRUPTED_STATE) ?? [];
      for (const id of prior) {
        if (taken.size >= limit) break;
        if (eligible.has(id) && this.matchesPiTransfer(id) && !this.isOneOff(id)) taken.add(id);
      }
      if (taken.size) {
        stage([...taken]);
        this.setState(
          INTERRUPTED_STATE,
          prior.filter((id) => !taken.has(id)),
        );
      }
    }, true);
  }

  /** Called inside takeInterrupted. Never persist interactive buttons or approval. */
  holdResumeNotice(row: OutboxRow): void {
    if (row.view.kind !== "text" || this.getState(RESUME_NOTICE) !== undefined)
      throw Error("Cannot stage resume notice");
    this.setState(RESUME_NOTICE, row);
  }

  /** An interrupted question becomes a plain notice on the next host start. */
  settleResumeNotice(id?: string, delivered = false): OutboxRow | undefined {
    let pending: OutboxRow | undefined;
    this.transaction(() => {
      const row = this.getState<OutboxRow>(RESUME_NOTICE);
      if (!row || (id !== undefined && row.id !== id)) return;
      if (!delivered) {
        this.addOutbox(row);
        pending = row;
      }
      this.deleteState(RESUME_NOTICE);
    }, true);
    return pending;
  }

  getState<T>(key: string): T | undefined {
    const row = this.stmtGetState.get(key);
    return row === undefined ? undefined : (JSON.parse(row.value_json as string) as T);
  }

  /** Only the first writer can claim this request, even across host connections. */
  claimRequest(key: string, claim: string): boolean {
    const result = this.db
      .prepare(
        "INSERT INTO state(key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING",
      )
      .run(key, JSON.stringify(claim), new Date().toISOString());
    return result.changes === 1;
  }

  /** A late completion cannot replace another writer's claim or a terminal result. */
  settleRequest(key: string, claim: string, outcome: "done" | "denied" | "unknown"): boolean {
    const result = this.db
      .prepare("UPDATE state SET value_json = ?, updated_at = ? WHERE key = ? AND value_json = ?")
      .run(JSON.stringify(outcome), new Date().toISOString(), key, JSON.stringify(claim));
    return result.changes === 1;
  }

  setState(key: string, value: unknown, at?: Date): void {
    this.stmtSetState.run(key, JSON.stringify(value), (at ?? new Date()).toISOString());
  }

  deleteState(key: string): void {
    this.stmtDeleteState.run(key);
  }

  /** The Herder's whole conversation, oldest first (ADR 0045, 0095). */
  herderLog(): unknown[] {
    return this.herder.log();
  }

  /**
   * Replaces the Herder's conversation from position `from` on: new messages are appended, and a
   * turn that was rolled back or rewritten replaces what was saved of it.
   */
  writeHerderLog(from: number, messages: unknown[]): void {
    this.transaction(() => this.herder.writeLog(from, messages));
  }

  /**
   * Copies herd.db before its schema is brought up to date (ADR 0095): an upgrade can rewrite
   * whole tables, and the copy is the way back.
   */
  private backUpBeforeUpgrade(path: string): void {
    if (!existsSync(path)) return;
    let version: number;
    try {
      const row = this.db.prepare("SELECT version FROM schema_version LIMIT 1").get();
      if (row === undefined) return;
      version = Number(row.version);
    } catch {
      return; // A new database: nothing to keep.
    }
    if (version >= LATEST_SCHEMA_VERSION) return;
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    const copy = `${path}.v${version}-${stamp}.bak`;
    if (!existsSync(copy)) this.db.prepare("VACUUM INTO ?").run(copy);
  }

  /** Before schema version 8 the Herder kept the tail of its conversation in `state`. */
  private moveLegacyHerderMessages(): void {
    const row = this.db
      .prepare("SELECT value_json FROM state WHERE key = ?")
      .get(LEGACY_HERDER_STATE_KEY);
    if (row === undefined) return;
    const messages = JSON.parse(row.value_json as string) as unknown;
    if (Array.isArray(messages)) {
      const insert = this.db.prepare("INSERT INTO herder_log(seq, message_json) VALUES (?, ?)");
      for (const [i, message] of messages.entries()) insert.run(i, JSON.stringify(message));
    }
    this.db.prepare("DELETE FROM state WHERE key = ?").run(LEGACY_HERDER_STATE_KEY);
  }

  /** Creates the schema or brings an older one up to date; runs inside one transaction. */
  private migrate(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL)");
    const versionRow = this.db.prepare("SELECT version FROM schema_version LIMIT 1").get();
    if (versionRow === undefined) {
      this.db.exec(SCHEMA_SQL);
      this.db.prepare("INSERT INTO schema_version(version) VALUES (?)").run(LATEST_SCHEMA_VERSION);
    } else {
      const version = versionRow.version as number;
      if (version < 1 || version > LATEST_SCHEMA_VERSION) {
        throw new Error(`unsupported herd.db schema version ${version}`);
      }
      if (version < 2) {
        this.db.exec(STATE_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(2);
      }
      if (version < 3) {
        this.db.exec(TRANSCRIPT_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(3);
      }
      if (version < 4) {
        this.db.exec(HERDER_TURNS_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(4);
      }
      if (version < 5) {
        this.db.exec(MEMORY_TABLES_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(5);
      }
      if (version < 6) {
        this.db.exec(TASKS_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(6);
      }
      if (version < 7) {
        const columns = this.db.prepare("PRAGMA table_info(tasks)").all();
        if (!columns.some((c) => c.name === "workspace_json")) this.db.exec(TASK_WORKSPACE_SQL);
        this.db.exec(MESSAGE_TASKS_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(7);
      }
      if (version < 8) {
        this.db.exec(HERDER_LOG_TABLE_SQL);
        this.moveLegacyHerderMessages();
        this.db.prepare("UPDATE schema_version SET version = ?").run(8);
      }
      if (version < 9) {
        this.db.exec(OUTBOX_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(9);
      }
      if (version < 10) {
        this.db.exec(PR_WATCHES_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(10);
      }
      if (version < 11) {
        this.db.exec(MAIL_WATCHES_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(11);
      }
      if (version < 12) {
        this.db.exec(INTAKE_WATCHES_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(12);
      }
      if (version < 13) {
        this.db.exec(SCHEDULES_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(13);
      }
      if (version < 14) {
        const columns = this.db.prepare("PRAGMA table_info(tasks)").all();
        if (!columns.some((c) => c.name === "allowed_steps_json")) {
          this.db.exec(TASK_ALLOWED_STEPS_SQL);
        }
        this.db.prepare("UPDATE schema_version SET version = ?").run(14);
      }
      if (version < 15) {
        this.db.exec(OWNER_CARDS_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(15);
      }
      if (version < 16) {
        this.db.exec(HERDER_REQUESTS_V16_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(16);
      }
      if (version < 17) {
        new HerderStore(this.db).migrate(HERDER_TABLES_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(17);
      }
      if (version < 18) {
        this.db.exec(MAILBOX_TABLES_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(18);
      }
      if (version < 19) {
        // A database made at version 18 or later already has the tables; add only what is missing.
        for (const [table, column, def] of MAILBOX_V19_COLUMNS) {
          const has = (
            this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
          ).some((c) => c.name === column);
          if (!has) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
        }
        moveWatchesIntoMailbox(this.db, new Date().toISOString());
        this.db.prepare("UPDATE schema_version SET version = ?").run(19);
      }
      if (version < 20) {
        this.db.exec(ACTIONS_TABLE_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(20);
      }
      if (version < 21) {
        // Example requests (ADR 0117). A database whose memory tables came at step 5 has them.
        const has = (
          this.db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]
        ).some((c) => c.name === "examples");
        if (!has) this.db.exec("ALTER TABLE memories ADD COLUMN examples TEXT");
        this.db.exec(MEMORY_EXAMPLE_VECTORS_SQL);
        this.db.prepare("UPDATE schema_version SET version = ?").run(21);
      }
      if (version < 22) {
        // The profile card keeps three fields; the four it dropped are deleted (ADR 0118).
        deleteDroppedProfileFields(this.db);
        this.db.prepare("UPDATE schema_version SET version = ?").run(22);
      }
    }
  }

  private transaction(run: () => void, immediate = false): void {
    this.db.exec(immediate ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

/** A pull request a task opened, as far as AgentHerd has read it. */
export interface PrWatch {
  /** `owner/name` */
  repo: string;
  number: number;
  url: string;
  taskId: string;
  /** Ids of comments and reviews already handled. */
  seen: string[];
  /** Head commit whose failed checks were already handed to the task. */
  ciFailedSha?: string;
  /** Times the task was woken for this pull request. */
  wakes: number;
  createdAt: string;
  /** Last comment, review or failed check; a watch quiet for long ends. */
  activeAt: string;
  /** Set once it merged or closed; the watch then keeps going for 14 quiet days (ADR 0051). */
  closed?: "merged" | "closed";
  /** The owner handed this pull request to the task; it need not be the task's own. */
  handed?: boolean;
  /** The owner paused it in the app: kept, but not looked at (ADR 0058). */
  paused?: boolean;
  /** Automatic wake-ups since the owner last wrote to the task; at three it waits (ADR 0062). */
  wakesInRow?: number;
  /** News that waits for the owner; it goes to the task with their next message (ADR 0062). */
  held?: string[];
  /** The pull request's branch: a turn it wakes may push there, and nowhere else (ADR 0064). */
  branch?: string;
}

export function prKey(w: Pick<PrWatch, "repo" | "number">): string {
  return `${w.repo.toLowerCase()}#${w.number}`;
}

/** A message for the owner waiting in the outbox. */
export interface OutboxRow {
  id: string;
  view: View;
  /** The task it is about: the owner's reply to it goes there. */
  taskId?: string;
  attempts: number;
  /** When to try again (ISO). */
  nextAt: string;
  createdAt: string;
  /** The last send error. */
  error?: string;
}

/** A task as saved in herd.db (ADR 0039). */
export interface StoredTask {
  task: Task;
  cwd: string;
  profileId: string;
  failed: boolean;
  endedAt?: string;
  endedWhy?: string;
  /** The agent's own session id, used to load the session again when the agent supports it. */
  agentSessionId?: string;
  /** Where the task's agent works (ADR 0043). Tasks saved before schema 7 have none. */
  workspace?: TaskWorkspace;
}

function toStoredTask(r: Record<string, unknown>): StoredTask {
  const task: Task = {
    id: String(r.id),
    title: String(r.title),
    project: String(r.project),
    agent: String(r.agent),
    stage: r.stage as Task["stage"],
    lastReport: String(r.last_report),
    startedAt: String(r.started_at),
    updatedAt: String(r.updated_at),
    automaticDecisions: JSON.parse(String(r.automatic_decisions_json)) as string[],
  };
  if (typeof r.model === "string") task.model = r.model;
  if (typeof r.allowed_steps_json === "string") {
    task.allowedSteps = JSON.parse(r.allowed_steps_json) as Task["allowedSteps"] & object;
  }
  const t: StoredTask = {
    task,
    cwd: String(r.cwd),
    profileId: String(r.profile_id),
    failed: r.failed === 1 || r.failed === 1n,
  };
  if (typeof r.ended_at === "string") t.endedAt = r.ended_at;
  if (typeof r.ended_why === "string") t.endedWhy = r.ended_why;
  if (typeof r.agent_session_id === "string") t.agentSessionId = r.agent_session_id;
  if (typeof r.workspace_json === "string") {
    t.workspace = JSON.parse(r.workspace_json) as TaskWorkspace;
  }
  return t;
}

/** Cards kept for the desktop pet (ADR 0072); older ones are deleted. */
export const OWNER_CARDS_KEEP = 500;

/** A card sent to the owner, in its latest form (ADR 0072). */
export interface OwnerCard {
  /** `channelId:messageId`. */
  ref: string;
  /** When it was first sent. */
  at: string;
  updatedAt: string;
  taskId?: string;
  view: View;
}

/** A line of the Herder's conversation with the owner. */
export interface HerderTurn {
  id: number;
  at: string;
  role: HerderTurnRole;
  text: string;
  taskId?: string;
}

function toHerderTurn(r: Record<string, unknown>): HerderTurn {
  const t: HerderTurn = {
    id: Number(r.id),
    at: String(r.at),
    role: r.role as HerderTurnRole,
    text: String(r.text),
  };
  if (typeof r.task_id === "string") t.taskId = r.task_id;
  return t;
}

export { ftsQuery };
