import type { DatabaseSync } from "node:sqlite";
import { minute } from "./presence.ts";
import type { Reminder } from "./reminders.ts";
import { digest } from "./store.ts";
import { pieces, type Timeline } from "./timeline.ts";

export const lateAllowance = 30 * minute;

export function appointmentTime({ due, zone }: Pick<Reminder, "due" | "zone">) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: zone,
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(due);
}

function phoneParts(db: DatabaseSync, row: Reminder) {
  return db
    .prepare(`SELECT seq,part,state,attempts,seen,body FROM personal_delivery
      WHERE owner=? AND generation=? AND message=? ORDER BY part`)
    .all(row.owner, row.generation, row.message);
}

function untouched(parts: ReturnType<typeof phoneParts>, body: string) {
  return (
    parts.length > 0 &&
    parts.every((p, i) => p.state === "ready" && !p.attempts && !p.seen && p.part === i) &&
    parts.map((p) => p.body).join("") === body
  );
}

function lateParts(row: Reminder, body: string) {
  return pieces(`原定 ${appointmentTime(row)} 的提醒晚到了。\n${body}`);
}

// Estimate the same split the next claim would use, without changing the queue.
export function plannedReminderParts(db: DatabaseSync, row: Reminder, body: string, now: number) {
  const late = now >= row.due + minute;
  if (!row.message) return (late ? lateParts(row, body) : pieces(body)).length;
  const parts = phoneParts(db, row);
  if (late && untouched(parts, body)) return lateParts(row, body).length;
  return parts.filter((p) => p.state === "ready" && !p.seen).length;
}

/** Only the phone copy changes. The one original opening remains quotable in full. */
export function labelLateParts(db: DatabaseSync, row: Reminder, body: string) {
  if (!row.message) return;
  const keys = [row.owner, row.generation, row.message] as const;
  const parts = phoneParts(db, row);
  if (!untouched(parts, body)) return;
  const labelled = lateParts(row, body);
  db.prepare("DELETE FROM personal_delivery WHERE owner=? AND generation=? AND message=?").run(
    ...keys,
  );
  const enqueue = db.prepare(`INSERT INTO personal_delivery
    (owner,generation,message,seq,part,body,state) VALUES(?,?,?,?,?,?,'ready')`);
  for (const [part, text] of labelled.entries()) enqueue.run(...keys, parts[0].seq, part, text);
}

export function retireUnsent(db: DatabaseSync, row: Reminder) {
  const keys = [row.owner, row.generation, row.message] as const;
  const prior = db
    .prepare(`SELECT MAX(attempts) AS started, MAX(seen) AS seen
      FROM personal_delivery WHERE owner=? AND generation=? AND message=?`)
    .get(...keys);
  // Only unsubmitted parts can expire. Preserve the outcome of every started part.
  db.prepare(`UPDATE personal_delivery SET state='cancelled'
    WHERE owner=? AND generation=? AND message=? AND state='ready'`).run(...keys);
  const reason = prior?.seen ? "seen" : prior?.started ? "partial-pending" : "missed-pending";
  db.prepare(`UPDATE personal_reminders SET reason=?
    WHERE owner=? AND occurrence=? AND reason IS NULL`).run(reason, row.owner, row.occurrence);
}

const reports = "'missed-pending','rejected-pending','partial-pending'";
export const pendingReports = `(${reports})`;
// A move awaiting a fresh instruction is never a missed-delivery report.
export const pendingReminders = `(${reports},'move-pending')`;

function summaryKey(row: Pick<Reminder, "generation" | "occurrence">) {
  return `reminder:summary:${digest(JSON.stringify([row.generation, row.occurrence]))}`;
}

/** Keep summaries bounded and free of the original message content. */
export function summarize(timeline: Timeline, rows: Reminder[]) {
  if (!rows.length) return;
  const first = rows[0];
  const lines: string[] = [];
  for (const [reason, description] of [
    ["missed-pending", "已错过"],
    ["rejected-pending", "微信未完整受理"],
    ["partial-pending", "只提交了部分内容，已停止发送"],
  ]) {
    const group = rows.filter((row) => row.reason === reason);
    if (!group.length) continue;
    const dates = group.slice(0, 3).map(appointmentTime).join("、");
    lines.push(
      `${group.length} 条提醒${description}（原定 ${dates}${group.length > 3 ? " 等" : ""}）。`,
    );
  }
  // Queue a single summary and consume its inputs atomically, including across a restart.
  timeline.publish(first.owner, summaryKey(first), lines.join("\n"), "opening", first.source);
  const archive = timeline.store.db.prepare(`UPDATE personal_reminders
    SET reason=replace(reason, '-pending', '') WHERE owner=? AND occurrence=? AND reason=?`);
  for (const row of rows) archive.run(row.owner, row.occurrence, row.reason);
}

export function isSummary(
  timeline: Timeline,
  owner: string,
  generation: number,
  id: string,
  source: string,
) {
  const first = timeline.store.db
    .prepare(`SELECT occurrence FROM personal_reminders WHERE owner=? AND generation=? AND source=?
      AND reason IN ('missed','rejected','partial')`)
    .get(owner, generation, source);
  return (
    !!first &&
    timeline.findEvent(
      owner,
      `assistant:${summaryKey({ generation, occurrence: String(first.occurrence) })}`,
    )?.id === id
  );
}
