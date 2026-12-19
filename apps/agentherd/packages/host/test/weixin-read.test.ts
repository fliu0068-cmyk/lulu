import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Herd } from "@agentherd/core";
import { afterEach, expect, it, vi } from "vitest";
import type { WeixinReadRequest } from "../src/api.ts";
import { Host } from "../src/host.ts";
import { WeixinRead } from "../src/weixin-read.ts";

let userHome: string;
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(userHome, { recursive: true, force: true });
});

function setup() {
  userHome = mkdtempSync(join(tmpdir(), "wx-read-"));
  const profile = `.lulu-wx-${"a".repeat(24)}`;
  const home = join(userHome, profile);
  const dir = join(userHome, "Library", "Application Support", "MiniHarness-Lulu-Weixin");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, "weixin-workspace"), { recursive: true });
  const session = randomUUID();
  const link = "b".repeat(64);
  const bind = (owner: string) =>
    writeFileSync(
      join(dir, "shared.link"),
      JSON.stringify({
        profile,
        session,
        link,
        bot: "d".repeat(64),
        owner,
      }),
    );
  writeFileSync(join(dir, "desktop.link"), link);
  bind("a".repeat(64));
  const id = randomUUID();
  const row = {
    task: { id, updatedAt: "1", startedAt: "0", stage: "done", title: "private" },
    cwd: userHome,
    profileId: "pi",
    agentSessionId: "original",
  };
  const transcript = vi.fn(() => [
    { role: "prompt", text: "secret" },
    { role: "agent", text: "report" },
  ]);
  const store = {
    tasks: () => [row, { ...row, cwd: join(home, "weixin-workspace") }],
    task: (key: string) => (key === id ? row : undefined),
    transcript,
  };
  const status = { channel: { local: true, bound: true, connected: true }, mode: "observe" };
  const ctx = {
    opts: { home, userHome },
    status: () => status,
    herd: { store },
    weixinRead: new WeakMap(),
  };
  Object.setPrototypeOf(ctx, Host.prototype);
  Object.assign(ctx, { emitTasks: () => {} });
  const open = () => Host.prototype.weixinOpen.call(ctx as unknown as Host, id, "read");
  function call(op: WeixinReadRequest["op"], extras: Partial<WeixinReadRequest> = {}) {
    return Host.prototype.weixinAgent.call(ctx as unknown as Host, { session, op, ...extras });
  }
  function discover() {
    open();
    const r = call("discover");
    if (r.state !== "ok" || !r.tasks) throw Error("discovery failed");
    expect(r.tasks).toEqual([{ id, stage: "done", version: expect.any(String) }]);
    return r.tasks[0].version;
  }
  function grant() {
    const version = discover();
    const r = call("grant", { id, version });
    if (!("token" in r)) throw Error("grant failed");
    expect(call("grant", { id, version })).toEqual(denied);
    return { id, token: r.token };
  }
  return { row, call, grant, discover, transcript, status, bind, id };
}

const denied = { state: "denied" };

it("requires a valid local binding and a fresh, single-use task version", () => {
  const { row, call, discover, id, transcript, status } = setup();
  expect(call("discover", { session: randomUUID() })).toEqual(denied);
  status.channel.bound = false;
  expect(call("discover")).toEqual(denied);
  status.channel.bound = true;
  const version = discover();
  row.task.updatedAt = "2";
  expect(call("grant", { id, version })).toEqual(denied);
  const now = Date.now();
  const next = discover();
  vi.spyOn(Date, "now").mockReturnValue(now + 181_000);
  expect(call("grant", { id, version: next })).toEqual(denied);
  expect(transcript).not.toHaveBeenCalled();
});

it("limits the report to one task and denies all write and replay attempts", () => {
  const { call, grant, transcript } = setup();
  const key = grant();
  expect(call("inspect", { ...key, id: randomUUID() })).toEqual(denied);
  expect(call("inspect", { ...key, token: "wrong" })).toEqual(denied);
  expect(call("send" as "inspect", key)).toEqual(denied);
  expect(transcript).not.toHaveBeenCalled();
  expect(call("inspect", key)).toEqual({ state: "readonly", stage: "done", report: "report" });
  transcript.mockReturnValue([{ role: "prompt", text: "secret" }]);
  expect(call("inspect", key)).toMatchObject({ report: "" });
  expect(call("revoke", key)).toEqual({ state: "ok" });
  expect(call("inspect", key)).toEqual(denied);
});

it.each(["owner", "cwd", "profile", "session", "expiry"])("invalidates on %s change", (change) => {
  const { row, call, bind, grant, transcript } = setup();
  const key = grant();
  if (change === "owner") bind("e".repeat(64));
  if (change === "cwd") row.cwd = tmpdir();
  if (change === "profile") row.profileId = "claude";
  if (change === "session") row.agentSessionId = "new";
  if (change === "expiry") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 900_000);
  expect(call("inspect", key)).toEqual(denied);
  expect(transcript).not.toHaveBeenCalled();
});

it("hides task existence until desktop invitation and blocks read-to-text escalation", () => {
  const { call, id, discover } = setup();
  expect(call("discover")).toEqual({ state: "ok", tasks: [] });
  const version = discover();
  expect(call("grant", { id, version, scope: "text" })).toEqual(denied);
  expect(call("discover", { scope: "text" })).toEqual({ state: "ok", tasks: [] });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 181000);
  expect(call("discover")).toEqual({ state: "ok", tasks: [] });
});

function relayFixture(live = false) {
  const { row, id } = setup();
  const records = new Map<string, unknown>();
  const controller = new AbortController();
  const handoff = { waiting: true, epoch: "one", signal: controller.signal };
  if (live) row.task.stage = "working";
  const relayText = vi.fn(async () => "unknown");
  const canRelayText = vi.fn(() => true);
  const herd = {
    canRelayText,
    textHandoff: () => (live ? handoff : undefined),
    relayText,
    store: {
      task: () => row,
      transcript: () => [],
      memory: { redact: (text: string) => text },
      getState: (key: string) => records.get(key),
      claimRequest: (key: string, claim: string) => {
        if (records.has(key)) return false;
        records.set(key, claim);
        return true;
      },
      settleRequest: (key: string, claim: string, outcome: string) => {
        if (records.get(key) !== claim) return false;
        records.set(key, outcome);
        return true;
      },
    },
  } as unknown as Herd;
  const policy = { authority: () => "original", bindingId: "stable", changed: vi.fn() };
  const access = new WeixinRead();
  const home = join(userHome, `.lulu-wx-${"a".repeat(24)}`);
  function run(op: WeixinReadRequest["op"], args: Partial<WeixinReadRequest> = {}) {
    return access.run(
      { op, id, session: "fixture", scope: "text", ...args },
      "generation",
      home,
      herd,
      policy,
    );
  }
  function grant() {
    expect(access.open(id, "text", "generation", home, herd, policy)).toBe(true);
    const list = run("discover");
    if (list.state !== "ok" || !list.tasks?.length) throw Error("no invitation");
    const key = run("grant", { version: list.tasks[0].version });
    if (!("token" in key) || key.state !== "text") throw Error("no grant");
    return {
      version: key.version,
      token: key.token,
      requestId: "d".repeat(64),
      text: "owner text",
    };
  }
  return {
    grant,
    run,
    access,
    policy,
    relayText,
    row,
    handoff,
    controller,
    records,
    canRelayText,
    herd,
  };
}

it("does not overwrite a competing request claim between lookup and dispatch", async () => {
  const { grant, run, access, records, relayText, canRelayText, herd } = relayFixture();
  const key = grant();
  let seen = "";
  const get = herd.store.getState;
  vi.spyOn(herd.store, "getState").mockImplementation((id) => {
    seen = id;
    return get(id);
  });
  canRelayText.mockImplementation(() => {
    if (seen) records.set(seen, "other");
    return true;
  });
  expect(run("send", key)).toEqual({ state: "duplicate" });
  await new Promise((resolve) => setImmediate(resolve));
  expect(relayText).not.toHaveBeenCalled();
  expect([...records.values()]).toEqual(["other"]);
  access.reclaim();
});

it("does not dispatch a queued request after losing its claim", async () => {
  const { grant, run, access, records, relayText } = relayFixture();
  expect(run("send", grant())).toEqual({ state: "queued" });
  for (const id of records.keys()) records.set(id, "another claim");
  await new Promise((resolve) => setImmediate(resolve));
  expect(relayText).not.toHaveBeenCalled();
  expect([...records.values()]).toEqual(["another claim"]);
  access.reclaim();
});

it("does not rotate a grant when the completed request lost its claim", async () => {
  const { grant, run, access, records, relayText, row } = relayFixture();
  const key = grant();
  relayText.mockImplementationOnce(async () => {
    row.task.updatedAt = "2";
    for (const id of records.keys()) records.set(id, "denied");
    return "done";
  });
  expect(run("send", key)).toEqual({ state: "queued" });
  await new Promise((resolve) => setImmediate(resolve));
  expect(run("inspect", key)).toMatchObject({
    outcome: "unknown",
    version: key.version,
    report: "",
  });
  expect([...records.values()]).toEqual(["denied"]);
  access.reclaim();
});

it("cannot overwrite a durable outcome with a late completion after reclaim", async () => {
  const { grant, run, access, records, relayText } = relayFixture();
  const key = grant();
  let finish!: (value: string) => void;
  relayText.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  expect(run("send", key)).toEqual({ state: "queued" });
  await new Promise((resolve) => setImmediate(resolve));
  access.reclaim();
  for (const id of records.keys()) records.set(id, "denied");
  finish("done");
  await new Promise((resolve) => setImmediate(resolve));
  expect([...records.values()]).toEqual(["denied"]);
});

it("consumes a request before dispatch, even across desktop reclaim and regrant", async () => {
  const { grant, run, access, relayText } = relayFixture();
  const key = grant();
  expect(run("send", { ...key, text: " !shell" })).toEqual(denied);
  expect(run("send", key)).toEqual({ state: "queued" });
  expect(run("send", key)).toEqual({ state: "busy" });
  expect(access.reclaim()).toBe(true);
  await new Promise((resolve) => setImmediate(resolve));
  const next = grant();
  expect(run("send", key)).toEqual(denied);
  expect(run("send", next)).toEqual({ state: "duplicate" });
  expect(relayText).not.toHaveBeenCalled();
  access.reclaim();
});

it("does not unlock an unknown turn and invalidates a changed model authority", async () => {
  const { grant, run, policy, relayText } = relayFixture();
  const key = grant();
  expect(run("send", key)).toEqual({ state: "queued" });
  await new Promise((resolve) => setImmediate(resolve));
  expect(run("inspect", key)).toMatchObject({ outcome: "unknown", report: "" });
  expect(run("send", { ...key, requestId: "e".repeat(64) })).toEqual(denied);
  policy.authority = () => "changed";
  expect(run("inspect", key)).toEqual(denied);
  policy.authority = () => "original";
  expect(run("inspect", key)).toEqual(denied);
  expect(relayText).toHaveBeenCalledTimes(1);
});

it("only inspection of the original settled turn can rotate a waiting grant into a writer", async () => {
  const { grant, run, records, relayText, row, handoff } = relayFixture(true);
  const key = grant();
  expect(run("inspect", key)).toMatchObject({ outcome: "waiting", report: "" });
  expect(run("send", key)).toEqual({ state: "busy" });
  row.task.stage = "done";
  row.task.updatedAt = "2";
  handoff.waiting = false;
  expect(run("send", key)).toEqual({ state: "busy" });
  expect(records.size).toBe(0);
  const ready = run("inspect", key);
  if (!("outcome" in ready)) throw Error("failed to settle");
  expect(ready.outcome).toBe("ready");
  expect(ready.version).not.toBe(key.version);
  expect(run("send", key)).toEqual(denied);
  expect(run("send", { ...key, version: ready.version })).toEqual({ state: "queued" });
  handoff.epoch = "another turn";
  await new Promise((resolve) => setImmediate(resolve));
  expect(relayText).not.toHaveBeenCalled();
});

it.each(["expiry", "steer", "approval", "reclaim", "model"])(
  "invalidates a waiting offer on %s without accepting a body",
  (change) => {
    const { grant, run, access, controller, policy, handoff, row, records } = relayFixture(true);
    const key = grant();
    if (change === "expiry") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 900001);
    if (change === "steer") handoff.epoch = "two";
    if (change === "approval") {
      controller.abort();
      expect(access.view()).toBeUndefined();
    }
    if (change === "reclaim") expect(access.reclaim()).toBe(true);
    if (change === "model") policy.authority = () => "changed";
    row.task.stage = "done";
    handoff.waiting = false;
    expect(run("inspect", key)).toEqual(denied);
    expect(run("send", key)).toEqual(denied);
    expect(records.size).toBe(0);
  },
);

it("rejects phone commands before reserving an isolated text request", () => {
  const { grant, run, access, relayText, records } = relayFixture();
  const key = grant();
  for (const text of [
    "恢复 #2 另一项目",
    "重发上一份附件",
    "附件「项目资料.txt」未收到",
    "以后回答详细",
    "以后叫我小林",
    "核对回答方式",
    " 清空补充 2 ",
    "提交补充 #2",
    "创建任务：整理",
    "批量新建\nA\nB",
    "新建 内容",
    "返回噜噜",
    "确认提交",
    "/end",
    "同意这一步",
  ]) {
    expect(run("send", { ...key, text })).toEqual(denied);
  }
  expect(records.size).toBe(0);
  expect(relayText).not.toHaveBeenCalled();
  expect(run("send", { ...key, text: "帮我解释如何恢复文档" })).toEqual({ state: "queued" });
  access.reclaim();
});
