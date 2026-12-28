// A consistency check for operator records. It neither creates nor authenticates evidence.
interface Pair {
  kind: "opening" | "reminder" | "reply";
  mac: string;
  service: string;
  generation: number;
  profile: string;
  quietMs: number;
}
export interface FieldRecord extends Omit<Pair, "quietMs"> {
  parts: number;
  complete: boolean;
  source: "field" | "rehearsal";
  writerCount: number;
  listenerCount: number;
  sleep: [number, number];
  lastInbound: number;
  quietFrom: number;
  trigger: number;
  primary: string;
  body: string;
  submissions: {
    key: string;
    message: string;
    at: number;
    state: "unknown" | "accepted" | "rejected";
    receipt: string;
  }[];
  seen: { message: string; digest: string; at: number; by: "owner" | "adapter" }[];
  followUp: number;
  correction: number;
  firstSync: number;
  secondSync: number;
  extra: number;
  rings: number;
  sameOrder: boolean;
  correctionApplied: boolean;
  rollback: string;
  evidence?: string;
  value?: boolean;
  timing?: boolean;
}
function ordered(...xs: number[]) {
  return xs.every((x, i) => Number.isSafeInteger(x) && x > 0 && (i === 0 || x > xs[i - 1]));
}
const present = (s: unknown) => typeof s === "string" && s.trim().length > 0;
export function checkField(expected: Pair, r: FieldRecord): string[] {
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
    ![r.mac, r.service].every((x) => /^[0-9a-f]{40}$/.test(x)) ||
    !Number.isSafeInteger(r.generation) ||
    r.generation < 1 ||
    r.generation !== expected.generation
  )
    gaps.push("candidate");
  if (r.writerCount !== 1 || r.listenerCount !== 1) gaps.push("ownership");
  const [start, end] = r.sleep ?? [];
  if (
    !ordered(start, r.trigger, end) ||
    !(r.kind === "reply"
      ? ordered(start, r.lastInbound, r.trigger)
      : ordered(r.lastInbound, r.quietFrom, r.trigger) &&
        r.trigger - r.quietFrom >= expected.quietMs)
  )
    gaps.push("sleep or silence");
  const parts = r.submissions;
  const receipt = r.seen?.[0];
  if (
    !present(r.primary) ||
    !present(r.body) ||
    !parts?.length ||
    r.parts !== parts.length ||
    r.complete !== true ||
    new Set(parts.map((x) => x.key)).size !== parts.length ||
    parts.some(
      (x) =>
        !present(x.key) ||
        !present(x.receipt) ||
        x.message !== r.primary ||
        x.state !== "accepted" ||
        !ordered(r.trigger, x.at, receipt?.at),
    )
  )
    gaps.push("submission");
  if (
    r.seen?.length !== 1 ||
    !receipt ||
    receipt.by !== "owner" ||
    receipt.message !== r.primary ||
    receipt.digest !== r.body ||
    !ordered(r.trigger, receipt.at, r.followUp, r.correction, end)
  )
    gaps.push("owner receipt");
  if (
    !ordered(end, r.firstSync, r.secondSync) ||
    r.extra !== 0 ||
    r.rings !== 0 ||
    r.sameOrder !== true ||
    r.correctionApplied !== true
  )
    gaps.push("reconciliation");
  if (!present(r.rollback)) gaps.push("rollback");
  if (r.kind === "opening") {
    if (!present(r.evidence)) gaps.push("source");
    if (r.value !== true) gaps.push("value");
    if (r.timing !== true) gaps.push("timing");
  }
  return gaps;
}
