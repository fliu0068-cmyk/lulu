import type { Action } from "./actions.ts";
import { type MailService, verifiedFile } from "./mail-body.ts";
import { type MailOccurrence, type MailOptions, plain, type WeeklyRule } from "./mail-policy.ts";
import { calendar, day, minute } from "./presence.ts";
import { digest } from "./store.ts";

export interface WeeklySchedule {
  rule: WeeklyRule;
  zone: string;
  through?: string;
  entries: MailOccurrence[];
}

export function weeklyKey({ rule, zone, through }: WeeklySchedule) {
  return `weekly:${digest(JSON.stringify([rule, zone, through]))}`;
}

// Monday is day one. Use a local calendar date, not elapsed 168-hour intervals.
// A repeated DST minute has the same period and step. Never catch up missed slots.
function localPeriod(at: number, zone: string) {
  const local = calendar(zone)(at);
  const start = Date.parse(`${local}T00:00:00Z`);
  const weekday = new Date(start).getUTCDay() || 7;
  return { weekday, period: new Date(start - (weekday - 1) * day).toISOString().slice(0, 10) };
}

export function due(schedule: WeeklySchedule, created: number, now: number) {
  const { zone, rule, entries, through } = schedule;
  const scheduledAt = Math.floor(now / minute) * minute;
  if (!(scheduledAt > created)) return;
  const { weekday, period } = localPeriod(scheduledAt, zone);
  if (
    weekday !== rule.weekday ||
    (through && period <= through) ||
    entries.some((e) => e.period >= period)
  )
    return;
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  if (clock.format(scheduledAt) !== rule.time) return;
  return { period, scheduledAt, zone };
}

export function occurrences(service: MailService, owner: string, schedule: WeeklySchedule) {
  return schedule.entries.map((entry): MailOccurrence => {
    if (!entry.actionId) return entry;
    const { state, receipt, stopped } = service.actions.get(owner, entry.actionId);
    return { ...entry, state, receipt, stopped };
  });
}

// Trusted snapshots come from the connected owner workflow. A model cannot set a final flag,
// supply bytes, choose a replacement version or assert that a condition was satisfied.
export function prepareOccurrence(
  service: MailService,
  options: MailOptions,
  guard: Action,
  schedule: WeeklySchedule,
  slot: NonNullable<ReturnType<typeof due>>,
) {
  const { owner, source, target } = guard;
  const { rule } = schedule;
  const { period, zone, scheduledAt } = slot;
  const step = `mail:weekly:${period}`;
  const entry: MailOccurrence = { ...slot, when: rule.when, step, target, state: "skipped" };
  const finals = options.weekly?.finals(owner, Object.freeze({ ...rule, ...slot, source }));
  if (!Array.isArray(finals)) throw Error("Missing final snapshot");
  const matches = finals.filter(
    (f) =>
      f.owner === owner &&
      f.source === source &&
      f.period === period &&
      f.when === rule.when &&
      f.title === rule.title &&
      f.kind === "document" &&
      f.conflict === false &&
      Number.isSafeInteger(f.finalizedAt) &&
      f.finalizedAt <= scheduledAt &&
      localPeriod(f.finalizedAt, zone).period === period,
  );
  if (matches.length !== 1) return { entry };
  const candidate = matches[0];
  const origin = service.timeline.get(owner, candidate.sourceMessage);
  if (
    !origin ||
    origin.kind === "deleted" ||
    origin.kind === "correction" ||
    origin.source === "history" ||
    service.store.db
      .prepare("SELECT 1 FROM personal_messages WHERE owner=? AND replyTo=? AND kind='correction'")
      .get(owner, origin.id)
  )
    return { entry };
  const file = verifiedFile(service, owner, candidate);
  const body = plain(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
  if (!Buffer.from(body).equals(file.bytes)) throw Error("Incomplete final");
  const { artifactId, version, digest: hash, length } = file;
  const object =
    "weekly-final:" +
    digest(JSON.stringify([source, slot, artifactId, version, hash, length, rule.when]));
  const actionId = service.actions.prepare(owner, {
    source,
    step,
    target,
    object,
    version,
    mandate: guard.mandate,
    revision: guard.revision,
  });
  Object.assign(entry, { actionId, artifactId, version, digest: hash, length, state: "ready" });
  return { entry, body };
}

export function publishOccurrence(
  service: MailService,
  owner: string,
  source: string,
  entry: MailOccurrence,
) {
  const note = {
    skipped: "本期没有唯一符合条件的定稿，已跳过。",
    ready: "本期尚未提交。",
    submitting: "本期正在提交。",
    accepted: "邮箱已受理，是否送达或已读仍未知。",
    unknown: "本期提交结果未知，需核对回执。",
    rejected: "邮箱未受理本期邮件。",
    cancelled: "本期发送已取消。",
  };
  if (service.timeline.get(owner, source)?.kind === "deleted") return;
  service.timeline.publish(
    owner,
    `mail-occurrence:${source}:${entry.period}:${entry.state}`,
    entry.period +
      " 当周" +
      (entry.version ? `第 ${entry.version} 版` : "") +
      "。" +
      note[entry.state],
    "status",
    source,
  );
}
