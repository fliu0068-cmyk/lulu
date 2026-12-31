import { StorageError } from "../store/errors.ts";

/**
 * Deterministic quota-day arithmetic for a locked IANA time zone. No
 * database, clock or locale dependency: callers pass UTC milliseconds and a
 * zone and get local calendar boundaries back.
 */
export const DAY_MS = 86_400_000;

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

export interface DayWindow {
  dayId: string;
  timeZone: string;
  zoneRevision: number;
  startsAt: number;
  endsAt: number;
  transition: boolean;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  const existing = formatters.get(zone);
  if (existing) return existing;
  let created: Intl.DateTimeFormat;
  try {
    created = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      fractionalSecondDigits: 3 as const,
    });
  } catch {
    throw new StorageError("invalid", `Unknown IANA time zone: ${zone}`);
  }
  formatters.set(zone, created);
  return created;
}

export function assertTimeZone(zone: string): void {
  if (typeof zone !== "string" || !zone.trim()) throw new StorageError("invalid", "A non-empty IANA time zone is required");
  formatter(zone);
}

function partsAt(zone: string, at: number): LocalParts {
  const values: Record<string, string> = {};
  for (const part of formatter(zone).formatToParts(new Date(at))) {
    if (part.type !== "literal") values[part.type] = part.value;
  }
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
    millisecond: Number(values.fractionalSecond ?? "0"),
  };
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** Local calendar date (YYYY-MM-DD) in the given zone at a UTC instant. */
export function localDateInZone(zone: string, at: number): string {
  const p = partsAt(zone, at);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}

function dateParts(date: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new StorageError("invalid", `Invalid local date: ${date}`);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

/** Add calendar days to a local YYYY-MM-DD label without zone arithmetic. */
export function addLocalDays(date: string, days: number): string {
  const p = dateParts(date);
  const at = new Date(Date.UTC(p.year, p.month - 1, p.day));
  at.setUTCDate(at.getUTCDate() + days);
  return `${pad(at.getUTCFullYear(), 4)}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
}

function zoneOffsetMs(zone: string, at: number): number {
  const p = partsAt(zone, at);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, p.millisecond);
  return asUtc - at;
}

/**
 * First instant whose local date is `date` (normally local midnight). A DST
 * transition at midnight can move or skip a boundary; a short binary search
 * over UTC milliseconds resolves it without guessing offsets.
 */
export function startOfLocalDate(zone: string, date: string): number {
  const p = dateParts(date);
  const target = Date.UTC(p.year, p.month - 1, p.day, 0, 0, 0, 0);
  let candidate = target - zoneOffsetMs(zone, target);
  candidate = target - zoneOffsetMs(zone, candidate);
  if (localDateInZone(zone, candidate) === date) {
    const local = partsAt(zone, candidate);
    if (local.hour === 0 && local.minute === 0 && local.second === 0 && local.millisecond === 0) return candidate;
  }
  // Fallback: find the first instant at or after the local date label. This
  // also behaves sanely around unusual offset transitions.
  let low = target - 2 * DAY_MS;
  let high = target + 2 * DAY_MS;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (localDateInZone(zone, middle) >= date) high = middle;
    else low = middle + 1;
  }
  if (localDateInZone(zone, low) !== date) {
    throw new StorageError("invalid", `Local date ${date} does not exist in ${zone}`);
  }
  return low;
}

/** First local midnight strictly after `at` in the zone. */
export function nextLocalMidnight(zone: string, at: number): number {
  const nextDate = addLocalDays(localDateInZone(zone, at), 1);
  return startOfLocalDate(zone, nextDate);
}

/** First local midnight at or after `at` in the zone. */
export function localMidnightAtOrAfter(zone: string, at: number): number {
  const date = localDateInZone(zone, at);
  const midnight = startOfLocalDate(zone, date);
  if (midnight >= at) return midnight;
  return startOfLocalDate(zone, addLocalDays(date, 1));
}

/**
 * The normal quota day containing `at`: local midnight to the next local
 * midnight. On DST days this is 23 or 25 hours; `dayId` is always the local
 * date that the day closes on (the date of `endsAt - 1`).
 */
export function quotaDayAt(timeZone: string, zoneRevision: number, at: number): DayWindow {
  const dayId = localDateInZone(timeZone, at);
  const startsAt = startOfLocalDate(timeZone, dayId);
  const endsAt = nextLocalMidnight(timeZone, startsAt);
  return { dayId: localDateInZone(timeZone, endsAt - 1), timeZone, zoneRevision, startsAt, endsAt, transition: false };
}

/**
 * Next day after a closed normal day. `start` is the previous day's end.
 * A transition day starts at the old boundary and ends at the first midnight
 * in the new zone that is at least 24 hours later (C05 rule 4).
 */
export function nextDayWindow(
  timeZone: string,
  zoneRevision: number,
  startsAt: number,
  options: { transition?: boolean } = {},
): DayWindow {
  if (options.transition) {
    const endsAt = localMidnightAtOrAfter(timeZone, startsAt + DAY_MS);
    return { dayId: localDateInZone(timeZone, endsAt - 1), timeZone, zoneRevision, startsAt, endsAt, transition: true };
  }
  const endsAt = nextLocalMidnight(timeZone, startsAt);
  return { dayId: localDateInZone(timeZone, endsAt - 1), timeZone, zoneRevision, startsAt, endsAt, transition: false };
}

export function dayLengthMs(window: DayWindow): number {
  return window.endsAt - window.startsAt;
}
