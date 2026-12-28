import { digest, type PersonalStore } from "./store.ts";

export const minute = 60_000;
export const day = 24 * 60 * minute;
export const freshness = 30 * minute;

export function calendar(zone: string) {
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (at: number) => format.format(at);
}

/** The renderer can report activity, never a draft or a timestamp of its choosing. */
export class Presence {
  private store: PersonalStore;
  private devices = new Map<string, { owner: string; until: number }>();
  readonly date: (at: number) => string;
  constructor(store: PersonalStore, zone: string) {
    this.store = store;
    this.date = calendar(zone);
    store.db.exec(`CREATE TABLE IF NOT EXISTS personal_openings (
      owner TEXT NOT NULL, localDay TEXT NOT NULL, message TEXT NOT NULL,
      family TEXT NOT NULL, at INTEGER NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY(owner,localDay), UNIQUE(owner,message));
      CREATE TABLE IF NOT EXISTS personal_presence (owner TEXT PRIMARY KEY,typingUntil INTEGER NOT NULL)`);
  }
  typing(owner: string, active = true) {
    this.store.head(owner);
    this.store.db
      .prepare(`INSERT INTO personal_presence(owner,typingUntil) VALUES(?,?)
      ON CONFLICT(owner) DO UPDATE SET typingUntil=excluded.typingUntil`)
      .run(owner, active ? this.store.now() + 30_000 : 0);
  }
  /** Keep a lease per authenticated device in memory. One idle tab cannot clear another. */
  device(owner: string, id: string, active: boolean) {
    if (active) this.devices.set(id, { owner, until: this.store.now() + 30_000 });
    else this.devices.delete(id);
  }
  private editing(owner: string) {
    for (const [id, lease] of this.devices) {
      if (
        lease.until <= this.store.now() ||
        !this.store.db
          .prepare("SELECT 1 FROM personal_devices WHERE owner=? AND device=?")
          .get(lease.owner, id)
      ) {
        this.devices.delete(id);
        continue;
      }
      if (owner === lease.owner) return true;
    }
    return false;
  }
  pending(owner: string) {
    const binding = this.store.binding(owner);
    return !!(
      binding?.recovering ||
      binding?.blocked ||
      this.store.db
        .prepare(
          "SELECT 1 FROM personal_inbox WHERE owner=? AND status IN ('pending','held','processing') LIMIT 1",
        )
        .get(owner)
    );
  }
  idle(owner: string, except = "") {
    const now = this.store.now();
    if (
      this.pending(owner) ||
      this.editing(owner) ||
      this.store.db
        .prepare("SELECT 1 FROM personal_presence WHERE owner=? AND typingUntil>?")
        .get(owner, now)
    )
      return false;
    return !this.store.db
      .prepare(`SELECT 1 FROM personal_messages WHERE owner=? AND source!='history'
      AND id!=? AND at>? LIMIT 1`)
      .get(owner, except, now - 10 * minute);
  }
  available(owner: string, family: string) {
    const now = this.store.now();
    if (!this.idle(owner)) return false;
    return !this.store.db
      .prepare(`SELECT 1 FROM personal_openings AS o WHERE o.owner=? AND (o.localDay=?
      OR (o.at>? AND o.family=? AND NOT EXISTS(SELECT 1 FROM personal_messages AS reply
        WHERE reply.owner=o.owner AND reply.role='owner' AND reply.source IN ('desktop','weixin')
          AND reply.kind='chat' AND reply.replyTo=o.message AND reply.seq>o.seq))) LIMIT 1`)
      .get(owner, this.date(now), now - 2 * day, digest(family));
  }
  /** Call in the transaction that publishes the message. The day slot survives a topic deletion. */
  claim(owner: string, family: string, message: string, seq: number) {
    const at = this.store.now();
    this.store.db
      .prepare(
        "INSERT INTO personal_openings(owner,localDay,message,family,at,seq) VALUES(?,?,?,?,?,?)",
      )
      .run(owner, this.date(at), message, digest(family), at, seq);
  }
}
