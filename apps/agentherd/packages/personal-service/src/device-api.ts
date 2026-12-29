import { randomUUID } from "node:crypto";
import { publishedOriginal } from "./artifact-storage.ts";
import type { ArtifactStore, ArtifactVersion, Upload } from "./artifacts.ts";
import type { Inbox } from "./inbox.ts";
import { originalTime } from "./originals.ts";
import { digest, key, nonce, type PersonalStore } from "./store.ts";
import type { Timeline } from "./timeline.ts";
import type { Message } from "./types.ts";

export type ListedOriginal = ArtifactVersion & { savedAt?: number };
export type PendingOriginal = Pick<Upload, "title" | "length" | "kind"> & { received: number };
export type OriginalCatalog = { originals: ListedOriginal[]; pending: PendingOriginal[] };

export interface Identity {
  ownerId: string;
  deviceId: string;
  generation: number;
}
export interface Session extends Identity {
  token: string;
}
export interface DeviceInput {
  requestId: string;
  text: string;
  replyTo?: string;
}
export type DeviceEvent = Message | "revoked" | "offline" | "reconnect";

/** Only the operator has access to pairing, revocation and raw database objects. */
export class DeviceApi {
  private store: PersonalStore;
  private timeline: Timeline;
  private inbox: Inbox;
  private artifacts: ArtifactStore;
  private wake: (owner: string, seq: number) => void;
  private activity?: (device: Identity, active: boolean) => void;
  constructor(
    store: PersonalStore,
    timeline: Timeline,
    inbox: Inbox,
    artifacts: ArtifactStore,
    wake: (owner: string, seq: number) => void,
    activity?: (device: Identity, active: boolean) => void,
  ) {
    this.store = store;
    this.timeline = timeline;
    this.inbox = inbox;
    this.artifacts = artifacts;
    this.wake = wake;
    this.activity = activity;
  }
  invite(owner: string) {
    const secret = nonce();
    this.store.write(() => {
      this.store.ensure(owner);
      this.store.db.prepare("DELETE FROM personal_pairs WHERE expires<=?").run(this.store.now());
      this.store.db
        .prepare("INSERT INTO personal_pairs VALUES(?,?,?)")
        .run(digest(secret), owner, this.store.now() + 120_000);
    });
    return secret;
  }
  pair(invite: string): Session {
    return this.store.write(() => {
      const row = this.store.db
        .prepare("DELETE FROM personal_pairs WHERE token=? AND expires>? RETURNING owner")
        .get(digest(key(invite)), this.store.now());
      if (!row) throw Error("revoked");
      const ownerId = String(row.owner);
      const deviceId = randomUUID();
      const token = nonce();
      const generation = this.store.head(ownerId).generation;
      this.store.db
        .prepare("INSERT INTO personal_devices(token,device,owner,generation) VALUES(?,?,?,?)")
        .run(digest(token), deviceId, ownerId, generation);
      return { ownerId, deviceId, token, generation };
    });
  }
  revoke(owner: string, device: string) {
    return this.store.write(() => {
      const { db } = this.store;
      const exists = db.prepare("SELECT 1 FROM personal_devices WHERE owner=? AND device=?");
      if (!exists.get(owner, device)) return false;
      db.prepare("DELETE FROM personal_devices WHERE owner=? AND device=?").run(owner, device);
      if (exists.get(owner, device)) throw Error("revocation failed");
      this.store.changedFor(owner);
      return true;
    });
  }
  identity(token: string): Identity {
    const row = this.store.db
      .prepare(
        "SELECT owner AS ownerId, device AS deviceId,generation FROM personal_devices WHERE token=?",
      )
      .get(digest(key(token)));
    if (!row) throw Error("revoked");
    return row as unknown as Identity;
  }
  history(token: string, after: number) {
    const { ownerId } = this.identity(token);
    return this.timeline.page(ownerId, after);
  }
  typing(token: string, active: boolean) {
    const device = this.identity(token);
    if (typeof active !== "boolean") throw Error("invalid activity");
    this.activity?.(device, active);
  }
  acknowledge(token: string, after: number, through: number) {
    return this.store.write(() => {
      const { ownerId, deviceId } = this.identity(token);
      if (
        !Number.isSafeInteger(after) ||
        after < 0 ||
        !Number.isSafeInteger(through) ||
        through < after ||
        through > this.store.head(ownerId).seq ||
        through - after > 100
      )
        throw Error("invalid progress");
      const result = this.store.db
        .prepare(`UPDATE personal_devices SET progress=?,synced=?
        WHERE owner=? AND device=? AND progress BETWEEN ? AND ?`)
        .run(through, this.store.now(), ownerId, deviceId, after, through);
      return result.changes === 1;
    });
  }
  progress(token: string) {
    const { deviceId } = this.identity(token);
    return this.store.db
      .prepare("SELECT progress,synced FROM personal_devices WHERE device=?")
      .get(deviceId);
  }
  send(token: string, input: DeviceInput) {
    const { ownerId } = this.identity(token);
    if (typeof input.text !== "string" || !input.text.trim()) throw Error("invalid text");
    if (input.replyTo !== undefined) key(input.replyTo);
    const m = this.inbox.desktop(ownerId, key(input.requestId), input.text, input.replyTo);
    if (m) this.wake(ownerId, m.seq);
    return m;
  }
  stop(token: string, requestId: string) {
    const { ownerId } = this.identity(token);
    const m = this.inbox.desktop(ownerId, key(requestId), "停止", undefined, true);
    if (m) this.wake(ownerId, m.seq);
  }
  read(token: string, artifactId: string, version: number) {
    const { ownerId } = this.identity(token);
    if (!Number.isSafeInteger(version) || version < 1) throw Error("invalid version");
    return this.artifacts.read(ownerId, key(artifactId), version);
  }
  list(token: string) {
    return this.artifacts.list(this.identity(token).ownerId);
  }
  catalog(token: string, verify?: { artifactId: string; version: number }): OriginalCatalog {
    const { ownerId } = this.identity(token);
    if (verify !== undefined && !this.read(token, verify.artifactId, verify.version))
      throw Error("Unavailable original");
    const originals = this.store.db
      .prepare(`SELECT meta, ${originalTime} AS at FROM pa_versions v
      WHERE v.owner=? AND (? IS NULL OR (v.artifact=? AND v.version=?))
      AND ${publishedOriginal}
      AND NOT EXISTS (SELECT 1 FROM pa_retired r WHERE r.owner=v.owner AND r.artifact=v.artifact)
      ORDER BY v.artifact,v.version`)
      .all(ownerId, verify?.artifactId ?? null, verify?.artifactId ?? null, verify?.version ?? null)
      .map((row) => ({
        ...(JSON.parse(String(row.meta)) as ArtifactVersion),
        ...(row.at != null ? { savedAt: Number(row.at) } : {}),
      }));
    if (verify) return { originals, pending: [] };
    // Incomplete objects have no download identity, source text, request key or digest on this route.
    const pending = this.store.db
      .prepare(`SELECT u.plan,u.received FROM pa_uploads u
      WHERE u.owner=? AND NOT EXISTS (SELECT 1 FROM pa_versions v WHERE v.owner=u.owner AND v.request=u.request)
      AND NOT EXISTS (SELECT 1 FROM pa_retired r WHERE r.owner=u.owner AND
        (r.artifact=u.reserved OR r.artifact=json_extract(u.plan,'$.artifactId')))
      AND (json_extract(u.plan,'$.historical') IS NULL OR EXISTS (SELECT 1 FROM pi_records r
        WHERE r.owner=u.owner AND r.object=substr(u.request,8) AND r.deleted=0 AND r.reason='upload-pending'
        AND coalesce(json_extract(r.item,'$.state'),'') NOT IN ('unpublished','withdrawn')))`)
      .all(ownerId)
      .map((row) => {
        const { title, kind, length } = JSON.parse(String(row.plan)) as Upload;
        return { title, kind, length, received: Number(row.received) };
      });
    return { originals, pending };
  }
  watch(token: string, listener: (event: DeviceEvent) => void) {
    const { ownerId } = this.identity(token);
    let after = this.store.head(ownerId).seq;
    const remove = this.store.subscribe((owner) => {
      if (owner !== ownerId) return;
      try {
        this.identity(token);
      } catch {
        remove();
        listener("revoked");
        return;
      }
      const page = this.timeline.page(ownerId, after);
      after = page.latest;
      if (page.messages.length < 100)
        for (const message of page.messages) {
          this.identity(token);
          listener(message);
        }
      else listener("reconnect");
    });
    return remove;
  }
}
