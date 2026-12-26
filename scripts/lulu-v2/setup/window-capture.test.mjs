// No production windows, real transport, model, clipboard or permission prompts.
// The opt-in AppKit case only targets a new, uniquely named fixture bundle.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const candidate = process.env.LULU_TEST_CANDIDATE;
const source = fileURLToPath(new URL("../../../apps/agentherd/apps/desktop/native/LuluWindow.swift", import.meta.url));
const res = candidate && realpathSync(join(candidate, "Contents/Resources"));
function binary(t) {
  if (res) {
    const helper = join(res, "trial/LuluWindow");
    assert.equal(realpathSync(helper), helper);
    assert.equal(realpathSync(process.execPath), join(res, "trial/node"));
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", helper]);
    return helper;
  }
  const dir = mkdtempSync(join(tmpdir(), "lulu-helper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "LuluWindow");
  execFileSync("/usr/bin/xcrun", ["swiftc", "-parse-as-library", "-target", "arm64-apple-macosx14.0", source, "-o", path]);
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", path], { stdio: "pipe" });
  return path;
}
const invoke = (path, args) => JSON.parse(execFileSync(path, args, {
  encoding: "utf8", timeout: 12000, maxBuffer: 12 * 1024 * 1024,
}));

test("only a valid single-window operation is accepted by the packaged command line", {
  skip: process.platform !== "darwin",
}, (t) => {
  const helper = binary(t);
  const status = invoke(helper, ["check"]);
  assert.deepEqual(Object.keys(status).sort(), ["accessibility", "screenCapture", "unlocked"]);
  assert.ok(Object.values(status).every((v) => typeof v === "boolean"));
  for (const args of [[], ["list"], ["list", ""], ["list", "a\nb"], ["check", "extra"],
    ["capture", "example"], ["capture", "example", "broken"], ["capture", "example", "0".repeat(64), "extra"],
    ["screenshot"], ["fullscreen"], ["fill"], ["click"], ["inspect"], ["focus"], ["activate"], ["fixture"]]) {
    const result = spawnSync(helper, args, { encoding: "utf8", timeout: 2500 });
    assert.equal(result.status, 64);
    assert.equal(result.stdout + result.stderr, "");
  }
});

test("two same-title AppKit windows, private selection, four markers and same-position replacement", {
  skip: process.platform !== "darwin" || process.env.LULU_TEST_WINDOW_PAIR !== "1", timeout: 60000,
}, async (t) => {
  const helper = binary(t);
  const state = invoke(helper, ["check"]);
  assert.ok(state.unlocked && state.accessibility && state.screenCapture,
    "Requires an already unlocked, authorized local session. No permission was requested.");
  const root = mkdtempSync(join(tmpdir(), "lulu-window-pair-"));
  let fixture;
  t.after(async () => {
    if (fixture && fixture.exitCode === null && fixture.signalCode === null) {
      const exit = once(fixture, "exit");
      fixture.kill();
      await exit;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const bundle = join(root, "LuluWindowPair.app");
  const id = "local.lulu.pair-" + randomUUID().toLowerCase();
  const exe = join(bundle, "Contents/MacOS/LuluWindowPair");
  mkdirSync(join(bundle, "Contents/MacOS"), { recursive: true });
  writeFileSync(join(bundle, "Contents/Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
    '<key>CFBundleExecutable</key><string>LuluWindowPair</string><key>CFBundleIdentifier</key><string>' +
    id + '</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>');
  execFileSync("/usr/bin/xcrun", ["swiftc", "-target", "arm64-apple-macosx14.0",
    fileURLToPath(new URL("./fixtures/WindowPair.swift", import.meta.url)), "-o", exe]);
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", bundle], { stdio: "pipe" });
  const host = res ? join(res, "host") : join(import.meta.dirname, "../../../apps/agentherd");
  const adapter = res ? join(res, "trial/scripts/lulu-v2/weixin") : join(import.meta.dirname, "../weixin");
  const { windowCapture } = await import(join(host, "packages/host/src/window-capture.ts"));
  const { parseBatchAnswer } = await import(join(host, "packages/core/src/inbox.ts"));
  const { WeixinChannel } = await import(join(adapter, "native-channel.mjs"));
  const { openState } = await import(join(adapter, "bridge.mjs"));
  const { pairedFixture } = await import("../weixin/fixtures/paired.mjs");
  const { decryptAesEcb } = await import(join(adapter, "node_modules/@tencent-weixin/openclaw-weixin/dist/src/cdn/aes-ecb.js"));
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
  await f.init();
  let count = 0;
  const native = windowCapture(async (args) => {
    assert.equal(args[1], id);
    if (args[0] === "capture") count++;
    const result = invoke(helper, args);
    if (!["windows", "image"].includes(result.state)) t.diagnostic("native state: " + result.state);
    return result;
  });
  f.channel.windowCapture = native;
  let ticket, markerCode, verified = 0;
  f.channel.api.getUploadUrl = async (p) => { ticket = p; return { upload_param: "fixture" }; };
  f.channel.api.uploadFetch = async (_, options) => {
    const image = decryptAesEcb(options.body, Buffer.from(ticket.aeskey, "hex"));
    const marks = spawnSync(exe, ["verify"], { input: image, encoding: "utf8", timeout: 2000 });
    markerCode = marks.status;
    assert.equal(marks.status, 0, "the selected window must have all four expected markers");
    assert.equal(marks.stdout.trim(), "four markers");
    verified++;
    return new Response(null, { headers: { "x-encrypted-param": "mock" } });
  };
  fixture = spawn(exe, [], { stdio: ["pipe", "pipe", "ignore"] });
  await once(fixture.stdout, "data");
  let list;
  for (let tryNo = 0; tryNo < 12; tryNo++) {
    await wait(150);
    list = await native.list(id);
    if (list.windows?.length === 2) break;
  }
  assert.equal(list.windows?.length, 2, list.error);
  const offer = async () => {
    f.later(500);
    await f.say("请截取 " + id + " 的窗口");
    await f.channel.windowRequest(f.received.at(-1)).propose(id);
    const choices = f.sent.at(-1);
    const lines = choices.text.split("\n").slice(1);
    assert.equal(lines.length, 2);
    const x = lines.map((line) => Number(line.match(/\((-?[0-9]+),/u)?.[1]));
    assert.ok(x.every(Number.isFinite));
    f.later(500);
    await f.say(x[0] > x[1] ? "第一个" : "第二个", choices.id);
    await f.channel.queue;
    const card = f.sent.at(-1);
    assert.match(card.text, /确认后/u);
    return card;
  };
  const card = await offer();
  assert.equal(count, 0);
  f.later(500);
  await f.say("同意", card.id);
  await f.channel.windows.settled();
  await f.channel.queue;
  assert.equal(count, 1);
  assert.equal(verified, 1, "marker validator " + markerCode + ", receiver " + (f.sent.at(-1).text ?? "image"));
  assert.equal(f.sent.at(-1).item.type, 2);
  const stale = await offer();
  const changed = once(fixture.stdout, "data");
  fixture.stdin.write("replace\n");
  await changed;
  await wait(250);
  f.later(500);
  await f.say("同意", stale.id);
  await f.channel.windows.settled();
  await f.channel.queue;
  assert.equal(count, 1);
  assert.equal(verified, 1, "marker validator " + markerCode + ", receiver " + (f.sent.at(-1).text ?? "image"));
  assert.match(f.sent.at(-1).text, /变化|关闭|核实|区分/);
});
