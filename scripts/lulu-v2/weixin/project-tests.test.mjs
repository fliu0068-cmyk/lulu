// An ordinary approval must never start an install or select machine access.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { join, sep } from "node:path";
import test, { after } from "node:test";
import { binding, pairedFixture } from "./fixtures/paired.mjs";

const candidate = process.env.LULU_TEST_CANDIDATE;
const res = candidate && realpathSync(join(candidate, "Contents/Resources"));
const host = res ? join(res, "host") : join(import.meta.dirname, "../../../apps/agentherd");
const channel = res ? join(res, "trial/scripts/lulu-v2/weixin") : import.meta.dirname;
function runtime(...parts) {
  const path = realpathSync(join(...parts));
  if (res) assert.ok(path.startsWith(res + sep), "module outside signed app");
  return path;
}
if (res) assert.equal(realpathSync(process.execPath), runtime(res, "trial/node"));
const { WeixinChannel } = await import(runtime(channel, "native-channel.mjs"));
const { openState } = await import(runtime(channel, "bridge.mjs"));
const { parseBatchAnswer } = await import(runtime(host, "packages/core/src/inbox.ts"));

test("only the matching explicit one-request machine decision can start project tests", async (t) => {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
  await f.init();
  const offer = {
    kind: "item",
    risk: "high",
    itemId: "grant:machine-decision",
    title: "安装依赖并测试",
    body: "仅本次。在选定项目运行 npm install 及 npm test。可访问项目外文件和网络。",
    options: [
      { action: "grant-machine", label: "本次整机全权" },
      { action: "deny", label: "拒绝" },
    ],
  };
  await f.channel.send(offer);
  await f.channel.queue;
  const quote = f.sent.at(-1);
  assert.match(quote.text, /本次整机全权/u);
  for (const answer of ["同意", "仅允许本步", "按目录允许", "始终允许这个项目"])
    await f.say(answer, quote.id);
  await f.say("本次整机全权");
  const voice = f.packet("本次整机全权", quote.id);
  voice.item_list[0] = {
    type: 3,
    voice_item: { text: "本次整机全权" },
    ref_msg: { svr_id: quote.id },
  };
  await f.channel.receive(voice);
  assert.deepEqual(f.received, []);
  await f.say("本次整机全权", quote.id);
  await f.say("本次整机全权", quote.id);
  assert.deepEqual(f.received, [
    { kind: "action", from: "local-owner", target: offer.itemId, action: "grant-machine" },
  ]);
});

const { Herd } = await import(runtime(host, "packages/core/src/herd.ts"));
const { PetFeed } = await import(runtime(host, "packages/host/src/pet.ts"));
const { filePlanner, prepareFileGrant } = await import(runtime(host, "packages/host/src/scoped-files.ts"));
const { testPlanner } = await import(runtime(host, "packages/host/src/task-exec.ts"));
const { packagedRuntime } = await import(runtime(host, "packages/host/src/macos-exec.ts"));
const mac = { skip: process.platform !== "darwin" };

function temp(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

let compiled, build;
after(() => {
  if (build) rmSync(build, { recursive: true, force: true });
});
function binaries() {
  const system = packagedRuntime();
  if (res) {
    assert.equal(runtime(res, "trial/LuluTasks"), system.launcher);
    assert.equal(runtime(res, "trial/node"), system.node);
    return system;
  }
  if (!compiled) {
    build = temp("lulu-test-build-");
    compiled = join(build, "LuluTasks");
    execFileSync("/usr/bin/xcrun", [
      "swiftc",
      "-O",
      runtime(host, "apps/desktop/native/LuluTasks.swift"),
      "-o",
      compiled,
    ]);
  }
  return { ...system, node: realpathSync(process.execPath), launcher: compiled };
}

function workspace(t) {
  const base = temp("lulu-tests-");
  const project = join(base, "原项目 with spaces");
  const cache = join(base, "cache");
  const home = join(base, "home");
  for (const dir of [project, cache, home]) mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const entry = join(project, "math.test.cjs");
  const source = join(project, "math.cjs");
  const environment = { ...binaries(), home };
  const prepare = testPlanner(environment);
  const restricted = "运行受限测试「" + entry + "」只读「" + source + "」缓存「" + cache + "」";
  const install = "安装依赖并测试「" + project + "」";
  const machine = "整机运行测试「" + project + "」";
  writeFileSync(entry, 'require("node:assert/strict").equal(require("./math.cjs")(21),42)');
  writeFileSync(source, "module.exports = n => n * 2;");
  return {
    base,
    project,
    cache,
    home,
    entry,
    source,
    environment,
    prepare,
    restricted,
    install,
    machine,
  };
}

async function waitFor(check, description) {
  const end = Date.now() + 15000;
  do {
    if (await check()) return;
    await delay(15);
  } while (Date.now() < end);
  assert.fail("Timed out waiting for " + description);
}

async function owner(t, work, check = () => true, profile) {
  const f = pairedFixture(t, { WeixinChannel, openState, parseBatchAnswer });
  const feed = new PetFeed({ changed() {} });
  const herd = new Herd({
    home: profile ?? f.home,
    userHome: work.home,
    channel: feed.wrap(f.channel),
    binding,
    profiles: [],
    mode: "observe",
    bindingCurrent: () => f.channel.live() && check(),
    prepareGrant: work.files ?? prepareFileGrant,
    followUpScope: "d".repeat(64),
    ownerSentAt: (message) => f.channel.ownerSentAt(message),
    prepareTest: work.prepare,
  });
  await herd.start();
  const result = async (pattern) => {
    await waitFor(async () => {
      await f.channel.queue;
      return f.sent.some((m) => pattern.test(m.text));
    }, String(pattern));
  };
  const offer = async (text) => {
    await f.say(text);
    await f.channel.queue;
    const card = feed.pending().at(-1);
    assert.ok(card?.target.startsWith("grant:"), "expected a new owner-only card");
    return { card, quote: f.sent.at(-1) };
  };
  return { f, feed, herd, result, offer };
}

async function loopback(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + server.address().port;
}

test(
  "selected tests and a Node child share the limits, not path access to private data",
  mac,
  async (t) => {
    const w = workspace(t);
    const secret = join(w.base, "private.cjs");
    const alias = join(w.project, "alias.cjs");
    const marker = join(w.base, "outside-change");
    const hidden = join(w.project, ".env");
    writeFileSync(secret, "unchanged");
    writeFileSync(hidden, "private");
    linkSync(secret, alias);
    symlinkSync(secret, join(w.cache, "other.cjs"));
    symlinkSync(secret, join(w.project, "linked.cjs"));
    let requests = 0;
    const url = await loopback(t, (_req, res) => {
      requests++;
      res.end("local control");
    });
    assert.equal(await (await fetch(url)).text(), "local control");
    const checks = [
      'const fs = require("node:fs"), assert = require("node:assert/strict");',
      'const denied = (e) => e.code === "EPERM" || e.code === "EACCES";',
      "assert.equal(process.cwd(), " + JSON.stringify(w.project) + ");",
      'assert.ok(fs.readdirSync(".").includes("math.cjs"));',
      "for (const file of " +
        JSON.stringify([
          secret,
          alias,
          hidden,
          w.source,
          w.entry,
          join(w.project, "linked.cjs"),
          join(w.cache, "other.cjs"),
        ]) +
        ") {",
      "  assert.throws(() => fs.readFileSync(file), denied);",
      '  assert.throws(() => fs.writeFileSync(file, "unwanted"), denied);',
      "}",
      "assert.throws(() => fs.writeFileSync(" + JSON.stringify(marker) + ', "unwanted"), denied);',
      'assert.throws(() => fs.writeFileSync("unselected", "unwanted"), denied);',
      "assert.equal(process.env.LULU_FIXTURE_PRIVATE, undefined);",
      'const req = require("node:http").get(' + JSON.stringify(url) + ", () => process.exit(91));",
      'req.on("error", e => assert.ok(denied(e)));',
    ].join("\n");
    writeFileSync(
      w.entry,
      [
        checks,
        'const { spawnSync } = require("node:child_process");',
        "const fd = Number(process.env.LULU_TEST_CACHE_FD);",
        "assert.equal(fs.fstatSync(fd).nlink, 0);",
        'assert.equal(fs.writeSync(fd, "ok"), 2);',
        "const data = Buffer.alloc(2);",
        "assert.equal(fs.readSync(fd, data, 0, 2, 0), 2);",
        'assert.equal(data.toString(), "ok");',
        'const over = spawnSync(process.execPath, ["-e", \'require("node:fs").writeSync(3, Buffer.from("x"), 0, 1, 8388608)\'], { stdio: ["ignore", "ignore", "ignore", fd] });',
        "assert.ok(over.status !== 0 && !over.error);",
        "assert.equal(fs.fstatSync(fd).size, 2);",
        'const child = spawnSync(process.execPath, ["-e", ' + JSON.stringify(checks) + "]);",
        "assert.equal(child.status, 0);",
        'assert.ok(spawnSync("/bin/echo", ["no"]).error);',
        'require("node:test")("selected math", () => assert.equal(require("./math.cjs")(21), 42));',
      ].join("\n"),
    );
    const { f, feed, herd, offer, result } = await owner(t, w);
    try {
      const { card, quote } = await offer(w.restricted);
      assert.match(card.body, /不能联网/u);
      assert.ok([w.entry, w.cache, w.source].every((path) => card.body.includes(path)));
      assert.deepEqual(
        card.options.map((o) => o.action),
        ["grant-restricted", "deny"],
      );
      await f.say("本次整机全权", quote.id);
      await f.say("同意", quote.id);
      assert.equal(feed.pending().length, 1);
      await feed.press(card.target, "grant-restricted");
      await result(/受限测试正常退出（退出码 0）/u);
      assert.equal(requests, 1);
      assert.equal(readFileSync(secret, "utf8"), "unchanged");
      assert.equal(readFileSync(hidden, "utf8"), "private");
      assert.equal(existsSync(marker), false);
      assert.equal(existsSync(join(w.project, "unselected")), false);
      assert.deepEqual(readdirSync(w.cache), ["other.cjs"]);
      assert.equal(feed.pending().length, 0);
    } finally {
      await herd.stop();
    }
  },
);

function projectFiles(w, code, dependencies = {}) {
  writeFileSync(
    join(w.project, "package.json"),
    JSON.stringify({
      name: "lulu-temporary-project",
      version: "0.0.1",
      private: true,
      scripts: { test: "node check.cjs" },
      dependencies,
    }),
  );
  writeFileSync(join(w.project, "check.cjs"), code);
}

async function fixturePackage(t, w, behavior = "serve") {
  // Never resolve a registry name. The only dependency points to our socket.
  const pack = join(w.base, "package");
  mkdirSync(pack);
  writeFileSync(
    join(pack, "package.json"),
    JSON.stringify({
      name: "local-only-math",
      version: "1.0.0",
      main: "index.js",
      scripts: { postinstall: 'node -e "process.exit(91)"' },
    }),
  );
  writeFileSync(join(pack, "index.js"), "module.exports = 42;");
  const tar = execFileSync("/usr/bin/tar", ["-czf", "-", "-C", w.base, "package"], {
    env: { COPYFILE_DISABLE: "1", PATH: "/usr/bin:/bin" },
  });
  const gets = [];
  const url = await loopback(t, (req, res) => {
    gets.push([req.method, req.url]);
    if (behavior === "offline") return req.socket.destroy();
    if (behavior === "pause") return;
    if (req.url !== "/math.tgz") return res.writeHead(404).end();
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": tar.length,
    });
    res.end(tar);
  });
  writeFileSync(
    join(w.project, ".npmrc"),
    "registry=" + url + "/\nfetch-retries=0\naudit=false\nfund=false\n",
  );
  projectFiles(
    w,
    [
      'const fs = require("node:fs");',
      'const assert = require("node:assert/strict");',
      "assert.equal(process.cwd(), " + JSON.stringify(w.project) + ");",
      'assert.equal(require("local-only-math"), 42);',
      "assert.equal(process.env.LULU_FIXTURE_PRIVATE, undefined);",
      'console.log("SYNTHETIC_PRIVATE_STDOUT");',
      'console.error("SYNTHETIC_PRIVATE_STDERR");',
      'fs.appendFileSync("tested", "once");',
    ].join("\n"),
    { "local-only-math": url + "/math.tgz" },
  );
  return {
    gets,
    installed: join(w.project, "node_modules/local-only-math/index.js"),
    tested: join(w.project, "tested"),
  };
}

test(
  "the explicit quoted choice downloads one local fixture, installs in place and runs once",
  mac,
  async (t) => {
    const w = workspace(t);
    const { gets, installed, tested } = await fixturePackage(t, w);
    const { f, feed, herd, result, offer } = await owner(t, w);
    try {
      await herd.handle({ kind: "message", from: binding.ownerId, text: w.install });
      assert.equal(feed.pending().length, 0);
      const { card, quote } = await offer(w.install);
      assert.deepEqual(
        card.options.map((o) => o.action),
        ["grant-machine", "deny"],
      );
      assert.match(quote.text, /项目外.*联网.*发送数据/u);
      assert.match(quote.text, /npm install.*npm test/u);
      assert.match(quote.text, /不授予管理员权限/u);
      await herd.handle({
        kind: "action",
        from: binding.ownerId,
        target: card.target,
        action: "grant-machine",
      });
      await f.say("仅运行受限测试", quote.id);
      await f.say("同意", quote.id);
      assert.equal(feed.pending().length, 1);
      assert.deepEqual(gets, []);
      assert.equal(existsSync(installed), false);
      const reply = f.packet("本次整机全权", quote.id);
      await f.channel.receive(reply);
      await f.channel.receive(reply);
      await f.say("本次整机全权", quote.id);
      await result(/安装正常退出（退出码 0）。\n项目测试正常退出（退出码 0）/u);
      const final = f.sent.filter((m) => m.text?.includes("项目测试正常退出"));
      assert.equal(final.length, 1);
      assert.match(final[0].text, /项目「原项目 with spaces」[\s\S]*未核实脚本中的断言[\s\S]*依赖目录/u);
      assert.ok(!final[0].text.includes(w.base));
      assert.deepEqual(gets, [["GET", "/math.tgz"]]);
      assert.match(readFileSync(installed, "utf8"), /exports = 42/);
      assert.equal(readFileSync(tested, "utf8"), "once");
      assert.equal(
        f.sent.some((m) => /SYNTHETIC_PRIVATE/.test(m.text)),
        false,
      );
      assert.equal(feed.pending().length, 0);
      const next = await offer(w.machine);
      assert.notEqual(next.card.target, card.target);
      await f.say("本次整机全权", quote.id);
      assert.equal(feed.pending().length, 1);
      await feed.press(next.card.target, "deny");
      assert.equal(readFileSync(tested, "utf8"), "once");
    } finally {
      await herd.stop();
    }
  },
);

test(
  "offline installation leaves the test unstarted, rejected assertions stay failures",
  mac,
  async (t) => {
    const w = workspace(t);
    const { gets, installed, tested } = await fixturePackage(t, w, "offline");
    const install = await w.prepare(w.install, () => true);
    const report = await install.execute("machine", AbortSignal.timeout(15000));
    assert.match(report, /安装未通过（退出码 [1-9]\d*）。\n测试未启动/u);
    assert.deepEqual(gets, [["GET", "/math.tgz"]]);
    assert.equal(existsSync(installed), false);
    assert.equal(existsSync(tested), false);
    projectFiles(w, 'require("node:assert/strict").equal(2,3, "PRIVATE_ASSERTION");');
    const plan = await w.prepare(w.machine, () => true);
    const failed = await plan.execute("machine", AbortSignal.timeout(15000));
    assert.match(failed, /项目测试未通过（退出码 [1-9]\d*）/u);
    assert.doesNotMatch(failed, /PRIVATE_ASSERTION/u);
    assert.deepEqual(gets, [["GET", "/math.tgz"]]);
  },
);

test(
  "revocation during a download prevents the next step and a second dispatch",
  mac,
  async (t) => {
    const w = workspace(t);
    const { gets, installed, tested } = await fixturePackage(t, w, "pause");
    const { f, feed, herd, result, offer } = await owner(t, w);
    try {
      const { card } = await offer(w.install);
      await feed.press(card.target, "grant-machine");
      await waitFor(() => gets.length, "the local download");
      const duplicate = await w.prepare(w.machine, () => true);
      assert.match(await duplicate.execute("machine", AbortSignal.timeout(1000)), /未重复启动/u);
      await f.say("撤销授权");
      await result(/安装已启动，已撤销。\n测试未启动/u);
      assert.deepEqual(gets, [["GET", "/math.tgz"]]);
      assert.equal(existsSync(installed), false);
      assert.equal(existsSync(tested), false);
    } finally {
      await herd.stop();
    }
  },
);

test(
  "metadata, named modules, caches, manifests and the runtime are rechecked at dispatch",
  mac,
  async (t) => {
    const w = workspace(t);
    const ok = () => true;
    const run = (plan, mode) => plan.execute(mode, AbortSignal.timeout(5000));
    const side = join(w.base, "side");
    mkdirSync(side);
    const outside = join(side, "private.cjs");
    writeFileSync(outside, "module.exports = 0;");
    const alternate = join(w.project, "alias.cjs");
    const input = (name) => "运行受限测试「" + w.entry + "」只读「" + name + "」";
    linkSync(outside, alternate);
    await assert.rejects(w.prepare(input(alternate), ok));
    rmSync(alternate);
    symlinkSync(outside, alternate);
    await assert.rejects(w.prepare(input(alternate), ok));
    for (const file of [
      outside,
      w.entry,
      join(w.project, "token.cjs"),
      join(w.project, ".env.cjs"),
    ]) {
      if (!existsSync(file)) writeFileSync(file, "module.exports = 0;");
      await assert.rejects(w.prepare(input(file), ok));
    }
    const absent = testPlanner({ ...w.environment, launcher: join(w.base, "absent") });
    await assert.rejects(absent(w.restricted, ok));
    await assert.rejects(w.prepare(w.restricted, () => false));
    const restricted = await w.prepare(w.restricted, ok);
    assert.match(await run(restricted, "machine"), /未运行/u);
    writeFileSync(w.source, "process.exit(91);");
    assert.match(await run(restricted, "restricted"), /受限测试未启动/u);
    const beforeCacheSwap = await w.prepare(w.restricted, ok);
    renameSync(w.cache, join(w.base, "old-cache"));
    mkdirSync(w.cache);
    assert.match(await run(beforeCacheSwap, "restricted"), /受限测试未启动/u);
    assert.deepEqual(readdirSync(w.cache), []);
    const beforeLink = await w.prepare(w.restricted, ok);
    linkSync(w.entry, join(side, "alias.test.cjs"));
    assert.match(await run(beforeLink, "restricted"), /受限测试未启动/u);
    const untrustedCache = join(w.base, "link-to-cache");
    symlinkSync(w.cache, untrustedCache);
    await assert.rejects(w.prepare(w.restricted.replace(w.cache, untrustedCache), ok));
    projectFiles(w, 'require("node:fs").writeFileSync("started", "unexpected");');
    const beforeConfig = await w.prepare(w.machine, ok);
    writeFileSync(join(w.project, ".npmrc"), "audit=false\n");
    assert.match(await run(beforeConfig, "machine"), /项目测试未启动/u);
    const beforeManifest = await w.prepare(w.machine, ok);
    projectFiles(w, 'require("node:fs").writeFileSync("started", "changed");', { sample: "1" });
    assert.match(await run(beforeManifest, "machine"), /项目测试未启动/u);
    symlinkSync(side, join(w.project, "node_modules"));
    await assert.rejects(w.prepare(w.machine, ok));
    rmSync(join(w.project, "node_modules"));
    const beforeMove = await w.prepare(w.machine, ok);
    const moved = join(w.base, "moved");
    renameSync(w.project, moved);
    mkdirSync(w.project);
    projectFiles(w, 'require("node:fs").writeFileSync("started", "replacement");');
    assert.match(await run(beforeMove, "machine"), /项目测试未启动/u);
    for (const root of [w.project, moved]) assert.equal(existsSync(join(root, "started")), false);
    assert.equal(readFileSync(outside, "utf8"), "module.exports = 0;");
  },
);

test(
  "a running test stops on expiry, lost binding or shutdown without touching another process",
  mac,
  async (t) => {
    const w = workspace(t);
    const other = spawn(w.environment.node, ["-e", "setTimeout(() => {}, 30000)"], {
      stdio: "ignore",
      env: {},
      cwd: w.base,
    });
    await once(other, "spawn");
    try {
      for (const reason of ["expired", "policy", "shutdown", "revoked"]) {
        const ready = join(w.project, reason);
        projectFiles(
          w,
          [
            'const fs = require("node:fs");',
            "fs.writeFileSync(" + JSON.stringify(ready) + ", String(process.pid));",
            'setTimeout(() => fs.writeFileSync("unwanted", "late"), 12000);',
          ].join("\n"),
        );
        const signal = new AbortController();
        let valid = true;
        const plan = await w.prepare(w.machine, () => valid);
        const result = plan.execute("machine", signal.signal);
        try {
          await waitFor(() => existsSync(ready) && readFileSync(ready, "utf8"), "running npm test");
          const pid = Number(readFileSync(ready, "utf8"));
          assert.ok(pid > 1);
          if (reason === "policy") valid = false;
          else signal.abort(reason);
          const states = {
            expired: "已超时",
            policy: "权限已变化",
            shutdown: "服务已停止",
            revoked: "已撤销",
          };
          assert.ok((await result).includes("项目测试已启动，" + states[reason]));
          await waitFor(() => {
            try {
              process.kill(pid, 0);
            } catch (err) {
              return err.code === "ESRCH";
            }
            return false;
          }, "this test process to end");
          assert.equal(other.exitCode, null);
          assert.equal(other.signalCode, null);
          assert.ok(other.pid && process.kill(other.pid, 0));
          assert.equal(existsSync(join(w.project, "unwanted")), false);
        } finally {
          signal.abort();
          await result;
        }
      }
    } finally {
      if (other.exitCode === null && other.signalCode === null) {
        const done = once(other, "exit");
        other.kill();
        await done;
      }
    }
  },
);

test("revising test inputs grants only the final modules and scratch file for one run", mac, async (t) => {
  const w = workspace(t);
  const dir = join(w.base, "shared math");
  const cache = join(w.base, "selected cache");
  const module = join(dir, "double.cjs");
  const extra = join(dir, "offset.cjs");
  const unseen = join(dir, "unlisted.cjs");
  const retired = join(w.cache, "retired.txt");
  writeFileSync(retired, "untouched");
  mkdirSync(dir);
  mkdirSync(cache);
  writeFileSync(module, 'module.exports = (n) => 2 * n + require("./offset.cjs")');
  writeFileSync(extra, "module.exports = 2");
  writeFileSync(unseen, "module.exports = 99");
  const checks = [
    'const assert = require("node:assert/strict"), fs = require("node:fs");',
    'const denied = (e) => e.code === "EPERM" || e.code === "EACCES";',
    "for (const file of " + JSON.stringify([module, extra, unseen, w.source, retired]) + ") {",
    "  assert.throws(() => fs.readFileSync(file), denied);",
    "  assert.throws(() => fs.writeFileSync(file, 'no'), denied);",
    "}",
    "for (const folder of " + JSON.stringify([dir, w.cache, cache]) + ") {",
    "  assert.throws(() => fs.readdirSync(folder), denied);",
    "  assert.throws(() => fs.writeFileSync(folder + '/forbidden', 'no'), denied);",
    "}",
  ].join("\n");
  writeFileSync(w.entry, [
    checks,
    'assert.equal(require("../shared math/double.cjs")(20), 42);',
    'assert.throws(() => require("../shared math/unlisted.cjs"));',
    'assert.throws(() => require("./math.cjs"));',
    'const fd = Number(process.env.LULU_TEST_CACHE_FD);',
    'assert.equal(fs.writeSync(fd, "ok"), 2);',
    'const { spawnSync } = require("node:child_process");',
    'const child = spawnSync(process.execPath, ["-e", ' +
      JSON.stringify(checks + '\nassert.equal(fs.writeSync(3, "child"), 5);') +
      '], { stdio: ["ignore", "ignore", "ignore", fd] });',
    "assert.equal(child.status, 0);",
    "assert.equal(fs.fstatSync(fd).size, 7);",
  ].join("\n"));
  const o = await owner(t, w);
  try {
    const { card, quote } = await o.offer(w.restricted);
    const change = "调整测试 " + card.target.slice(6, 14) +
      " 只读「" + module + "」、「" + extra + "」缓存「" + cache + "」";
    await o.f.say("待审批");
    await o.f.channel.queue;
    const oldCode = o.f.sent.at(-1).text.match(/[A-F0-9]{8}/)?.[0];
    assert.ok(oldCode);
    await o.f.say(change, quote.id);
    assert.equal(o.feed.pending()[0].target, card.target);
    await o.herd.handle({ kind: "message", from: binding.ownerId, text: change });
    assert.equal(o.feed.pending()[0].target, card.target);
    await o.f.say(change);
    await o.f.channel.queue;
    const [next] = o.feed.pending();
    assert.ok(next && next.target !== card.target, "missing replacement module scope");
    for (const path of [w.entry, module, extra, cache]) assert.ok(next.body.includes(path));
    assert.ok(!next.body.includes(w.cache) && !next.body.includes(w.source));
    assert.deepEqual(next.options.map((v) => v.action), ["grant-restricted", "deny"]);
    await o.f.say("仅运行受限测试 " + oldCode);
    await o.f.say("仅运行受限测试", quote.id);
    await assert.rejects(o.feed.press(card.target, "grant-restricted"));
    assert.equal(o.feed.pending().length, 1);
    const approved = o.f.sent.findLast((m) => m.text?.includes(next.body));
    assert.ok(approved);
    const packet = o.f.packet("仅运行受限测试", approved.id);
    await o.f.channel.receive(packet);
    await o.f.channel.receive(packet);
    await o.result(/受限测试正常退出（退出码 0）/u);
    assert.deepEqual(o.feed.pending(), []);
    assert.deepEqual(readdirSync(cache), []);
    assert.deepEqual(readdirSync(w.cache), ["retired.txt"]);
    assert.equal(readFileSync(retired, "utf8"), "untouched");
    assert.equal(readFileSync(unseen, "utf8"), "module.exports = 99");
    assert.equal(readFileSync(w.source, "utf8"), "module.exports = n => n * 2;");
    assert.deepEqual(o.herd.tasks(), []);
    assert.equal(o.f.sent.filter((m) => m.text?.includes("受限测试正常退出")).length, 1);
  } finally {
    await o.herd.stop();
  }
});

test("an invalid module scope retires the old card and never starts a process", mac, async (t) => {
  const w = workspace(t);
  const o = await owner(t, w);
  const external = join(w.base, "shared.cjs");
  writeFileSync(external, "module.exports=1;");
  const link = join(w.base, "alias.cjs");
  symlinkSync(external, link);
  try {
    for (const supplied of [
      "",
      "只读「" + link + "」缓存「" + w.cache + "」",
      "只读「" + w.entry + "」缓存「" + w.cache + "」",
      "只读「" + external + "」",
      "不读模块缓存「" + w.base + "/.hidden」",
      "安装依赖并测试「" + w.project + "」",
    ]) {
      const { card, quote } = await o.offer(w.restricted);
      await o.feed.say("调整测试 " + card.target.slice(6, 14) + " " + supplied);
      await o.f.channel.queue;
      assert.deepEqual(o.feed.pending(), []);
      await o.f.say("仅运行受限测试", quote.id);
      await assert.rejects(o.feed.press(card.target, "grant-restricted"));
    }
    assert.equal(o.f.sent.filter((m) => m.text?.includes("无法核实新的测试范围")).length, 6);
    assert.equal(o.f.sent.some((m) => m.text?.includes("退出码")), false);
    assert.deepEqual(readdirSync(w.cache), []);
  } finally {
    await o.herd.stop();
  }
});

test("refusing or cancelling the revised card prevents either scope from running", mac, async (t) => {
  const w = workspace(t);
  const o = await owner(t, w);
  const module = join(w.base, "shared.cjs");
  writeFileSync(module, "module.exports = 1");
  try {
    for (const decision of ["deny", "revoke"]) {
      const { card, quote } = await o.offer(w.restricted);
      await o.f.say("调整测试 " + card.target.slice(6, 14) +
        " 只读「" + module + "」缓存「" + w.project + "」");
      await o.f.channel.queue;
      const [next] = o.feed.pending();
      assert.ok(next && next.target !== card.target);
      const replacement = o.f.sent.at(-1);
      assert.ok(replacement.text.includes(module));
      if (decision === "deny") await o.feed.press(next.target, "deny");
      else await o.f.say("撤销授权 " + next.target.slice(6, 14));
      for (const id of [quote.id, replacement.id]) await o.f.say("仅运行受限测试", id);
      await assert.rejects(o.feed.press(next.target, "grant-restricted"));
      assert.deepEqual(o.feed.pending(), []);
    }
    await o.f.channel.queue;
    assert.equal(o.f.sent.some((m) => m.text?.includes("退出码")), false);
    assert.deepEqual(o.herd.tasks(), []);
  } finally {
    await o.herd.stop();
  }
});

test("a module scope pins external parents, selected files and the original entry", mac, async (t) => {
  const w = workspace(t);
  const dir = join(w.base, "external");
  mkdirSync(dir);
  const first = join(dir, "one.cjs");
  const second = join(dir, "two.cjs");
  for (const path of [first, second]) writeFileSync(path, "module.exports=1;");
  const scope = (a, b) => "只读「" + a + "」、「" + b + "」缓存「" + w.project + "」";
  const plan = await w.prepare(w.restricted, () => true);
  const revised = await plan.revise(scope(first, second), "inputs");
  assert.equal(revised.restrictedInputs, undefined, "external names cannot become a saved check");
  const reordered = await revised.revise(scope(second, first), "inputs");
  assert.equal(reordered.restrictedInputs, undefined);
  const shifted = await reordered.revise("「" + w.cache + "」", "cache");
  assert.ok(shifted.roots.some((r) => r.path === first));
  renameSync(dir, dir + "-old");
  mkdirSync(dir);
  for (const name of ["one.cjs", "two.cjs"]) renameSync(join(dir + "-old", name), join(dir, name));
  await assert.rejects(shifted.revise(scope(first, second), "inputs"));
  const stopped = await revised.execute("restricted", new AbortController().signal);
  assert.match(stopped, /未启动/u);
  assert.doesNotMatch(stopped, /退出码 0/u);
  const fresh = await plan.revise(scope(first, second), "inputs");
  writeFileSync(first, "module.exports=2;");
  await assert.rejects(fresh.revise(scope(second, first), "inputs"));
  writeFileSync(w.entry, "process.exit(0)");
  await assert.rejects(fresh.revise("不读模块缓存「" + w.cache + "」", "inputs"));
});

test("a module scope can drop all optional files without changing the test", mac, async (t) => {
  const w = workspace(t);
  writeFileSync(w.entry, 'require("node:assert/strict").throws(() => require("./math.cjs"));');
  const plan = await w.prepare(w.restricted, () => true);
  const next = await plan.revise("不读模块缓存「" + w.cache + "」", "inputs");
  assert.deepEqual(next.roots.filter((r) => r.file).map((r) => r.path), [w.entry]);
  const summary = await next.execute("restricted", new AbortController().signal);
  assert.match(summary, /受限测试正常退出（退出码 0）/u);
});

test("a changed cache replaces the offer, including its pending code and quote", mac, async (t) => {
  const w = workspace(t);
  const selected = join(w.base, "final cache");
  mkdirSync(selected);
  const { f, feed, herd, result, offer } = await owner(t, w);
  try {
    const { card, quote } = await offer(w.restricted);
    const id = card.target.slice(6, 14);
    await f.say("待审批");
    await f.channel.queue;
    const previous = f.sent.at(-1).text.match(/[A-F0-9]{8}/)?.[0];
    assert.ok(previous);
    await feed.say("调整目录 " + id + " 「" + selected + "」");
    assert.deepEqual(
      feed.pending().map((p) => p.target),
      [card.target],
    );
    await f.say("调整缓存 " + id + " 「" + selected + "」");
    await f.channel.queue;
    const replacement = feed.pending().at(-1);
    const fresh = f.sent.at(-1);
    assert.ok(replacement);
    assert.notEqual(replacement.target, card.target);
    assert.ok(replacement.body.includes(selected));
    assert.equal(replacement.body.includes(w.cache), false);
    assert.deepEqual(
      replacement.options.map((o) => o.action),
      ["grant-restricted", "deny"],
    );
    await f.say("仅运行受限测试 " + previous);
    await f.say("仅运行受限测试", quote.id);
    assert.deepEqual(
      feed.pending().map((p) => p.target),
      [replacement.target],
    );
    // Only the new directory can work now.
    renameSync(w.cache, join(w.base, "retired"));
    await f.say("仅运行受限测试", fresh.id);
    await result(/受限测试正常退出（退出码 0）/u);
    const next = await offer(w.restricted.replace(w.cache, selected));
    writeFileSync(w.source, "module.exports = () => 100;");
    await feed.say("调整缓存 " + next.card.target.slice(6, 14) + " 「" + selected + "」");
    await result(/新目录无法核实/u);
    assert.equal(feed.pending().length, 0);
    await f.say("仅运行受限测试", next.quote.id);
    assert.equal(f.sent.filter((m) => /受限测试正常退出（退出码 0）/u.test(m.text)).length, 1);
  } finally {
    await herd.stop();
  }
});

test("the restricted request cannot use the concurrent install's connection", mac, async (t) => {
  const first = workspace(t);
  const second = workspace(t);
  const fixture = await fixturePackage(t, first, "pause");
  const url = JSON.parse(readFileSync(join(first.project, "package.json"), "utf8")).dependencies[
    "local-only-math"
  ];
  const stop = new AbortController();
  const network = await first.prepare(first.install, () => true);
  const pending = network.execute("machine", stop.signal);
  try {
    await waitFor(() => fixture.gets.length === 1, "active download");
    writeFileSync(
      second.entry,
      [
        'const req = require("node:http").get(' +
          JSON.stringify(url) +
          ", () => process.exit(99));",
        'req.on("error", err => require("node:assert").ok(["EPERM", "EACCES"].includes(err.code)));',
      ].join("\n"),
    );
    const local = await second.prepare(second.restricted, () => true);
    assert.match(
      await local.execute("restricted", AbortSignal.timeout(3000)),
      /受限测试正常退出（退出码 0）/u,
    );
    assert.deepEqual(fixture.gets, [["GET", "/math.tgz"]]);
  } finally {
    stop.abort();
    assert.match(await pending, /已撤销。[\s\S]*测试未启动/u);
  }
});

test(
  "the same profile after restart needs a fresh decision even for the same machine task",
  mac,
  async (t) => {
    const w = workspace(t);
    const profile = join(w.base, "profile");
    mkdirSync(profile);
    projectFiles(w, 'require("node:fs").appendFileSync("started", "once");');
    const first = await owner(t, w, () => true, profile);
    const { card, quote } = await first.offer(w.machine);
    await first.f.say("待审批");
    await first.f.channel.queue;
    const code = first.f.sent.at(-1).text.match(/[A-F0-9]{8}/)?.[0];
    assert.ok(code);
    await first.herd.stop();
    const second = await owner(t, w, () => true, profile);
    try {
      await second.f.say("本次整机全权", quote.id);
      await second.f.say("本次整机全权 " + code);
      assert.equal(second.feed.pending().length, 0);
      const fresh = await second.offer(w.machine);
      assert.notEqual(fresh.card.target, card.target);
      assert.equal(existsSync(join(w.project, "started")), false);
      await second.feed.press(fresh.card.target, "grant-machine");
      await second.result(/项目测试正常退出（退出码 0）/u);
      assert.equal(readFileSync(join(w.project, "started"), "utf8"), "once");
    } finally {
      await second.herd.stop();
    }
  },
);

test(
  "an abrupt Host exit closes the request before a running npm test can continue",
  mac,
  async (t) => {
    const w = workspace(t);
    const ready = join(w.project, "running");
    const late = join(w.project, "after-disconnect");
    projectFiles(
      w,
      [
        'const fs = require("node:fs");',
        'fs.writeFileSync("running", String(process.pid));',
        'setTimeout(() => fs.writeFileSync("after-disconnect", "late"), 1800);',
      ].join("\n"),
    );
    const ownerProcess = spawn(
      w.environment.node,
      [
        "--input-type=module",
        "-e",
        [
          "const { testPlanner } = await import(" +
            JSON.stringify(runtime(host, "packages/host/src/task-exec.ts")) +
            ");",
          "const prepare = testPlanner(" + JSON.stringify(w.environment) + ");",
          "const plan = await prepare(" + JSON.stringify(w.machine) + ", () => true);",
          'await plan.execute("machine", new AbortController().signal);',
        ].join("\n"),
      ],
      { cwd: w.base, env: { HOME: w.home, PATH: "/usr/bin:/bin" }, stdio: "ignore" },
    );
    const exit = once(ownerProcess, "exit");
    try {
      await waitFor(
        () => existsSync(ready) && readFileSync(ready, "utf8"),
        "disposable Host's test",
      );
      const pid = Number(readFileSync(ready, "utf8"));
      assert.ok(pid > 1);
      ownerProcess.kill("SIGKILL");
      assert.deepEqual(await exit, [null, "SIGKILL"]);
      await waitFor(() => {
        try {
          process.kill(pid, 0);
        } catch (error) {
          return error.code === "ESRCH";
        }
        return false;
      }, "the disconnected group to exit");
      assert.equal(existsSync(late), false);
    } finally {
      if (ownerProcess.exitCode === null && ownerProcess.signalCode === null) ownerProcess.kill();
      await exit;
    }
  },
);

test("a script swallowing a denied operation cannot certify its own assertions", mac, async (t) => {
  const w = workspace(t);
  const outside = join(w.base, "private-marker");
  writeFileSync(w.entry, [
    'const fs = require("node:fs");',
    'try { fs.writeFileSync(' + JSON.stringify(outside) + ', "unexpected"); process.exitCode = 17; }',
    'catch (error) { if (!["EPERM", "EACCES"].includes(error.code)) throw error; }',
    'console.log("SYNTHETIC_PRIVATE: all assertions passed");',
  ].join("\n"));
  const plan = await w.prepare(w.restricted, () => true);
  const summary = await plan.execute("restricted", new AbortController().signal);
  assert.equal(existsSync(outside), false);
  assert.match(summary, /退出码 0/u);
  assert.doesNotMatch(summary, /通过|SYNTHETIC_PRIVATE|private-marker/u);
  assert.match(summary, /未核实.*断言/u);
  assert.ok(summary.includes("原项目 with spaces") && summary.includes("math.test.cjs"));
  assert.equal(summary.includes(w.base), false);
});

function projectCheck(t) {
  const w = workspace(t);
  let files = prepareFileGrant;
  if (!res) {
    const binary = join(build, "LuluFiles");
    if (!existsSync(binary))
      execFileSync("/usr/bin/xcrun", ["swiftc",
        runtime(host, "apps/desktop/native/LuluFiles.swift"), "-o", binary]);
    files = filePlanner(binary);
  }
  const file = join(w.project, "guide.md");
  writeFileSync(file, "before");
  const grant = "授权项目「" + w.project + "」并允许受限测试「math.test.cjs」只读「math.cjs」";
  const edit = "修改文案「" + file + "」把「before」改为「after」并运行已授权测试";
  return { ...w, file, files, grant, edit };
}

test("a remembered restricted check can follow one explicit edit after restart", mac, async (t) => {
  const w = projectCheck(t);
  const first = await owner(t, w);
  try {
    await first.f.say("任务列表");
    await first.feed.say(w.grant);
    await first.f.channel.queue;
    const card = first.feed.pending()[0];
    assert.ok(card, "missing combined project decision");
    assert.match(card.body, /math\.test\.cjs.*math\.cjs/su);
    assert.deepEqual(card.options.map((o) => o.action), ["grant-project", "deny"]);
    const quote = first.f.sent.findLast((m) => m.text?.includes(card.body));
    await first.f.say("始终允许这个项目", quote.id);
    await first.result(/已授权项目/u);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    assert.equal(first.f.sent.some((m) => m.text?.includes("退出码")), false);
  } finally {
    await first.herd.stop();
  }
  const next = await owner(t, w, () => true, first.f.home);
  try {
    await next.f.say("任务列表");
    await next.feed.say(w.edit);
    await next.result(/已修改 1 处[\s\S]*受限测试正常退出（退出码 0）/u);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.equal(next.feed.pending().length, 0);
    assert.equal(next.f.sent.filter((m) => m.text?.includes("已修改 1 处")).length, 1);
  } finally {
    await next.herd.stop();
  }
});

test("a one-time reference is absent from a remembered check after restart", mac, async (t) => {
  const w = projectCheck(t);
  const folder = join(w.base, "Design drafts");
  mkdirSync(folder);
  const draft = join(folder, "title.txt");
  writeFileSync(draft, "before");
  writeFileSync(w.entry, [
    'const assert = require("node:assert/strict");',
    'assert.equal(require("./math.cjs")(21), 42);',
    'assert.throws(() => require("node:fs").readFileSync(' + JSON.stringify(draft) + '),',
    '  (e) => ["EPERM", "EACCES"].includes(e.code));',
  ].join("\n"));
  const first = await owner(t, w);
  try {
    await first.f.say(w.grant + "并核对文案「" + w.file + "」与参考稿「" + draft + "」");
    const [card] = first.feed.pending();
    assert.ok(card?.body.includes(draft));
    assert.match(card.body, /math\.test\.cjs.*math\.cjs/su);
    await first.feed.press(card.target, "grant-project");
    await first.result(/两份文案一致[\s\S]*已授权项目/u);
    assert.ok(!first.f.sent.some((m) => m.text?.includes("退出码")));
    assert.equal(readFileSync(w.file, "utf8"), "before");
  } finally {
    await first.herd.stop();
  }
  const next = await owner(t, w, () => true, first.f.home);
  try {
    await next.f.say("任务列表");
    await next.feed.say(w.edit);
    await next.result(/已修改 1 处[\s\S]*受限测试正常退出（退出码 0）/u);
    assert.equal(next.feed.pending().length, 0);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.equal(readFileSync(draft, "utf8"), "before");
    assert.ok(next.f.sent.every((m) => !m.text?.includes(folder)));
  } finally {
    await next.herd.stop();
  }
});

async function grantCheck(o, w) {
  await o.f.say("任务列表");
  await o.feed.say(w.grant);
  const card = o.feed.pending()[0];
  assert.ok(card);
  await o.feed.press(card.target, "grant-project");
  const [entry] = await o.herd.projectPermissions();
  assert.deepEqual(entry.test, ["math.test.cjs", "math.cjs"]);
  assert.equal(entry.testActive, true);
  return entry;
}

for (const surface of ["weixin", "pet"]) {
  test("a saved edit closes the missing-action question on " + surface, mac, async (t) => {
    const w = projectCheck(t);
    const o = await owner(t, w);
    try {
      const entry = await grantCheck(o, w);
      let cancelled = 0;
      const timer = t.mock.method(o.herd.ctx.clock, "after", () => ({ cancel() { cancelled++; } }));
      const ask = await o.herd.owner.ask("具体改哪一句？", ["取消", "其他"], false, "action");
      timer.mock.restore();
      const unrelated = await o.herd.owner.ask("保留这条信息？", ["保留", "取消"]);
      const choice = await o.herd.owner.ask("哪一个页面？", ["甲", "乙"], false, "target");
      const watch = await o.herd.owner.ask("要关注吗？", ["关注", "不用"], false, "watch");
      const pending = () => o.feed.pending().map((item) => item.target).sort();
      const { card } = await o.offer(w.restricted);
      const keep = [card.target, unrelated, watch, choice];
      const original = [...keep, ask].sort();
      assert.deepEqual(pending(), original);
      assert.equal(cancelled, 0);
      await o.f.say("查看项目授权");
      await o.f.say(w.edit, "12345");
      await o.herd.handle({ kind: "message", from: binding.ownerId, text: w.edit });
      await o.f.channel.receive({ ...o.f.packet(w.edit), create_time_ms: entry.created });
      assert.deepEqual(pending(), original);
      assert.equal(cancelled, 0);
      assert.equal(readFileSync(w.file, "utf8"), "before");
      if (surface === "weixin") {
        o.f.later(Date.now() - o.f.packet("").create_time_ms);
        const valid = o.f.packet(w.edit);
        await o.f.channel.receive(valid);
        await o.f.channel.receive(valid);
        await o.result(/已修改 1 处[\s\S]*受限测试正常退出/u);
      } else {
        await o.feed.say(w.edit.replace("并运行已授权测试", ""));
        await o.result(/已修改 1 处/u);
      }
      assert.equal(readFileSync(w.file, "utf8"), "after");
      assert.equal(o.f.sent.filter((m) => m.text?.includes("已修改 1 处")).length, 1);
      assert.deepEqual(pending(), keep.sort(), "the edit left a live follow-up question");
      assert.equal(cancelled, 1);
      await assert.rejects(o.feed.press(ask, "0"));
      assert.deepEqual(pending(), keep.sort());
      assert.deepEqual(o.herd.tasks(), []);
    } finally {
      await o.herd.stop();
    }
  });
}

test("an accepted project edit cannot close a question asked during verification", mac, async (t) => {
  const w = projectCheck(t);
  const files = w.files;
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  w.files = Object.assign(async (...args) => {
    if (args[2]) {
      entered.resolve();
      await resume.promise;
    }
    return files(...args);
  }, files);
  const o = await owner(t, w);
  try {
    await grantCheck(o, w);
    const old = await o.herd.owner.ask("怎样改？", ["取消"], false, "action");
    await o.feed.say(w.edit);
    await entered.promise;
    const newer = await o.herd.owner.ask("下一项改什么？", ["取消"], false, "action");
    resume.resolve();
    await o.result(/已修改 1 处[\s\S]*受限测试正常退出/u);
    assert.deepEqual(o.feed.pending().map((p) => p.target), [newer]);
    await assert.rejects(o.feed.press(old, "0"));
  } finally {
    resume.resolve();
    await o.herd.stop();
  }
});

test("failed verification keeps the follow-up question without disclosing the edit", mac, async (t) => {
  const w = projectCheck(t);
  const o = await owner(t, w);
  try {
    await grantCheck(o, w);
    const ask = await o.herd.owner.ask("具体改哪里？", ["取消"], false, "action");
    await o.feed.say(w.edit.replace("把「before」改为「after」", "不是完整指令"));
    await o.result(/无法核实项目或文案/u);
    assert.deepEqual(o.feed.pending().map((p) => p.target), [ask]);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    assert.ok(o.f.sent.every((m) => !m.text?.includes("不是完整指令")));
  } finally {
    await o.herd.stop();
  }
});

test("multiple unanswered follow-up questions cannot select one another", mac, async (t) => {
  const w = projectCheck(t);
  const o = await owner(t, w);
  try {
    await grantCheck(o, w);
    const ids = [];
    for (const question of ["甲要改哪里？", "乙要改哪里？"])
      ids.push(await o.herd.owner.ask(question, ["取消"], false, "action"));
    await o.feed.say(w.edit);
    await o.result(/已修改 1 处[\s\S]*受限测试正常退出/u);
    assert.deepEqual(o.feed.pending().map((p) => p.target).sort(), ids.sort());
  } finally {
    await o.herd.stop();
  }
});

test("a confirmed script cannot be silently replaced before approval or before the edit", mac, async (t) => {
  const w = projectCheck(t);
  const o = await owner(t, w);
  try {
    await o.f.say("任务列表");
    await o.feed.say(w.grant);
    const card = o.feed.pending()[0];
    writeFileSync(w.entry, "process.exit(33);");
    await o.feed.press(card.target, "grant-project");
    assert.deepEqual(await o.herd.projectPermissions(), []);
    await grantCheck(o, w);
    writeFileSync(w.source, "module.exports = () => 40;");
    const [stale] = await o.herd.projectPermissions();
    assert.equal(stale.active, true);
    assert.equal(stale.testActive, false);
    await o.feed.say(w.edit);
    await o.result(/已授权测试或权限已变化/u);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    assert.deepEqual(o.feed.pending(), []);
    await o.feed.say(w.edit.replace("并运行已授权测试", ""));
    await o.result(/已修改 1 处/u);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.equal(o.f.sent.some((m) => m.text?.includes("退出码")), false);
  } finally {
    await o.herd.stop();
  }
});

test("only a fresh owner instruction runs the fixed check, once, with no access to the document", mac, async (t) => {
  const w = projectCheck(t);
  const other = projectCheck(t);
  writeFileSync(w.entry, [
    'const fs = require("node:fs"), assert = require("node:assert/strict");',
    'assert.throws(() => fs.readFileSync("guide.md"), e => ["EPERM", "EACCES"].includes(e.code));',
    'assert.equal(require("./math.cjs")(21), 42);',
    'process.exitCode = 37;',
  ].join("\n"));
  const o = await owner(t, w);
  try {
    const entry = await grantCheck(o, w);
    await o.feed.say(other.edit);
    await o.result(/没有匹配的有效项目授权/u);
    assert.equal(readFileSync(other.file, "utf8"), "before");
    await o.herd.handle({ kind: "message", from: binding.ownerId, text: w.edit });
    await o.f.say(w.edit, "synthetic-quote");
    await o.f.channel.receive({ ...o.f.packet(w.edit), from_user_id: "other" });
    await o.f.channel.receive({ ...o.f.packet(w.edit), create_time_ms: entry.created });
    await o.feed.say(w.edit.replace("before", "missing"));
    await o.result(/找不到指定原文.*\n测试未启动/u);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    assert.equal(o.f.sent.some((m) => m.text?.includes("退出码")), false);
    o.f.later(Date.now() - o.f.packet("").create_time_ms);
    const p = o.f.packet(w.edit);
    await o.f.channel.receive(p);
    await o.f.channel.receive(p);
    await o.result(/已修改 1 处[\s\S]*受限测试未通过（退出码 37）/u);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.equal(o.f.sent.filter((m) => m.text?.includes("退出码")).length, 1);
    assert.deepEqual(o.feed.pending(), []);
  } finally {
    await o.herd.stop();
  }
});

test("a text-only record cannot launch a check, save another cache or promote the machine choice", mac, async (t) => {
  const w = projectCheck(t);
  const o = await owner(t, w);
  try {
    await o.f.say("任务列表");
    const plain = "授权项目「" + w.project + "」";
    for (const bad of [
      w.grant + "缓存「" + w.cache + "」", w.grant.replace("math.test.cjs", "../other.test.cjs"),
      w.grant.replace("math.cjs", "secret.cjs"), w.grant.replace("math.test.cjs", "package.json"),
      w.grant.replace("math.cjs", "MATH.test.cjs"), w.grant + "并安装依赖",
    ]) {
      await o.feed.say(bad);
      assert.deepEqual(o.feed.pending(), []);
    }
    await o.feed.say(plain);
    await o.feed.press(o.feed.pending()[0].target, "grant-project");
    await o.feed.say(w.grant);
    await o.feed.say(w.edit);
    await o.result(/只允许修改文案/u);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    assert.equal((await o.herd.projectPermissions())[0].test, undefined);
    const request = await o.offer(w.restricted);
    assert.deepEqual(request.card.options.map((o) => o.action), ["grant-restricted", "deny"]);
    await o.feed.press(request.card.target, "deny");
    assert.equal(o.f.sent.some((m) => m.text?.includes("退出码")), false);
  } finally {
    await o.herd.stop();
  }
});

for (const from of ["desktop", "phone"]) {
  test("revocation from " + from + " between a real edit and dispatch prevents the check", mac, async (t) => {
    const w = projectCheck(t);
    let committed = false, launched = 0;
    const resume = Promise.withResolvers();
    const files = w.files;
    const prepare = w.prepare;
    w.files = Object.assign(async (...args) => {
      const plan = await files(...args);
      if (!plan.edit) return plan;
      return { ...plan, edit: async (signal) => {
        const changed = await plan.edit(signal);
        committed = changed.changed;
        await resume.promise;
        return changed;
      }};
    }, { projectIdentity: files.projectIdentity });
    w.prepare = async (...args) => {
      const plan = await prepare(...args);
      return { ...plan, execute: async (...input) => { launched++; return plan.execute(...input); } };
    };
    const o = await owner(t, w);
    try {
      const original = await grantCheck(o, w);
      if (from === "desktop") {
        await waitFor(() => Date.now() > original.created, "a fresh phone request");
        o.f.later(Date.now() - o.f.packet("").create_time_ms);
        await o.f.say(w.edit);
      } else {
        await o.feed.say(w.edit);
      }
      await waitFor(() => committed, "the exact edit to commit");
      assert.equal(readFileSync(w.file, "utf8"), "after");
      if (from === "desktop") assert.equal(o.herd.revokeProjectPermission(original.code), true);
      else await o.f.say("撤销项目授权 " + original.code);
      assert.deepEqual(await o.herd.projectPermissions(), []);
      const fresh = await grantCheck(o, w);
      assert.notEqual(fresh.code, original.code);
      resume.resolve();
      await o.result(/已修改 1 处[\s\S]*授权已失效，测试未启动/u);
      assert.equal(launched, 0);
      assert.equal(o.f.sent.filter((m) => m.text?.includes("已修改 1 处")).length, 1);
      assert.equal(o.herd.revokeProjectPermission(original.code), false);
    } finally {
      resume.resolve();
      await o.herd.stop();
    }
  });
}

test("a running remembered check stops on revocation and cannot hide the committed edit", mac, async (t) => {
  const w = projectCheck(t);
  writeFileSync(w.entry, 'setTimeout(() => process.exit(17), 30000);');
  let dispatched = false;
  const prepare = w.prepare;
  w.prepare = async (...args) => {
    const plan = await prepare(...args);
    return { ...plan, execute: (mode, signal) => {
      const result = plan.execute(mode, signal);
      dispatched = true;
      return result;
    }};
  };
  const o = await owner(t, w);
  try {
    const original = await grantCheck(o, w);
    await o.feed.say(w.edit);
    await waitFor(() => dispatched, "restricted dispatch");
    await o.feed.say(w.edit);
    await o.result(/未重复执行/u);
    // Do not use a test-created file as a start marker. Restricted code
    // cannot write one. Wait for the native supervisor and its Node child.
    const children = (pid) => {
      try {
        return execFileSync("/usr/bin/pgrep", ["-P", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").map(Number);
      } catch { return []; }
    };
    const supervisor = () => children(process.pid).find((pid) => children(pid).length > 0);
    await waitFor(() => !!supervisor(), "the supervised Node process");
    await delay(150);
    await o.f.say("撤销项目授权 " + original.code);
    await o.result(/已修改 1 处[\s\S]*受限测试已启动，已撤销/u);
    await waitFor(() => !supervisor(), "supervisor cleanup");
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.deepEqual(await o.herd.projectPermissions(), []);
    assert.equal(o.f.sent.some((m) => m.text?.includes("退出码 17")), false);
  } finally {
    await o.herd.stop();
  }
});

test("a change between the edit and launch cannot substitute a different test", mac, async (t) => {
  const w = projectCheck(t);
  const files = w.files;
  w.files = Object.assign(async (...args) => {
    const plan = await files(...args);
    return { ...plan, edit: async (signal) => {
      const result = await plan.edit(signal);
      assert.equal(result.changed, true);
      writeFileSync(w.entry, "process.exit(71);");
      return result;
    }};
  }, { projectIdentity: files.projectIdentity });
  const o = await owner(t, w);
  try {
    await grantCheck(o, w);
    await o.feed.say(w.edit);
    await o.result(/已修改 1 处[\s\S]*受限测试未启动/u);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.equal(o.f.sent.some((m) => m.text?.includes("退出码")), false);
    assert.equal((await o.herd.projectPermissions())[0].testActive, false);
  } finally {
    await o.herd.stop();
  }
});

test("an unreadable edit target never starts a check or a replacement card", mac, async (t) => {
  const w = projectCheck(t);
  const o = await owner(t, w);
  try {
    await grantCheck(o, w);
    await o.feed.say(w.edit.replace("guide.md", "missing.md"));
    await o.result(/无法核实项目或文案，未修改，测试未启动/u);
    assert.deepEqual(o.feed.pending(), []);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    assert.equal(o.f.sent.some((m) => m.text?.includes("退出码")), false);
  } finally {
    await o.herd.stop();
  }
});

function sequence(w, action = w.install) {
  return w.edit.replace("并运行已授权测试", "，然后" + action);
}

test("one-request sequence preserves an edit and reports a failed installation once", mac, async (t) => {
  const w = projectCheck(t);
  const { gets, installed, tested } = await fixturePackage(t, w, "offline");
  const o = await owner(t, w);
  try {
    await grantCheck(o, w);
    const start = o.f.sent.length;
    const { card, quote } = await o.offer(sequence(w));
    assert.deepEqual(card.options.map((option) => option.action), ["grant-step", "grant-machine", "deny"]);
    assert.match(card.body, /before.*after/u);
    assert.match(card.body, /npm install.*npm test/u);
    assert.match(card.body, /项目外.*联网.*发送数据/u);
    assert.ok(card.body.includes(w.file));
    assert.ok(card.body.includes(w.project));
    assert.equal(readFileSync(w.file, "utf8"), "before");
    assert.deepEqual(gets, []);
    await o.f.say("同意", quote.id);
    assert.equal(o.feed.pending().length, 1);
    await o.f.say("本次整机全权", quote.id);
    await o.result(/已修改 1 处[\s\S]*安装未通过（退出码 [1-9]\d*）。\n测试未启动/u);
    assert.equal(o.f.sent.slice(start).filter((m) => /已修改 1 处|安装未通过/u.test(m.text)).length, 1);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.deepEqual(gets, [["GET", "/math.tgz"]]);
    assert.equal(existsSync(installed), false);
    assert.equal(existsSync(tested), false);
    assert.equal(o.feed.pending().length, 0);
    assert.deepEqual((await o.herd.projectPermissions()).map((p) => p.test), [["math.test.cjs", "math.cjs"]]);
  } finally {
    await o.herd.stop();
  }
});

test("one-request sequence accepts only an explicit choice and stops after the file step", mac, async (t) => {
  const w = projectCheck(t);
  const { gets, installed, tested } = await fixturePackage(t, w);
  const o = await owner(t, w);
  try {
    await o.f.say("任务列表");
    const instruction = sequence(w);
    await o.herd.handle({ kind: "message", from: binding.ownerId, text: instruction });
    await o.f.say(instruction, "old-report");
    await o.f.channel.receive({ ...o.f.packet(instruction), from_user_id: "other" });
    await o.f.channel.receive({ ...o.f.packet(instruction), create_time_ms: o.f.packet("").create_time_ms - 1 });
    await o.feed.say(instruction.replace(w.file, join(w.project + " 2", "guide.md")));
    await o.feed.say(instruction.replace("安装依赖并测试", "运行受限测试"));
    await o.feed.say(instruction + "并自动推送");
    assert.deepEqual(o.feed.pending(), []);
    const refused = await o.offer(instruction);
    await o.feed.press(refused.card.target, "deny");
    const { card, quote } = await o.offer(instruction);
    assert.notEqual(card.target, refused.card.target);
    assert.match(card.body, /「仅允许本步」只修改文案/u);
    await o.f.say("本次整机全权", refused.quote.id);
    await o.f.say("始终允许这个项目", quote.id);
    for (const action of ["grant-step", "grant-machine", "allow"])
      await o.herd.handle({ kind: "action", from: binding.ownerId, target: card.target, action });
    assert.equal(o.feed.pending().length, 1);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    await o.f.say("仅允许本步", quote.id);
    await o.f.say("本次整机全权", quote.id);
    await o.result(/已修改 1 处[\s\S]*仅允许本步，安装和测试未启动/u);
    assert.equal(o.f.sent.filter((m) => /已修改 1 处/u.test(m.text)).length, 1);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.deepEqual(gets, []);
    assert.equal(existsSync(installed) || existsSync(tested), false);
    assert.deepEqual(await o.herd.projectPermissions(), []);
    assert.deepEqual(o.feed.pending(), []);
  } finally {
    await o.herd.stop();
  }
});

for (const status of [0, 27]) {
  test("one-request sequence runs in place once and reports test exit " + status, mac, async (t) => {
    const w = projectCheck(t);
    const { gets, installed, tested } = await fixturePackage(t, w);
    const script = join(w.project, "check.cjs");
    writeFileSync(script, readFileSync(script, "utf8") +
      '\nassert.equal(fs.readFileSync("guide.md", "utf8"), "after");\nprocess.exitCode = ' + status + ";");
    const o = await owner(t, w);
    try {
      const { card, quote } = await o.offer(sequence(w));
      if (status) {
        await o.feed.press(card.target, "grant-machine");
      } else {
        const reply = o.f.packet("本次整机全权", quote.id);
        await o.f.channel.receive(reply);
        await o.f.channel.receive(reply);
      }
      await o.f.say("本次整机全权", quote.id);
      await o.result(status
        ? /已修改 1 处[\s\S]*安装正常退出（退出码 0）。\n项目测试未通过（退出码 27）/u
        : /已修改 1 处[\s\S]*安装正常退出（退出码 0）。\n项目测试正常退出（退出码 0）/u);
      const replies = o.f.sent.filter((m) => /已修改 1 处|安装正常退出|项目测试(?:正常退出|未通过)/u.test(m.text));
      assert.equal(replies.length, 1);
      assert.ok(replies[0].text.includes(w.file));
      assert.match(replies[0].text, /文案在写入时已核对，命令结束后未再次核对/u);
      assert.doesNotMatch(replies[0].text, /SYNTHETIC_PRIVATE|测试通过/u);
      assert.deepEqual(gets, [["GET", "/math.tgz"]]);
      assert.ok(existsSync(installed));
      assert.equal(readFileSync(tested, "utf8"), "once");
      assert.equal(readFileSync(w.file, "utf8"), "after");
      assert.deepEqual(await o.herd.projectPermissions(), []);
      const next = await o.offer(sequence(w).replace("before", "after").replace("改为「after」", "改为「last」"));
      assert.notEqual(next.card.target, card.target);
      await o.f.say("本次整机全权", quote.id);
      assert.equal(o.feed.pending().length, 1);
      await o.feed.press(next.card.target, "deny");
      assert.equal(readFileSync(w.file, "utf8"), "after");
      assert.equal(readFileSync(tested, "utf8"), "once");
    } finally {
      await o.herd.stop();
    }
  });
}

test("one-request sequence tests without install only when explicitly requested", mac, async (t) => {
  const w = projectCheck(t);
  const marker = join(w.project, "tested");
  projectFiles(w, 'require("node:fs").appendFileSync("tested","once");');
  const o = await owner(t, w);
  try {
    const { card } = await o.offer(sequence(w, w.machine));
    assert.match(card.body, /不先安装依赖/u);
    assert.doesNotMatch(card.body, /npm install/u);
    await o.feed.press(card.target, "grant-machine");
    await o.result(/已修改 1 处[\s\S]*项目测试正常退出（退出码 0）/u);
    assert.equal(readFileSync(marker, "utf8"), "once");
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.equal(existsSync(join(w.project, "node_modules")), false);
    assert.deepEqual(await o.herd.projectPermissions(), []);
  } finally {
    await o.herd.stop();
  }
});

test("one-request sequence will not run after an unmatched edit or a changed package manifest", mac, async (t) => {
  const w = projectCheck(t);
  const { gets, installed, tested } = await fixturePackage(t, w);
  const o = await owner(t, w);
  try {
    const miss = await o.offer(sequence(w).replace("before", "not present"));
    await o.feed.press(miss.card.target, "grant-machine");
    await o.result(/找不到指定原文，未修改。\n安装和测试未启动/u);
    const change = await o.offer(sequence(w));
    const manifest = join(w.project, "package.json");
    writeFileSync(manifest, readFileSync(manifest, "utf8") + "\n");
    await o.f.say("本次整机全权", change.quote.id);
    await o.result(/项目或权限已变化，未修改。安装和测试未启动/u);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    assert.deepEqual(gets, []);
    assert.equal(existsSync(installed) || existsSync(tested), false);
    assert.deepEqual(o.feed.pending(), []);
  } finally {
    await o.herd.stop();
  }
});

test("one-request sequence stops the active download while retaining the edit", mac, async (t) => {
  const w = projectCheck(t);
  const { gets, installed, tested } = await fixturePackage(t, w, "pause");
  const o = await owner(t, w);
  try {
    const { card, quote } = await o.offer(sequence(w));
    await o.feed.press(card.target, "grant-machine");
    await waitFor(() => gets.length, "one local fixture request");
    await o.f.say("撤销授权");
    await o.result(/已修改 1 处[\s\S]*安装已启动，已撤销。\n测试未启动/u);
    await o.f.say("本次整机全权", quote.id);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.deepEqual(gets, [["GET", "/math.tgz"]]);
    assert.equal(existsSync(installed) || existsSync(tested), false);
    assert.equal(o.f.sent.filter((m) => /已修改 1 处|安装已启动/u.test(m.text)).length, 1);
    assert.deepEqual(o.feed.pending(), []);
  } finally {
    await o.herd.stop();
  }
});

test("one-request sequence rejects a replacement project with an identical file tree", mac, async (t) => {
  const w = projectCheck(t);
  const { gets } = await fixturePackage(t, w);
  const o = await owner(t, w);
  try {
    const { card } = await o.offer(sequence(w));
    const prior = join(w.base, "old");
    renameSync(w.project, prior);
    mkdirSync(w.project, { mode: 0o700 });
    for (const name of readdirSync(prior)) writeFileSync(join(w.project, name), readFileSync(join(prior, name)));
    await o.feed.press(card.target, "grant-machine");
    await o.result(/项目或权限已变化，未修改。安装和测试未启动/u);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    assert.equal(readFileSync(join(prior, "guide.md"), "utf8"), "before");
    assert.deepEqual(gets, []);
  } finally {
    await o.herd.stop();
  }
});

for (const change of ["revoked", "manifest", "deny"]) {
  test("one-request sequence checks " + change + " between the actual write and dispatch", mac, async (t) => {
    const w = projectCheck(t);
    const { gets, tested } = await fixturePackage(t, w);
    const hold = Promise.withResolvers();
    let committed = false;
    const files = w.files;
    w.files = Object.assign(async (...args) => {
      const plan = await files(...args);
      return { ...plan, edit: async (signal) => {
        const result = await plan.edit(signal);
        committed = result.changed;
        await hold.promise;
        return result;
      }};
    }, { projectIdentity: files.projectIdentity });
    const o = await owner(t, w);
    try {
      const { card, quote } = await o.offer(sequence(w));
      await o.feed.press(card.target, "grant-machine");
      await waitFor(() => committed, "the edit before installation");
      assert.equal(readFileSync(w.file, "utf8"), "after");
      if (change === "revoked") await o.f.say("撤销授权");
      if (change === "deny") o.herd.addRule({ id: "deny", action: "deny",
        match: { toolKind: "execute" }, createdBy: "owner", createdAt: new Date().toISOString() });
      if (change === "manifest") {
        const manifest = join(w.project, "package.json");
        writeFileSync(manifest, readFileSync(manifest, "utf8") + "\n");
      }
      hold.resolve();
      await o.result(change === "manifest"
        ? /已修改 1 处[\s\S]*安装未启动[\s\S]*测试未启动/u
        : /已修改 1 处[\s\S]*授权已失效，安装和测试未启动/u);
      await o.f.say("本次整机全权", quote.id);
      assert.deepEqual(gets, []);
      assert.equal(existsSync(tested), false);
      assert.equal(o.f.sent.filter((m) => /已修改 1 处/u.test(m.text)).length, 1);
      assert.deepEqual(await o.herd.projectPermissions(), []);
    } finally {
      hold.resolve();
      await o.herd.stop();
    }
  });
}

function onceWithCheck(w) {
  return sequence(w, "运行受限测试「" + w.entry + "」只读「" + w.source + "」");
}

test("one restricted sequence needs one decision and leaves no project access", mac, async (t) => {
  const w = projectCheck(t);
  const o = await owner(t, w);
  try {
    const request = onceWithCheck(w);
    const { card, quote } = await o.offer(request);
    assert.deepEqual(card.options.map((option) => option.action), ["grant-step", "grant-checked", "deny"]);
    assert.match(card.body, /before.*after/u);
    for (const path of [w.project, w.file, w.entry, w.source]) assert.ok(card.body.includes(path));
    assert.match(card.body, /不能联网/u);
    assert.match(card.body, /不会保存为项目许可/u);
    for (const answer of ["同意", "仅运行受限测试", "按目录允许", "本次整机全权", "始终允许这个项目"])
      await o.f.say(answer, quote.id);
    assert.equal(o.feed.pending().length, 1);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    await o.f.say("修改并运行受限测试", quote.id);
    await o.f.say("修改并运行受限测试", quote.id);
    await o.result(/已修改 1 处[\s\S]*受限测试正常退出（退出码 0）/u);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.equal(o.f.sent.filter((m) => /已修改 1 处|退出码/u.test(m.text)).length, 1);
    assert.deepEqual(await o.herd.projectPermissions(), []);
    assert.deepEqual(o.feed.pending(), []);
    const next = await o.offer(request.replace("「after」", "「last」").replace("「before」", "「after」"));
    assert.notEqual(next.card.target, card.target);
    await o.f.say("修改并运行受限测试", quote.id);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.equal(o.feed.pending().length, 1);
    await o.feed.press(next.card.target, "deny");
    assert.deepEqual(o.feed.pending(), []);
  } finally {
    await o.herd.stop();
  }
});

test("one restricted sequence must recheck the selected module before editing", mac, async (t) => {
  const w = projectCheck(t);
  const o = await owner(t, w);
  try {
    const { card } = await o.offer(onceWithCheck(w));
    writeFileSync(w.source, "module.exports = n => n * 3;");
    await o.feed.press(card.target, "grant-checked");
    await o.result(/未修改。测试未启动/u);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    assert.equal(o.f.sent.some((m) => /退出码/u.test(m.text)), false);
    assert.deepEqual(await o.herd.projectPermissions(), []);
  } finally {
    await o.herd.stop();
  }
});

test("one restricted sequence permits only the edit when the owner selects one step", mac, async (t) => {
  const w = projectCheck(t);
  const o = await owner(t, w);
  try {
    await grantCheck(o, w);
    const { card, quote } = await o.offer(onceWithCheck(w));
    assert.equal(readFileSync(w.file, "utf8"), "before");
    await o.herd.handle({ kind: "action", from: binding.ownerId, action: "grant-checked", target: card.target });
    await o.f.say("修改并运行受限测试");
    assert.match(o.f.sent.at(-1).text, /请引用.*选项.*待审批/u);
    assert.doesNotMatch(o.f.sent.at(-1).text, /「同意」/u);
    assert.equal(o.feed.pending().length, 1);
    await o.feed.press(card.target, "grant-step");
    await o.f.say("修改并运行受限测试", quote.id);
    await o.result(/已修改 1 处[\s\S]*仅允许本步，测试未启动/u);
    assert.equal(o.f.sent.some((m) => /退出码/u.test(m.text)), false);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.equal(o.feed.pending().length, 0);
    assert.equal((await o.herd.projectPermissions()).length, 1);
  } finally {
    await o.herd.stop();
  }
});

test("one restricted sequence accepts only its own fresh code and reports a real test failure", mac, async (t) => {
  const w = projectCheck(t);
  writeFileSync(w.entry, [
    'const assert = require("node:assert/strict");',
    'const fs = require("node:fs");',
    'assert.equal(require("./math.cjs")(21),42);',
    'assert.throws(() => fs.readFileSync("guide.md"), e => ["EACCES", "EPERM"].includes(e.code));',
    'console.log("PRIVATE_TEST_OUTPUT");',
    'process.exit(23);',
  ].join("\n"));
  const o = await owner(t, w);
  try {
    const { card } = await o.offer(onceWithCheck(w));
    const other = await o.offer(w.restricted);
    const codes = async () => {
      const start = o.f.sent.length;
      await o.f.say("待审批");
      await o.f.channel.queue;
      const cards = o.f.sent.slice(start).map((m) => m.text).join("\n");
      const code = cards.match(/修改并运行受限测试 ([A-F0-9]{8})/u)?.[1];
      const testOnly = cards.match(/仅运行受限测试 ([A-F0-9]{8})/u)?.[1];
      assert.ok(code && testOnly && code !== testOnly);
      return { code, testOnly };
    };
    const first = await codes();
    const fresh = await codes();
    await o.f.say("修改并运行受限测试 " + first.code);
    await o.f.say("修改并运行受限测试 " + fresh.testOnly);
    await o.f.say("仅运行受限测试 " + fresh.code);
    await o.f.say("修改并运行受限测试 " + fresh.code, other.quote.id);
    assert.equal(o.feed.pending().length, 2);
    assert.equal(readFileSync(w.file, "utf8"), "before");
    const answer = o.f.packet("修改并运行受限测试 " + fresh.code);
    await o.f.channel.receive(answer);
    await o.f.channel.receive(answer);
    await assert.rejects(o.feed.press(card.target, "grant-checked"), /这件事已经处理过了/u);
    await o.result(/已修改 1 处[\s\S]*受限测试未通过（退出码 23）/u);
    assert.equal(readFileSync(w.file, "utf8"), "after");
    assert.equal(o.f.sent.filter((m) => /已修改 1 处|退出码/u.test(m.text)).length, 1);
    assert.equal(o.f.sent.some((m) => /PRIVATE_TEST_OUTPUT/u.test(m.text)), false);
    assert.deepEqual(o.feed.pending().map((p) => p.target), [other.card.target]);
    await o.feed.press(other.card.target, "deny");
    assert.deepEqual(await o.herd.projectPermissions(), []);
  } finally {
    await o.herd.stop();
  }
});

test("one restricted sequence rejects different projects, an extra cache and an unverified helper", mac, async (t) => {
  const w = projectCheck(t);
  const offer = onceWithCheck(w);
  const otherProject = w.project + " 2";
  mkdirSync(otherProject);
  const other = join(otherProject, "guide.md");
  writeFileSync(other, "before");
  const prepare = w.prepare;
  w.prepare = async (...args) => {
    const plan = await prepare(...args);
    delete plan.restrictedInputs;
    return plan;
  };
  const o = await owner(t, w);
  try {
    for (const input of [
      offer.replace(w.file, other),
      offer.replace(w.source, join(w.cache, "other.cjs")),
      offer + "缓存「" + w.cache + "」",
      offer + "并上传",
      offer,
    ]) {
      const start = o.f.sent.length;
      await o.f.say(input);
      await o.f.channel.queue;
      assert.deepEqual(o.feed.pending(), []);
      assert.equal(o.f.sent.length, start + 1);
      assert.match(o.f.sent.at(-1).text, /未修改，未运行命令/u);
    }
    for (const path of [w.file, other]) assert.equal(readFileSync(path, "utf8"), "before");
    assert.deepEqual(await o.herd.projectPermissions(), []);
  } finally {
    await o.herd.stop();
  }
});

for (const change of ["revocation", "replacement"]) {
  test("one restricted sequence stops after the write on " + change, mac, async (t) => {
    const w = projectCheck(t);
    const hold = Promise.withResolvers();
    const files = w.files;
    let committed = false;
    w.files = Object.assign(async (...args) => {
      const plan = await files(...args);
      return { ...plan, edit: async (signal) => {
        const write = await plan.edit(signal);
        committed = write.changed;
        await hold.promise;
        return write;
      }};
    }, { projectIdentity: files.projectIdentity });
    const o = await owner(t, w);
    try {
      const { quote } = await o.offer(onceWithCheck(w));
      await o.f.say("修改并运行受限测试", quote.id);
      await waitFor(() => committed, "a confirmed edit before the restricted check");
      if (change === "revocation") await o.f.say("撤销授权");
      else writeFileSync(w.entry, "process.exit(19)");
      hold.resolve();
      await o.result(/已修改 1 处[\s\S]*测试未启动/u);
      assert.equal(readFileSync(w.file, "utf8"), "after");
      assert.equal(o.f.sent.filter((m) => /已修改 1 处/u.test(m.text)).length, 1);
      assert.equal(o.f.sent.some((m) => /退出码/u.test(m.text)), false);
      assert.deepEqual(o.feed.pending(), []);
    } finally {
      hold.resolve();
      await o.herd.stop();
    }
  });
}
