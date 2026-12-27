// Exercise the two installed production dependency trees with fake HTTP responses.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-weixin-")));
const file = (name) => join(root, name);
const cli = resolve(process.argv[2], "weixin/personal/start.mjs");
const mock = fileURLToPath(new URL("../test/fixtures/host-providers.mjs", import.meta.url));
const auth = {
  owner: "sender",
  bot: "bot",
  generation: 1,
  baseUrl: "https://ilinkai.weixin.qq.com",
  token: randomBytes(24).toString("hex"),
};
const key = randomBytes(24).toString("hex");
async function run(command, mode) {
  const child = spawn(process.execPath, ["--import", mock, cli, command, root], {
    cwd: root,
    env: { HOME: root, TMPDIR: root, ...(mode === "again" ? { RECONNECT: "1" } : {}) },
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 6000);
  const done = once(child, "exit");
  let out = "",
    err = "",
    sent = false;
  child.stdout.on("data", (data) => {
    out += data;
    const ready =
      mode === "again"
        ? out.includes('"event":"polling"')
        : out.includes('"submitted"') && out.includes('"event":"polling"');
    if (ready && !sent) {
      sent = true;
      child.stdin.write("quit\n");
    }
  });
  child.stderr.on("data", (data) => {
    err += data;
  });
  for (const pipe of [child.stdio[3], child.stdio[4]]) pipe.on("error", () => {});
  child.stdio[3].end(key);
  child.stdio[4].end(JSON.stringify({ ...auth, generation: mode === "mismatch" ? 2 : 1 }));
  const [code] = await done;
  clearTimeout(timer);
  for (const value of [key, auth.token, "合成提问", "合成回答"])
    assert.ok(!(out + err).includes(value), "private diagnostic");
  if (mode === "mismatch") {
    assert.equal(code, 1);
    assert.match(err, /"reason":"database"/);
    return;
  }
  assert.equal(code, 0, `unexpected process exit during ${mode}`);
  if (command === "init") assert.match(out, /"initialized"/);
  else {
    assert.match(out, /"ready"/);
    assert.match(out, /"stopped"/);
    assert.equal(out.match(/"submitted"/gu)?.length ?? 0, mode === "again" ? 0 : 1);
  }
}
try {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  writeFileSync(
    file("host.json"),
    JSON.stringify({ port, mode: "deepseek-flash", maxRequests: 1, maxOutputTokens: 128 }),
    { mode: 0o600 },
  );
  writeFileSync(
    file("openssl.cnf"),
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
  await run("init", "init");
  await run("serve", "first");
  await run("serve", "mismatch");
  await run("serve", "again");
  const db = new DatabaseSync(file("service.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare("SELECT text FROM personal_messages ORDER BY seq")
        .all()
        .map((row) => row.text),
      ["合成提问", "合成回答"],
    );
    assert.equal(db.prepare("SELECT attempts FROM personal_model_usage").get().attempts, 1);
    const parts = db.prepare("SELECT state,attempts FROM personal_delivery").all();
    assert.equal(parts.length, 1);
    assert.deepEqual({ ...parts[0] }, { state: "accepted", attempts: 1 });
    assert.equal(db.prepare("SELECT cursor FROM personal_bindings").get().cursor, "one");
  } finally {
    db.close();
  }
  console.log(
    JSON.stringify({
      isolated: true,
      modelCalls: 1,
      messages: 2,
      accepted: 1,
      replayed: 0,
      rejectedWrongGeneration: true,
    }),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
