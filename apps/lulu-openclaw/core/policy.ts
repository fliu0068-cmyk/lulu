import { createHash } from "node:crypto";
import { toUSVString } from "node:util";
import { ownerSpan } from "./owner-span.ts";
import type { Change, Original, Persona, Policy, Turn } from "./types.ts";

export const minute = 60_000;
export const day = 1_440 * minute;

export function digest(...items: (string | number)[]) {
  return createHash("sha256").update(JSON.stringify(items)).digest("hex");
}

export function labelKey(topic: string) {
  return digest("interest", topic.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase());
}

export function time(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

const defaults: Policy = {
  updates: true, followups: true, social: false, timeZone: "Asia/Shanghai",
  quietStart: 22, quietEnd: 8, dailyLimit: 2, idleMs: 10 * minute,
  cooldownMs: 3 * 60 * minute, reviewIntervalMs: 60 * minute,
  socialCooldownMs: day, maxSourceAgeMs: 30 * minute, timeoutMs: minute,
};

export function policy(options: Partial<Policy> = {}): Readonly<Policy> {
  const p = { ...defaults, ...options };
  if (Object.keys(options).some((key) => !Object.hasOwn(defaults, key)) ||
      ![p.social, p.updates, p.followups].every((v) => typeof v === "boolean") ||
      typeof p.timeZone !== "string" || !p.timeZone.trim() ||
      ![p.quietStart, p.quietEnd].every((h) => time(h) && h < 24) ||
      !time(p.dailyLimit) || p.dailyLimit > 100 ||
      ![p.idleMs, p.cooldownMs, p.reviewIntervalMs, p.socialCooldownMs,
        p.maxSourceAgeMs, p.timeoutMs].every((n) => time(n) && n <= 365 * day) ||
      !p.reviewIntervalMs || !p.socialCooldownMs || !p.maxSourceAgeMs ||
      !p.timeoutMs || p.timeoutMs > 5 * minute) throw Error("Invalid initiative policy");
  return Object.freeze(p);
}

export function calendar(p: Readonly<Policy>) {
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone: p.timeZone, hourCycle: "h23", hour: "2-digit",
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  return (now: number) => {
    const at = Object.fromEntries(format.formatToParts(now).map(({ type, value }) => [type, value]));
    const hour = Number(at.hour);
    const quiet = p.quietStart <= p.quietEnd
      ? hour >= p.quietStart && hour < p.quietEnd
      : hour >= p.quietStart || hour < p.quietEnd;
    return { date: [at.year, at.month, at.day].join("-"), quiet };
  };
}

// Only short, literal excerpts may cross the persistence/publication boundary.
// The host must still check source authority and what may leave the device.
export function safeText(v: unknown, max: number): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max && v === v.trim() &&
    toUSVString(v) === v && !/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(v) &&
    !/(?:\bBearer\s+\S+|-----BEGIN [\w ]*PRIVATE KEY|(?:secret|token|password|api[_-]?key)\s*["']?\s*[:=]|\b(?:sk-|gh[pous]_|github_pat_|xox[abpr]-)[\w-]{10,})/iu.test(v);
}

function label(s: unknown): s is string {
  return safeText(s, 80) && /^[\p{L}\p{M}\p{N} .+#_&()（）·-]+$/u.test(s) && /[\p{L}\p{N}]/u.test(s);
}

export function checkedPersona(p: Persona): Persona {
  if (!safeText(p.mood, 60) || !Array.isArray(p.interests) || p.interests.length > 12 ||
      !p.interests.every(label) || (p.reflection !== "" && !safeText(p.reflection, 480))) {
    throw Error("Invalid initiative persona");
  }
  return { mood: p.mood, interests: [...new Set(p.interests)], reflection: p.reflection };
}

export function admissible(turn: Turn, owner: string, sessionKey: string, now: number) {
  return turn?.source === "owner" && turn.owner === owner && turn.sessionKey === sessionKey &&
    safeText(turn.id, 512) && time(turn.at) && turn.at <= now + minute &&
    typeof turn.text === "string" && !!turn.text.trim() && Buffer.byteLength(turn.text) <= 128 * 1024 &&
    toUSVString(turn.text) === turn.text;
}

const actions = new Set(["watch", "followup", "correct", "pause", "stop", "forget", "resume"]);

export function validChanges(turn: Turn, changes: readonly Change[]) {
  if (!Array.isArray(changes) || changes.length > 16) return false;
  const touched = new Set<string>();
  for (const c of changes) {
    if (!c || !actions.has(c.action) || !label(c.topic) || !safeText(c.excerpt, 400)) return false;
    const start = turn.text.indexOf(c.excerpt);
    if (start < 0 || start !== turn.text.lastIndexOf(c.excerpt) ||
        !ownerSpan(turn.text, [start, start + c.excerpt.length])) return false;
    const expanding = ["watch", "followup", "correct"].includes(c.action);
    if ((expanding || c.action === "resume") && !c.excerpt.includes(c.topic)) return false;
    if (c.action === "correct" ? !label(c.previous) : c.previous !== undefined) return false;
    if (c.until !== undefined && (!time(c.until) || c.until <= turn.at)) return false;
    if (c.dueAt !== undefined && (!time(c.dueAt) || c.dueAt < turn.at ||
        c.dueAt >= (c.until ?? turn.at + (c.action === "followup" ? 3 : 14) * day))) return false;
    if (!expanding && (c.dueAt !== undefined || c.until !== undefined)) return false;
    const key = labelKey(c.topic);
    if (touched.has(key)) return false;
    touched.add(key);
    if (c.previous !== undefined && labelKey(c.previous) !== key) {
      if (touched.has(labelKey(c.previous))) return false;
      touched.add(labelKey(c.previous));
    }
  }
  return true;
}

export function original(o: Original | null, now: number, maxAge: number, earliest = 0): Original | null {
  if (!o || !safeText(o.title, 320) || !safeText(o.version, 256) || !safeText(o.excerpt, 2_000) ||
      !time(o.fetchedAt) || o.fetchedAt > now || o.fetchedAt < Math.max(earliest, now - maxAge) ||
      !safeText(o.url, 1_024) || !/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9/_~.%-]+$/u.test(o.url)) return null;
  let parsed: URL;
  try { parsed = new URL(o.url); } catch { return null; }
  const parts = parsed.hostname.split(".");
  const tld = parts.at(-1) ?? "";
  if (parsed.href !== o.url || parts.length < 2 || !/^[a-z]{2,}$/u.test(tld) ||
      ["internal", "local", "localhost", "home", "arpa", "lan", "onion", "invalid"].includes(tld) ||
      !parts.every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part))) return null;
  return { url: o.url, title: o.title, version: o.version, excerpt: o.excerpt, fetchedAt: o.fetchedAt };
}
