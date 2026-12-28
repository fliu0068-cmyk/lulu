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
