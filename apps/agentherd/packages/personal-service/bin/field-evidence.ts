// A consistency check for operator records. It neither creates nor authenticates evidence.
export interface FieldExpectation {
  trial: string;
  windowFrom: number;
  windowUntil: number;
  primary: string;
  body: string;
  parts: number;
  before: number;
  through: number;
  kind: "opening" | "reminder" | "reply";
  mac: string;
  service: string;
  generation: number;
  profile: string;
  quietMs: number;
  rollback: string;
  evidence?: string;
}
interface Origin {
  trial: string;
  source: "field" | "rehearsal";
}
export interface FieldRecord
  extends Omit<FieldExpectation, "quietMs" | "windowFrom" | "windowUntil" | "evidence">,
    Origin {
  complete: boolean;
  clock: "wall" | "virtual";
  sleepSource: "device" | "simulated";
  writerCount: number;
  listenerCount: number;
  sleep: [number, number];
  lastInbound: number;
  quietFrom: number;
  trigger: number;
  submissions: (Origin & {
    part: number;
    key: string;
    message: string;
    at: number;
    state: "unknown" | "accepted" | "rejected";
    receipt: string;
  })[];
  seen: (Origin & { message: string; digest: string; at: number; by: "owner" | "adapter" })[];
  followUp: number;
  correction: number;
  firstSync: number;
  firstAdded: number;
  secondSync: number;
  extra: number;
  rings: number;
  sameOrder: boolean;
  correctionApplied: boolean;
  rollbackVerified: boolean;
  discovery?: Origin & {
    reference: string;
    at: number;
    method: "autonomous" | "preset";
    ownerRelated: boolean;
  };
  value?: boolean;
  timing?: boolean;
}
function ordered(...xs: number[]) {
  return xs.every((x, i) => Number.isSafeInteger(x) && x > 0 && (i === 0 || x > xs[i - 1]));
}
const present = (s: unknown) => typeof s === "string" && s.trim().length > 0;
const record = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
function observed(r: FieldRecord, item: Origin) {
  return record(item) && item.source === "field" && item.trial === r.trial;
}
function fragments(r: FieldRecord, seenAt: number) {
  const parts = r.submissions;
  if (!Array.isArray(parts) || !parts.length || r.parts !== parts.length || r.complete !== true)
    return false;
  const keys = new Set<string>();
  const receipts = new Set<string>();
  let previous = r.trigger;
  for (const [index, part] of parts.entries()) {
    if (
      !observed(r, part) ||
      part.part !== index ||
      !present(part.key) ||
      !present(part.receipt) ||
      part.message !== r.primary ||
      part.state !== "accepted" ||
      !ordered(r.trigger, part.at, seenAt) ||
      part.at < previous ||
      keys.has(part.key.trim()) ||
      receipts.has(part.receipt.trim())
    )
      return false;
    keys.add(part.key.trim());
    receipts.add(part.receipt.trim());
    previous = part.at;
  }
  return true;
}
export function checkField(expected: FieldExpectation, r: FieldRecord): string[] {
  if (!record(expected) || !record(r)) return ["record"];
  const gaps: string[] = [];
  if (
    r.source !== "field" ||
    !present(r.profile) ||
    r.profile !== expected.profile ||
    !Number.isSafeInteger(expected.quietMs) ||
    (r.kind === "reply" ? expected.quietMs !== 0 : expected.quietMs <= 0) ||
    !["reply", "opening", "reminder"].includes(r.kind) ||
    r.kind !== expected.kind ||
    r.mac !== expected.mac ||
    r.service !== expected.service ||
    ![r.mac, r.service].every((x) => typeof x === "string" && /^[0-9a-f]{40}$/.test(x)) ||
    !Number.isSafeInteger(r.generation) ||
    r.generation < 1 ||
    r.generation !== expected.generation
  )
    gaps.push("candidate");
  if (r.writerCount !== 1 || r.listenerCount !== 1) gaps.push("ownership");
  const [start, end] = Array.isArray(r.sleep) && r.sleep.length === 2 ? r.sleep : [NaN, NaN];
  if (
    !present(r.trial) ||
    r.trial !== expected.trial ||
    !ordered(expected.windowFrom, expected.windowUntil) ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(r.secondSync) ||
    !(expected.windowFrom <= start && r.secondSync <= expected.windowUntil) ||
    !present(r.primary) ||
    r.primary !== expected.primary ||
    !present(r.body) ||
    r.body !== expected.body ||
    r.parts !== expected.parts
  )
    gaps.push("trial");
  if (
    r.clock !== "wall" ||
    r.sleepSource !== "device" ||
    !ordered(start, r.trigger, end) ||
    !(r.kind === "reply"
      ? ordered(start, r.lastInbound, r.trigger)
      : ordered(r.lastInbound, start) &&
        ordered(r.quietFrom, r.trigger) &&
        Number.isSafeInteger(expected.windowFrom) &&
        r.quietFrom >= expected.windowFrom &&
        r.quietFrom >= r.lastInbound &&
        r.trigger - r.quietFrom >= expected.quietMs)
  )
    gaps.push("sleep or silence");
  const receipt = Array.isArray(r.seen) && r.seen.length === 1 ? r.seen[0] : undefined;
  if (!fragments(r, receipt?.at ?? NaN)) gaps.push("submission");
  if (
    !receipt ||
    !observed(r, receipt) ||
    receipt.by !== "owner" ||
    receipt.message !== r.primary ||
    receipt.digest !== r.body ||
    !ordered(r.trigger, receipt.at, r.followUp, r.correction, end)
  )
    gaps.push("owner receipt");
  if (
    !ordered(end, r.firstSync, r.secondSync) ||
    !Number.isSafeInteger(r.before) ||
    r.before < 0 ||
    r.before !== expected.before ||
    !Number.isSafeInteger(r.through) ||
    // The primary, follow-up and correction must all fit. A reply also needs its request.
    r.through - r.before < (r.kind === "reply" ? 4 : 3) ||
    r.through !== expected.through ||
    r.firstAdded !== r.through - r.before ||
    r.extra !== 0 ||
    r.rings !== 0 ||
    r.sameOrder !== true ||
    r.correctionApplied !== true
  )
    gaps.push("reconciliation");
  if (!present(r.rollback) || r.rollback !== expected.rollback || r.rollbackVerified !== true)
    gaps.push("rollback");
  if (r.kind === "opening") {
    const d = r.discovery;
    if (
      !d ||
      !observed(r, d) ||
      !present(d.reference) ||
      d.reference !== expected.evidence ||
      d.method !== "autonomous" ||
      d.ownerRelated !== true ||
      !Number.isSafeInteger(d.at) ||
      d.at < expected.windowFrom ||
      d.at > r.trigger
    )
      gaps.push("source");
    if (r.value !== true) gaps.push("value");
    if (r.timing !== true) gaps.push("timing");
  }
  return gaps;
}
