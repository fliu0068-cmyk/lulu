import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ShadowReport, ShadowTurn } from "@agentherd/core";

type Entry = {
  text: string;
  ref?: string;
  actions: ShadowReport["proposals"];
  candidates?: string[];
};
export type Context = {
  history: Entry[];
  first?: string[];
  timeline?: { op: string; id: string }[][];
  focus?: string;
  pending?: { constraints: string[]; candidates: string[] };
};
const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

// Dedicated replay database. Commit both idempotency keys before contacting the model.
// A stale completion cannot overwrite the state of a later turn.
export function shadowState(db: DatabaseSync, owner: string, binding: string) {
  const scope = digest([owner, binding]);
  db.exec(`CREATE TABLE IF NOT EXISTS shadow_keys(scope TEXT,kind TEXT,k TEXT,PRIMARY KEY(scope,kind,k));
 CREATE TABLE IF NOT EXISTS shadow_context(scope TEXT PRIMARY KEY,seq INTEGER,inventory TEXT,data TEXT);`);
  const insert = db.prepare("INSERT OR IGNORE INTO shadow_keys VALUES(?,?,?)");
  function claim(turn: ShadowTurn, offer: string | undefined, inventory: string[]) {
    const signature = digest([...inventory].sort());
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare("SELECT * FROM shadow_context WHERE scope=?").get(scope);
      if (!insert.run(scope, "msg", digest(turn.messageId)).changes) {
        db.exec("ROLLBACK");
        return "duplicate";
      }
      if (row && turn.sequence <= Number(row.seq)) {
        db.exec("ROLLBACK");
        return "escalate";
      }
      const fresh = !!offer && !!insert.run(scope, "offer", digest(offer)).changes;
      const data = row?.inventory === signature ? String(row.data) : '{"history":[]}';
      const context: Context = JSON.parse(data);
      db.prepare("INSERT OR REPLACE INTO shadow_context VALUES(?,?,?,?)").run(
        scope,
        turn.sequence,
        signature,
        data,
      );
      db.exec("COMMIT");
      return {
        context,
        fresh,
        save: () =>
          !!db
            .prepare("UPDATE shadow_context SET data=? WHERE scope=? AND seq=?")
            .run(JSON.stringify(context), scope, turn.sequence).changes,
      };
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  return claim;
}

export function remember(state: Context, entry: Entry) {
  const { actions, text, candidates } = entry;
  const targets = new Set(actions.flatMap((a) => (a.id ? [a.id] : [])));
  if (actions.some((a) => a.op === "clarify")) {
    state.focus = undefined;
    const previous = state.pending;
    const common = previous?.candidates.filter((id) => candidates?.includes(id));
    state.pending = {
      constraints: [...(common?.length ? (previous?.constraints ?? []) : []), text].slice(-8),
      candidates: common?.length ? common : (candidates ?? []),
    };
  } else if (targets.size || actions.some((a) => a.op === "start")) {
    state.focus = targets.size === 1 ? [...targets][0] : undefined;
    state.pending = undefined;
  }
  // Keep original mention order independent of task sorting and model aliases.
  if (!state.timeline) {
    for (const prior of state.history) track(state, prior);
  }
  track(state, entry);
  state.history.push(entry);
  state.history = state.history.slice(-12);
}

function track(state: Context, entry: Entry) {
  state.first ??= [];
  const first = state.first;
  state.timeline ??= [];
  const timeline = state.timeline;
  const group = entry.actions.flatMap((a) => (a.id ? [{ op: a.op, id: a.id }] : []));
  for (const { id } of group) if (!first.includes(id)) first.push(id);
  if (group.length) timeline.push(group);
  if (timeline.length > 32) timeline.shift();
}

export function mentions(context: Context, alias: (id: string) => string | undefined) {
  const timeline = context.timeline ?? [];
  const select = (op: string) =>
    timeline
      .flat()
      .filter((x) => x.op === op)
      .map((x) => alias(x.id));
  return {
    first: (context.first ?? []).map(alias),
    queries: select("query"),
    stops: select("stop"),
    lastGroup: timeline
      .findLast((group) => new Set(group.map((x) => x.id)).size > 1)
      ?.map((x) => alias(x.id)),
  };
}
