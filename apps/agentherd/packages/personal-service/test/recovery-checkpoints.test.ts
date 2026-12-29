import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test as baseTest, expect, vi } from "vitest";
import { beginRecovery, restoreRecovery } from "../src/recovery.ts";
import { PersonalService } from "../src/run.ts";
import { file, ref, snapshot } from "./migration/snapshot.ts";

const test = baseTest.extend<{
  fixture: { dir: string; service: (path?: string) => PersonalService };
}>({
  fixture: async ({ task }, use) => {
    const dir = mkdtempSync(join(tmpdir(), `personal-recovery-${task.id}-`));
    const services: PersonalService[] = [];
    try {
      await use({
        dir,
        service: (path = join(dir, "source.sqlite")) => {
          const value = new PersonalService({ path, now: () => 100 });
          services.push(value);
          return value;
        },
      });
    } finally {
      for (const s of services) s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
});

const owner = "fixture-owner";
const account = { owner, bot: "fixture-bot", sender: "fixture-sender", generation: 1 };

function step(s: PersonalService, request: string) {
  const message = s.inbox.desktop(owner, request, request);
  if (!message) throw Error("Missing synthetic message");
  s.inbox.resolve(owner, message.seq, "unrelated");
  const proposal = {
    source: message.id,
    step: "fixture",
    target: "target",
    object: request,
    version: 1,
    mandate: request,
    revision: 1,
  };
  return { id: s.actions.prepare(owner, proposal), proposal };
}

test("reopens a verified native database with post-base state, conflicts, withdrawals and inert old requests", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  const s = service();
  s.inbox.bind(account, 0);
  const device = s.devices.pair(s.devices.invite(owner));
  const sample = snapshot(owner);
  s.importHistory(owner, sample);
  const accepted = step(s, "accepted");
  const unknown = step(s, "unknown");
  const cancelled = step(s, "cancelled");
  const before = await beginRecovery(s.store, join(dir, "base"));

  await s.actions.submit(owner, accepted.id, async () => ({
    state: "accepted",
    receipt: "fixture-receipt",
  }));
  await s.actions.submit(owner, unknown.id, async () => ({ state: "unknown" }));
  s.inbox.desktop(owner, "stop-at-cutover", "停止", undefined, true);
  const stopped = s.store.head(owner).stopped;
  expect(stopped).toBeGreaterThan(0);
  const active = step(s, "still-ready");
  const secondDevice = s.devices.pair(s.devices.invite(owner));
  s.devices.revoke(owner, secondDevice.deviceId);

  const oldHistory = s.archive.history(owner)[0].id;
  const bytes = Uint8Array.of(0, 1, 0xff, 0x80, 0, 10);
  const original = file("attachment", "partial", bytes);
  const update = {
    ...sample,
    position: 2,
    rows: [
      { ...ref("message", "M1"), at: 50, deleted: true },
      { ...original, bytes: bytes.subarray(0, 2) },
    ],
  };
  s.importHistory(owner, update);
  const draft = {
    kind: "document" as const,
    title: "Fixture draft",
    bytes,
    sourceMessage: active.proposal.source,
  };
  const first = s.artifacts.save(owner, { ...draft, requestId: "first" });
  const edit = { ...draft, artifactId: first.artifactId, baseVersion: 1 };
  const changed = s.artifacts.save(owner, {
    ...edit,
    requestId: "change",
    bytes: Uint8Array.of(0, 255),
  });
  const fork = s.artifacts.save(owner, {
    ...edit,
    requestId: "concurrent",
    bytes: Uint8Array.of(255, 0),
  });
  expect(fork.conflict).toBe(true);
  const head = s.store.head(owner).seq;
  expect(s.devices.acknowledge(device.token, 0, head)).toBe(true);
  const cursorBatch = { ...account, previous: "", next: "cutover", messages: [], continuous: true };
  s.inbox.receive(cursorBatch);
  const { proof, changePath, blocks } = await before.captureChanges(join(dir, "updated"));
  expect(proof.updated).not.toBe(proof.base);
  expect(blocks).toBeGreaterThan(0);
  const exact = new DatabaseSync(join(dir, "updated", "snapshot.sqlite"), { readOnly: true });
  try {
    expect(
      exact.prepare("SELECT state FROM personal_actions WHERE id=?").get(active.id)?.state,
    ).toBe("ready");
    expect(
      exact.prepare("SELECT blocked FROM personal_bindings WHERE owner=?").get(owner)?.blocked,
    ).toBe(0);
  } finally {
    exact.close();
  }
  expect(s.actions.get(owner, active.id).state).toBe("ready");
  expect(s.devices.progress(device.token)?.progress).toBe(head);
  expect(s.store.binding(owner)?.blocked).toBe(0);
  expect(s.archive.gaps(owner)).toHaveLength(1);
  s.close();

  const recovered = restoreRecovery(before.basePath, changePath, proof, join(dir, "recovered"));
  expect(recovered.checkpointDigest).toBe(proof.updated);
  expect(recovered.digest).toBe(
    createHash("sha256").update(readFileSync(recovered.path)).digest("hex"),
  );
  expect(recovered.digest).not.toBe(recovered.checkpointDigest);
  const r = service(recovered.path);
  expect(r.store.head(owner).stopped).toBe(stopped);
  expect(r.store.binding(owner)).toMatchObject({ cursor: "cutover", blocked: 1, recovering: 1 });
  expect(r.archive.position(owner, sample.profile)).toBe(2);
  expect(r.timeline.get(owner, oldHistory)).toMatchObject({ kind: "deleted", text: "" });
  expect(r.actions.get(owner, accepted.id)).toMatchObject({
    state: "accepted",
    receipt: "fixture-receipt",
    stopped: true,
  });
  expect(r.actions.get(owner, unknown.id)).toMatchObject({ state: "unknown", stopped: true });
  expect(r.actions.get(owner, cancelled.id).state).toBe("cancelled");
  expect(r.actions.get(owner, active.id)).toMatchObject({ state: "cancelled", stopped: true });
  const provider = vi.fn(async () => ({ state: "accepted" as const }));
  for (const row of r.actions.list(owner)) await r.actions.submit(owner, row.id, provider);
  expect(() => r.actions.prepare(owner, { ...active.proposal, step: "again" })).toThrow();
  await r.delivery.flush(account, { available: () => true, send: provider });
  expect(provider).not.toHaveBeenCalled();
  expect(() => r.devices.identity(device.token)).toThrow("revoked");
  const progress = r.store.db.prepare("SELECT device,progress FROM personal_devices").all();
  expect(progress).toEqual([{ device: device.deviceId, progress: head }]);
  expect(r.artifacts.read(owner, first.artifactId, 1)?.bytes).toEqual(bytes);
  expect(r.artifacts.read(owner, changed.artifactId, changed.version)?.bytes).toEqual(
    Uint8Array.of(0, 255),
  );
  expect(r.artifacts.read(owner, fork.artifactId, fork.version)).toMatchObject({
    conflict: true,
    bytes: Uint8Array.of(255, 0),
  });

  // An unavailable final chunk stays pending on repeated import. Complete only with the source bytes.
  expect(r.importHistory(owner, update).complete).toBe(false);
  expect(r.archive.gaps(owner)).toHaveLength(1);
  expect(r.archive.resolve(owner, sample.profile, "attachment", "partial", 1)).toBeUndefined();
  expect(r.importHistory(owner, { ...update, rows: [original] }).complete).toBe(true);
  const attachment = r.archive.resolve(owner, sample.profile, "attachment", "partial", 1);
  expect(attachment?.length).toBe(bytes.length);
  expect(r.artifacts.read(owner, attachment?.artifactId ?? "", 1)?.bytes).toEqual(bytes);
  expect(r.archive.gaps(owner)).toHaveLength(0);
});

test("requires the exact base, latest independent receipt and previously unused destination", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  const s = service();
  s.store.ensure(owner);
  const base = await beginRecovery(s.store, join(dir, "base"));
  const unchanged = await base.captureChanges(join(dir, "unchanged"));
  expect(unchanged.proof.base).toBe(unchanged.proof.updated);
  expect(unchanged.blocks).toBe(0);
  s.timeline.publish(owner, "later", "After base", "chat");
  const next = await base.captureChanges(join(dir, "next"));
  const dest = join(dir, "restored");
  const check = (baseFile: string, deltaFile: string) =>
    restoreRecovery(baseFile, deltaFile, next.proof, dest);
  expect(() => check(join(dir, "next", "snapshot.sqlite"), next.changePath)).toThrow("checkpoint");
  expect(() => check(base.basePath, unchanged.changePath)).toThrow("checkpoint");
  const bytes = readFileSync(next.changePath);
  const bad = join(dir, "bad");
  writeFileSync(bad, bytes.subarray(0, bytes.length - 1));
  expect(() => check(base.basePath, bad)).toThrow("checkpoint");
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(bad, bytes);
  expect(() => check(base.basePath, bad)).toThrow("checkpoint");
  expect(existsSync(dest)).toBe(false);
  const restored = check(base.basePath, next.changePath);
  expect(() => check(base.basePath, next.changePath)).toThrow();
  expect(createHash("sha256").update(readFileSync(restored.path)).digest("hex")).toBe(
    restored.digest,
  );
  expect(restored.checkpointDigest).toBe(next.proof.updated);
  writeFileSync(base.basePath, "damaged fixture");
  await expect(base.captureChanges(join(dir, "after-damage"))).rejects.toThrow("base changed");
  expect(existsSync(join(dir, "after-damage"))).toBe(false);
});

test("fails closed before using any unexpected schema; preserves the source and an occupied destination", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  const s = service();
  s.store.ensure(owner);
  const occupied = join(dir, "occupied");
  writeFileSync(occupied, "existing data");
  await expect(beginRecovery(s.store, occupied)).rejects.toThrow();
  expect(readFileSync(occupied, "utf8")).toBe("existing data");
  s.store.db.exec("CREATE TRIGGER extra AFTER UPDATE ON personal_bindings BEGIN SELECT 1; END");
  const path = join(dir, "unsupported");
  await expect(beginRecovery(s.store, path)).rejects.toThrow(
    "Unsupported personal recovery schema",
  );
  expect(existsSync(join(path, "snapshot.sqlite"))).toBe(false);
  expect(s.store.head(owner)).toMatchObject({ seq: 0 });
});

test("rejects a non-service database image even when described by a self-consistent envelope", async ({
  fixture,
}) => {
  const { dir } = fixture;
  const { encodeChanges } = await import("../src/recovery-blocks.ts");
  const other = join(dir, "other.sqlite");
  const db = new DatabaseSync(other);
  try {
    db.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
  } finally {
    db.close();
  }
  const bytes = readFileSync(other);
  const changes = encodeChanges(bytes, bytes);
  const delta = join(dir, "changes.bin");
  writeFileSync(delta, changes.bytes);
  expect(() => restoreRecovery(other, delta, changes.proof, join(dir, "destination"))).toThrow(
    "Missing personal recovery schema",
  );
  expect(existsSync(join(dir, "destination", "personal.sqlite"))).toBe(false);
});

test("refuses a transaction in flight and an oversized artifact before reserving a target", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  const s = service();
  const dest = join(dir, "unused");
  s.store.db.exec("BEGIN IMMEDIATE");
  try {
    await expect(beginRecovery(s.store, dest)).rejects.toThrow("Pause the writer");
  } finally {
    s.store.db.exec("ROLLBACK");
  }
  const oversized = join(dir, "oversized");
  writeFileSync(oversized, "");
  truncateSync(oversized, 16 * 1024 * 1024 + 1);
  expect(() =>
    restoreRecovery(oversized, oversized, { base: "", changes: "", updated: "" }, dest),
  ).toThrow("size");
  expect(existsSync(dest)).toBe(false);
});

test("checks every published original at restore and preserves retired or partial records", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  const { encodeChanges } = await import("../src/recovery-blocks.ts");
  const s = service();
  const draft = {
    requestId: "current",
    kind: "attachment" as const,
    title: "Fixture bytes",
    sourceMessage: "fixture",
    bytes: Uint8Array.of(0, 255, 7),
  };
  const active = s.artifacts.save(owner, draft);
  const retired = s.artifacts.save(owner, { ...draft, requestId: "retired" });
  s.artifacts.retire(owner, retired.artifactId);
  const pending = { ...draft, requestId: "pending", length: 3, digest: active.digest };
  s.artifacts.begin(owner, pending);
  s.artifacts.append(owner, "pending", 0, draft.bytes.subarray(0, 1));
  const base = await beginRecovery(s.store, join(dir, "base"));
  const raw = join(dir, "source.sqlite");
  s.close();
  const mutate = (id: string) => {
    const db = new DatabaseSync(raw);
    try {
      db.prepare("UPDATE pa_versions SET bytes=? WHERE artifact=?").run(
        Uint8Array.of(1, 255, 7),
        id,
      );
    } finally {
      db.close();
    }
  };
  const restoreFixture = (name: string) => {
    const update = encodeChanges(readFileSync(base.basePath), readFileSync(raw));
    const path = join(dir, `${name}.bin`);
    writeFileSync(path, update.bytes);
    return restoreRecovery(base.basePath, path, update.proof, join(dir, name));
  };
  mutate(retired.artifactId);
  const recovered = service(restoreFixture("retired-only").path);
  expect(recovered.artifacts.read(owner, retired.artifactId, 1)).toBeUndefined();
  expect(recovered.artifacts.begin(owner, pending)).toMatchObject({
    state: "pending",
    received: 1,
  });
  expect(recovered.artifacts.read(owner, active.artifactId, 1)?.bytes).toEqual(draft.bytes);
  mutate(active.artifactId);
  expect(() => restoreFixture("invalid-original")).toThrow(/integrity/i);
  expect(existsSync(join(dir, "invalid-original", "personal.sqlite"))).toBe(false);
});

test("requires the installed optional modules' complete schema and their prerequisites", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  const { Interests } = await import("../src/interests.ts");
  const { Research } = await import("../src/research.ts");
  const s = service();
  const interests = new Interests(s.store, s.timeline, "UTC");
  const offline = (): never => {
    throw Error("Unexpected test call");
  };
  new Research(interests, { search: offline, read: offline, decide: offline });
  const full = await beginRecovery(s.store, join(dir, "full"));
  s.store.db.exec("DROP TABLE personal_research_attempts");
  const broken = join(dir, "missing-attempts");
  await expect(full.captureChanges(broken)).rejects.toThrow(/Incomplete.*research/i);
  expect(existsSync(join(broken, "snapshot.sqlite"))).toBe(false);
  new Research(interests, { search: offline, read: offline, decide: offline });
  s.store.db.exec("DROP INDEX research_attempt_window");
  await expect(beginRecovery(s.store, join(dir, "missing-index"))).rejects.toThrow(
    /Incomplete.*research/i,
  );
  new Research(interests, { search: offline, read: offline, decide: offline });
  s.store.db.exec("DROP TABLE personal_openings; DROP TABLE personal_presence");
  await expect(beginRecovery(s.store, join(dir, "missing-presence"))).rejects.toThrow(
    /research.*presence/i,
  );
});

test("refuses a draft database whose stop or pickup evidence cannot be established", async ({
  fixture,
}) => {
  const s = fixture.service();
  s.store.db.exec(
    "DROP TABLE personal_original_refs; DROP TABLE personal_pickups; DROP TABLE personal_action_holds",
  );
  const dir = join(fixture.dir, "missing-required");
  await expect(beginRecovery(s.store, dir)).rejects.toThrow("Missing personal recovery schema");
  expect(existsSync(join(dir, "snapshot.sqlite"))).toBe(false);
});

test("does not mistake a known installed module's total removal for a fresh database", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  const s = service();
  const base = await beginRecovery(s.store, join(dir, "core-only"));
  const { PersonalMail } = await import("../src/mail.ts");
  const offline = (): never => {
    throw Error("Unexpected test call");
  };
  new PersonalMail(s, { classify: offline, contacts: offline, account: offline, send: offline });
  await base.captureChanges(join(dir, "with-mail"));
  s.store.db.exec("DROP TABLE personal_mail_requests; DROP TABLE personal_mail_links");
  const missing = join(dir, "missing-mail");
  await expect(base.captureChanges(missing)).rejects.toThrow(/Incomplete.*mail/i);
  expect(existsSync(join(missing, "snapshot.sqlite"))).toBe(false);
});

test("legacy mail holds restore without invented positions and a newly captured order cannot disappear", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  const s = service();
  const { PersonalMail } = await import("../src/mail.ts");
  const offline = (): never => {
    throw Error("Unexpected test call");
  };
  const install = (service: PersonalService) =>
    new PersonalMail(service, {
      classify: offline,
      contacts: offline,
      account: offline,
      send: offline,
    });
  install(s);
  const { proposal } = step(s, "mail");
  const id = s.actions.prepare(owner, { ...proposal, step: "mail:body" });
  s.inbox.desktop(owner, "defer", "先别投，只写一版简历");
  s.store.db.exec("DROP TABLE personal_mail_hold_order");
  const capture = await beginRecovery(s.store, join(dir, "old-mail"));
  const old = await capture.captureChanges(join(dir, "old-delta"));
  const restored = restoreRecovery(
    capture.basePath,
    old.changePath,
    old.proof,
    join(dir, "old-restored"),
  );
  const prior = service(restored.path);
  expect(prior.actions.get(owner, id).state).toBe("cancelled");
  install(prior);
  expect(prior.store.db.prepare("SELECT * FROM personal_mail_hold_order").all()).toEqual([]);
  expect(prior.actions.pauseReason(owner, id)).toBe("specific instruction unresolved");

  install(s);
  expect(s.store.db.prepare("SELECT * FROM personal_mail_hold_order").all()).toEqual([]);
  const later = s.inbox.desktop(owner, "again", "先别投，只写一版简历");
  const upgraded = await capture.captureChanges(join(dir, "new-delta"));
  const copy = restoreRecovery(
    capture.basePath,
    upgraded.changePath,
    upgraded.proof,
    join(dir, "new-restored"),
  );
  const current = service(copy.path);
  expect(
    current.store.db.prepare("SELECT id,seq,position FROM personal_mail_hold_order").all(),
  ).toEqual([{ id, seq: later?.seq, position: 1 }]);
  expect(current.actions.get(owner, id).state).toBe("cancelled");
  s.store.db.exec("DROP TABLE personal_mail_hold_order");
  await expect(capture.captureChanges(join(dir, "lost-order"))).rejects.toThrow(
    /Incomplete.*mailOrder/i,
  );
});

test("a prior profile gains an order checkpoint without rewriting the base or reactivating a late question", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  const page = (previous: string, next: string, id: string, at: number, text: string) => ({
    ...account,
    previous,
    next,
    continuous: true,
    messages: [{ ...account, direct: true, id, at, text }],
  });
  const prior = service();
  prior.inbox.bind(account, 0);
  prior.inbox.receive(page("", "old", "18", 80, "停止"));
  prior.store.db.exec("DROP TABLE personal_receive_order");
  const original = prior.timeline.page(owner, 0);
  prior.close();

  const current = service();
  const capture = await beginRecovery(current.store, join(dir, "base"));
  expect(current.inbox.cursor(owner)).toBe("old");
  expect(current.timeline.page(owner, 0)).toEqual(original);
  current.inbox.receive(page("old", "new", "23", 90, "停止"));
  const stopped = current.store.head(owner).stopped;
  current.inbox.receive(page("new", "late", "22", 90, "迟到的请求"));
  expect(current.store.head(owner).latest).toBe(stopped);
  expect(current.inbox.pending(owner)).toEqual([]);
  const { changePath, proof } = await capture.captureChanges(join(dir, "delta"));
  current.close();

  const restored = restoreRecovery(capture.basePath, changePath, proof, join(dir, "restored"));
  const copy = service(restored.path);
  expect(copy.inbox.binding(owner)).toMatchObject({ cursor: "late", blocked: 1 });
  expect(copy.store.head(owner)).toMatchObject({ latest: stopped, stopped });
  expect(
    copy.store.db.prepare("SELECT at,id FROM personal_receive_order WHERE owner=?").get(owner),
  ).toMatchObject({ at: 90, id: "23" });
  expect(copy.inbox.pending(owner)).toEqual([]);
  expect(copy.timeline.page(owner, 0).messages.slice(0, original.latest)).toEqual(
    original.messages,
  );
});

test("restores an ordinary hold with an erased alias and one outstanding slot as inactive evidence", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  let now = 100;
  const slot = { scope: "work", matter: "address", subject: "self" as const, reported: false };
  const s = new PersonalService({
    path: join(dir, "memory.sqlite"),
    now: () => now,
    memory: {},
    conversation: async () => "Acknowledged",
    interpret: async ({ input }) => ({
      pending: "unrelated",
      memory: [{ ...slot, key: "office", op: "forget", span: [0, input.text.length] }],
    }),
  });
  try {
    const original = s.inbox.desktop(owner, "city", "Nanjing");
    if (!original || !s.memory) throw Error("Missing synthetic memory");
    s.inbox.resolve(owner, original.seq, "unrelated");
    s.memory.apply(owner, original.id, [
      { ...slot, key: "home", op: "remember", span: [0, 7] },
      { ...slot, key: "office", op: "remember", span: [0, 7], until: 101 },
    ]);
    s.inbox.bind(account);
    const base = await beginRecovery(s.store, join(dir, "base"));
    s.inbox.suspend(account);
    const [source] = s.inbox.receive({
      ...account,
      continuous: true,
      previous: "",
      next: "next",
      messages: [{ ...account, direct: true, id: "1", at: now, text: "Forget my office" }],
    });
    await s.resume(owner);
    now += 2;
    const home = s.inbox.desktop(owner, "forget", "Forget my home");
    if (!home) throw Error("Missing owner edit");
    s.inbox.resolve(owner, home.seq, "unrelated");
    s.memory.apply(owner, home.id, [{ ...slot, key: "home", op: "forget", span: [0, 14] }]);
    s.memory.rebuild(owner);
    const { proof, changePath } = await base.captureChanges(join(dir, "delta"));
    const copy = service(restoreRecovery(base.basePath, changePath, proof, join(dir, "copy")).path);
    const parts = (active: PersonalService) =>
      active.store.db
        .prepare(`SELECT * FROM personal_memory_interest_holds WHERE owner=? AND seq=?
          ORDER BY settledBy`)
        .all(owner, source.seq);
    const held = parts(s);
    expect(held).toMatchObject([
      { kind: "fact", settledBy: null, matter: null },
      { kind: "fact", settledBy: home.seq, matter: null },
    ]);
    expect(JSON.stringify(held)).not.toMatch(/home|office|Nanjing|address|work/);
    expect(parts(copy)).toEqual(held);
    expect(s.inbox.pending(owner)).toMatchObject([{ status: "held", seq: source.seq }]);
    expect(copy.inbox.pending(owner)).toEqual([]);
    expect(
      copy.store.db
        .prepare("SELECT status,actionable FROM personal_inbox WHERE owner=? AND seq=?")
        .get(owner, source.seq),
    ).toEqual({ status: "stopped", actionable: 0 });
    expect(copy.store.db.prepare("SELECT * FROM personal_memory_facts").all()).toEqual([]);
  } finally {
    s.close();
  }
});

test("restores an older memory base plus new disputed controls as inactive evidence", async ({
  fixture,
}) => {
  const { dir, service } = fixture;
  const path = join(dir, "memory.sqlite");
  const first = new PersonalService({ path, now: () => 100, memory: {} });
  const slot = {
    scope: "jobs",
    key: "city",
    matter: "application",
    subject: "self" as const,
    reported: false,
  };
  try {
    const city = first.inbox.desktop(owner, "city", "Nanjing");
    if (!city) throw Error("Missing city");
    first.inbox.resolve(owner, city.seq, "unrelated");
    first.memory?.apply(owner, city.id, [{ ...slot, op: "remember", span: [0, 7] }]);
    first.inbox.desktop(owner, "disputed", "Watch Zig and forget my city");
  } finally {
    first.close();
  }
  const active = new PersonalService({
    path,
    now: () => 100,
    memory: {},
    conversation: async () => "Acknowledged",
    proactive: {
      zone: "UTC",
      available: () => false,
      provider: { search: async () => [], read: async () => undefined, decide: async () => "skip" },
    },
    interpret: async ({ input }) => ({
      pending: "unrelated",
      memory: [{ ...slot, op: "forget", span: [14, input.text.length] }],
      interests: [
        {
          op: "watch",
          evidence: {
            topic: "Zig",
            kind: "watch",
            subject: "self",
            matter: "edition",
            until: 200,
            span: [0, 9],
          },
        },
      ],
    }),
  });
  try {
    const base = await beginRecovery(active.store, join(dir, "memory-base"));
    await active.resume(owner);
    expect(active.inbox.pending(owner)).toMatchObject([
      { status: "held", reason: "interest unresolved" },
    ]);
    const { proof, changePath } = await base.captureChanges(join(dir, "memory-changes"));
    const restored = service(
      restoreRecovery(base.basePath, changePath, proof, join(dir, "memory-restored")).path,
    );
    expect(restored.inbox.pending(owner)).toEqual([]);
    expect(
      restored.store.db
        .prepare(`SELECT i.status,i.actionable,h.kind,h.settledBy
      FROM personal_memory_interest_holds h JOIN personal_inbox i USING(owner,seq) ORDER BY h.part`)
        .all(),
    ).toEqual(
      ["fact", "interest"].map((kind) => ({
        status: "stopped",
        actionable: 0,
        kind,
        settledBy: null,
      })),
    );
    active.store.db.exec("DROP TABLE personal_memory_interest_holds");
    await expect(base.captureChanges(join(dir, "memory-missing"))).rejects.toThrow(
      /Incomplete.*memoryInterestHolds/,
    );
  } finally {
    active.close();
  }
});
