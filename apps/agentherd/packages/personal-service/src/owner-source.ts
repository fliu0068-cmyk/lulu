import { digest, type PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export function derivedCopy(store: Pick<PersonalStore, "db">, owner: string, id: string) {
  const { db } = store;
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_memory_links'")
      .get()
  )
    return false;
  const copy = digest(id);
  return !!db
    .prepare(`SELECT 1 FROM personal_memory_links WHERE owner=? AND copy=?
    UNION ALL SELECT 1 FROM personal_memory_markers WHERE owner=? AND marker=? LIMIT 1`)
    .get(owner, copy, owner, `copy:${copy}`);
}

/** An immutable timeline row alone is not a grant. Check its original admission too. */
export function ownerSource(
  timeline: Timeline,
  owner: string,
  id: string,
  mode: "resolved" | "restriction" | "foreground" | "fact" | "control" = "resolved",
): Message | undefined {
  const m = timeline.get(owner, id);
  const { store } = timeline;
  if (
    m?.role !== "owner" ||
    !["desktop", "weixin"].includes(m.source) ||
    m.at > store.now() ||
    derivedCopy(store, owner, id) ||
    !["chat", "correction"].includes(m.kind ?? "chat")
  )
    return;
  const proof = store.db
    .prepare(`SELECT 1 FROM personal_inbox i WHERE i.owner=? AND i.seq=?
    AND (i.actionable=1 OR (?=1 AND i.reason='interest restriction')
      OR (?=1 AND i.reason='settled memory and interest')
      OR (?=1 AND i.reason IN ('memory restriction','interest restriction')))
    AND (i.status='resolved' OR (?=1 AND i.status='processing'))
    AND NOT EXISTS(SELECT 1 FROM personal_messages c
      WHERE c.owner=i.owner AND c.replyTo=? AND c.kind IN ('deleted','correction') AND c.seq>i.seq)`)
    .get(
      owner,
      m.seq,
      Number(mode === "restriction" || mode === "control"),
      Number(mode === "control"),
      Number(mode === "fact"),
      Number(mode === "foreground"),
      m.id,
    );
  return proof ? m : undefined;
}
