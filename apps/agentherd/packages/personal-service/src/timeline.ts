import { randomUUID } from "node:crypto";
import { clean, digest, key, type PersonalStore } from "./store.ts";
import type { Message } from "./types.ts";

const fields = "owner,seq,id,source,role,at,text,version,kind,replyTo";
type Entry = Pick<Message, "source" | "role" | "text" | "replyTo" | "kind"> & {
  eventKey: string;
  id?: string;
  at?: number;
  version?: number;
  fingerprint?: string;
};
function message(row: Record<string, unknown>) {
  const m = row as unknown as Message;
  if (m.replyTo === null) delete m.replyTo;
  return m;
}

/** Count Unicode scalars so an emoji is never split into unpaired surrogates. */
export function pieces(text: string) {
  const result: string[] = [];
  let current = "";
  for (const c of text) {
    if (current.length + c.length > 1800) {
      result.push(current);
      current = "";
    }
    current += c;
  }
  if (current) result.push(current);
  return result;
}

export class Timeline {
  readonly store: PersonalStore;
  readonly visible: (rows: Message[], current?: number) => Message[];
  constructor(store: PersonalStore, visible: Timeline["visible"] = (rows) => rows) {
    this.store = store;
    this.visible = visible;
  }

  get(owner: string, id: string) {
    const row = this.store.db
      .prepare(`SELECT ${fields} FROM personal_messages WHERE owner=? AND id=?`)
      .get(owner, id);
    return row && message(row);
  }
  at(owner: string, seq: number) {
    const row = this.store.db
      .prepare(`SELECT ${fields} FROM personal_messages WHERE owner=? AND seq=?`)
      .get(owner, seq);
    return row && message(row);
  }
  page(owner: string, after: number, limit = 100) {
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 500
    )
      throw Error("invalid page");
    const latest = this.store.head(owner).seq;
    const rows = this.store.db
      .prepare(
        `SELECT ${fields} FROM personal_messages WHERE owner=? AND seq>? ORDER BY seq LIMIT ?`,
      )
      .all(owner, after, limit);
    return { messages: rows.map(message), latest };
  }
  recent(owner: string, through: number, limit = 64) {
    return this.store.db
      .prepare(`SELECT ${fields} FROM personal_messages WHERE owner=? AND seq<=? AND kind!='deleted'
       ORDER BY seq DESC LIMIT ?`)
      .all(owner, through, limit)
      .map(message)
      .reverse();
  }
  /** Only a live owner turn may exempt its own input. Explicit quotes use get(). */
  context(owner: string, through: number, current?: number) {
    return this.visible(this.recent(owner, through), current);
  }
  search(owner: string, query: string, through: number) {
    if (!query.trim()) return [];
    return this.store.db
      .prepare(`SELECT ${fields} FROM personal_messages WHERE owner=? AND seq<=?
      AND kind!='deleted' AND instr(lower(text),lower(?))>0 ORDER BY seq DESC LIMIT 20`)
      .all(owner, through, query)
      .map(message);
  }
  findEvent(owner: string, eventKey: string) {
    return this.store.db
      .prepare("SELECT id,fingerprint FROM personal_messages WHERE owner=? AND eventKey=?")
      .get(owner, eventKey) as { id: string; fingerprint: string } | undefined;
  }

  append(owner: string, entry: Entry): Message {
    return this.store.write(() => {
      this.store.ensure(owner);
      const { db } = this.store;
      const text = clean(entry.text);
      const kind = entry.kind ?? "chat";
      const fingerprint =
        entry.fingerprint ??
        digest(JSON.stringify([entry.role, entry.source, entry.text, entry.replyTo, kind]));
      const existing = this.findEvent(owner, entry.eventKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw Error("event key collision");
        return this.get(owner, existing.id) as Message;
      }
      if (!text.trim() && kind !== "deleted") throw Error("empty message");
      const parent = entry.replyTo ? this.get(owner, entry.replyTo) : undefined;
      if (entry.replyTo && (!parent || parent.kind === "deleted"))
        throw Error("unavailable reference");
      if ((kind === "deleted" || kind === "correction") && !parent)
        throw Error("missing reference");
      const row = this.store.head(owner);
      const m: Message = {
        owner,
        seq: row.seq + 1,
        id: key(entry.id ?? randomUUID()),
        role: entry.role,
        source: entry.source,
        at: entry.at ?? this.store.now(),
        text,
        version: entry.version ?? 1,
        kind,
        replyTo: entry.replyTo,
      };
      db.prepare("UPDATE personal_owners SET seq=? WHERE owner=?").run(m.seq, owner);
      db.prepare(
        `INSERT INTO personal_messages(${fields},eventKey,fingerprint) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        owner,
        m.seq,
        m.id,
        m.source,
        m.role,
        m.at,
        text,
        m.version,
        kind,
        m.replyTo ?? null,
        entry.eventKey,
        fingerprint,
      );
      if (parent && (kind === "deleted" || kind === "correction")) {
        db.prepare(
          "UPDATE personal_inbox SET actionable=0,status='stopped' WHERE owner=? AND seq=?",
        ).run(owner, parent.seq);
        db.prepare(`UPDATE personal_actions SET stopped=1,state=CASE WHEN state='ready' THEN 'cancelled' ELSE state END
          WHERE owner=? AND source=?`).run(owner, parent.id);
        db.prepare(
          "UPDATE personal_delivery SET state='cancelled',body='' WHERE owner=? AND message=? AND state='ready'",
        ).run(owner, parent.id);
        if (kind === "deleted") {
          db.prepare(
            "UPDATE personal_messages SET kind='deleted',text='',replyTo=NULL,version=version+1 WHERE owner=? AND id=?",
          ).run(owner, parent.id);
          db.prepare("UPDATE personal_delivery SET body='' WHERE owner=? AND message=?").run(
            owner,
            parent.id,
          );
        }
      }
      const binding = this.store.binding(owner);
      if (binding && m.source !== "weixin" && m.source !== "history" && kind !== "deleted") {
        const body = m.source === "desktop" ? `你在电脑上说「${text}」` : text;
        const enqueue =
          db.prepare(`INSERT INTO personal_delivery(owner,generation,message,seq,part,body,state)
          VALUES(?,?,?,?,?,?,'ready')`);
        for (const [i, part] of pieces(body).entries()) {
          enqueue.run(owner, binding.generation, m.id, m.seq, i, part);
        }
      }
      this.store.changedFor(owner, kind === "opening" ? "opening" : "general");
      return m;
    });
  }

  publish(
    owner: string,
    requestId: string,
    text: string,
    kind: Message["kind"] = "chat",
    replyTo?: string,
  ) {
    return this.append(owner, {
      eventKey: `assistant:${key(requestId)}`,
      role: "assistant",
      source: "service",
      kind,
      text,
      replyTo,
    });
  }
  reference(owner: string, generation: number, serverId: string) {
    const row = this.store.db
      .prepare(
        "SELECT message FROM personal_delivery WHERE owner=? AND generation=? AND serverId=? AND state='accepted'",
      )
      .get(owner, generation, serverId);
    const target = row && this.get(owner, String(row.message));
    return target?.kind === "deleted" ? undefined : target;
  }
}
