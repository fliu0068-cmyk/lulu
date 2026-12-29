import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { channel, mainSession, registerBoundChannel } from "../bridge.mjs";
import { waitForLulu } from "../readiness.mjs";

const owner = { accountId: "fixture-im-bot", senderId: "fixture@im.wechat" };
const expected = { pid: process.pid, ...owner };
function marker(t) {
  const home = mkdtempDisposableSync(join(tmpdir(), "lulu-gate-"));
  t.after(() => home.remove());
  const file = join(home.path, "ready");
  const write = (value = expected) => writeFileSync(file,
    typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  return { file, write, home: home.path };
}

function receiver(wait) {
  let started = 0;
  const upstream = { id: channel, gateway: { async startAccount() { started++; } },
    outbound: { sendText() {}, sendMedia() {} } };
  const cfg = { session: { dmScope: "main" }, channels: { [channel]: { enabled: true } },
    plugins: { entries: { lulu: { enabled: true, config: {
      enabled: true, sessionKey: mainSession, weixin: { channel, ...owner },
    } } } } };
  const controller = new AbortController();
  const ctx = { cfg, accountId: owner.accountId, abortSignal: controller.signal,
    account: { accountId: owner.accountId, configured: true, enabled: true },
    channelRuntime: { reply: { finalizeInboundContext: (v) => v } } };
  let gateway;
  registerBoundChannel({ config: cfg, registerChannel: ({ plugin }) => { gateway = plugin.gateway; } },
    { register(next) { next.registerChannel({ plugin: upstream }); } }, wait);
  return { ctx, controller, start: () => gateway.startAccount(ctx), started: () => started };
}

test("the real receive gate waits for the current launch before calling Tencent", async (t) => {
  const { file, write } = marker(t);
  const before = process.env.LULU_SERVICE_READY;
  t.after(() => {
    if (before === undefined) delete process.env.LULU_SERVICE_READY;
    else process.env.LULU_SERVICE_READY = before;
  });
  delete process.env.LULU_SERVICE_READY;
  const r = receiver();
  await assert.rejects(r.start(), /readiness/u);
  process.env.LULU_SERVICE_READY = file;
  const task = r.start();
  assert.equal(r.started(), 0);
  write();
  await task;
  assert.equal(r.started(), 1);
  write({ ...expected, pid: process.pid + 1 });
  await assert.rejects(r.start(), /readiness/u);
  assert.equal(r.started(), 1);
});

test("only a missing receipt is retryable and startup waits at most 20 seconds", async (t) => {
  const { file, write } = marker(t);
  let elapsed = 0;
  const options = { file, now: () => elapsed, pause: async (ms) => { elapsed += ms; } };
  const r = receiver((binding, signal) => waitForLulu(binding, signal, options));
  await assert.rejects(r.start(), /20 seconds/u);
  assert.equal(elapsed, 20_000);
  for (const value of [{ pid: process.pid }, { ...expected, accountId: "other" },
    { ...expected, senderId: "other@im.wechat" }, { ...expected, extra: true },
    { ...expected, pid: String(process.pid) }, "{private fixture:", "", "x".repeat(1025)]) {
    write(value);
    await assert.rejects(r.start(), /^Error: Lulu service readiness could not be verified\.$/u);
  }
  await assert.rejects(waitForLulu(owner, undefined, { file: "relative" }), /readiness/u);
  assert.equal(elapsed, 20_000);
  assert.equal(r.started(), 0);
});

test("a readable marker is insufficient without private directory and file ownership boundaries", async (t) => {
  const { home, file, write } = marker(t);
  write();
  const check = (path = file) => waitForLulu(owner, undefined, { file: path });
  await check();
  chmodSync(file, 0o640);
  await assert.rejects(check(), /readiness/u);
  chmodSync(file, 0o600);
  chmodSync(home, 0o755);
  await assert.rejects(check(), /readiness/u);
  chmodSync(home, 0o700);
  const symbolic = join(home, "symbolic");
  symlinkSync(file, symbolic);
  await assert.rejects(check(symbolic), /readiness/u);
  const parent = join(home, "parent");
  symlinkSync(home, parent);
  await assert.rejects(check(join(parent, "ready")), /readiness/u);
  linkSync(file, join(home, "second"));
  await assert.rejects(check(), /readiness/u);
});

test("an aborted, disabled or rebound receiver cannot start after a readiness wait", async (t) => {
  const { file } = marker(t);
  const pending = receiver((binding, signal) => waitForLulu(binding, signal, { file }));
  const task = pending.start();
  pending.controller.abort();
  await assert.rejects(task, { name: "AbortError" });
  assert.equal(pending.started(), 0);
  for (const change of [
    r => r.controller.abort(),
    r => { r.ctx.account.enabled = false; },
    r => { r.ctx.cfg.plugins.entries.lulu.config.weixin.senderId = "new@im.wechat"; },
  ]) {
    const r = receiver(async () => change(r));
    await assert.rejects(r.start());
    assert.equal(r.started(), 0);
  }
});
