// End-to-end check of the actual directory. No profile, account or TLS trust store is reused.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:https";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const build = resolve(process.argv[2] ?? import.meta.dirname);
const cli = join(build, "host.mjs");
const { personalClient } = await import(pathToFileURL(join(build, "run.mjs")).href);
const dir = realpathSync(mkdtempSync(join(tmpdir(), "lulu-host-")));
const file = (name) => join(dir, name);
const read = (name) => JSON.parse(readFileSync(file(name), "utf8"));
const write = (name, value) => writeFileSync(file(name), JSON.stringify(value), { mode: 0o600 });
const options = {
  cwd: dir,
  env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH },
};
const privateText = "isolated-owner-test-body";
const processes = new Set();
const diagnostics = [];
const secrets = [privateText, dir];

function command(args, event, reason) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    ...options,
    timeout: 8000,
    encoding: "utf8",
  });
  diagnostics.push(result.stdout, result.stderr);
  assert.equal(result.status, reason ? 1 : 0, `unexpected exit on ${args[0]}`);
  const lines = (reason ? result.stderr : result.stdout).trim().split("\n");
  const status = JSON.parse(lines.at(-1));
  assert.equal(status.event, event);
  if (reason) assert.equal(status.reason, reason);
}

async function freePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  return port;
}

async function start(config) {
  const child = spawn(process.execPath, [cli, "serve", dir], { ...options, stdio: "pipe" });
  processes.add(child);
  const ended = once(child, "exit");
  child.once("exit", () => processes.delete(child));
  child.stderr.on("data", (chunk) => diagnostics.push(chunk.toString()));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function next(name, input) {
    if (input) child.stdin.write(`${input}\n`);
    const result = await deadline(lines.next(), name);
    assert.ok(!result.done, `host exited before ${name}`);
    diagnostics.push(result.value);
    const status = JSON.parse(result.value);
    assert.equal(status.event, name);
    return status;
  }
  const ready = await next("ready");
  assert.equal(ready.mode, config.mode);
  assert.equal(ready.origin, `https://127.0.0.1:${config.port}`);
  return {
    next,
    async stop(signal = "SIGTERM") {
      if (signal === "quit") await next("stopped", "quit");
      else {
        child.kill(signal);
        if (signal !== "SIGKILL") await next("stopped");
      }
      const [code, killed] = await deadline(ended, "exit");
      if (signal === "SIGKILL") assert.equal(killed, signal);
      else assert.equal(code, 0);
    },
  };
}
async function deadline(task, step) {
  let timer;
  try {
    return await Promise.race([
      task,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`timeout waiting for ${step}`)), 8000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function transport(cert) {
  return async (req) => {
    const data = await req.text();
    return new Promise((resolve, reject) => {
      const send = request(
        req.url,
        {
          ca: cert,
          method: "POST",
          agent: false,
          signal: req.signal,
          headers: Object.fromEntries(req.headers),
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () =>
            resolve(
              new Response(Buffer.concat(chunks), {
                status: res.statusCode,
                headers: res.headers,
              }),
            ),
          );
        },
      );
      send.on("error", reject);
      send.end(data);
    });
  };
}

try {
  const config = { mode: "rehearsal", port: await freePort() };
  const database = file("service.sqlite");
  const checks = [];
  const init = ["init", dir];
  const serve = ["serve", dir];
  command(serve, "failed", "configuration");
  writeFileSync(
    file("openssl.cnf"),
    `[req]
distinguished_name=dn
prompt=no
x509_extensions=local
[dn]
CN=isolated
[local]
subjectAltName=IP:127.0.0.1
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
`,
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
    { ...options, stdio: "ignore", timeout: 8000 },
  );
  for (const name of ["tls.key", "tls.crt"]) chmodSync(file(name), 0o600);
  const cert = readFileSync(file("tls.crt"));
  const port = transport(cert);
  secrets.push(readFileSync(file("tls.key"), "utf8").split("\n")[1]);
  for (const invalid of [
    { ...config, host: "0.0.0.0" },
    { ...config, mode: "live" },
    { ...config, port: 0 },
    { ...config, port: 65536 },
    { ...config, secret: privateText },
  ]) {
    write("host.json", invalid);
    command(init, "failed", "configuration");
  }
  write("host.json", config);
  chmodSync(file("tls.key"), 0o644);
  command(init, "failed", "configuration");
  chmodSync(file("tls.key"), 0o600);
  command(serve, "failed", "database");
  assert.ok(!existsSync(database));
  command(init, "initialized");
  command(init, "failed", "database");
  assert.equal(lstatSync(database).mode & 0o777, 0o600);
  checks.push("private-config-and-explicit-init");

  let host = await start(config);
  command(serve, "failed", "listen");
  write("host.json", { ...config, port: await freePort() });
  command(serve, "failed", "database");
  write("host.json", config);
  await host.next("rejected", "invite ../wrong");
  await host.next("rejected", `${"x".repeat(200)}invite wrong`);
  checks.push("port-and-writer-conflicts");

  async function pair(name) {
    await host.next("invited", `invite ${name}`);
    const invitation = `${name}.invite.json`;
    const session = `${name}.session.json`;
    secrets.push(read(invitation).invite);
    assert.equal(lstatSync(file(invitation)).mode & 0o777, 0o600);
    await host.next("rejected", `invite ${name}`);
    command(["pair", file(invitation), file(session)], "paired");
    command(["pair", file(invitation), file("copy.json")], "failed", "pairing");
    assert.ok(!existsSync(file("copy.json")));
    assert.equal(lstatSync(file(session)).mode & 0o777, 0o600);
    const details = read(session);
    secrets.push(details.token);
    const client = personalClient(details.origin, details.token, port);
    assert.equal((await client.identity()).deviceId, details.deviceId);
    return { client, details };
  }
  const { client: desktop, details } = await pair("desktop");
  const { client: second, details: other } = await pair("other");
  const invalid = personalClient(details.origin, details.token, transport(undefined));
  await assert.rejects(invalid.identity());
  checks.push("two-private-one-use-pairings-and-tls");

  const message = { requestId: "first", text: privateText };
  await desktop.send(message);
  await desktop.send(message);
  const first = await desktop.history(0);
  assert.equal(first.latest, 2);
  assert.match(first.messages[1].text, /本地演练/u);
  const save = { requestId: "save", text: "保存这版", replyTo: first.messages[1].id };
  await second.send(save);
  const versions = await second.originals();
  assert.equal(versions.length, 1);
  const version = versions[0];
  const original = await second.original(version.artifactId, version.version);
  assert.equal(new TextDecoder().decode(original), first.messages[1].text);
  await second.send({ requestId: "slow", text: "慢速演练" });
  await second.stop("stop");
  await second.stop("stop");
  const stopped = await second.history(0);
  assert.equal(stopped.latest, 7);
  assert.equal(stopped.messages.at(-1).kind, "status");
  checks.push("deduplication-version-and-stop");

  await host.next("revoked", `revoke ${other.deviceId}`);
  await assert.rejects(second.identity(), /revoked/u);
  await host.next("rejected", `revoke ${other.deviceId}`);
  await host.next("invited", "invite unused");
  const incomplete = connect(config.port, "127.0.0.1");
  incomplete.on("error", () => {});
  await once(incomplete, "connect");
  await host.stop();
  incomplete.destroy();
  await assert.rejects(desktop.identity());
  const db = new DatabaseSync(database);
  try {
    db.prepare(`INSERT INTO personal_actions(owner,id,source,step,seq,target,object,version,
      mandate,revision,state) VALUES(?,'test-step','test-source','send',1,'test','test',1,'test',1,'submitting')`).run(
      first.messages[0].owner,
    );
  } finally {
    db.close();
  }

  host = await start(config);
  command(["pair", file("unused.invite.json"), file("unused.json")], "failed", "pairing");
  await assert.rejects(second.history(0), /revoked/u);
  assert.equal((await desktop.identity()).deviceId, details.deviceId);
  const page = await desktop.history(first.latest);
  assert.deepEqual(
    page.messages.map((item) => item.seq),
    [3, 4, 5, 6, 7],
  );
  assert.equal((await desktop.history(page.latest)).messages.length, 0);
  assert.deepEqual(await desktop.original(version.artifactId, version.version), original);
  await desktop.send(save);
  assert.equal((await desktop.originals()).length, 1);
  assert.equal((await desktop.history(page.latest)).latest, 7);
  checks.push("revocation-restart-and-contiguous-catch-up");
  await desktop.send({ requestId: "interruption", text: "慢速演练" });
  await host.stop("SIGKILL");
  host = await start(config);
  const resumed = await desktop.history(7);
  assert.deepEqual(
    resumed.messages.map((message) => message.seq),
    [8, 9],
  );
  assert.equal(resumed.messages[1].replyTo, resumed.messages[0].id);
  await host.stop("quit");
  const released = createServer();
  released.listen(config.port, "127.0.0.1");
  await once(released, "listening");
  await new Promise((resolve) => released.close(resolve));
  const saved = new DatabaseSync(database, { readOnly: true });
  try {
    assert.equal(
      saved.prepare("SELECT state FROM personal_actions WHERE id='test-step'").get().state,
      "unknown",
    );
    assert.equal(saved.prepare("SELECT progress FROM personal_devices").get().progress, 9);
    assert.equal(saved.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally {
    saved.close();
  }
  checks.push("interrupted-read-only-turn-and-unknown-effect");
  const alternate = file("alternate");
  mkdirSync(alternate, { mode: 0o700 });
  for (const name of ["host.json", "tls.key", "tls.crt"])
    copyFileSync(file(name), join(alternate, name));
  symlinkSync(database, join(alternate, "service.sqlite"));
  command(["serve", alternate], "failed", "database");
  for (const line of diagnostics) {
    assert.ok(
      secrets.every((secret) => !line.includes(secret)),
      "sensitive diagnostic",
    );
  }
  checks.push("unsafe-path-and-log-boundaries");
  console.log(
    JSON.stringify({
      checks,
      devices: 2,
      catchUp: page.messages.map((item) => item.seq),
      repeatedCatchUp: 0,
      lastSequence: resumed.latest,
      originals: versions.length,
      stopped: true,
      externalActions: 0,
    }),
  );
} finally {
  for (const child of processes) {
    const done = once(child, "exit");
    child.kill("SIGKILL");
    await done;
  }
  rmSync(dir, { recursive: true, force: true });
}
