// Node 24. Run against a fresh locked production layout with its optional SDK.
// Each process gets a synthetic HOME, a fixed fake provider and a private profile.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { checkPauseGuards } from "./managed-pause.mjs";

const tokenPlanMode = process.argv[3] === "--token-plan";
const continuityMode = process.argv[3] === "--continuity";
const renewalMode = process.argv[3] === "--renewal";
const usageMode = process.argv[3] === "--usage";
const originalsMode = process.argv[3] === "--originals";
const profileMode = process.argv[3] === "--profile";
assert.ok(
  process.argv.length === 3 ||
    ((tokenPlanMode ||
      continuityMode ||
      renewalMode ||
      usageMode ||
      originalsMode ||
      profileMode) &&
      process.argv.length === 4),
  "usage: check-manager.mjs LAYOUT [--token-plan|--continuity|--renewal|--usage|--originals|--profile]",
);
const cli = resolve(process.argv[2], "weixin/personal/manager.mjs");
assert.ok(existsSync(cli), "missing built manager");
const prepareCLI = resolve(process.argv[2], "operator/prepare.mjs");
if (profileMode) assert.ok(existsSync(prepareCLI), "missing installed profile preparation command");
const mock = new URL("../test/fixtures/managed-providers.mjs", import.meta.url);
const root = realpathSync(mkdtempSync(join(tmpdir(), `managed-${"p".repeat(88)}`)));
const file = (name) => join(root, name);
const key = randomBytes(20).toString("hex");
const children = new Set();
const safe = [];
let daemon, port;
const config = (name, value) => writeFileSync(file(name), value, { mode: 0o600 });
const scenario = (value) => config("fixture", value);
const events = () => readFileSync(file("events"), "utf8").split("\n");
const count = (name) => events().filter((line) => line === name).length;
const launch = (mode) => {
  const child = spawn(process.execPath, [cli, mode, root], {
    cwd: root,
    env: { HOME: root, TMPDIR: root, NODE_OPTIONS: `--import=${mock.href}` },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  const timeout = setTimeout(() => child.kill("SIGKILL"), mode === "daemon" ? 60000 : 8000);
  child.done = once(child, "close").then(([code]) => {
    clearTimeout(timeout);
    children.delete(child);
    return code;
  });
  child.stdin.on("error", () => {});
  child.stderr.on("data", (data) => safe.push(data.toString()));
  if (mode === "daemon") child.stdout.on("data", (data) => safe.push(data.toString()));
  return child;
};
async function control(input, intermediate, halfClose = !intermediate) {
  const child = launch("control");
  let answer;
  const stream = createInterface({ input: child.stdout });
  const send = (data) => child.stdin.write(`${JSON.stringify(data)}\n`);
  if (typeof input === "string") child.stdin.write(input);
  else send(input);
  if (halfClose) child.stdin.end();
  for await (const line of stream) {
    assert.ok(!answer && line.length <= 201000, "unexpected output");
    const frame = JSON.parse(line);
    if (frame.event) {
      assert.ok(intermediate && ["qr", "verify"].includes(frame.event), "unexpected prompt");
      if (frame.event === "qr")
        assert.ok(/^data:image\/png;base64,iVBOR/.test(frame.png), "invalid QR");
      await intermediate(frame.event, send, child.stdin);
    } else answer = frame;
  }
  assert.equal(await child.done, 0, "control did not exit cleanly");
  assert.ok(typeof answer?.ok === "boolean", "missing final frame");
  return answer;
}
const op = (name, args = {}) => control({ op: name, ...args });
const pass = async (name, args) =>
  assert.ok((await op(name, args)).ok, `expected success for ${name}`);
async function until(check, label, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(40);
  }
  throw Error(`fixture timeout: ${label}`);
}
async function startDaemon(probe = async () => (await op("status")).ok) {
  daemon = launch("daemon");
  await until(async () => {
    if (daemon.exitCode !== null) throw Error("daemon unavailable");
    return existsSync(file("manager.sock")) && (await probe());
  }, "control endpoint");
}
async function halt(signal = "SIGTERM") {
  daemon.kill(signal);
  assert.equal(await daemon.done, signal === "SIGKILL" ? null : 0);
}
async function login(mode, action = () => {}) {
  scenario(mode);
  let displayed = 0;
  const result = await control({ op: "login" }, async (event, send, stdin) => {
    if (event === "qr") displayed++;
    await action(event, send, stdin);
  });
  assert.equal(displayed, 1);
  return result;
}
async function device(path, token, cert, data = {}) {
  return new Promise((yes, no) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: `/v1/${path}`,
        ca: cert,
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(3000),
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      },
      (res) => {
        let raw = "";
        res.on("data", (part) => (raw += part));
        res.on("end", () => yes({ status: res.statusCode, ...JSON.parse(raw) }));
      },
    );
    req.on("error", no);
    req.end(JSON.stringify(data));
  });
}

async function checkRenewal() {
  const { preparedSelection } = await import(pathToFileURL(resolve(process.argv[2], "run.mjs")));
  const inspect = (fn) => {
    const db = new DatabaseSync(file("service.sqlite"));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const binding = () => inspect((db) => db.prepare("SELECT * FROM personal_bindings").get());
  const capabilities = () => JSON.parse(readFileSync(file("capabilities.json"), "utf8"));
  const policy = { zone: "Asia/Shanghai", enable: ["save", "pickup"] };
  await pass("model", { key });
  assert.ok((await login("normal")).ok);
  assert.equal((await login("bot")).error, "identity", "never replace an initial login");
  config("pilot.json", '{"maxSends":"ongoing","maxRequests":"ongoing"}');
  scenario("normal");
  await pass("start");
  await until(() => count("send") === 1, "first owner reply");
  const { invite, cert } = await op("invite");
  const { token } = await device("pair", invite, cert);
  const client = (path, data) => device(path, token, cert, data);
  const identity = await client("identity");
  const history = await client("history", { after: 0 });
  assert.equal(identity.status, 200);
  assert.equal(history.messages.length, 2);
  scenario("expired-poll");
  await until(async () => (await op("status")).weixin === "expired", "expired login");
  await pass("stop");
  inspect((db) => db.exec("UPDATE personal_bindings SET blocked=1,recovering=1"));
  const prior = binding();
  assert.ok(prior.cursor);
  // The old transport may have missed a cancellation before it expired.
  // Seed only the old scheduler row, before any opening or delivery exists.
  const { installReminders } = await import("../src/reminders.ts");
  const upcoming = () =>
    inspect((db) =>
      db.prepare("SELECT reason, message FROM personal_reminders WHERE occurrence='old'").get(),
    );
  inspect((db) => {
    installReminders(db);
    const result = db
      .prepare(`INSERT INTO personal_reminders
      (owner,generation,id,revision,source,seq,bodyVersion,start,end,zone,due,occurrence,reviewed)
      SELECT owner,?,id,1,id,seq,version,0,length(text),'Asia/Shanghai',?,'old',seq
      FROM personal_messages WHERE role='owner' AND source='weixin' ORDER BY seq LIMIT 1`)
      .run(prior.generation, Date.now() + 60_000);
    assert.equal(result.changes, 1);
  });
  assert.equal(upcoming().reason, null);
  const host = JSON.parse(readFileSync(file("host.json"), "utf8"));
  config("host.json", JSON.stringify({ ...host, capabilities: 1 }));
  const old = preparedSelection(prior, policy);
  config("capabilities.json", JSON.stringify(old));
  const before = await op("status");
  const originalSeal = readFileSync(file("manager.sealed"));
  assert.equal((await login("other")).error, "identity");
  assert.deepEqual(binding(), prior);
  assert.deepEqual(readFileSync(file("manager.sealed")), originalSeal);
  console.log("Different owner refused, initial login and original binding retained.");
  config("capabilities.json", JSON.stringify({ ...old, binding: "wrong" }));
  assert.equal((await login("bot")).error, "storage", "mismatched selection");
  assert.deepEqual(binding(), prior);
  assert.deepEqual(readFileSync(file("manager.sealed")), originalSeal);
  config("capabilities.json", JSON.stringify(old));
  inspect((db) =>
    db.exec(`CREATE TRIGGER interrupt_rotation BEFORE UPDATE OF bot ON personal_bindings
      BEGIN SELECT RAISE(ABORT, 'fixture fault'); END`),
  );
  assert.equal((await login("bot")).error, "storage");
  assert.equal((await op("start")).error, "expired");
  await halt("SIGKILL");
  assert.equal(upcoming().reason, null, "an interrupted rotation is not an activation");
  assert.deepEqual(binding(), prior);
  inspect((db) => db.exec("DROP TRIGGER interrupt_rotation"));
  await startDaemon();
  assert.equal((await op("start")).error, "expired");
  assert.equal((await login("other")).error, "identity");
  assert.deepEqual(binding(), prior);
  assert.ok((await login("bot")).ok, "verified owner can finish an interrupted rotation");
  const current = binding();
  assert.equal(current.bot, "other");
  assert.equal(current.sender, prior.sender);
  assert.equal(current.generation, prior.generation);
  assert.equal(current.cursor, "");
  assert.equal(current.blocked, 1);
  assert.equal(current.recovering, 1);
  assert.ok(current.since > prior.since);
  assert.deepEqual(capabilities(), preparedSelection(current, policy));
  // Reading counters after rotation must not require starting the new bot.
  const pausedAfterRenewal = async () => {
    const state = await op("status");
    assert.equal(state.service, "stopped");
    assert.equal(state.attempts, before.attempts);
    assert.equal(state.submissions, before.submissions);
    assert.equal(state.ongoingCanSend, false);
    assert.equal(state.canSend, false);
  };
  await pausedAfterRenewal();
  await halt();
  await startDaemon();
  await pausedAfterRenewal();
  assert.equal((await op("start")).error, "expired");
  assert.ok((await login("bot")).ok);
  await pausedAfterRenewal();
  await pass("start");
  await until(async () => (await op("status")).weixin === "polling", "new bot drain");
  const after = await op("status");
  assert.equal(after.ongoingCanSend, false);
  assert.equal(after.attempts, before.attempts);
  assert.equal(after.submissions, before.submissions);
  assert.deepEqual(await client("identity"), identity);
  assert.deepEqual((await client("history", { after: 0 })).messages, history.messages);
  assert.equal(count("send"), 1);
  scenario("new-owner-message");
  await until(() => count("new reply") === 1, "fresh receipt on the new bot");
  assert.equal(count("send"), 2);
  assert.equal((await op("status")).ongoingCanSend, true);
  await pass("stop");
  assert.deepEqual(
    { ...upcoming() },
    { reason: "retired", message: null },
    "fresh traffic must not arm an old appointment",
  );
  assert.equal((await login("normal")).error, "identity", "healthy bot stays bound");
  scenario("expired-poll");
  await pass("start");
  await until(async () => (await op("status")).weixin === "expired", "second expiry");
  await pass("stop");
  const selected = {
    zone: "Asia/Shanghai",
    enable: ["memory", "reminders", "research", "save", "pickup"],
    research: { mode: "public-web" },
  };
  config("capabilities.json", JSON.stringify(preparedSelection(binding(), selected)));
  assert.ok((await login("normal")).ok, "direct rotation on a selected profile");
  assert.equal(binding().bot, prior.bot);
  assert.deepEqual(capabilities(), preparedSelection(binding(), selected));
  await pass("start");
  await until(async () => (await op("status")).weixin === "polling", "selected profile");
  assert.deepEqual(await client("identity"), identity);
  assert.equal(count("send"), 2);
  await pass("stop");
  assert.equal(count("unsafe"), 0);
  console.log(
    JSON.stringify({ synthetic: true, sameDevice: true, newBot: true, freshReply: true }),
  );
}

async function checkTokenPlan() {
  // Derive throwaway credentials from this fixture's random directory only.
  const synthetic = (name) =>
    "sk-" +
    createHash("sha256")
      .update(root + name)
      .digest("hex");
  const original = synthetic("original");
  const target = synthetic("target").replace("sk-", "sk-sp-");
  const current = () => op("status");
  const selectPlan = () => op("tokenPlan", { key: target });
  assert.equal((await op("model", { key: target })).error, "invalid");
  await pass("model", { key: original });
  assert.ok((await login("switch")).ok);
  config("pilot.json", '{"maxSends":"ongoing","maxRequests":"ongoing"}');
  await pass("start");
  await until(() => count("send") === 1, "initial DeepSeek answer");
  assert.equal((await selectPlan()).error, "busy");
  const { invite, cert } = await op("invite");
  const { token } = await device("pair", invite, cert);
  const history = async () => (await device("history", token, cert, { after: 0 })).messages;
  const before = await history();
  assert.equal(before.at(-1).text, "合成回答");
  await pass("stop");
  const paused = await current();
  assert.equal(paused.modelRoute, "deepseek-flash");
  for (const invalid of ["short", original, "sk-" + randomBytes(12).toString("hex")])
    assert.equal((await op("tokenPlan", { key: invalid })).error, "invalid");
  assert.equal(
    (await op("tokenPlan", { key: target, url: "https://example.invalid" })).error,
    "invalid",
  );
  assert.deepEqual(await current(), paused);
  assert.deepEqual(await selectPlan(), { ok: true });
  assert.deepEqual(await current(), { ...paused, modelRoute: "deepseek-v4.1-flash-1214" });
  assert.equal((await op("model", { key: original })).error, "invalid");
  await pass("start");
  await until(async () => (await current()).ongoingCanSend, "TokenPlan ready");
  assert.deepEqual(await history(), before);
  assert.equal((await op("restoreDeepSeek")).error, "busy");
  const ask = async (text, countAfter, expected) => {
    assert.equal(
      (await device("send", token, cert, { requestId: randomUUID(), text })).status,
      200,
    );
    await until(async () => {
      const messages = await history();
      const last = messages.at(-1);
      return (
        messages.at(-2)?.text === text &&
        (expected ? last.text === expected : last.kind === "status")
      );
    }, "answer after switch");
    assert.equal((await current()).attempts, countAfter);
  };
  await ask("第一次合成追问", 2, "套餐合成回答");
  await halt("SIGKILL");
  await startDaemon();
  await until(async () => (await current()).ongoingCanSend, "selected provider resumed");
  assert.equal((await current()).modelRoute, "deepseek-v4.1-flash-1214");
  scenario("switch-failure");
  await ask("第二次合成追问", 3);
  assert.equal((await current()).model, "unavailable");
  assert.equal(count("tokenPlan"), 2);
  assert.equal(count("model"), 1);
  await pass("stop");
  const prior = await current();
  await pass("restoreDeepSeek");
  assert.deepEqual(await current(), {
    ...prior,
    model: "configured",
    modelRoute: "deepseek-flash",
  });
  scenario("switch");
  await pass("start");
  await until(async () => (await current()).ongoingCanSend, "original restored");
  await ask("第三次合成追问", 4, "合成回答");
  assert.equal(count("model"), 2);
  assert.equal(count("tokenPlan"), 2);
  assert.equal(count("qr"), 1);
  assert.equal(count("unsafe"), 0);
  assert.equal(count("redirect permitted"), 0);
  await pass("stop");
  await halt();
  for (const name of readdirSync(root)) {
    if (!lstatSync(file(name)).isFile()) continue;
    const data = readFileSync(file(name));
    assert.ok(!data.includes(original) && !data.includes(target), "cleartext credential");
  }
  console.log(
    JSON.stringify({
      synthetic: true,
      switch: true,
      restart: true,
      fallback: false,
      restored: true,
      sameDevice: true,
      attempts: 4,
    }),
  );
}

async function checkProfile() {
  await pass("model", { key });
  assert.ok((await login("originals")).ok);
  config("pilot.json", '{"maxSends":"ongoing","maxRequests":"ongoing"}');
  await pass("start");
  await until(() => count("send") === 1, "initial read-only answer");
  const { invite, cert } = await op("invite");
  const session = await device("pair", invite, cert);
  assert.equal(session.status, 200);
  await pass("stop");
  const host = readFileSync(file("host.json"), "utf8");
  const target = file("candidate");
  const run = (folder) =>
    execFileSync(process.execPath, [prepareCLI, root, file("request.json"), folder], {
      env: { HOME: root, TMPDIR: root },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 5000,
    });
  const template = {
    zone: "Asia/Shanghai",
    enable: ["memory", "research", "save"],
    research: {
      searchUrl: "https://index.example.org/find",
      publishers: [{ name: "课程中心", origin: "https://press.example.org" }],
      questions: [{ subject: "天文公开课", fields: ["时间"] }],
    },
  };
  for (const bad of [
    { ...template, enable: ["mail"] },
    { ...template, binding: "other" },
    { ...template, research: {} },
  ]) {
    config("request.json", JSON.stringify(bad));
    assert.throws(() => run(target));
    assert.equal(existsSync(target), false);
  }
  config("request.json", JSON.stringify(template));
  const summary = JSON.parse(run(target));
  assert.deepEqual(summary, { prepared: true, version: 2, activated: false });
  assert.throws(() => run(target));
  assert.equal(readFileSync(file("host.json"), "utf8"), host);
  assert.equal(existsSync(file("capabilities.json")), false);
  for (const name of ["capabilities.json", "host.json"]) {
    const path = join(target, name);
    assert.equal(lstatSync(path).mode & 0o777, 0o600);
    const bytes = readFileSync(path, "utf8");
    assert.ok(!bytes.includes(key) && !bytes.includes(session.token) && !bytes.includes("fixture"));
    config(name, bytes);
  }
  await pass("start");
  await until(async () => (await op("status")).ongoingCanSend, "candidate ready");
  const attempts = (await op("status")).attempts;
  const command = async (text, expected) => {
    const req = await device("send", session.token, cert, { requestId: randomUUID(), text });
    assert.equal(req.status, 200);
    await until(async () => {
      const history = await device("history", session.token, cert, { after: 0 });
      return history.status === 200 && history.messages.at(-1)?.text.includes(expected);
    }, "missing local receipt");
  };
  await command("记住我的求职城市是南京", "已记下");
  await command("更正我的求职城市为苏州", "已更正");
  await command("请关注天文公开课的时间，持续3天", "已关注");
  await command("停止关注天文公开课", "已停止");
  await pass("stop");
  await halt();
  await startDaemon();
  await pass("start");
  await until(async () => (await op("status")).ongoingCanSend, "reopened candidate ready");
  await command("我的求职城市是什么？", "苏州");
  await command("忘掉我的求职城市", "原对话");
  await command("我的求职城市是什么？", "没有仍可核对");
  assert.equal((await op("status")).attempts, attempts);
  assert.equal(count("unsafe"), 0);
  assert.equal(count("upload"), 0);
  await pass("stop");
  config("host.json", host);
  await pass("start");
  await until(async () => (await op("status")).ongoingCanSend, "restored normal profile");
  await command("记住我的回退标记是演练", "合成回答");
  assert.equal((await op("status")).attempts, attempts + 1);
  await pass("stop");
  const restored = new DatabaseSync(file("service.sqlite"), { readOnly: true });
  try {
    assert.equal(
      restored
        .prepare("SELECT COUNT(*) AS n FROM personal_memory_facts WHERE key=?")
        .get("回退标记").n,
      0,
    );
  } finally {
    restored.close();
  }
  await halt();
  console.log(
    JSON.stringify({
      prepared: true,
      readOnlyBaseline: true,
      commands: 7,
      extraModelAttempts: 0,
      restart: true,
      restored: true,
      rollbackWrites: 0,
      realProviderCalls: 0,
    }),
  );
}

async function checkOriginals() {
  await pass("model", { key });
  assert.ok((await login("originals")).ok);
  config("pilot.json", '{"maxSends":"ongoing","maxRequests":"ongoing"}');
  await pass("start");
  await until(() => count("send") === 1, "synthetic phone draft");
  const { invite, cert } = await op("invite");
  const session = await device("pair", invite, cert);
  assert.equal(session.status, 200);
  const client = async (path, data) => {
    const result = await device(path, session.token, cert, data);
    assert.equal(result.status, 200, path);
    return result;
  };
  const catalog = async () => (await client("originals", { catalog: true })).originals;
  const draft = (await client("history", { after: 0 })).messages.at(-1);
  assert.equal(draft.text, "合成回答");
  const save = () =>
    client("send", { requestId: randomUUID(), text: "保存这版为《合成.md》", replyTo: draft.id });
  await save();
  await until(() => count("send") === 3, "read-only chat answer");
  assert.deepEqual(await catalog(), []);
  assert.equal(count("model"), 2);
  await pass("stop");

  // The operator can enable originals while the same manager is paused.
  const host = JSON.parse(readFileSync(file("host.json"), "utf8"));
  config("host.json", JSON.stringify({ ...host, capabilities: 1 }));
  assert.equal((await op("start")).error, "startup", "missing capability selection");
  await pass("stop");
  const { profileBinding } = await import(pathToFileURL(resolve(process.argv[2], "run.mjs")).href);
  const select = (generation) => {
    const binding = profileBinding({
      owner: "local-deepseek-flash",
      bot: "fixture",
      sender: "phone",
      generation,
    });
    config(
      "capabilities.json",
      JSON.stringify({ version: 1, binding, zone: "Asia/Shanghai", enable: ["save", "pickup"] }),
    );
  };
  select(2);
  assert.equal((await op("start")).error, "startup", "different binding generation");
  await pass("stop");
  assert.equal(count("ticket"), 0);
  assert.equal(count("upload"), 0);
  select(1);
  assert.deepEqual(await op("start"), { ok: true }, "enable originals on the paused manager");
  await until(async () => (await op("status")).ongoingCanSend, "restored owner context");
  await save();
  await until(async () => (await catalog()).length === 1, "managed original");
  const [first] = await catalog();
  assert.equal(first.sourceMessage, draft.id);
  assert.equal(first.title, "合成.md");
  assert.equal(first.version, 1);
  assert.equal(first.length, Buffer.byteLength(draft.text));
  assert.equal(first.digest, createHash("sha256").update(draft.text).digest("hex"));
  await until(() => count("send") === 5, "save receipt before restart");
  await pass("stop");
  await halt();
  await startDaemon();
  await pass("start");
  await until(async () => (await op("status")).ongoingCanSend, "cold start with originals");
  assert.deepEqual(await catalog(), [first]);
  await client("send", { requestId: randomUUID(), text: "更新《合成.md》第1版为：后来的版本" });
  await until(async () => (await catalog()).length === 2, "managed revision");
  const [, second] = await catalog();
  assert.equal(second.artifactId, first.artifactId);
  assert.equal(second.version, 2);
  assert.notEqual(second.digest, first.digest);
  scenario("originals-pickup");
  await until(() => count("file accepted") === 1, "first edition returned to the owner");
  assert.equal(count("ticket"), 1);
  assert.equal(count("upload"), 1);
  assert.equal(count("file"), 1);
  assert.equal((await op("status")).submissions, count("send"));

  // Hold the second ticket until the operator revokes the pinned selection.
  scenario("originals-revoke");
  await until(() => count("ticket held") === 1, "pending second pickup");
  renameSync(file("capabilities.json"), file("disabled.json"));
  scenario("originals-released");
  await until(async () => (await op("status")).weixin === "offline", "revocation observed");
  await pass("stop");
  await halt();
  assert.equal(count("ticket released"), 1);
  assert.equal(count("ticket"), 2);
  assert.equal(count("upload"), 1);
  assert.equal(count("file"), 1);
  assert.equal(count("model"), 2);
  assert.equal(count("unsafe"), 0);
  assert.equal(count("redirect permitted"), 0);
  console.log(
    JSON.stringify({
      synthetic: true,
      readOnlyDefault: true,
      sameDaemonOptIn: true,
      coldRestart: true,
      versions: 2,
      uploads: 1,
      revoked: true,
    }),
  );
}

function checkOpenWindow(window, accepted, uncertain) {
  const { asOf, lastInboundAt } = window;
  assert.ok(Number.isSafeInteger(lastInboundAt) && lastInboundAt > 0);
  assert.ok(Number.isSafeInteger(asOf) && lastInboundAt <= asOf && asOf <= Date.now());
  const expiresAt = lastInboundAt + 86_400_000;
  assert.ok(asOf < expiresAt);
  assert.deepEqual(window, { state: "open", asOf, lastInboundAt, expiresAt, accepted, uncertain });
}

async function checkUsage() {
  const { statusOf } = await import("../../../apps/desktop/src/personal/owner-control.ts");
  const pilot = '{"maxSends":6}';
  const ongoing = '{"maxSends":"ongoing","maxRequests":"ongoing"}';
  const policy = (text) => config("pilot.json", text);
  const current = async () => statusOf(await op("status"));
  const invalid = async () => {
    const status = await current();
    assert.equal(status.usagePolicy, "unavailable");
    assert.equal(status.canSend, false);
    assert.equal((await op("start")).error, "unconfigured");
  };
  await pass("model", { key });
  assert.ok((await login("normal")).ok);
  assert.equal((await op("usage", { policy: "ongoing" })).error, "invalid");
  await invalid();
  for (const text of [
    "",
    "{",
    "null",
    "[]",
    '{"maxSends":999}',
    '{"maxSends":6,"maxSends":6}',
    '{"maxSends":6,"maxRequests":"ongoing"}',
    '{"maxSends":"ongoing"}',
    '{"maxSends":"Ongoing","maxRequests":"ongoing"}',
    '{"maxSends":"ongoing","maxRequests":null}',
    '{"maxSends":"ongoing","maxRequests":"ongoing","extra":false}',
    '{"maxSends":6,"maxSends":"ongoing","maxRequests":"ongoing"}',
    ongoing + " ".repeat(65536),
  ]) {
    policy(text);
    await invalid();
  }
  policy(ongoing);
  const path = file("pilot.json");
  chmodSync(path, 0o644);
  await invalid();
  chmodSync(path, 0o600);
  linkSync(path, file("linked"));
  await invalid();
  unlinkSync(path);
  symlinkSync(file("linked"), path);
  await invalid();
  unlinkSync(path);
  policy(pilot);
  config(
    "host.json",
    JSON.stringify({ port, mode: "deepseek-flash", maxRequests: 1, maxOutputTokens: 128 }),
  );
  assert.equal((await current()).limit, 1);
  await pass("start");
  await until(() => count("send") === 1, "pilot reply");
  assert.equal((await current()).model, "exhausted");
  policy(ongoing);
  assert.equal((await current()).usagePolicy, "unavailable");
  policy(pilot);
  assert.equal((await current()).canSend, false, "changed policy needs a stopped reload");
  policy(ongoing);
  await halt("SIGKILL");
  const unchanged = await checkPauseGuards(root, resolve(process.argv[2]));
  await startDaemon();
  await invalid();
  assert.equal((await current()).service, "failed");
  assert.equal((await current()).attempts, null);
  unchanged();
  assert.equal(count("send"), 1);
  assert.equal(count("model"), 1);
  await pass("stop");
  policy(' { "maxRequests": "ongoing", "maxSends": "ongoing" } ');
  const paused = await current();
  assert.deepEqual(paused, {
    service: "stopped",
    model: "configured",
    modelRoute: "deepseek-flash",
    weixin: "offline",
    canSend: false,
    attempts: 1,
    limit: null,
    remainingSends: null,
    usagePolicy: "ongoing",
    submissions: 1,
  });
  assert.equal(count("model"), 1);
  assert.equal(count("send"), 1);
  await halt();
  await startDaemon();
  assert.deepEqual(await current(), paused, "a recovered pause must survive restart");
  await pass("start");
  await until(async () => (await current()).canSend, "ongoing delivery");
  const { invite, cert } = await op("invite");
  const { token } = await device("pair", invite, cert);
  const ask = async (text) => {
    assert.equal(
      (await device("send", token, cert, { requestId: randomUUID(), text })).status,
      200,
    );
  };
  const denied = async (text) => {
    await ask(text);
    await until(async () => {
      const { messages } = await device("history", token, cert, { after: 0 });
      return messages.at(-1)?.kind === "status" && messages.at(-2)?.text === text;
    }, "denied request");
  };
  for (let i = 1; i <= 3; i++) {
    scenario(i === 3 ? "lost" : "normal");
    await ask(i === 1 ? pilot : "合成持续追问");
    await until(() => count("send") === 1 + 2 * i, "ongoing parts");
  }
  const wire = await op("status");
  assert.equal(wire.canSend, false);
  assert.equal(wire.ongoingCanSend, true);
  assert.equal(wire.remainingSends, null);
  assert.equal(wire.limit, null);
  assert.equal(wire.submissions, 7);
  assert.equal(wire.attempts, 4);
  assert.equal(statusOf(wire).canSend, true);
  checkOpenWindow(wire.replyWindow, 5, 2);
  await halt();
  await startDaemon();
  await until(async () => (await current()).canSend, "ongoing after restart");
  const restored = await op("status");
  checkOpenWindow(restored.replyWindow, 5, 2);
  // Only the observation time may advance across restart and empty polls.
  assert.ok(restored.replyWindow.asOf >= wire.replyWindow.asOf);
  assert.deepEqual(restored, {
    ...wire,
    replyWindow: { ...wire.replyWindow, asOf: restored.replyWindow.asOf },
  });
  assert.equal(count("send"), 7);
  scenario("model-failure");
  await ask("合成模型故障");
  await until(async () => (await current()).model === "unavailable", "charged HTTP failure");
  await until(() => count("send") === 9, "model error status");
  assert.equal(count("model"), 5);
  policy("{");
  await denied("合成无效配置");
  assert.equal((await current()).usagePolicy, "unavailable");
  assert.equal(count("model"), 5);
  assert.equal(count("send"), 9);
  policy(ongoing);
  await pass("stop");
  const stopped = await current();
  assert.equal(stopped.attempts, 5);
  assert.equal(stopped.submissions, count("send"));
  assert.equal(stopped.usagePolicy, "ongoing");
  scenario("normal");
  policy(pilot);
  assert.equal((await current()).remainingSends, 0);
  await pass("start");
  await until(async () => (await current()).weixin === "polling", "limited again");
  const limited = await current();
  assert.equal(limited.canSend, false);
  assert.equal(limited.model, "exhausted");
  assert.equal(limited.limit, 1);
  assert.equal(limited.attempts, 5);
  assert.equal(limited.submissions, stopped.submissions);
  await denied(ongoing);
  await pass("stop");
  assert.equal(count("qr"), 1);

  // This probe is rejected by the frame parser before the controller reads the
  // policy. A status handshake would mask a login-first resume bypass.
  const probe = async () => (await op("invalid")).error === "invalid";
  const observed = [];
  for (const first of ["login", "status"]) {
    policy(pilot);
    scenario("expired-poll");
    await pass("start");
    await until(async () => (await current()).weixin === "expired", "expired running pilot");
    policy(ongoing);
    await halt("SIGKILL");
    await startDaemon(probe);
    scenario("normal");
    if (first === "status") await current();
    const scans = count("qr");
    const scan = await control({ op: "login" }, () => {});
    const start = await op("start");
    const blocked = await current();
    observed.push({
      first,
      scans: count("qr") - scans,
      login: scan.error ?? "accepted",
      start: start.error ?? "accepted",
      service: blocked.service,
      policy: blocked.usagePolicy,
    });
    await pass("stop");
    assert.ok((await login("normal")).ok);
    await pass("start");
    await until(async () => (await current()).weixin === "polling", "renewal after pause");
    const resumed = await current();
    assert.equal(resumed.usagePolicy, "ongoing");
    assert.equal(resumed.attempts, stopped.attempts);
    assert.equal(resumed.submissions, stopped.submissions);
    assert.equal((await device("identity", token, cert)).status, 200);
    await pass("stop");
  }
  assert.deepEqual(
    observed,
    ["login", "status"].map((first) => ({
      first,
      scans: 0,
      login: "busy",
      start: "expired",
      service: "failed",
      policy: "unavailable",
    })),
  );
  await halt();
  assert.equal(count("send"), stopped.submissions);
  assert.equal(count("model"), 5);
  assert.equal(count("qr"), 3);
  assert.equal(count("unsafe"), 0);
  assert.equal(count("redirect permitted"), 0);

  // The isolated writer has stopped. Exercise the last safe reservation without
  // iterating over the whole counter range or changing any real account.
  const module = pathToFileURL(resolve(process.argv[2], "weixin/personal/vault.mjs"));
  const { openVault } = await import(module.href);
  policy(ongoing);
  const vault = openVault(root);
  assert.ok(vault.beginUsage());
  vault.update({ spent: Number.MAX_SAFE_INTEGER - 1 });
  vault.claim();
  assert.equal(vault.state.spent, Number.MAX_SAFE_INTEGER);
  assert.throws(() => vault.claim(), /send limit/);
  assert.throws(() => vault.update({ spent: 0 }), /storage/);
  assert.equal(openVault(root).state.spent, Number.MAX_SAFE_INTEGER);
  console.log(
    JSON.stringify({
      synthetic: true,
      pilotRestored: true,
      attempts: 5,
      submissions: count("send"),
    }),
  );
}

async function check() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  port = socket.address().port;
  await new Promise((done) => socket.close(done));
  config(
    "host.json",
    JSON.stringify({ port, mode: "deepseek-flash", maxRequests: 8, maxOutputTokens: 128 }),
  );
  config(
    "openssl.cnf",
    "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=test\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-config",
      "openssl.cnf",
      "-keyout",
      "tls.key",
      "-out",
      "tls.crt",
    ],
    { cwd: root, stdio: "ignore", timeout: 8000 },
  );
  for (const name of ["tls.key", "tls.crt"]) chmodSync(file(name), 0o600);
  config("events", "");
  scenario("normal");
  await startDaemon();
  if (renewalMode) return checkRenewal();
  if (tokenPlanMode) return checkTokenPlan();
  if (usageMode) return checkUsage();
  if (profileMode) return checkProfile();
  if (originalsMode) return checkOriginals();
  if (continuityMode) {
    const { continuity } = await import("./managed-continuity.mjs");
    await pass("model", { key });
    assert.ok((await login("continuity")).ok);
    config("pilot.json", '{"maxSends":6}');
    await pass("start");
    await until(() => count("send") === 1, "first phone answer");
    await continuity({ op, pass, until, count, events, halt, startDaemon, port });
    console.log(
      JSON.stringify({
        synthetic: true,
        phoneInputs: 1,
        modelCalls: 2,
        phoneSubmissions: 3,
        restart: true,
        revoked: true,
      }),
    );
    return;
  }
  assert.deepEqual(await op("status"), {
    ok: true,
    service: "stopped",
    model: "missing",
    modelRoute: "deepseek-flash",
    weixin: "unbound",
    canSend: false,
    attempts: 0,
    usagePolicy: "unavailable",
    submissions: 0,
    ongoingCanSend: false,
    limit: 8,
    remainingSends: 0,
  });
  assert.equal(await launch("daemon").done, 1, "two managers");
  assert.equal((await op("start")).error, "unconfigured");
  assert.equal((await op("model", { key: "short" })).error, "invalid");
  assert.equal((await control(`${"z".repeat(4097)}\n`)).error, "invalid");
  assert.equal((await control('{"op":"status"}\n{"op":"stop"}\n')).error, "invalid");
  await pass("model", { key });
  assert.ok(!existsSync(file("service.sqlite")));
  assert.equal(
    (
      await login("wait", async (_, send) => {
        assert.equal((await op("status")).weixin, "scanning");
        assert.equal((await op("login")).error, "busy");
        send({ op: "cancel" });
      })
    ).error,
    "cancelled",
  );
  assert.equal((await login("wait", (_, __, stdin) => stdin.end())).error, "cancelled");
  assert.equal((await login("expired")).error, "expired");
  assert.equal((await login("invalid")).error, "login");
  let verified = 0;
  assert.ok(
    (
      await login("verify", (event, send) => {
        if (event === "verify") send({ op: "verify", code: ++verified === 1 ? "1111" : "1234" });
      })
    ).ok,
  );
  assert.equal(verified, 2);
  for (const mode of ["bot", "other"]) assert.equal((await login(mode)).error, "identity");
  scenario("redirect");
  config("pilot.json", '{"maxSends":6}');
  await pass("start");
  assert.equal((await op("start")).error, "busy");
  await until(() => count("send") === 1, "initial answer");
  assert.equal(count("redirect permitted"), 0, "managed fetch must reject redirects");
  assert.equal(count("redirect response"), 1);
  const { replyWindow, ...status } = await op("status");
  checkOpenWindow(replyWindow, 0, 1);
  assert.deepEqual(status, {
    ok: true,
    service: "running",
    model: "configured",
    modelRoute: "deepseek-flash",
    weixin: "polling",
    canSend: true,
    attempts: 1,
    usagePolicy: "pilot",
    submissions: 1,
    ongoingCanSend: false,
    limit: 8,
    remainingSends: 5,
  });
  assert.equal((await op("model", { key })).error, "busy");
  const invitation = await op("invite");
  assert.ok(invitation.ok && invitation.origin === `https://127.0.0.1:${port}`);
  assert.ok(!readdirSync(root).some((name) => name.endsWith(".invite.json")));
  const { cert, invite } = invitation;
  const session = await device("pair", invite, cert);
  assert.equal(session.status, 200);
  assert.equal((await device("pair", invite, cert)).status, 401);
  const client = (path, data) => device(path, session.token, cert, data);
  assert.equal((await client("history", { after: 0 })).messages.length, 2);
  await halt("SIGKILL");
  const receipts = new DatabaseSync(file("service.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(
      receipts
        .prepare("SELECT state FROM personal_delivery")
        .all()
        .map((row) => row.state),
      ["unknown"],
    );
  } finally {
    receipts.close();
  }
  await startDaemon();
  await until(async () => (await op("status")).canSend, "restored context after empty poll");
  assert.equal(count("send"), 1);
  assert.equal(count("phone"), 1);
  assert.equal(count("model"), 1);
  assert.equal((await client("identity")).status, 200);
  scenario("lost");
  assert.equal((await client("send", { requestId: randomUUID(), text: "合成追问" })).status, 200);
  await until(() => count("send") >= 3, "desktop and answer");
  await pass("stop");
  const spent = count("send");
  assert.equal(spent, 3);
  assert.equal((await op("status")).remainingSends, 3);
  await halt();
  await startDaemon();
  assert.equal((await op("status")).service, "stopped");
  const db = new DatabaseSync(file("service.sqlite"));
  db.exec(`CREATE TRIGGER fail_revoke BEFORE DELETE ON personal_devices
    BEGIN SELECT RAISE(ABORT, 'fixture fault'); END`);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM personal_delivery WHERE state='unknown'").get().n,
    3,
  );
  db.close();
  scenario("normal");
  config(
    "host.json",
    JSON.stringify({ port, mode: "deepseek-flash", maxRequests: 9, maxOutputTokens: 128 }),
  );
  await pass("start");
  await until(async () => (await op("status")).canSend, "resume without scan");
  const activeLimit = (await op("status")).limit;
  const failedRevoke = (await op("revoke", { device: session.deviceId })).error;
  assert.equal((await client("identity")).status, 200);
  assert.equal((await op("revoke", { device: randomUUID() })).error, "device");
  assert.equal(count("send"), spent);
  config("pilot.json", '{"maxSends":999}');
  assert.equal((await op("status")).canSend, false);
  await pass("stop");
  config("pilot.json", '{"maxSends":6}');
  await pass("start");
  await until(async () => (await op("status")).canSend, "policy reloaded");
  assert.equal(
    (await client("send", { requestId: randomUUID(), text: "甲".repeat(5700) })).status,
    200,
  );
  await until(() => count("send") === 6, "chunk limit");
  assert.equal((await op("status")).remainingSends, 0);
  await pass("stop");
  const repaired = new DatabaseSync(file("service.sqlite"));
  repaired.exec("DROP TRIGGER fail_revoke");
  repaired.close();
  assert.ok((await login("normal")).ok);
  assert.equal((await op("status")).weixin, "offline");
  await halt();
  await startDaemon();
  const interruptedRenewal = (await op("status")).weixin;
  assert.equal((await op("start")).error, "expired");
  assert.deepEqual(
    { failedRevoke, activeLimit, interruptedRenewal },
    { failedRevoke: "storage", activeLimit: 9, interruptedRenewal: "expired" },
  );
  assert.ok((await login("normal")).ok);
  await pass("start");
  await until(async () => (await op("status")).weixin === "polling", "renewal");
  assert.equal((await op("status")).canSend, false);
  assert.equal((await op("status")).remainingSends, 0);
  await pass("stop");
  scenario("offline");
  await pass("start");
  await until(() => count("offline") >= 3, "receive outage");
  assert.equal((await op("status")).weixin, "offline");
  assert.equal((await client("identity")).status, 200);
  assert.equal((await client("send", { requestId: randomUUID(), text: "模拟失败" })).status, 200);
  await until(async () => (await op("status")).model === "unavailable", "model HTTP error");
  scenario("recover-poll");
  await until(() => count("recovered") > 0, "automatic recovery", 15000);
  await until(async () => (await op("status")).weixin === "polling", "empty recovery page");
  const recovered = await op("status");
  assert.equal(recovered.remainingSends, 0);
  await pass("stop");
  scenario("expired-poll");
  await pass("start");
  await until(async () => (await op("status")).weixin === "expired", "invalid credential");
  assert.equal((await client("identity")).status, 200);
  assert.equal((await op("revoke", { device: `${session.deviceId}\nquit` })).error, "invalid");
  await pass("revoke", { device: session.deviceId });
  assert.equal((await client("identity")).status, 401);
  assert.equal((await op("revoke", { device: session.deviceId })).error, "device");
  await pass("stop");
  assert.equal((await op("start")).error, "expired");
  assert.ok((await login("normal")).ok);
  await pass("start");
  await pass("stop");
  for (const name of ["manager.key", "manager.sealed", "service.sqlite", "manager.sock"])
    assert.equal(lstatSync(file(name)).mode & 0o777, 0o600);
  const privateBytes = ["manager.sealed", "service.sqlite"].map((name) => readFileSync(file(name)));
  const diagnostics = safe.join("");
  for (const value of [
    key,
    session.token,
    invite,
    ...["login", "context"].map((name) =>
      createHash("sha256")
        .update(root + name)
        .digest("hex"),
    ),
  ])
    assert.ok(
      !diagnostics.includes(value) && privateBytes.every((bytes) => !bytes.includes(value)),
      "secret exposed",
    );
  assert.ok(
    !diagnostics.includes("合成") &&
      !diagnostics.includes("example.invalid") &&
      !diagnostics.includes("1234"),
  );
  assert.equal(count("unsafe"), 0);
  assert.equal(count("redirect permitted"), 0);
  const history = new DatabaseSync(file("service.sqlite"));
  history.exec("UPDATE personal_bindings SET generation=2");
  history.close();
  assert.equal((await op("start")).error, "startup");
  await pass("stop");
  renameSync(file("service.sqlite"), file("established"));
  assert.equal((await op("start")).error, "startup");
  assert.ok(!existsSync(file("service.sqlite")));
  await halt();
  assert.equal(count("send"), 6);
  renameSync(file("manager.key"), file("kept"));
  symlinkSync(file("kept"), file("manager.key"));
  assert.equal(await launch("daemon").done, 1);
  unlinkSync(file("manager.key"));
  renameSync(file("kept"), file("manager.key"));
  chmodSync(file("manager.sealed"), 0o644);
  assert.equal(await launch("daemon").done, 1);
  chmodSync(file("manager.sealed"), 0o600);
  const sealed = readFileSync(file("manager.sealed"));
  sealed[32] ^= 1;
  config("manager.sealed", sealed);
  assert.equal(await launch("daemon").done, 1);
  console.log(
    JSON.stringify({
      isolated: true,
      qr: true,
      verified: true,
      paired: true,
      revoked: true,
      resumed: true,
      unknown: 3,
      redirected: 1,
      submissions: 6,
      unexpected: 0,
      retries: count("offline"),
      protected: true,
    }),
  );
}
try {
  await check();
} finally {
  for (const child of children) child.kill("SIGKILL");
  await Promise.allSettled([...children].map((child) => child.done));
  rmSync(root, { recursive: true, force: true });
}
