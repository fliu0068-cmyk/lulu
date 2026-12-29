import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import {
  PersonalService,
  type ProjectFrame,
  type ProjectRoute,
} from "../../personal-service/src/run.ts";
import { type DeviceOptions, openProjectDevice, previewReplacement } from "../src/device.ts";

function temp() {
  const root = mkdtempSync(join(tmpdir(), "coding-device-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const target = { version: 1 as const, device: "desk", project: "sample", task: "preview" };
const hello = { ...target, op: "hello" };
const args = {
  device: "desk",
  project: "sample",
  journal: ":memory:",
  online: () => true,
  permitted: () => true,
  now: () => 500,
};
const signal = () => new AbortController().signal;
async function frame(device: ReturnType<typeof openProjectDevice>) {
  const ack = await device.exchange(hello, signal());
  return {
    ...target,
    request: hash("request-1"),
    session: ack.session,
    expiresAt: 1500,
    op: "run" as const,
  };
}
function open(tasks: DeviceOptions["tasks"], options: Partial<DeviceOptions> = {}) {
  const device = openProjectDevice({ ...args, tasks, ...options });
  onTestFinished(() => device.close());
  return device;
}
function service(route: ProjectRoute["exchange"], path = ":memory:") {
  const s = new PersonalService({
    path,
    now: args.now,
    conversation: async () => "ordinary chat",
    project: { owner: "owner", project: "sample", device: "desk", exchange: route },
  });
  onTestFinished(() => s.close());
  return s;
}
async function send(
  s: PersonalService,
  id: string,
  text: string,
  replyTo?: string,
  owner = "owner",
) {
  const m = s.inbox.desktop(owner, id, text, replyTo);
  s.schedule(owner);
  await s.idle(owner);
  return m;
}
const run = "/project sample run preview";
test("an authenticated owner receives a real diff as one linked original without sharing unrelated history", async () => {
  const dir = temp();
  const source = "export const sum = (a,b) => a-b;\n";
  const file = join(dir, "add.ts");
  writeFileSync(file, source);
  const job = previewReplacement(
    dir,
    "add.ts",
    hash(source),
    source.trim(),
    source.trim().replace("a-b", "a+b"),
  );
  const device = open({ preview: job });
  const frames: ProjectFrame[] = [];
  const s = service(async (body, stop) => {
    frames.push(body);
    return device.exchange(body, stop);
  });
  await send(s, "01", "private unrelated note");
  await send(s, "02", "How could I use /project sample run preview?");
  expect(frames).toHaveLength(0);
  const m = await send(s, "03", run);
  await send(s, "03", run);
  expect(frames.map((f) => f.op)).toEqual(["hello", "run"]);
  expect(Object.keys(frames[1] ?? {}).sort()).toEqual([
    "device",
    "expiresAt",
    "op",
    "project",
    "request",
    "session",
    "task",
    "version",
  ]);
  expect(JSON.stringify(frames)).not.toMatch(/private|owner|token|\/project/);
  const [saved] = s.artifacts.list("owner");
  expect(saved?.sourceMessage).toBe(m?.id);
  if (!saved) throw Error("Missing result");
  const body = s.artifacts.read("owner", saved.artifactId, saved.version);
  if (!body) throw Error("Missing bytes");
  expect(Buffer.from(body.bytes).toString()).toContain("+export const sum = (a,b) => a+b;");
  expect(readFileSync(file, "utf8")).toBe(source);
  const message = s.timeline.recent("owner", 100).at(-1);
  expect(message?.replyTo).toBe(m?.id);
  expect(
    s.store.db.prepare("SELECT message FROM personal_original_refs WHERE owner=?").get("owner")
      ?.message,
  ).toBe(message?.id);
  expect(s.artifacts.list("other")).toHaveLength(0);
  device.close();
  await send(s, "04", "normal");
  expect(s.timeline.recent("owner", 100).at(-1)?.text).toBe("ordinary chat");
  expect(s.artifacts.read("owner", saved.artifactId, saved.version)?.digest).toBe(saved.digest);
});
test("a dropped result is queried on the same installation after restart, never submitted twice", async () => {
  const root = temp();
  const journal = join(root, "jobs.db");
  const path = join(root, "profile.db");
  let calls = 0;
  const tasks = {
    preview: async () => {
      calls++;
      return "a verified change";
    },
  };
  const device = open(tasks, { journal });
  const s = new PersonalService({
    path,
    now: args.now,
    project: {
      owner: "owner",
      project: "sample",
      device: "desk",
      exchange: async (body, stop) => {
        const out = await device.exchange(body, stop);
        if (body.op === "run") throw Error("drop");
        return out;
      },
    },
  });
  const source = await send(s, "01", run);
  const reservation = s.timeline.recent("owner", 30).find((m) => m.text.includes("已登记"));
  expect(s.artifacts.list("owner")).toHaveLength(0);
  expect(reservation?.replyTo).toBe(source?.id);
  s.close();
  device.close();
  const again = open(tasks, { journal });
  const ops: string[] = [];
  const fresh = service(async (body, stop) => {
    ops.push(body.op);
    return again.exchange(body, stop);
  }, path);
  expect(ops).toEqual([]);
  await send(fresh, "02", "/project sample status", reservation?.id);
  await send(fresh, "03", "/project sample status", source?.id);
  expect(ops).toEqual(["hello", "status", "hello", "status"]);
  expect(fresh.artifacts.list("owner")).toHaveLength(1);
  expect(calls).toBe(1);
});
test("offline, incompatible, expired, denied, superseded, quoted and wrong-owner turns cannot launch a project", async () => {
  let online = false;
  let calls = 0;
  const device = open(
    {
      preview: async () => {
        calls++;
        return "change";
      },
    },
    { online: () => online },
  );
  let incompatible = false;
  const s = service(async (body, stop) => {
    const value = await device.exchange(body, stop);
    return incompatible ? { ...value, version: 0 } : value;
  });
  const first = await send(s, "01", run);
  online = true;
  await send(s, "02", "regular");
  await send(s, "03", run, first?.id);
  await send(s, "04", run, undefined, "other");
  await send(s, "05", "/project other run preview");
  await send(s, "06", "/project sample run undefined-task");
  incompatible = true;
  await send(s, "07", run);
  incompatible = false;
  s.inbox.desktop("owner", "08", run);
  await send(s, "09", "skip that");
  expect(calls).toBe(0);
  expect(s.artifacts.list("owner")).toHaveLength(0);
  const ticket = await frame(device);
  for (const expiresAt of [500, 300501])
    expect(await device.exchange({ ...ticket, expiresAt }, signal())).toMatchObject({
      state: "rejected",
    });
  for (const bad of [
    { token: "extra" },
    { project: "other" },
    { session: "new" },
    { version: 2 },
    { op: "eval" },
    { task: "../source" },
  ])
    await expect(device.exchange({ ...ticket, ...bad }, signal())).rejects.toThrow();
  expect(calls).toBe(0);
});
test("concurrent duplicates and cancel share a reservation and suppress a late provider result", async () => {
  let calls = 0;
  let seen: AbortSignal | undefined;
  const gate = Promise.withResolvers<string>();
  const device = open({
    preview: async ({ signal }) => {
      seen = signal;
      calls++;
      return gate.promise;
    },
  });
  const ticket = await frame(device);
  const running = device.exchange(ticket, signal());
  expect(await device.exchange(ticket, signal())).toMatchObject({ state: "running" });
  await expect(device.exchange({ ...ticket, expiresAt: 1800 }, signal())).rejects.toThrow(
    "identity",
  );
  expect(await device.exchange({ ...ticket, op: "cancel" }, signal())).toMatchObject({
    state: "cancelled",
  });
  expect(seen?.aborted).toBe(true);
  gate.resolve("late");
  expect(await running).toMatchObject({ state: "cancelled" });
  expect(await device.exchange(ticket, signal())).toMatchObject({ state: "cancelled" });
  expect(calls).toBe(1);
});
test("a replacement installation cannot inherit a missing receipt or an old ticket", async () => {
  const tasks = { preview: async () => "ok" };
  const old = open(tasks);
  const ticket = await frame(old);
  old.close();
  const next = open(tasks);
  await expect(next.exchange(ticket, signal())).rejects.toThrow("Stale");
  const active = await frame(next);
  expect(await next.exchange({ ...active, op: "status" }, signal())).toMatchObject({
    state: "absent",
  });
});
test("a pending run never publishes after expiry, changed identity or loss of local permission", async () => {
  for (const change of ["time", "policy", "device", "corrupt"]) {
    let now = 500;
    let allowed = true;
    const gate = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const device = open(
      {
        preview: async () => {
          started.resolve();
          return gate.promise;
        },
      },
      { now: () => now, permitted: () => allowed },
    );
    const s = service(async (body, stop) => {
      const result = await device.exchange(body, stop);
      if (body.op !== "run") return result;
      if (change === "device") return { ...result, device: "wrong" };
      if (change === "corrupt") return { ...result, output: "corrupt" };
      return result;
    });
    const pending = send(s, "01", run);
    await started.promise;
    now = change === "time" ? 301000 : 500;
    allowed = change !== "policy";
    gate.resolve("proposal");
    await pending;
    expect(s.artifacts.list("owner")).toHaveLength(0);
  }
});
test("scope pins an exact source and rejects links, ambiguous lines and traversal", async () => {
  const dir = temp();
  const other = temp();
  const source = "old\nold\n";
  writeFileSync(join(dir, "source.ts"), source);
  const work = { task: "preview", request: "id", signal: signal() };
  const op = previewReplacement(dir, "source.ts", hash(source), "old", "new");
  await expect(op(work)).rejects.toThrow("not unique");
  writeFileSync(join(dir, "source.ts"), "changed\n");
  await expect(op(work)).rejects.toThrow("version");
  expect(() => previewReplacement(dir, "../other.ts", hash(source), "old", "new")).toThrow();
  symlinkSync(join(dir, "source.ts"), join(other, "link.ts"));
  await expect(
    previewReplacement(other, "link.ts", hash("changed\n"), "changed", "new")(work),
  ).rejects.toThrow("Workspace");
  mkdirSync(join(dir, "nested"));
  symlinkSync(other, join(dir, "nested", "external"));
  await expect(
    previewReplacement(dir, "nested/external/link.ts", hash(source), "old", "new")(work),
  ).rejects.toThrow();
});

test("device refuses another application's database and a tampered receipt", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = temp();
  const journal = join(dir, "device.db");
  const tasks = { preview: async () => "approved" };
  const dev = open(tasks, { journal });
  const ticket = await frame(dev);
  expect(await dev.exchange(ticket, signal())).toMatchObject({ state: "done" });
  dev.close();
  const db = new DatabaseSync(journal);
  db.exec("UPDATE lulu_project_requests SET output='rewritten'");
  db.close();
  const back = open(tasks, { journal });
  expect(await back.exchange({ ...ticket, op: "status" }, signal())).toMatchObject({
    state: "unknown",
  });
  back.close();
  const other = new DatabaseSync(journal);
  other.exec("CREATE TABLE other(x)");
  other.close();
  expect(() => openProjectDevice({ ...args, tasks, journal })).toThrow("Not a project journal");
});

test("changed instructions discard an in-flight result and leave ordinary chat usable", async () => {
  const gate = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const dev = open({
    preview: async () => {
      started.resolve();
      return gate.promise;
    },
  });
  const s = service(dev.exchange);
  s.inbox.desktop("owner", "01", run);
  s.schedule("owner");
  await started.promise;
  s.inbox.desktop("owner", "02", "stop", undefined, true);
  s.schedule("owner");
  gate.resolve("late");
  await s.idle("owner");
  expect(s.artifacts.list("owner")).toEqual([]);
  await send(s, "03", "Can we keep talking?");
  expect(s.timeline.recent("owner", 200).at(-1)?.text).toBe("ordinary chat");
});

const account = { owner: "owner", sender: "phone", bot: "bot", generation: 1 };
function paired(s: PersonalService) {
  s.inbox.bind(account);
  const { token } = s.devices.pair(s.devices.invite(account.owner));
  return {
    send: (requestId: string, text: string, replyTo?: string) =>
      s.devices.send(token, { requestId, text, replyTo }),
    stop: () => s.devices.stop(token, "stop"),
  };
}

test.each(["before", "after"])(
  "an empty recovery page %s a delayed hello settles never replays the command",
  async (drain) => {
    let calls = 0;
    const device = open({
      preview: async () => {
        calls++;
        return "unexpected";
      },
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const ops: string[] = [];
    const s = service(async (body, stop) => {
      ops.push(body.op);
      const result = await device.exchange(body, stop);
      if (body.op === "hello") {
        started.resolve();
        await release.promise;
      }
      return result;
    });
    const client = paired(s);
    const source = client.send("one", run);
    await started.promise;
    const claim = s.inbox.pending("owner").find((r) => r.seq === source?.seq);
    s.inbox.suspend(account);
    const recover = () =>
      s.receive({ ...account, previous: "", next: "1", continuous: true, messages: [] });
    if (drain === "before") recover();
    release.resolve();
    await s.idle("owner");
    if (drain === "after") recover();
    await s.idle("owner");
    await s.resume("owner");
    expect({ ops, calls }).toEqual({ ops: ["hello"], calls: 0 });
    expect(claim?.actionable ?? 0).toBe(0);
    expect(s.inbox.pending("owner")).toEqual([]);
    expect(s.artifacts.list("owner")).toEqual([]);
    expect(s.timeline.recent("owner", 100).at(-1)?.text).toMatch(/未执行|没有创建|未提交/);
  },
);

test("a verified cancel before delivery blocks the original run even after device restart", async () => {
  const journal = join(temp(), "jobs.db");
  let calls = 0;
  const tasks = {
    preview: async () => {
      calls++;
      return "late";
    },
  };
  const first = open(tasks, { journal });
  let delayed: ProjectFrame | undefined;
  let current = first;
  const s = service(async (body, stop) => {
    if (body.op === "run") {
      delayed = body;
      throw Error("delivery uncertain");
    }
    return current.exchange(body, stop);
  });
  const client = paired(s);
  const source = client.send("one", run);
  await s.idle("owner");
  client.send("two", "/project sample cancel", source?.id);
  await s.idle("owner");
  const receipt = s.timeline.recent("owner", 100).at(-1);
  if (delayed?.op !== "run") throw Error("No run in transit");
  const late = await first.exchange(delayed, signal());
  first.close();
  current = open(tasks, { journal });
  const duplicate = await current.exchange(delayed, signal());
  client.send("three", "/project sample status", source?.id);
  await s.idle("owner");
  expect(calls).toBe(0);
  expect(receipt?.text).toContain("已确认取消");
  expect(late).toMatchObject({ state: "cancelled" });
  expect(duplicate).toMatchObject({ state: "cancelled" });
  await expect(
    current.exchange({ ...delayed, expiresAt: delayed.expiresAt - 1 }, signal()),
  ).rejects.toThrow("identity");
  expect(s.timeline.recent("owner", 100).at(-1)?.text).toContain("已确认取消");
  expect(s.artifacts.list("owner")).toEqual([]);
});

test("invalid cancel tickets cannot claim a request and late cancellation preserves completion", async () => {
  const device = open({ preview: async () => "completed" });
  const ticket = await frame(device);
  const cancel = { ...ticket, op: "cancel" };
  for (const expiresAt of [500, 300501])
    expect(await device.exchange({ ...cancel, expiresAt }, signal())).toMatchObject({
      state: "rejected",
    });
  await expect(device.exchange({ ...cancel, session: "changed" }, signal())).rejects.toThrow();
  expect(await device.exchange({ ...ticket, op: "status" }, signal())).toMatchObject({
    state: "absent",
  });
  expect(await device.exchange(ticket, signal())).toMatchObject({ state: "done" });
  expect(await device.exchange(cancel, signal())).toMatchObject({
    state: "done",
    output: "completed",
  });
});

function busyProject(reply: "wait" | "running" | "lost" = "wait") {
  const started = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<string>();
  const settled = Promise.withResolvers<unknown>();
  const ops: string[] = [];
  const device = open({
    preview: async ({ signal }) => {
      started.resolve(signal);
      return release.promise;
    },
  });
  const s = service(async (body, stop) => {
    ops.push(body.op);
    const result = device.exchange(body, stop);
    if (body.op !== "run") return result;
    void result.then(settled.resolve, settled.reject);
    if (reply === "wait") return result;
    // The transport can stop waiting while the same device is still busy.
    await started.promise;
    if (reply === "lost") throw Error("lost after acceptance");
    return device.exchange({ ...body, op: "status" }, stop);
  });
  const client = paired(s);
  const source = client.send("one", run);
  return { s, client, ops, started, release, settled, source };
}

test.each(["/project sample status", "ordinary question"])(
  "%s interrupts only the old wait and a later lookup saves one result",
  async (next) => {
    const { s, client, ops, started, release, settled, source } = busyProject();
    const execution = await started.promise;
    const registration = s.timeline.recent("owner", 100).at(-1);
    client.send("two", next, next.startsWith("/") ? registration?.id : undefined);
    await s.idle("owner");
    const reply = s.timeline.recent("owner", 100).at(-1);
    const interrupted = execution.aborted;
    release.resolve("verified output");
    await settled.promise;
    expect(interrupted).toBe(false);
    expect(reply?.text).toContain(next.startsWith("/") ? "正在执行" : "ordinary chat");
    expect(s.artifacts.list("owner")).toEqual([]);
    client.send("three", "/project sample status", source?.id);
    await s.idle("owner");
    client.send("four", "/project sample status", registration?.id);
    await s.idle("owner");
    expect(s.artifacts.list("owner")).toHaveLength(1);
    expect(ops.filter((op) => op === "run")).toHaveLength(1);
    expect(ops).not.toContain("cancel");
  },
);

test.each(["cancel", "stop", "correction", "offline", "shutdown"])(
  "%s still interrupts a device task after an unrelated chat took over the turn",
  async (act) => {
    const { s, client, started, release, settled, source } = busyProject();
    const execution = await started.promise;
    client.send("two", "ordinary question");
    await s.idle("owner");
    const before = execution.aborted;
    if (act === "cancel") client.send("three", "/project sample cancel", source?.id);
    if (act === "stop") client.stop();
    if (act === "offline") s.inbox.suspend(account);
    if (act === "shutdown") s.quiesce();
    if (act === "correction")
      s.timeline.append("owner", {
        eventKey: "amend",
        source: "desktop",
        role: "owner",
        kind: "correction",
        text: "Withdraw this",
        replyTo: source?.id,
      });
    await s.idle("owner");
    release.resolve("late");
    await settled.promise;
    expect(before).toBe(false);
    expect(execution.aborted).toBe(true);
    if (act === "cancel")
      expect(s.timeline.recent("owner", 100).at(-1)?.text).toContain("已确认取消");
    expect(s.artifacts.list("owner")).toEqual([]);
  },
);

test.each(["before", "during"])(
  "a command accepted %s an inbox gap cannot start for the first time on reconnect",
  async (arrival) => {
    const device = open({ preview: async () => "unexpected" });
    const ops: string[] = [];
    const s = service(async (body, stop) => {
      ops.push(body.op);
      return device.exchange(body, stop);
    });
    const client = paired(s);
    if (arrival === "before") client.send("one", run);
    s.inbox.suspend(account);
    if (arrival === "during") client.send("one", run);
    await s.idle(account.owner);
    expect(ops).toEqual([]);
    s.receive({ ...account, previous: "", next: "1", continuous: true, messages: [] });
    await s.idle(account.owner);
    expect(ops).toEqual([]);
    expect(s.artifacts.list("owner")).toEqual([]);
    client.send("two", run);
    await s.idle(account.owner);
    expect(ops).toEqual(["hello", "run"]);
    expect(s.artifacts.list("owner")).toHaveLength(1);
  },
);

const cancel = "/project sample cancel";

test.each(["cancel first", "chat first", "during hello", "during cancel"])(
  "%s keeps a quoted cancellation independent of chat and ignores replay",
  async (order) => {
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<string>();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const device = open({
      preview: async ({ signal }) => {
        started.resolve(signal);
        return release.promise;
      },
    });
    const ops: string[] = [];
    const s = service(async (frame, stop) => {
      ops.push(frame.op);
      if (ops.length > 2 && order === `during ${frame.op}`) {
        paused.resolve();
        await resume.promise;
      }
      return device.exchange(frame, stop);
    });
    const client = paired(s);
    const source = client.send("start", run);
    const work = await started.promise;
    const registration = s.timeline.recent("owner", 100).at(-1);
    const ref = order === "chat first" ? registration?.id : source?.id;
    if (order === "chat first") client.send("chat", "What is new?");
    const control = client.send("cancel", cancel, ref);
    if (order.startsWith("during")) await paused.promise;
    const answered = Promise.withResolvers<void>();
    const unwatch = s.store.subscribe(() => {
      if (s.timeline.recent("owner", 100).at(-1)?.text === "ordinary chat") answered.resolve();
    });
    if (order !== "chat first") client.send("chat", "What is new?");
    if (order.startsWith("during")) await answered.promise;
    unwatch();
    resume.resolve();
    await s.idle("owner");
    const interrupted = work.aborted;
    release.resolve("late");
    expect(client.send("cancel", cancel, ref)).toBeUndefined();
    await s.resume("owner");
    expect(ops).toEqual(["hello", "run", "hello", "cancel"]);
    expect(interrupted).toBe(true);
    const history = s.timeline.recent("owner", 100);
    expect(
      history.filter((m) => m.replyTo === control?.id && m.text.includes("已确认取消")),
    ).toHaveLength(1);
    if (order !== "chat first") expect(history.some((m) => m.text === "ordinary chat")).toBe(true);
    client.send("status", "/project sample status", source?.id);
    await s.idle("owner");
    expect(s.artifacts.list("owner")).toEqual([]);
  },
);

test("a cancelled request does not stop another job or authorize a run in the same batch", async () => {
  const starts = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()];
  const release = Promise.withResolvers<string>();
  let calls = 0;
  const device = open({
    preview: async ({ signal }) => {
      starts[calls++]?.resolve(signal);
      return release.promise;
    },
  });
  const ops: string[] = [];
  const s = service(async (frame, stop) => {
    ops.push(frame.op);
    return device.exchange(frame, stop);
  });
  const client = paired(s);
  const source = client.send("start", run);
  const first = await starts[0].promise;
  const secondSource = client.send("second", run);
  const second = await starts[1].promise;
  client.send("chat", "normal question");
  await s.idle("owner");
  const unrelated = s.timeline.recent("owner", 100).at(-1);
  client.send("bad-ref", cancel, unrelated?.id);
  client.send("wrong-project", "/project other cancel", source?.id);
  client.send("unquoted", cancel);
  client.send("example", "Please explain /project sample cancel", source?.id);
  await s.idle("owner");
  expect([first.aborted, second.aborted]).toEqual([false, false]);
  expect(ops).toEqual(["hello", "run", "hello", "run"]);
  client.send("cancel", cancel, source?.id);
  client.send("third", run);
  await s.idle("owner");
  const stopped = [first.aborted, second.aborted];
  release.resolve("second result");
  expect(stopped).toEqual([true, false]);
  expect(calls).toBe(2);
  client.send("lookup", "/project sample status", secondSource?.id);
  await s.idle("owner");
  expect(s.artifacts.list("owner").map((f) => f.sourceMessage)).toEqual([secondSource?.id]);
});

test("a late verified phone cancellation still narrows the cited job and cannot replay", async () => {
  const { s, source, ops, started, release, settled } = busyProject();
  const work = await started.promise;
  await s.delivery.flush(account, {
    available: () => true,
    send: async (part) => ({
      state: "accepted",
      serverId: part.message === source?.id ? "17" : "18",
    }),
  });
  const phone = { sender: "phone", bot: "bot", direct: true, at: 500 };
  const page = { ...account, continuous: true };
  s.receive({ ...page, previous: "", next: "a", messages: [{ ...phone, id: "31", text: "chat" }] });
  await s.idle("owner");
  const latest = s.store.head("owner").latest;
  const control = { ...phone, id: "30", text: cancel, quote: "18" };
  s.receive({
    ...page,
    previous: "a",
    next: "b",
    messages: [
      { ...control, sender: "other" },
      { ...control, direct: false },
      { ...control, id: "24", quote: "19" },
      { ...control, id: "25", transcribed: true },
      { ...control, id: "26", media: true },
    ],
  });
  await s.idle("owner");
  expect(work.aborted).toBe(false);
  expect(ops).toEqual(["hello", "run"]);
  const late = { ...page, previous: "b", next: "c", messages: [control] };
  s.receive(late);
  await s.idle("owner");
  const interrupted = work.aborted;
  release.resolve("late");
  await settled.promise;
  s.receive(late);
  s.receive({ ...late, previous: "c", next: "d" });
  await s.idle("owner");
  expect(interrupted).toBe(true);
  expect(s.store.head("owner").latest).toBe(latest);
  expect(ops).toEqual(["hello", "run", "hello", "cancel"]);
  expect(s.artifacts.list("owner")).toEqual([]);
});

test.each([480, 500, 515])(
  "a run first seen at %i on the final recovery page cannot start or replay after restart",
  async (at) => {
    let now = 100;
    const path = join(temp(), "profile.db");
    const ops: string[] = [];
    const device = open({ preview: async () => "only the fresh result" }, { now: () => now });
    const setup = () => {
      const s = new PersonalService({
        path,
        now: () => now,
        conversation: async () => "ordinary chat",
        project: {
          owner: "owner",
          project: "sample",
          device: "desk",
          exchange: async (frame, stop) => {
            ops.push(frame.op);
            return device.exchange(frame, stop);
          },
        },
      });
      onTestFinished(() => s.close());
      return s;
    };
    const before = setup();
    before.inbox.bind(account);
    const page = { ...account, continuous: true };
    now = 500;
    before.receive({ ...page, previous: "", next: "a", messages: [] });
    now = 520;
    before.inbox.suspend(account);
    now = 530;
    const message = { sender: "phone", bot: "bot", direct: true, at, id: "20", text: run };
    before.receive({ ...page, previous: "a", next: "b", messages: [message] });
    await before.idle("owner");
    expect(ops).toEqual([]);
    expect(before.artifacts.list("owner")).toEqual([]);
    before.close();
    const after = setup();
    after.receive({ ...page, previous: "b", next: "c", messages: [message] });
    await after.resume("owner");
    expect(ops).toEqual([]);
    after.receive({
      ...page,
      previous: "c",
      next: "d",
      messages: [{ ...message, at: now, id: "21", text: "chat" }],
    });
    await after.idle("owner");
    expect(after.timeline.recent("owner", 100).at(-1)?.text).toBe("ordinary chat");
    after.receive({
      ...page,
      previous: "d",
      next: "e",
      messages: [{ ...message, at: now, id: "22" }],
    });
    await after.idle("owner");
    expect(ops).toEqual(["hello", "run"]);
    expect(after.artifacts.list("owner")).toHaveLength(1);
  },
);

test.each(["correction", "deleted", "disconnect", "shutdown"])(
  "%s during cancellation hello invalidates the control even after chat",
  async (change) => {
    const device = open({ preview: async () => "unused" });
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const ops: string[] = [];
    const s = service(async (frame, stop) => {
      ops.push(frame.op);
      if (frame.op === "run") throw Error("unknown delivery");
      if (ops.length === 3) {
        paused.resolve();
        await resume.promise;
      }
      return device.exchange(frame, stop);
    });
    const client = paired(s);
    const source = client.send("start", run);
    await s.idle("owner");
    const control = client.send("cancel", cancel, source?.id);
    await paused.promise;
    client.send("chat", "What is new?");
    if (change === "disconnect") {
      s.inbox.suspend(account);
      s.receive({ ...account, previous: "", next: "a", messages: [], continuous: true });
    } else if (change === "shutdown") {
      s.quiesce();
    } else {
      s.timeline.append("owner", {
        eventKey: "withdraw-control",
        kind: change === "deleted" ? "deleted" : "correction",
        role: "owner",
        source: "desktop",
        text: change === "deleted" ? "" : "Ignore the cancel",
        replyTo: control?.id,
      });
    }
    resume.resolve();
    await s.idle("owner");
    await s.resume("owner");
    expect(ops).toEqual(["hello", "run", "hello"]);
    expect(s.timeline.recent("owner", 100).some((m) => m.text.includes("已确认取消"))).toBe(false);
  },
);

test("each of two cancellations in one batch stops only its own delayed ticket across restarts", async () => {
  const dir = temp();
  const path = join(dir, "profile.db");
  const journal = join(dir, "jobs.db");
  let calls = 0;
  const tasks = {
    preview: async () => {
      calls++;
      return "unexpected";
    },
  };
  let device = open(tasks, { journal });
  const delayed: ProjectFrame[] = [];
  const cancelled: string[] = [];
  const exchange: ProjectRoute["exchange"] = async (frame, stop) => {
    if (frame.op === "run") {
      delayed.push(frame);
      throw Error("dropped response");
    }
    if (frame.op === "cancel") cancelled.push(frame.request);
    return device.exchange(frame, stop);
  };
  const first = service(exchange, path);
  const client = paired(first);
  const a = client.send("run-a", run);
  await first.idle("owner");
  const b = client.send("run-b", run);
  await first.idle("owner");
  client.send("cancel-b", cancel, b?.id);
  client.send("chat", "What is new?");
  client.send("cancel-a", cancel, a?.id);
  await first.idle("owner");
  expect(delayed).toHaveLength(2);
  expect(cancelled).toHaveLength(2);
  expect(new Set(cancelled).size).toBe(2);
  first.close();
  device.close();
  device = open(tasks, { journal });
  const next = service(exchange, path);
  next.receive({ ...account, previous: "", next: "a", continuous: true, messages: [] });
  const again = paired(next);
  expect(again.send("cancel-a", cancel, a?.id)).toBeUndefined();
  expect(again.send("cancel-b", cancel, b?.id)).toBeUndefined();
  await next.resume("owner");
  for (const ticket of delayed)
    expect(await device.exchange(ticket, signal())).toMatchObject({ state: "cancelled" });
  expect(cancelled).toHaveLength(2);
  expect(calls).toBe(0);
  expect(next.artifacts.list("owner")).toEqual([]);
});

test("weak phone input and a different paired owner cannot cancel the cited job", async () => {
  const { s, source, ops, started, release, settled, client } = busyProject();
  const work = await started.promise;
  await s.delivery.flush(account, {
    available: () => true,
    send: async (part) => ({
      state: "accepted",
      serverId: part.message === source?.id ? "17" : "18",
    }),
  });
  s.receive({
    ...account,
    previous: "",
    next: "a",
    continuous: true,
    messages: [{ sender: "phone", bot: "bot", direct: true, at: 500, text: cancel, quote: "18" }],
  });
  const other = s.devices.pair(s.devices.invite("different"));
  expect(() =>
    s.devices.send(other.token, { requestId: "x", text: cancel, replyTo: source?.id }),
  ).toThrow("reference");
  const unrelated = s.devices.send(other.token, { requestId: "other-start", text: run });
  s.devices.send(other.token, { requestId: "other-cancel", text: cancel, replyTo: unrelated?.id });
  await s.idle("different");
  expect(work.aborted).toBe(false);
  expect(ops).toEqual(["hello", "run"]);
  client.send("own-cancel", cancel, source?.id);
  await s.idle("owner");
  expect(work.aborted).toBe(true);
  release.resolve("late");
  await settled.promise;
  expect(ops).toEqual(["hello", "run", "hello", "cancel"]);
});

test("an ordinary question older than checked keeps its original recovery behavior", async () => {
  const ops: string[] = [];
  const s = service(async (frame) => {
    ops.push(frame.op);
    throw Error("unexpected device call");
  });
  s.inbox.bind(account, 100);
  s.receive({ ...account, previous: "", next: "a", continuous: true, messages: [] });
  s.inbox.suspend(account);
  s.receive({
    ...account,
    previous: "a",
    next: "b",
    continuous: true,
    messages: [
      {
        sender: "phone",
        bot: "bot",
        direct: true,
        id: "42",
        at: 480,
        text: "Explain /project sample run preview",
      },
    ],
  });
  expect(s.inbox.pending("owner")).toMatchObject([{ actionable: 1, reason: null }]);
  await s.idle("owner");
  expect(s.timeline.recent("owner", 100).at(-1)?.text).toBe("ordinary chat");
  expect(ops).toEqual([]);
});

test.each(["stop", "chat"])(
  "a delayed phone run cannot overtake a newer desktop %s, but a fresh run still works",
  async (decision) => {
    const frames: string[] = [];
    const device = open({ preview: async () => "fresh result" });
    const s = service(async (body, stop) => {
      frames.push(body.op);
      return device.exchange(body, stop);
    });
    s.inbox.bind(account, 100);
    const { token } = s.devices.pair(s.devices.invite(account.owner));
    if (decision === "stop") s.devices.stop(token, "stop");
    else s.devices.send(token, { requestId: "chat", text: "Please wait" });
    await s.idle(account.owner);
    const latest = s.store.head(account.owner).latest;
    const page = { ...account, continuous: true };
    const phone = { sender: "phone", bot: "bot", direct: true, at: 490, id: "21", text: run };
    s.receive({ ...page, previous: "", next: "a", messages: [phone] });
    await s.idle(account.owner);
    expect(frames).toEqual([]);
    expect(s.store.head(account.owner).latest).toBe(latest);
    expect(s.inbox.cursor(account.owner)).toBe("a");
    expect(s.devices.history(token, 0).messages.filter((m) => m.text === run)).toHaveLength(1);
    s.receive({
      ...page,
      previous: "a",
      next: "b",
      messages: [phone, { ...phone, at: 500, id: "22" }],
    });
    await s.idle(account.owner);
    expect(frames).toEqual(["hello", "run"]);
    expect(s.devices.list(token)).toHaveLength(1);
  },
);

for (const reply of ["running", "lost"] as const) {
  test.each(["stop", "correction", "offline", "shutdown", "cancel", "finish"])(
    `a ${reply} run reply keeps the active device interruptible until %s`,
    async (act) => {
      const { s, client, ops, started, release, settled, source } = busyProject(reply);
      await s.idle("owner");
      const execution = await started.promise;
      expect(s.timeline.recent("owner", 100).at(-1)?.text).toContain(
        reply === "lost" ? "未核实" : "正在执行",
      );
      client.send("chat", "Can we keep talking?");
      await s.idle("owner");
      expect(s.timeline.recent("owner", 100).at(-1)?.text).toBe("ordinary chat");
      expect(execution.aborted).toBe(false);
      if (act === "stop") client.stop();
      if (act === "correction")
        s.timeline.append("owner", {
          eventKey: "withdraw",
          source: "desktop",
          role: "owner",
          kind: "correction",
          text: "Withdraw this",
          replyTo: source?.id,
        });
      if (act === "offline") {
        s.inbox.suspend(account);
        s.receive({ ...account, previous: "", next: "a", continuous: true, messages: [] });
      }
      if (act === "shutdown") s.quiesce();
      if (act === "cancel") client.send("cancel", "/project sample cancel", source?.id);
      await s.idle("owner");
      const interrupted = execution.aborted;
      release.resolve("verified result");
      expect(await settled.promise).toMatchObject({
        state: act === "finish" ? "done" : "cancelled",
      });
      expect(interrupted).toBe(act !== "finish");
      expect(s.artifacts.list("owner")).toEqual([]);
      if (act === "finish") {
        client.send("status", "/project sample status", source?.id);
        await s.idle("owner");
        expect(s.artifacts.list("owner")).toHaveLength(1);
      }
      expect(ops).toEqual(
        act === "finish"
          ? ["hello", "run", "hello", "status"]
          : act === "cancel"
            ? ["hello", "run", "hello", "cancel"]
            : ["hello", "run"],
      );
    },
  );
}
