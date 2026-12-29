// Run with Node 24, an isolated Electron runtime and a fresh personal build.
// The harness is never bundled. It blocks all production child processes.
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Duplex } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(import.meta.url);
const origin = "https://127.0.0.1:4433";
const auth = { ownerId: "sample", deviceId: "10c4459c-6bc2-4c7c-847f-90d8a838689f", generation: 1 };

function fixtures(root) {
  const connectionDirectory = join(root, "private");
  mkdirSync(connectionDirectory, { mode: 0o700 });
  for (const [name, data] of Object.entries({
    target: "192.0.2.1",
    identity: "sample",
    known_hosts: "192.0.2.1 ssh-ed25519 AAAA",
  }))
    writeFileSync(join(connectionDirectory, name), data, { mode: 0o600 });
  writeFileSync(
    join(root, "local.cnf"),
    "[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=local\n[dn]\nCN=test\n[local]\nsubjectAltName=IP:127.0.0.1\n",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-config",
      "local.cnf",
      "-keyout",
      "leaf.key",
      "-x509",
      "-out",
      "leaf.crt",
    ],
    { cwd: root, stdio: "ignore" },
  );
  return { connectionDirectory };
}

function server() {
  const server = createServer(
    { key: readFileSync("leaf.key"), cert: readFileSync("leaf.crt") },
    async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      const data = JSON.parse(body);
      assert.equal(req.headers.authorization, `Bearer ${"x".repeat(43)}`);
      const page = {
        latest: 1,
        messages: [
          {
            id: "m1",
            seq: 1,
            version: 1,
            at: 1,
            owner: auth.ownerId,
            role: "assistant",
            source: "service",
            text: "合成对话",
          },
        ],
      };
      if (req.url === "/v1/send") {
        assert(data.requestId);
        assert.equal(data.text, "仅此窗口保留");
        appendFileSync("sends", "1");
        res.end(JSON.stringify({ recorded: true }));
        return;
      }
      if (req.url === "/v1/stop") {
        assert(data.requestId);
        appendFileSync("stops", "1");
        res.writeHead(503).end();
        return;
      }
      if (req.url === "/v1/identity" && existsSync("stops")) await wait(120);
      if (req.url === "/v1/history") {
        const initial = page.messages[0];
        if (existsSync("stops")) {
          page.messages.push(
            { ...initial, id: "m2", seq: 2, role: "owner", source: "desktop", text: "停止" },
            {
              ...initial,
              id: "m3",
              seq: 3,
              kind: "status",
              replyTo: "m2",
              text: "已停止尚未提交的操作。",
            },
          );
          page.latest = 3;
        }
        if (existsSync("sends")) {
          page.messages.push(
            {
              ...initial,
              id: "m4",
              seq: 4,
              role: "owner",
              source: "desktop",
              text: "仅此窗口保留",
            },
            { ...initial, id: "m5", seq: 5, replyTo: "m4", text: "隔离回复已收到" },
          );
          page.latest = 5;
        }
        page.messages = page.messages.filter((m) => m.seq > data.after).slice(0, 1);
      }
      const reply = {
        "/v1/pair": { ...auth, token: "x".repeat(43) },
        "/v1/identity": auth,
        "/v1/history": page,
        "/v1/ack": {},
        "/v1/typing": {},
      };
      assert(Object.hasOwn(reply, req.url));
      res.end(JSON.stringify(reply[req.url]));
    },
  );
  server.emit("connection", Duplex.from({ readable: process.stdin, writable: process.stdout }));
}

function launch(runtime, root, build, trial, frame) {
  const result = childProcess.spawnSync(runtime, [script, build, process.execPath, trial], {
    cwd: root,
    timeout: 22000,
    input: frame ? JSON.stringify(frame) : "",
    env: {
      HOME: root,
      TMPDIR: root,
      PATH: "/usr/bin:/bin",
      XDG_CONFIG_HOME: root,
      XDG_CACHE_HOME: root,
    },
    encoding: "utf8",
  });
  if (result.status !== 0 || !result.stdout.includes("PASSED")) {
    const stage = result.stdout.match(/CHECK [a-z-]+/gu)?.at(-1) ?? "startup";
    throw Error(`Failed ${trial} at ${stage}`);
  }
  return result.stdout;
}

// Check the candidate's actual IPC reader in a disposable, unpaired home.
// Never give the candidate the installed profile before it passes this check.
function rollback(runtime, root, candidate) {
  const probe = mkdtempSync(join(root, "reader-"));
  const frame = fixtures(probe);
  const counters = readFileSync(join(root, "ongoing"));
  writeFileSync(join(probe, "ongoing"), counters);
  const output = launch(runtime, probe, candidate, "reader", frame);
  for (const name of ["invitations", "stops", "sends", "unexpected"])
    assert(!existsSync(join(probe, name)));
  const lines = output.split("\n").filter((line) => line.startsWith("READER "));
  assert.equal(lines.length, 1);
  const observed = JSON.parse(lines[0].slice("READER ".length));
  const expected = JSON.parse(counters);
  if (
    observed.attempts !== expected.attempts ||
    observed.usagePolicy !== expected.usagePolicy ||
    observed.submissions !== expected.submissions ||
    observed.canSend !== expected.ongoingCanSend ||
    observed.limit !== expected.limit ||
    observed.remainingSends !== expected.remainingSends
  )
    throw Object.assign(Error("Rollback blocked before switch: incompatible ongoing reader"), {
      observed,
    });
  const installed = join(root, "installed");
  renameSync(installed, join(root, "new"));
  renameSync(candidate, installed);
}

async function main() {
  const [runtime, build, previous, incompatible, ...extra] = process.argv
    .slice(2)
    .map((p) => resolve(p));
  assert.equal(extra.length, 0);
  assert(existsSync(runtime) && existsSync(join(build, "main.js")));
  const { verifyPersonalClient } = await import("../scripts/personal-runtime.ts");
  const root = mkdtempSync(join(tmpdir(), "smoke-"));
  try {
    const frame = fixtures(root);
    const installed = join(root, "installed");
    const legacy = join(root, "AgentHerd");
    const rounds = ["empty", "pipe", "resume"];
    if (previous) {
      // Exercise the same local profile across a real payload change, rollback and removal.
      verifyPersonalClient(build);
      assert(existsSync(join(previous, "main.js")));
      assert.notEqual(resolve(previous), resolve(build));
      mkdirSync(legacy);
      writeFileSync(join(legacy, "approvals.json"), '["awaiting-owner"]');
      writeFileSync(join(legacy, "pull-requests.json"), '["pending-callback"]');
      cpSync(build, installed, { recursive: true });
      rounds.push("rollback", "reinstall");
    }
    for (const trial of rounds) {
      if (previous && trial === "pipe") {
        // Pair with the previous payload only after proving that the new one opens cold.
        renameSync(installed, join(root, "cold"));
        cpSync(previous, installed, { recursive: true });
      }
      if (previous && trial === "resume") {
        renameSync(installed, join(root, "old"));
        cpSync(build, installed, { recursive: true });
      }
      if (trial === "rollback") {
        if (incompatible) {
          const candidate = join(root, "unsupported");
          cpSync(incompatible, candidate, { recursive: true });
          const current = verifyPersonalClient(installed).buildId;
          const inode = lstatSync(installed).ino;
          const files = [
            "Lulu Personal/owner/connection.json",
            "ongoing",
            "invitations",
            "stops",
          ].map((name) => join(root, name));
          const before = files.map((path) => readFileSync(path));
          assert.throws(() => rollback(runtime, root, candidate), {
            message: "Rollback blocked before switch: incompatible ongoing reader",
            // The pre-ongoing Mac reads requests, drops submissions and reports no readiness.
            observed: { attempts: 9, canSend: false, limit: null, remainingSends: null },
          });
          assert.equal(lstatSync(installed).ino, inode);
          assert.equal(verifyPersonalClient(installed).buildId, current);
          assert(!existsSync(join(root, "new")));
          assert(existsSync(candidate));
          assert(!existsSync(join(root, "sends")));
          for (const [index, path] of files.entries())
            assert(readFileSync(path).equals(before[index]));
          console.log(
            "Blocked incompatible reader before rollback. Preserved payload, profile and counters.",
          );
        }
        rollback(runtime, root, join(root, "old"));
      }
      if (trial === "reinstall") {
        rmSync(installed, { recursive: true });
        assert(!existsSync(installed));
        assert(existsSync(join(root, "Lulu Personal", "owner", "connection.json")));
        renameSync(join(root, "new"), installed);
      }
      if (trial === "resume")
        writeFileSync(
          join(root, "ongoing"),
          JSON.stringify({
            usagePolicy: "ongoing",
            ongoingCanSend: true,
            attempts: 9,
            limit: null,
            submissions: 12,
            remainingSends: null,
          }),
        );
      launch(
        runtime,
        root,
        previous ? installed : build,
        trial,
        trial === "pipe" ? frame : undefined,
      );
      if (previous) {
        assert.equal(readFileSync(join(legacy, "approvals.json"), "utf8"), '["awaiting-owner"]');
        assert.equal(
          readFileSync(join(legacy, "pull-requests.json"), "utf8"),
          '["pending-callback"]',
        );
        assert(!existsSync(join(root, "unexpected")));
      }
      console.log(`Passed personal Electron ${trial}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function electron() {
  const { app, BrowserWindow, dialog } = await import("electron");
  const [build, node, trial] = process.argv.slice(2);
  const root = process.cwd();
  assert(existsSync(join(root, "local.cnf")));
  app.commandLine.appendSwitch("use-mock-keychain");
  app.commandLine.appendSwitch("disable-background-networking");
  app.setPath("appData", root);
  app.setPath("userData", root);
  app.setPath("sessionData", root);
  const spawn = childProcess.spawn;
  function unexpected() {
    writeFileSync(join(root, "unexpected"), "blocked");
    throw Error("Unexpected process or external connection");
  }
  for (const name of ["spawnSync", "exec", "execFile", "execSync", "execFileSync", "fork"]) {
    childProcess[name] = unexpected;
  }
  // TLS is carried over the synthetic SSH pipe. No TCP or DNS is needed.
  const { default: net } = await import("node:net");
  const { default: dns } = await import("node:dns");
  net.Socket.prototype.connect = unexpected;
  const { default: fs } = await import("node:fs");
  const legacyPath =
    /(?:^|[/\\])(?:AgentHerd|agents|\.codex|\.claude|\.pi|herd\.db|acp-client)(?:[/\\]|$)/iu;
  for (const api of [fs, fs.promises]) {
    for (const name of ["access", "open", "readdir", "readFile", "stat", "lstat", "exists"]) {
      for (const key of [name, `${name}Sync`]) {
        const original = api[key];
        if (typeof original !== "function") continue;
        api[key] = function checked(path, ...args) {
          if (typeof path === "string" && legacyPath.test(path)) unexpected();
          return original.call(this, path, ...args);
        };
      }
    }
  }
  dns.lookup = unexpected;

  childProcess.spawn = (executable, args) => {
    if (executable !== "/usr/bin/ssh") unexpected();
    assert.equal(executable, "/usr/bin/ssh");
    assert.equal(args.at(-2), "ubuntu@192.0.2.1");
    const command = args.at(-1);
    if (trial === "reader" && command !== "lulu-control") unexpected();
    assert(["lulu-tunnel", "lulu-control"].includes(command));
    return spawn(node, [script, command], { env: {}, cwd: root, stdio: "pipe" });
  };
  syncBuiltinESMExports();
  dialog.showOpenDialog = dialog.showSaveDialog = unexpected;
  BrowserWindow.prototype.show = () => {};
  const step = (name) => console.log(`CHECK ${name}`);
  step("launch");
  await import(pathToFileURL(join(build, "main.js")).href);
  await app.whenReady();
  const until = async (test) => {
    for (let i = 0; i < 100; i++) {
      if (await test()) return;
      await wait(50);
    }
    throw Error("deadline");
  };
  await until(() => BrowserWindow.getAllWindows().length === 1);
  const window = BrowserWindow.getAllWindows()[0];
  const web = window.webContents;
  window.setContentSize(320, 560);
  const run = (source) => web.executeJavaScript(source);
  const has = (text) => run(`document.body?.innerText.includes(${JSON.stringify(text)})`);
  const click = (text) =>
    run(
      "Array.from(document.querySelectorAll('button')).find(b=>b.textContent===" +
        JSON.stringify(text) +
        ")?.click()",
    );
  const fits = () =>
    run(
      "Array.from(document.querySelectorAll('main,header,section,footer')).filter(e=>e.offsetWidth).every(e=>e.scrollWidth<=e.clientWidth+1)",
    );
  step("shell");
  await until(() => run("!!document.querySelector('main')"));
  assert.equal(app.getName(), "Lulu Personal");
  assert.equal(app.getPath("userData"), join(root, "Lulu Personal"));
  if (trial === "reader") {
    step("reader");
    await until(() => run("window.luluOwner.read().then(s => s.status?.weixin === 'polling')"));
    const reading = await run(`window.luluOwner.read().then(({ status }) => {
      const { usagePolicy, submissions, attempts, canSend, limit, remainingSends } = status;
      return { usagePolicy, submissions, attempts, canSend, limit, remainingSends };
    })`);
    console.log(`READER ${JSON.stringify(reading)}`);
  } else if (trial === "empty") {
    await until(() => has("选择连接文件夹"));
    assert(await fits());
    assert(
      await run("typeof window.require==='undefined' && !window.agentherd && !window.luluPersonal"),
    );
  } else {
    if (trial === "pipe") {
      step("setup");
      await until(() => has("连接这台 Mac"));
      assert(await has("本机尚未配对"));
      assert(await has("正在收信"));
      assert(await fits());
      assert(await run("Object.keys(window.luluOwner).sort().join(',')==='act,chat,read,watch'"));
      assert(
        await run(
          "window.luluOwner.read().then(s=>!JSON.stringify(s).includes('192.0.2.1') && s.status?.weixin==='polling')",
        ),
      );
      step("keyboard");
      await run("document.querySelector('button.owner-primary').focus()");
      web.debugger.attach("1.3");
      for (const type of ["keyDown", "char", "keyUp"])
        await web.debugger.sendCommand("Input.dispatchKeyEvent", {
          type,
          key: "Enter",
          code: "Enter",
          text: "\r",
          windowsVirtualKeyCode: 13,
        });
      web.debugger.detach();
    }
    step("chat");
    await until(() => has("合成对话"));
    assert(await fits());
    await run(`const area=document.querySelector('textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(area,'仅此窗口保留');
      area.dispatchEvent(new Event('input',{bubbles:true}));`);
    if (trial === "resume") {
      step("lost-stop");
      await click("引用");
      await click("停止当前操作");
      await until(() => has("还没确认停止请求"));
      await run(`(() => {
        const field = document.querySelector("textarea");
        field.focus();
        field.setSelectionRange(1, 4, "backward");
      })()`);
      step("catch-up");
      await until(() => has("已停止尚未提交的操作。"));
      await until(() => has("已连接"));
      assert(!(await has("还没确认停止请求")));
      assert(await has("引用 · 合成对话"));
      assert.equal(readFileSync("stops", "utf8"), "1");
      assert.equal(await run("document.querySelectorAll('article').length"), 3);
      step("selection");
      assert(
        await run(`(() => {
        const field = document.querySelector("textarea");
        return document.activeElement === field && field.value === "仅此窗口保留" &&
          field.selectionStart === 1 && field.selectionEnd === 4 && field.selectionDirection === "backward";
      })()`),
      );
    }
    if (trial === "reinstall") {
      await until(() => has("已停止尚未提交的操作。"));
      await click("发送");
      await until(() => has("隔离回复已收到"));
      assert.equal(readFileSync("sends", "utf8"), "1");
      assert.equal(readFileSync("stops", "utf8"), "1");
    }
    await click("设置");
    step("settings");
    await until(() => has("微信接收"));
    if (["resume", "rollback", "reinstall"].includes(trial)) {
      await until(() => has("微信已具备回复条件"));
      assert(await has("持续模式"));
      assert(await has("累计提交 12 条"));
      // The previous release understands usage but predates both optional fields.
      if (trial !== "rollback") {
        assert(await has("阿里云 Token Plan · DeepSeek V4.1 Flash 1214"));
        assert(await has("预计还剩"));
        assert(await has("预计截止"));
        assert(await has("本轮已记录受理 4 条"));
        assert(await has("结果未知 1 条"));
      }
      assert(await has("已请求 9 次"));
      assert(!(await has("试用剩余")));
    } else await until(() => has("等待微信发来消息"));
    assert(await fits());
    await click("返回对话");
    await until(() => has("合成对话"));
    assert.equal(
      await run("document.querySelector('textarea').value"),
      trial === "reinstall" ? "" : "仅此窗口保留",
    );
    assert(existsSync(join(root, "Lulu Personal", "owner", "connection.json")));
    const invitations = readFileSync("invitations", "utf8").length;
    assert.equal(invitations, 1);
  }
  assert(!existsSync(join(root, "unexpected")));
  console.log("PASSED");
  window.close();
}

if (process.versions.electron) {
  void electron().catch(async () => {
    (await import("electron")).app.exit(1);
  });
} else if (process.argv[2] === "lulu-tunnel") server();
else if (process.argv[2] === "lulu-control") {
  const { createInterface } = await import("node:readline");
  createInterface({ input: process.stdin }).once("line", (line) => {
    const { op } = JSON.parse(line);
    assert(["status", "invite"].includes(op));
    if (op === "invite") appendFileSync("invitations", "1");
    const asOf = Date.now();
    const data =
      op === "invite"
        ? { origin, cert: readFileSync("leaf.crt", "utf8"), invite: "x".repeat(43) }
        : {
            service: "running",
            model: "configured",
            weixin: "polling",
            canSend: false,
            attempts: 0,
            limit: 20,
            remainingSends: 6,
            ...(existsSync("ongoing")
              ? {
                  ...JSON.parse(readFileSync("ongoing", "utf8")),
                  modelRoute: "deepseek-v4.1-flash-1214",
                  replyWindow: {
                    state: "open",
                    asOf,
                    lastInboundAt: asOf - 3_600_000,
                    expiresAt: asOf + 82_800_000,
                    accepted: 4,
                    uncertain: 1,
                  },
                }
              : {}),
          };
    process.stdout.write(`${JSON.stringify({ ok: true, ...data })}\n`);
  });
} else await main();
