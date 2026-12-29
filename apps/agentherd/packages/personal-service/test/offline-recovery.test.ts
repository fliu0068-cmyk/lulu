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
import { Interests } from "../src/interests.ts";
import { OwnerMemory } from "../src/memory.ts";
import { OfflineHandover } from "../src/offline-handover.ts";
import { importOffline, readArchiveHistory, readHerderTurns } from "../src/offline-import.ts";
import { captureArchive, restoreArchive, transferArchive } from "../src/offline-recovery.ts";
import { installReminders } from "../src/reminders.ts";
import { PersonalService } from "../src/run.ts";
import { digest } from "../src/store.ts";
import { legacyWithdrawals } from "./migration/legacy-withdrawals.ts";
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

test("a late ordinary refusal settles the part without expiring a healthy binding", async ({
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
    const pause = holder.pause(primary, path("settled-refusal"), key);
    expect(await result).toBe("rejected");
    await expect(pause).resolves.toBeDefined();
    expect(holder.transitions.at(-1)?.phase).toBe("paused");
    expect(existsSync(join(path("settled-refusal"), "manifest.sealed"))).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    holder.close();
  }
});

test("pause must observe a confirmed login expiry committed while the writer is settling", async ({
  fixture,
}) => {
  const { service: s, key, path } = fixture;
  const input = s.inbox.desktop(owner, "message", "request");
  if (!input) throw Error("Missing test input");
  const send = vi.fn(async () => ({ state: "unknown" as const }));
  expect(await s.delivery.flush(account, { available: () => true, send })).toBe(1);
  const holder = new OfflineHandover(s, account, 1);
  try {
    const result = s.delivery.reconcile(account, input.id, 0, async () => ({
      state: "rejected",
      credentialExpired: true,
    }));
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

baseTest(
  "cold import refuses configured providers and owner state outside the original archive tables",
  () => {
    const callback = vi.fn(async (): Promise<never> => {
      throw Error("unexpected provider");
    });
    for (const options of [
      { conversation: callback },
      { interpret: callback },
      { reminders: { owner, zone: "UTC", interpret: callback } },
      { memory: { extract: callback } },
    ]) {
      const target = new PersonalService({ path: ":memory:", ...options });
      try {
        expect(() => importOffline(target, owner, [snapshot(owner)])).toThrow("without providers");
        expect(target.store.db.prepare("SELECT 1 FROM personal_owners").get()).toBeUndefined();
      } finally {
        target.close();
      }
    }
    expect(callback).not.toHaveBeenCalled();
    const target = new PersonalService({ path: ":memory:" });
    try {
      new Interests(target.store, target.timeline, "UTC");
      target.store.db
        .prepare("INSERT INTO personal_interest_forgotten VALUES(?,?,?)")
        .run(owner, "prior", 1);
      expect(() => importOffline(target, owner, [snapshot(owner)])).toThrow("empty");
      expect(target.store.db.prepare("SELECT 1 FROM pi_profiles").get()).toBeUndefined();
    } finally {
      target.close();
    }
  },
);

function ownerInput(s: PersonalService, text: string) {
  const input = s.inbox.desktop(owner, text, text);
  if (!input) throw Error("Missing owner input");
  s.inbox.resolve(owner, input.seq, "unrelated");
  return input;
}

test("an encrypted delta cannot remove, retime or reactivate a stopped appointment", async ({
  fixture,
}) => {
  const { service: s, path, key } = fixture;
  const { db } = s.store;
  installReminders(db);
  const input = ownerInput(s, "Notes");
  db.prepare(`INSERT INTO personal_reminders
    (owner,generation,id,revision,source,seq,bodyVersion,start,end,zone,due,occurrence,reviewed)
    VALUES(?,1,?,1,?,?,1,0,5,'UTC',?,?,?)`).run(
    owner,
    input.id,
    input.id,
    input.seq,
    input.at + 60000,
    `${input.id}:1`,
    input.seq,
  );
  const base = await captureArchive(s.store, owner, path("base"), key);
  const pending = restoreArchive([base.directory], base.checkpoint, path("pending"), key);
  const inactive = new DatabaseSync(pending.path, { readOnly: true });
  try {
    expect(inactive.prepare("SELECT reason FROM personal_reminders").get()?.reason).toBe(
      "restored",
    );
  } finally {
    inactive.close();
  }
  const stop = s.inbox.desktop(owner, "stop-reminder", "Stop", undefined, true);
  expect(db.prepare("SELECT reason,cancelledBy FROM personal_reminders").get()).toEqual({
    reason: "stopped",
    cancelledBy: stop?.seq,
  });
  const delta = await captureArchive(s.store, owner, path("delta"), key, base);
  const copy = restoreArchive(
    [base.directory, delta.directory],
    delta.checkpoint,
    path("stopped"),
    key,
  );
  const final = new DatabaseSync(copy.path, { readOnly: true });
  try {
    expect(final.prepare("SELECT reason,cancelledBy FROM personal_reminders").get()).toEqual({
      reason: "stopped",
      cancelledBy: stop?.seq,
    });
  } finally {
    final.close();
  }
  db.exec("UPDATE personal_reminders SET reason=NULL,cancelledBy=NULL");
  await expect(captureArchive(s.store, owner, path("revived"), key, delta)).rejects.toThrow(
    /receipt|control/,
  );
  db.prepare("UPDATE personal_reminders SET reason='stopped',cancelledBy=?,due=due+1").run(
    stop?.seq ?? null,
  );
  await expect(captureArchive(s.store, owner, path("moved"), key, delta)).rejects.toThrow(
    /receipt|control/,
  );
  db.exec("DELETE FROM personal_reminders");
  await expect(captureArchive(s.store, owner, path("lost"), key, delta)).rejects.toThrow(
    /receipt|control/,
  );
});

test("an encrypted recovery retires interrupted memory jobs and rejects lost forget markers", async ({
  fixture,
}) => {
  const { service: s, path, key } = fixture;
  const { db } = s.store;
  const memory = new OwnerMemory(s.store, s.timeline);
  try {
    const input = ownerInput(s, "Nanjing");
    const slot = {
      scope: "home",
      key: "city",
      matter: "location",
      subject: "self" as const,
      reported: false,
    };
    memory.apply(owner, input.id, [{ ...slot, op: "remember", span: [0, 7] }]);
    const forget = ownerInput(s, "Forget my city");
    memory.apply(owner, forget.id, [{ ...slot, op: "forget", span: [0, forget.text.length] }]);
    expect(db.prepare("SELECT 1 FROM personal_memory_markers").get()).toBeDefined();
    db.prepare(`INSERT INTO personal_memory_jobs(owner,seq,version,revision,state,attempts)
      VALUES(?,?,1,'revision','running',1),(?,?,1,'revision','pending',0)`).run(
      owner,
      input.seq,
      owner,
      forget.seq,
    );
    const base = await captureArchive(s.store, owner, path("base"), key);
    const restored = restoreArchive([base.directory], base.checkpoint, path("copy"), key);
    const copy = new PersonalService({ path: restored.path });
    try {
      expect(copy.memory?.status(owner)).toMatchObject({ queued: 2, pending: 0 });
      expect(
        copy.store.db.prepare("SELECT state,attempts FROM personal_memory_jobs ORDER BY seq").all(),
      ).toEqual([
        { state: "discarded", attempts: 1 },
        { state: "discarded", attempts: 0 },
      ]);
      expect(memory.status(owner).pending).toBe(2);
    } finally {
      copy.close();
    }
    const next = ownerInput(s, "Forget again");
    db.prepare("UPDATE personal_memory_markers SET through=?").run(next.seq);
    const delta = await captureArchive(s.store, owner, path("advanced"), key, base);
    db.exec("UPDATE personal_memory_markers SET through=1");
    await expect(captureArchive(s.store, owner, path("rewind"), key, delta)).rejects.toThrow(
      "control",
    );
    db.exec("DELETE FROM personal_memory_markers");
    await expect(captureArchive(s.store, owner, path("lost"), key, delta)).rejects.toThrow(
      "control",
    );
  } finally {
    memory.close();
  }
});

test("an encrypted delta distinguishes a later watch decision from losing an owner stop", async ({
  fixture,
}) => {
  const { service: s, path, key } = fixture;
  const interests = new Interests(s.store, s.timeline, "UTC");
  const original = ownerInput(s, "Watch Rust");
  expect(
    interests.record(owner, original.id, {
      topic: "Rust",
      matter: "edition",
      kind: "watch",
      subject: "self",
      span: [0, original.text.length],
      until: original.at + 600000,
    }),
  ).toBeDefined();
  const stop = ownerInput(s, "Stop Rust");
  expect(interests.change(owner, stop.id, "Rust", { kind: "stop" })?.state).toBe("stopped");
  const base = await captureArchive(s.store, owner, path("base"), key);
  const { db } = s.store;
  db.exec("UPDATE personal_interests SET body=json_set(body,'$.state','active')");
  await expect(captureArchive(s.store, owner, path("lost-stop"), key, base)).rejects.toThrow(
    "control",
  );
  db.exec("UPDATE personal_interests SET body=json_set(body,'$.state','stopped')");
  const stopped = db.prepare("SELECT body FROM personal_interests").get()?.body;
  if (typeof stopped !== "string") throw Error("missing stopped watch");
  const assistant = s.timeline.publish(owner, "later", "An assistant reply");
  const later = ownerInput(s, "An unrelated owner input");
  for (const [name, sequence] of [
    ["assistant", assistant.seq],
    ["stale", later.seq],
  ] as const) {
    db.prepare(
      "UPDATE personal_interests SET body=json_set(body,'$.state','active','$.seq',?)",
    ).run(sequence);
    await expect(captureArchive(s.store, owner, path(name), key, base)).rejects.toThrow("control");
    db.prepare("UPDATE personal_interests SET body=?").run(stopped);
  }
  const resume = ownerInput(s, "Resume Rust");
  expect(interests.change(owner, resume.id, "Rust", { kind: "resume" })?.state).toBe("active");
  const authorized = db.prepare("SELECT body FROM personal_interests").get()?.body;
  if (typeof authorized !== "string") throw Error("missing owner decision");
  for (const [index, change] of [
    { owner: "other" },
    { control: { ...JSON.parse(authorized).control, source: later.id } },
    { control: undefined },
    { mandateSeq: original.seq, resumeSeq: null },
  ].entries()) {
    db.prepare("UPDATE personal_interests SET body=?").run(
      JSON.stringify({ ...JSON.parse(authorized), ...change }),
    );
    await expect(
      captureArchive(s.store, owner, path(`unauthorized-${index}`), key, base),
    ).rejects.toThrow("control");
  }
  db.prepare("UPDATE personal_interests SET body=?").run(authorized);
  const changed = await captureArchive(s.store, owner, path("resumed"), key, base);
  const forget = ownerInput(s, "Forget Rust");
  interests.change(owner, forget.id, "Rust", { kind: "forget" });
  expect(interests.list(owner)).toEqual([]);
  const forgotten = await captureArchive(s.store, owner, path("forgotten"), key, changed);
  db.exec("DELETE FROM personal_interest_forgotten");
  await expect(captureArchive(s.store, owner, path("lost-forget"), key, forgotten)).rejects.toThrow(
    "control",
  );
});

baseTest("a first-seen withdrawal adds no message or original on cold import or replay", () => {
  const target = new PersonalService({ path: ":memory:" });
  try {
    const batch = {
      profile: "cold",
      binding: 1,
      verifiedOwner: owner,
      rows: [
        { ...ref("message", "gone"), at: 2, state: "withdrawn" as const },
        { ...file("document", "gone", Buffer.from("removed")), state: "withdrawn" as const },
        { ...ref("action", "receipt"), at: 3, state: "withdrawn" as const },
      ],
    };
    const loaded = importOffline(target, owner, [batch]);
    expect(loaded.first).toEqual([{ records: 3, versions: 0, messages: 0 }]);
    expect(loaded.replay).toEqual([{ records: 0, versions: 0, messages: 0 }]);
    expect(loaded.counts).toMatchObject({
      messages: 0,
      versions: 0,
      actions: 0,
      deliveries: 0,
      intake: 0,
    });
    expect(target.archive.current(owner, batch.profile, "action", "receipt")?.state).toBe(
      "withdrawn",
    );
    expect(target.archive.current(owner, batch.profile, "message", "gone")).toMatchObject({
      deleted: true,
      state: "withdrawn",
    });
  } finally {
    target.close();
  }
});

baseTest.each([3, 12])(
  "a cold target never materializes %i bytes from a retired upload",
  (size) => {
    const target = new PersonalService({ path: ":memory:" });
    try {
      const original = {
        ...file("attachment", "removed", Buffer.from("abcdefghijkl")),
        sourceMessage: undefined,
      };
      const present = {
        ...snapshot(owner),
        rows: [{ ...original, bytes: original.bytes?.slice(0, size) }],
      };
      const withdrawal = {
        ...present,
        position: 2,
        rows: [{ ...ref("attachment", original.id), at: 22, state: "withdrawn" as const }],
      };
      const source = [present, withdrawal];
      const before = JSON.stringify(source);
      const loaded = importOffline(target, owner, source);
      expect(loaded.counts).toMatchObject({ versions: 0, messages: 0 });
      expect(loaded.first.every((entry) => entry.versions === 0)).toBe(true);
      expect(
        target.store.db
          .prepare(`SELECT (SELECT count(*) FROM pa_uploads) AS uploads,
      (SELECT count(*) FROM pa_parts) AS parts, (SELECT count(*) FROM pa_versions) AS versions`)
          .get(),
      ).toEqual({ uploads: 0, parts: 0, versions: 0 });
      expect(
        target.archive.current(owner, present.profile, "attachment", original.id),
      ).toMatchObject({ deleted: true, state: "withdrawn" });
      expect(JSON.stringify(source)).toBe(before);
    } finally {
      target.close();
    }
  },
);

test("sent content can be withdrawn across a checkpoint while its sent action stays permanent", async ({
  fixture,
}) => {
  const { service: s, path, key } = fixture;
  const message = {
    ...ref("message", "published"),
    role: "assistant" as const,
    text: "delivered draft",
    at: 60,
    state: "sent" as const,
    links: [ref("document", "published")],
  };
  const original = {
    ...file("document", "published", Buffer.from("delivered")),
    sourceMessage: ref("message", "published"),
    state: "sent" as const,
  };
  const receipt = { ...ref("action", "independent"), at: 61, state: "sent" as const };
  const source = { ...snapshot(owner), position: 2, rows: [message, original, receipt] };
  s.importHistory(owner, source);
  const base = await captureArchive(s.store, owner, path("sent"), key);
  s.importHistory(owner, {
    ...source,
    position: 3,
    rows: [
      { ...message, state: "withdrawn" },
      { ...original, state: "withdrawn" },
    ],
  });
  const after = await captureArchive(s.store, owner, path("withdrawn"), key, base);
  const restored = restoreArchive(
    [base.directory, after.directory],
    after.checkpoint,
    path("copy"),
    key,
  );
  const copy = new PersonalService({ path: restored.path });
  try {
    expect(copy.archive.current(owner, source.profile, "action", "independent")).toEqual(receipt);
    expect(copy.timeline.search(owner, "delivered draft", 100)).toEqual([]);
    expect(copy.archive.resolve(owner, source.profile, "document", "published", 1)).toBeUndefined();
  } finally {
    copy.close();
  }
  const replace = s.store.db.prepare(
    "UPDATE pi_records SET item=?,proof=? WHERE type='action' AND source='independent'",
  );
  const altered = JSON.stringify({ ...receipt, state: "unknown" });
  replace.run(altered, digest(altered));
  await expect(captureArchive(s.store, owner, path("changed-action"), key, after)).rejects.toThrow(
    /history rewritten|receipt lost/,
  );
  const saved = JSON.stringify(receipt);
  replace.run(saved, digest(saved));
  s.importHistory(owner, { ...source, position: 4, rows: [{ ...receipt, deleted: true }] });
  await expect(captureArchive(s.store, owner, path("lost-action"), key, after)).rejects.toThrow(
    "receipt lost",
  );
});

test("captures a previously projected legacy withdrawal after opening the upgraded writer", async ({
  fixture,
}) => {
  const { path, key } = fixture;
  const legacy = path("legacy.sqlite");
  const { profile } = legacyWithdrawals(legacy, owner);
  const source = new PersonalService({ path: legacy });
  try {
    source.inbox.bind(account, 0);
    const base = await captureArchive(source.store, owner, path("base"), key);
    const restored = restoreArchive([base.directory], base.checkpoint, path("copy"), key);
    const copy = new PersonalService({ path: restored.path });
    try {
      expect(copy.timeline.search(owner, "hidden", 100)).toEqual([]);
      expect(copy.archive.current(owner, profile, "action", "receipt")?.state).toBe("withdrawn");
      expect(
        copy.archive.audit(owner, profile).filter((row) => row.outcome === "deleted"),
      ).toHaveLength(4);
    } finally {
      copy.close();
    }
  } finally {
    source.close();
  }
});

test("a new watch needs matched admitted evidence and can retain its version on a later quiet control", async ({
  fixture,
}) => {
  const { service: s, path, key } = fixture;
  const interests = new Interests(s.store, s.timeline, "UTC");
  const base = await captureArchive(s.store, owner, path("base"), key);
  const input = ownerInput(s, "Watch Zig");
  const topic = interests.record(owner, input.id, {
    topic: "Zig",
    matter: "release",
    kind: "watch",
    subject: "self",
    span: [0, input.text.length],
    until: input.at + 600000,
  });
  expect(topic).toBeDefined();
  const { db } = s.store;
  db.exec("UPDATE personal_interest_evidence SET version=version+1");
  await expect(captureArchive(s.store, owner, path("wrong-edition"), key, base)).rejects.toThrow(
    "control evidence",
  );
  db.exec("UPDATE personal_interest_evidence SET version=version-1");
  const watch = await captureArchive(s.store, owner, path("watch"), key, base);
  const quiet = ownerInput(s, "Quiet today");
  expect(interests.change(owner, quiet.id, "Zig", { kind: "quiet" })).toMatchObject({
    seq: quiet.seq,
    version: input.seq,
    mandateSeq: input.seq,
  });
  const later = await captureArchive(s.store, owner, path("quiet"), key, watch);
  const restored = restoreArchive(
    [base.directory, watch.directory, later.directory],
    later.checkpoint,
    path("copy"),
    key,
  );
  const copy = new DatabaseSync(restored.path, { readOnly: true });
  try {
    const row = copy.prepare("SELECT body FROM personal_interests").get();
    expect(JSON.parse(String(row?.body)).control.source).toBe(quiet.id);
  } finally {
    copy.close();
  }
});

for (const settled of [false, true]) {
  test(`a ${settled ? "settled" : "held"} mixed turn preserves a stop without granting a restart`, async ({
    fixture,
  }) => {
    const { path, key } = fixture;
    const mixed = "Stop Rust and Resume Swift and forget my city";
    const fact = {
      scope: "jobs",
      key: "city",
      subject: "self" as const,
      reported: false,
      matter: "application",
    };
    const resume = (start: number) => ({
      op: "change" as const,
      topic: "Swift",
      span: [start, start + "Resume Swift".length] as const,
      changes: [{ kind: "resume" as const }],
    });
    const s = new PersonalService({
      path: path("mixed.sqlite"),
      memory: {},
      conversation: async () => "Done.",
      proactive: {
        zone: "UTC",
        available: () => true,
        provider: {
          search: async () => [],
          read: async () => undefined,
          decide: async () => "skip",
        },
      },
      interpret: async ({ input }) => ({
        pending: "unrelated",
        memory:
          input.text === mixed
            ? [{ ...fact, op: "forget", span: [mixed.indexOf("forget"), mixed.length] }]
            : input.text === "Beijing"
              ? [{ ...fact, op: "correct", span: [0, input.text.length] }]
              : undefined,
        interests:
          input.text === mixed
            ? [
                { op: "change", topic: "Rust", span: [0, 9], changes: [{ kind: "stop" }] },
                resume(mixed.indexOf("Resume")),
              ]
            : input.text === "Resume Swift"
              ? [resume(0)]
              : undefined,
      }),
    });
    try {
      const interests = s.proactive?.interests;
      if (!interests || !s.memory) throw Error("Missing memory or attention");
      const city = ownerInput(s, "Nanjing");
      s.memory.apply(owner, city.id, [{ ...fact, op: "remember", span: [0, city.text.length] }]);
      for (const topic of ["Rust", "Swift"]) {
        const m = ownerInput(s, `Watch ${topic}`);
        interests.record(owner, m.id, {
          topic,
          matter: "edition",
          kind: "watch",
          subject: "self",
          span: [0, m.text.length],
          until: m.at + 600000,
        });
      }
      interests.change(owner, ownerInput(s, "Stop Swift").id, "Swift", { kind: "stop" });
      s.inbox.bind(account);
      const base = await captureArchive(s.store, owner, path("base"), key);
      s.inbox.suspend(account);
      const [source] = s.inbox.receive({
        ...page("", "received"),
        messages: [{ ...account, text: mixed, direct: true, at: s.store.now(), id: "mixed" }],
      });
      await s.resume(owner);
      expect(interests.get(owner, "Swift")?.state).toBe("stopped");
      if (settled) {
        for (const text of ["Resume Swift", "Beijing"]) {
          s.inbox.desktop(owner, text, text, text === "Resume Swift" ? source.id : undefined);
          s.schedule(owner);
          await s.idle(owner);
        }
        expect(interests.get(owner, "Swift")?.state).toBe("active");
      }
      const { db } = s.store;
      expect(
        db
          .prepare("SELECT status,actionable,reason FROM personal_inbox WHERE seq=?")
          .get(source.seq),
      ).toEqual({
        status: settled ? "resolved" : "held",
        actionable: 0,
        reason: settled ? "settled memory and interest" : "interest unresolved",
      });
      const stopped = interests.get(owner, "Rust");
      expect(stopped).toMatchObject({
        state: "stopped",
        control: { source: source.id, span: [0, 9] },
      });
      const delta = await captureArchive(s.store, owner, path("delta"), key, base);
      const restored = restoreArchive(
        [base.directory, delta.directory],
        delta.checkpoint,
        path("copy"),
        key,
      );
      const copy = new DatabaseSync(restored.path, { readOnly: true });
      try {
        const row = copy.prepare("SELECT body FROM personal_interests WHERE topic='Rust'").get();
        expect(JSON.parse(String(row?.body))).toEqual(stopped);
      } finally {
        copy.close();
      }
      // A new watch needs an independent mandate, even with a matching evidence span.
      db.prepare("INSERT INTO personal_interests VALUES(?,?,?,?)").run(
        owner,
        "Zig",
        "zig",
        JSON.stringify({
          ...stopped,
          topic: "Zig",
          family: "zig",
          state: "active",
          mandateSeq: source.seq,
          control: undefined,
        }),
      );
      db.prepare(`INSERT INTO personal_interest_evidence
        SELECT owner,'Zig',?,?,matter,0,9,?,localDay,kind,reviewed,tense
        FROM personal_interest_evidence WHERE topic='Rust'`).run(
        source.id,
        source.version,
        source.at,
      );
      await expect(captureArchive(s.store, owner, path("new-watch"), key, base)).rejects.toThrow(
        "control source",
      );
      db.exec("DELETE FROM personal_interests WHERE topic='Zig'");
      for (const [name, change] of [
        ["restart", { state: "active", mandateSeq: source.seq, resumeSeq: source.seq }],
        ["hidden-restart", { resumeSeq: source.seq }],
        ["changed-mandate", { mandateSeq: source.seq }],
        ["wrong-source", { control: { ...stopped?.control, source: city.id } }],
        ["wrong-span", { control: { ...stopped?.control, span: [0, 0] } }],
      ] as const) {
        db.prepare("UPDATE personal_interests SET body=? WHERE topic='Rust'").run(
          JSON.stringify({ ...stopped, ...change }),
        );
        await expect(captureArchive(s.store, owner, path(name), key, base)).rejects.toThrow(
          "control",
        );
      }
    } finally {
      s.close();
    }
  });
}
