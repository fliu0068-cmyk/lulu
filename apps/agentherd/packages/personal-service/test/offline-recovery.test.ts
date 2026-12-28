import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test as baseTest, expect, vi } from "vitest";
import { addModelUsage } from "../src/host-model.ts";
import { OfflineHandover } from "../src/offline-handover.ts";
import { importOffline, readArchiveHistory, readHerderTurns } from "../src/offline-import.ts";
import { captureArchive, restoreArchive, transferArchive } from "../src/offline-recovery.ts";
import { PersonalService } from "../src/run.ts";
import {
  account,
  owner,
  page,
  prepareAction,
  primary,
  rehearseArchive,
  returned,
  standby,
} from "./migration/rehearsal.ts";
import { file, ref, snapshot } from "./migration/snapshot.ts";

const test = baseTest.extend<{
  fixture: { path: (name: string) => string; service: PersonalService; key: Buffer };
}>({
  fixture: async ({ task }, use) => {
    const root = mkdtempSync(join(tmpdir(), `lulu-archive-${task.id}-`));
    const path = (name: string) => join(root, name);
    const service = new PersonalService({ path: path("source.sqlite") });
    try {
      service.inbox.bind(account, 0);
      service.importHistory(owner, snapshot(owner));
      await use({ path, service, key: randomBytes(32) });
    } finally {
      service.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
});

baseTest(
  "MG01–06: reads two synthetic databases, replays all groups and rolls a large attachment forward and back",
  async () => {
    const result = await rehearseArchive();
    expect(result.replayProviderCalls).toBe(0);
    expect(result.attachmentBytes).toBeGreaterThan(16 * 1024 * 1024);
    expect(result.loaded.differences).toBe(0);
    expect(result.verifiedBeforeResume).toBe(2);
    expect(result.preservedActionStates).toEqual(["accepted", "cancelled", "cancelled", "unknown"]);
    expect(result.archive).toHaveLength(4);
    expect(result.validatedOldAndNewVersions).toEqual([1, 2]);
    expect(
      result.transitions.filter((row) => row.phase === "active").map((row) => row.term),
    ).toEqual([1, 2, 3]);
  },
  20000,
);

test("requires the exact latest independent checkpoint including receipt evidence", async ({
  fixture,
}) => {
  const { path, service: s, key } = fixture;
  const first = await captureArchive(s.store, owner, path("base"), key);
  s.inbox.desktop(owner, "stop", "stop", undefined, true);
  const second = await captureArchive(s.store, owner, path("delta"), key, first);
  s.inbox.receive(page("", "later"));
  const last = await captureArchive(s.store, owner, path("final"), key, second);
  const chain = [first.directory, second.directory, last.directory];
  const target = path("recovered");
  expect(() => restoreArchive(chain, first.checkpoint, target, key)).toThrow("stale");
  expect(() => restoreArchive(chain.slice(0, -1), last.checkpoint, target, key)).toThrow(
    "Incomplete",
  );
  expect(() =>
    restoreArchive(
      [second.directory, first.directory, last.directory],
      last.checkpoint,
      target,
      key,
    ),
  ).toThrow("order");
  expect(() =>
    restoreArchive(
      [first.directory, first.directory, last.directory],
      last.checkpoint,
      target,
      key,
    ),
  ).toThrow("order");
  const altered = structuredClone(last.checkpoint);
  altered.position.receipts = first.checkpoint.position.receipts;
  expect(() => restoreArchive(chain, altered, target, key)).toThrow("checkpoint");
  expect(() => restoreArchive(chain, last.checkpoint, target, randomBytes(32))).toThrow(
    "authentication",
  );
  expect(existsSync(target)).toBe(false);
  const final = restoreArchive(chain, last.checkpoint, target, key);
  expect(final.position.stopped).toBe(s.store.head(owner).stopped);
  expect(statSync(final.path).mode & 0o777).toBe(0o600);
  expect(() => restoreArchive(chain, last.checkpoint, target, key)).toThrow();
});

test("persists only authenticated sealed files and no recovery key in the transport", async ({
  fixture,
}) => {
  const { service: s, path, key } = fixture;
  const point = await captureArchive(s.store, owner, path("base"), key);
  for (const entry of readdirSync(point.directory)) {
    expect(entry).toMatch(/^(?:manifest|[0-9]+)\.sealed$/u);
    const data = readFileSync(join(point.directory, entry));
    expect(data.includes(key)).toBe(false);
    expect(data.includes("SQLite format")).toBe(false);
    expect(data.includes("Please keep this draft.")).toBe(false);
    expect(data.includes(account.sender)).toBe(false);
  }
  const clean = await captureArchive(s.store, owner, path("unchanged"), key, point);
  expect(clean.changedChunks).toBe(0);
  expect(readdirSync(clean.directory)).toEqual(["manifest.sealed"]);
  expect(() =>
    restoreArchive([point.directory, clean.directory], clean.checkpoint, path("copy"), key),
  ).not.toThrow();
});

test("rejects same-size corruption, a missing block and a partial transfer before publication", async ({
  fixture,
}) => {
  const { path, service: s, key } = fixture;
  s.artifacts.save(owner, {
    requestId: "large",
    sourceMessage: s.archive.history(owner)[0].id,
    kind: "attachment",
    title: "large",
    bytes: Buffer.alloc(512 * 1024, 1),
  });
  const base = await captureArchive(s.store, owner, path("base"), key);
  const remote = transferArchive(base, path("remote"), key, { maxChunks: 1 });
  expect(remote.complete).toBe(false);
  expect(() => restoreArchive([remote.directory], base.checkpoint, path("partial"), key)).toThrow();
  const chunk = join(remote.directory, "0.sealed");
  const bytes = readFileSync(chunk);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(chunk, bytes);
  expect(() => transferArchive(base, path("remote"), key, { resume: true })).toThrow(
    "authentication",
  );
  expect(existsSync(join(remote.directory, "manifest.sealed"))).toBe(false);
  const complete = transferArchive(base, path("complete"), key);
  const file = join(complete.directory, "0.sealed");
  const valid = readFileSync(file);
  writeFileSync(file, bytes);
  expect(() => restoreArchive([complete.directory], base.checkpoint, path("damaged"), key)).toThrow(
    "authentication",
  );
  writeFileSync(file, valid);
  unlinkSync(join(complete.directory, "1.sealed"));
  expect(() =>
    restoreArchive([complete.directory], base.checkpoint, path("missing"), key),
  ).toThrow();
  for (const name of ["partial", "damaged", "missing"])
    expect(existsSync(join(path(name), "personal.sqlite"))).toBe(false);
  expect(s.store.binding(owner)?.blocked).toBe(0);
  expect(() => restoreArchive([base.directory], base.checkpoint, path("clean"), key)).not.toThrow();
});

test("does not resume a transfer from a different checkpoint or an occupied directory", async ({
  fixture,
}) => {
  const { path, service: s, key } = fixture;
  const one = await captureArchive(s.store, owner, path("one"), key);
  const two = await captureArchive(s.store, owner, path("two"), key);
  expect(one.checkpoint.manifest).not.toBe(two.checkpoint.manifest);
  transferArchive(one, path("copy"), key);
  expect(() => transferArchive(two, path("copy"), key, { resume: true })).toThrow("checkpoint");
  expect(() => transferArchive(one, path("copy"), key)).toThrow();
  await expect(captureArchive(s.store, owner, path("small-key"), randomBytes(31))).rejects.toThrow(
    "32-byte",
  );
  await expect(captureArchive(s.store, owner, path("wrong"), randomBytes(32), one)).rejects.toThrow(
    "authentication",
  );
});

test("refuses an unverified owner, an unresolved upload, bad links and discarded optional tables", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  await expect(captureArchive(s.store, "another", path("other"), key)).rejects.toThrow("owner");
  const batch = snapshot(owner);
  const original = file("attachment", "missing", Uint8Array.of(1, 2, 3));
  s.importHistory(owner, { ...batch, rows: [{ ...original, bytes: Uint8Array.of(1) }] });
  await expect(captureArchive(s.store, owner, path("pending"), key)).rejects.toThrow("reference");
  s.importHistory(owner, { ...batch, rows: [original] });
  addModelUsage(s.store.db);
  s.store.db.prepare("INSERT INTO personal_model_usage VALUES(?,7)").run(owner);
  const base = await captureArchive(s.store, owner, path("ok"), key);
  s.store.db.prepare("UPDATE personal_model_usage SET attempts=5 WHERE owner=?").run(owner);
  await expect(captureArchive(s.store, owner, path("counter"), key, base)).rejects.toThrow(
    "backwards",
  );
  s.store.db.exec("DROP TABLE personal_model_usage");
  await expect(captureArchive(s.store, owner, path("dropped"), key, base)).rejects.toThrow(
    "module",
  );
  s.store.db.exec("UPDATE personal_messages SET text='Changed' WHERE seq=1");
  await expect(captureArchive(s.store, owner, path("projection"), key)).rejects.toThrow(
    "projection",
  );
  const originalText = s.archive.history(owner)[0].text;
  s.store.db.prepare("UPDATE personal_messages SET text=? WHERE seq=1").run(originalText);
  s.store.db.exec("DELETE FROM personal_original_refs");
  await expect(captureArchive(s.store, owner, path("links"), key)).rejects.toThrow("link");
  s.store.db.exec("CREATE TABLE unsupported(data TEXT)");
  await expect(captureArchive(s.store, owner, path("unknown"), key)).rejects.toThrow("schema");
});

test("rejects a changed binding or a mixed-owner snapshot and never recognizes a later account as the source", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const base = await captureArchive(s.store, owner, path("one"), key);
  s.inbox.bind({ ...account, generation: 2 }, 0);
  await expect(captureArchive(s.store, owner, path("changed"), key, base)).rejects.toThrow(
    "identity",
  );
  s.store.ensure("another");
  await expect(captureArchive(s.store, owner, path("mixed"), key)).rejects.toThrow("owner");
});

test("revokes old sessions, stops queued work and holds an interrupted submission without retrying it", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const old = s.devices.pair(s.devices.invite(owner));
  const ready = prepareAction(s, "ready");
  const submitting = prepareAction(s, "in-flight");
  s.store.db
    .prepare("UPDATE personal_actions SET state='submitting',started=123 WHERE id=?")
    .run(submitting);
  const base = await captureArchive(s.store, owner, path("base"), key);
  const result = restoreArchive([base.directory], base.checkpoint, path("copy"), key);
  const copy = new PersonalService({ path: result.path });
  try {
    expect(() => copy.devices.identity(old.token)).toThrow("revoked");
    expect(copy.actions.get(owner, ready)).toMatchObject({ state: "cancelled", stopped: true });
    expect(copy.actions.get(owner, submitting)).toMatchObject({ state: "unknown", started: 123 });
    const provider = vi.fn(async () => ({ state: "accepted" as const }));
    await copy.actions.submit(owner, submitting, provider);
    await copy.actions.submit(owner, ready, provider);
    await copy.delivery.flush(account, { available: () => true, send: provider });
    expect(provider).not.toHaveBeenCalled();
    expect(copy.inbox.binding(owner)).toMatchObject({ blocked: 1, recovering: 1 });
    expect(s.actions.get(owner, ready).state).toBe("ready");
    expect(s.devices.identity(old.token)).toMatchObject({ ownerId: owner });
  } finally {
    copy.close();
  }
});

test("fences the old term before backup and requires compatible counters, exact account, cursor and a final drain", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  s.inbox.receive(page("", "cursor"));
  const holder = new OfflineHandover(s, account, 42);
  try {
    expect(() => new OfflineHandover(s, account, 42)).toThrow("Ineligible");
    const pending = holder.pause(primary, path("point"), key);
    expect(() => holder.stop(primary, "late")).toThrow("suspended");
    await expect(holder.pause(primary, path("invalid"), key)).rejects.toThrow("suspended");
    const point = await pending;
    const last = page("cursor", "drain");
    const request = {
      lease: standby,
      chain: [point.directory],
      key,
      directory: path("new"),
      readerMax: 42,
      pages: [last],
    };
    expect(() => holder.takeOver({ ...request, lease: returned })).toThrow("term");
    expect(() => holder.takeOver({ ...request, readerMax: 41 })).toThrow("cumulative");
    expect(() => holder.takeOver({ ...request, pages: [] })).toThrow("drain");
    for (const patch of [
      { sender: "other" },
      { bot: "other" },
      { owner: "other" },
      { generation: 2 },
      { continuous: false },
      { previous: "gap" },
      { more: true },
    ])
      expect(() => holder.takeOver({ ...request, pages: [{ ...last, ...patch }] })).toThrow(
        "mismatch",
      );
    expect(holder.transitions.map((event) => event.phase)).toEqual(["active", "paused"]);
    expect(existsSync(path("new"))).toBe(false);
    holder.takeOver(request);
    expect(() => holder.takeOver(request)).toThrow("term");
    expect(() => holder.stop(primary, "revived")).toThrow("Stale");
    expect(holder.status(standby).position.sequence).toBe(point.checkpoint.position.sequence);
    expect(holder.transitions.map((event) => event.phase)).toEqual([
      "active",
      "paused",
      "draining",
      "active",
    ]);
    const post = holder.stop(standby, "new-stop");
    expect(post).toBeGreaterThan(0);
    const next = await holder.pause(standby, path("reverse"), key);
    const back = {
      ...request,
      lease: returned,
      chain: [point.directory, next.directory],
      directory: path("back"),
      pages: [page("drain", "back")],
    };
    expect(() => holder.takeOver({ ...back, chain: [point.directory] })).toThrow("Incomplete");
    expect(() => holder.takeOver({ ...back, readerMax: 6 })).toThrow("cumulative");
    expect(holder.takeOver(back).after.stopped).toBe(post);
    expect(() => holder.stop(standby, "revived")).toThrow("Stale");
  } finally {
    holder.close();
  }
});

test("reads distinct old IDs and editions in one read transaction and blocks gaps before writing any target", ({
  fixture,
}) => {
  const { service: s } = fixture;
  const profile = snapshot(owner).profile;
  const target = new PersonalService({ path: ":memory:" });
  try {
    expect(() => readArchiveHistory(s.store.db, owner, profile)).toThrow("query-only");
    s.store.db.exec("PRAGMA query_only=ON");
    const before = s.store.db.prepare("SELECT total_changes() AS changes").get();
    const batch = readArchiveHistory(s.store.db, owner, profile);
    expect(() => readArchiveHistory(s.store.db, "wrong", profile)).toThrow("owner");
    expect(s.store.db.prepare("SELECT total_changes() AS changes").get()).toEqual(before);
    expect(s.store.db.isTransaction).toBe(false);
    const incomplete = {
      ...batch,
      rows: [{ ...ref("attachment", "no-git"), at: 2, title: "path only" }],
    };
    expect(() => importOffline(target, owner, [incomplete])).toThrow("gaps");
    expect(() => importOffline(target, owner, [{ ...batch, verifiedOwner: undefined }])).toThrow(
      "gaps",
    );
    expect(() =>
      importOffline(target, owner, [
        batch,
        { ...batch, rows: [{ ...ref("message", "M1"), at: 10, role: "owner", text: "Conflict" }] },
      ]),
    ).toThrow("gaps");
    expect(target.store.db.prepare("SELECT count(*) AS n FROM pi_records").get()?.n).toBe(0);
    const result = importOffline(target, owner, [{ ...batch, rows: [...batch.rows].reverse() }]);
    expect(result.replay).toEqual([{ records: 0, messages: 0, versions: 0 }]);
    expect(() => importOffline(target, owner, [batch])).toThrow("empty");
  } finally {
    target.close();
  }
});

baseTest(
  "an unbound legacy profile cannot acquire the active owner or turn archived events into conversation",
  () => {
    const source = new DatabaseSync(":memory:");
    try {
      source.exec(`CREATE TABLE herder_turns(id INTEGER PRIMARY KEY,at TEXT,role TEXT,text TEXT);
      INSERT INTO herder_turns VALUES (1,'2026-06-01T00:00:00Z','event','Archived only');
      PRAGMA query_only=ON`);
      const batch = readHerderTurns(source, { profile: "unbound", binding: 0 });
      expect(batch.verifiedOwner).toBeUndefined();
      expect(batch.rows[0]).toMatchObject({ type: "trace" });
      source.exec(
        "PRAGMA query_only=OFF; UPDATE herder_turns SET role='unsupported'; PRAGMA query_only=ON",
      );
      expect(() => readHerderTurns(source, { profile: "unbound", binding: 0 })).toThrow(
        "Unsupported",
      );
      expect(source.isTransaction).toBe(false);
    } finally {
      source.close();
    }
  },
);

test("a later snapshot cannot rewind a sent result or silently replace a dedup key", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const accepted = prepareAction(s, "sent");
  await s.actions.submit(owner, accepted, async () => ({ state: "accepted", receipt: "checked" }));
  const first = await captureArchive(s.store, owner, path("base"), key);
  const receipt = s.store.db.prepare("UPDATE personal_actions SET receipt=? WHERE id=?");
  receipt.run("different", accepted);
  await expect(captureArchive(s.store, owner, path("altered"), key, first)).rejects.toThrow(
    "receipt lost",
  );
  receipt.run("checked", accepted);
  s.store.db.exec("UPDATE personal_messages SET eventKey='other' WHERE seq=1");
  await expect(captureArchive(s.store, owner, path("key"), key, first)).rejects.toThrow("history");
});

test("a delta cannot silently rewrite an earlier desktop body, version, timestamp or link", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const m = s.inbox.desktop(owner, "stable", "same day");
  if (!m) throw Error("Missing test input");
  const before = await captureArchive(s.store, owner, path("original"), key);
  for (const [i, sql] of [
    "text='same DAY'",
    "version=version+1",
    "at=at+1",
    "kind='status'",
    "replyTo=(SELECT id FROM personal_messages WHERE seq=1)",
    "kind='deleted',text='',version=version+1",
  ].entries()) {
    s.store.db.prepare(`UPDATE personal_messages SET ${sql} WHERE id=?`).run(m.id);
    await expect(captureArchive(s.store, owner, path(`rewrite-${i}`), key, before)).rejects.toThrow(
      "history",
    );
    s.store.db
      .prepare(
        "UPDATE personal_messages SET text=?,version=?,at=?,kind='chat',replyTo=NULL WHERE id=?",
      )
      .run(m.text, m.version, m.at, m.id);
  }
});

test("an independent published edition cannot disappear even with its request and publication rows", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const draft = s.artifacts.save(owner, {
    requestId: "loose",
    sourceMessage: s.archive.history(owner)[0].id,
    title: "Loose draft",
    kind: "document",
    bytes: Buffer.from("Original"),
  });
  const before = await captureArchive(s.store, owner, path("original"), key);
  s.store.db.prepare("DELETE FROM pa_versions WHERE artifact=?").run(draft.artifactId);
  s.store.db.prepare("DELETE FROM pa_uploads WHERE request='loose'").run();
  s.store.db.prepare("DELETE FROM personal_publications WHERE artifact=?").run(draft.artifactId);
  await expect(captureArchive(s.store, owner, path("missing"), key, before)).rejects.toThrow(
    "original",
  );
});

test("an existing edition cannot be rewritten with matching replacement metadata and bytes", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const draft = s.artifacts.save(owner, {
    requestId: "loose",
    sourceMessage: s.archive.history(owner)[0].id,
    title: "Loose draft",
    kind: "document",
    bytes: Buffer.from("Original"),
  });
  const before = await captureArchive(s.store, owner, path("original"), key);
  const replacement = file("document", "example", Buffer.from("Modified"));
  s.store.db
    .prepare("UPDATE pa_versions SET bytes=?,meta=json_set(meta,'$.digest',?) WHERE artifact=?")
    .run(Buffer.from("Modified"), replacement.digest ?? "", draft.artifactId);
  s.store.db
    .prepare("UPDATE pa_uploads SET plan=json_set(plan,'$.digest',?) WHERE request='loose'")
    .run(replacement.digest ?? "");
  expect(Buffer.from(s.artifacts.read(owner, draft.artifactId, 1)?.bytes ?? []).toString()).toBe(
    "Modified",
  );
  await expect(captureArchive(s.store, owner, path("rewrite"), key, before)).rejects.toThrow(
    "original",
  );
});

test("a real deletion event and an artifact retirement permit legal deltas alongside later versions", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const m = s.inbox.desktop(owner, "gone", "withdraw me");
  if (!m) throw Error("Missing test input");
  const input = {
    requestId: "draft",
    sourceMessage: s.archive.history(owner)[0].id,
    title: "Unrelated draft",
    kind: "document" as const,
    bytes: Buffer.from("One"),
  };
  const draft = s.artifacts.save(owner, input);
  const retired = s.artifacts.save(owner, { ...input, requestId: "retired" });
  const before = await captureArchive(s.store, owner, path("base"), key);
  s.timeline.append(owner, {
    eventKey: "delete",
    source: "desktop",
    role: "owner",
    kind: "deleted",
    text: "",
    replyTo: m.id,
  });
  s.artifacts.retire(owner, retired.artifactId);
  const newer = s.artifacts.save(owner, {
    ...input,
    requestId: "edit",
    artifactId: draft.artifactId,
    baseVersion: 1,
    bytes: Buffer.from("Two"),
  });
  const archive = snapshot(owner);
  s.importHistory(owner, {
    ...archive,
    position: 2,
    rows: [{ ...ref("message", "M1"), at: 400, deleted: true }],
  });
  const after = await captureArchive(s.store, owner, path("delta"), key, before);
  const restored = restoreArchive(
    [before.directory, after.directory],
    after.checkpoint,
    path("copy"),
    key,
  );
  const copy = new PersonalService({ path: restored.path });
  try {
    expect(copy.timeline.get(owner, m.id)).toMatchObject({ kind: "deleted", text: "", version: 2 });
    expect(copy.artifacts.read(owner, retired.artifactId, 1)).toBeUndefined();
    expect(copy.artifacts.read(owner, draft.artifactId, 1)?.length).toBe(3);
    expect(copy.artifacts.read(owner, draft.artifactId, newer.version)?.digest).toBe(newer.digest);
  } finally {
    copy.close();
  }
});

test("pause must observe a rejection committed while the writer is settling", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const input = s.inbox.desktop(owner, "message", "request");
  if (!input) throw Error("Missing test input");
  const send = vi.fn(async () => ({ state: "unknown" as const }));
  expect(await s.delivery.flush(account, { available: () => true, send })).toBe(1);
  const holder = new OfflineHandover(s, account, 1);
  try {
    const result = s.delivery.reconcile(account, input.id, 0, async () => ({ state: "rejected" }));
    const pause = holder.pause(primary, path("late-rejection"), key);
    expect(await result).toBe("rejected");
    await expect(pause).rejects.toThrow("settled");
    expect(holder.transitions.at(-1)?.phase).toBe("closed");
    expect(() =>
      holder.takeOver({
        lease: standby,
        key,
        chain: [path("late-rejection")],
        directory: path("wrong-switch"),
        readerMax: 100,
        pages: [page("", "after")],
      }),
    ).toThrow("term");
    expect(() => holder.stop(primary, "old-writer")).toThrow("suspended");
    expect(send).toHaveBeenCalledTimes(1);
    expect(existsSync(path("wrong-switch"))).toBe(false);
    expect(existsSync(join(path("late-rejection"), "manifest.sealed"))).toBe(false);
  } finally {
    holder.close();
  }
});

test("an inbox gap announced during quiescence must not look like the coordinator's own suspension", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const holder = new OfflineHandover(s, account, 0);
  const pending = holder.pause(primary, path("gap"), key);
  s.inbox.receive({ ...page("", "after"), continuous: false });
  await expect(pending).rejects.toThrow("settled");
  expect(holder.transitions.map((e) => e.phase)).toEqual(["active", "closed"]);
  expect(existsSync(path("gap"))).toBe(false);
});

test("a source cannot rewind its import position or fill an older slot after the checkpoint", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const archive = snapshot(owner);
  const high = file("document", "late", Buffer.from("second"), 2);
  s.importHistory(owner, { ...archive, position: 8, rows: [high] });
  const before = await captureArchive(s.store, owner, path("base"), key);
  s.store.db.exec("UPDATE pi_profiles SET position=4");
  await expect(captureArchive(s.store, owner, path("rewind"), key, before)).rejects.toThrow(
    "backwards",
  );
  const low = file("document", "late", Buffer.from("first"), 1);
  s.importHistory(owner, { ...archive, position: 9, rows: [low] });
  await expect(captureArchive(s.store, owner, path("backfill"), key, before)).rejects.toThrow(
    "out of order",
  );
});

test("a rejection already recorded before pause also leaves both writer terms fenced", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const holder = new OfflineHandover(s, account, 0);
  s.inbox.desktop(owner, "message", "request");
  await s.delivery.flush(account, {
    available: () => true,
    send: async () => ({ state: "rejected" }),
  });
  await expect(holder.pause(primary, path("blocked"), key)).rejects.toThrow("settled");
  expect(() => holder.status(primary)).toThrow("suspended");
  expect(() => holder.status(standby)).toThrow("suspended");
  expect(holder.transitions.at(-1)?.phase).toBe("closed");
});
