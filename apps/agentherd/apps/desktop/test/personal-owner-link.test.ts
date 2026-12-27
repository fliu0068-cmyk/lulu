import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { test } from "vitest";
import {
  pairDevice,
  personalClient,
} from "../../../packages/personal-service/src/device-transport.ts";
import { pinnedTransport } from "../src/personal/owner-https.ts";
import { ownerLink } from "../src/personal/owner-link.ts";

const origin = "https://127.0.0.1:4455";
const token = "a".repeat(43);
function request(path: string, signal?: AbortSignal) {
  return new Request(origin + path, {
    method: "POST",
    signal,
    body: "{}",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
}

// Use actual child pipes as both sides of TLS. No SSH, TCP listener or real account.
const server = `
  const { readFileSync, appendFileSync } = require("node:fs");
  const { Duplex } = require("node:stream");
  const server = require("node:https").createServer({
    key: readFileSync("leaf.key"), cert: readFileSync("leaf.crt")
  }, async (req, res) => {
    for await (const part of req) {}
    appendFileSync("sent", req.url + "\\n");
    if (req.headers.host !== "127.0.0.1:4455" ||
       req.headers.authorization !== "Bearer " + "a".repeat(43)) return res.destroy();
    if (req.url === "/v1/send") return res.destroy();
    if (req.url === "/v1/typing") return;
    if (req.url === "/v1/stop") return res.writeHead(302,{location:"/v1/send"}).end();
    if (req.url === "/v1/originals") return res.writeHead(200,{"Content-Length": 5000000}).end();
    if (req.url === "/v1/original") return res.writeHead(200, {
      "Content-Length": 5000000, "Content-Type": "application/octet-stream",
      "X-Original-Digest": require("node:crypto").createHash("sha256").update(Buffer.alloc(5000000)).digest("hex")
    }).end(Buffer.alloc(5000000));
    if (req.url === "/v1/ack") return res.end("{}");
    if (req.url === "/v1/identity") return res.writeHead(401).end("{}");
    if (req.url === "/v1/history") return res.end('{"messages":[],"latest":0}');
    res.end(JSON.stringify({token:"a".repeat(43), deviceId:"test-device"}));
  });
  server.emit("connection", Duplex.from({readable:process.stdin,writable:process.stdout}));
`;

function fixture(dir: string, signed = false) {
  const openssl = (...args: string[]) =>
    execFileSync("openssl", args, { cwd: dir, stdio: "ignore", timeout: 5000 });
  const make = (name: string) => {
    writeFileSync(
      join(dir, "local.cnf"),
      `[req]
distinguished_name=dn
prompt=no
x509_extensions=local
[dn]
CN=${name}
[local]
subjectAltName=IP:127.0.0.1
basicConstraints=critical,CA:${name === "root" ? "TRUE" : "FALSE"}
`,
    );
    openssl(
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
      `${name}.key`,
      ...(name === "leaf" && signed ? ["-out", "leaf.csr"] : ["-x509", "-out", `${name}.crt`]),
    );
  };
  if (signed) make("root");
  make("leaf");
  if (signed)
    openssl(
      "x509",
      "-req",
      "-in",
      "leaf.csr",
      "-CA",
      "root.crt",
      "-CAkey",
      "root.key",
      "-CAcreateserial",
      "-days",
      "1",
      "-extfile",
      "local.cnf",
      "-extensions",
      "local",
      "-out",
      "leaf.crt",
    );
  writeFileSync(join(dir, "sent"), "");
  const cert = readFileSync(join(dir, signed ? "root.crt" : "leaf.crt"), "utf8");
  const controller = new AbortController();
  let count = 0;
  const closed: Promise<void>[] = [];
  const tunnel = () => {
    count++;
    const child = spawn(process.execPath, ["-e", server], { cwd: dir, env: {} });
    child.stderr.resume();
    closed.push(new Promise<void>((done) => child.once("close", () => done())));
    const pipe = Duplex.from({ readable: child.stdout, writable: child.stdin });
    pipe.once("close", () => child.kill());
    return pipe;
  };
  return {
    port: pinnedTransport(origin, cert, tunnel, controller.signal),
    count: () => count,
    sent: () => readFileSync(join(dir, "sent"), "utf8"),
    cert,
    tunnel,
    close: async () => {
      controller.abort();
      await Promise.all(closed);
    },
  };
}

test("one pinned pipe, bounded originals, no replay after an inconclusive mutation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "link-"));
  const link = fixture(dir);
  try {
    const pair = await pairDevice(origin, token, link.port);
    assert.equal(pair.token, token);
    const client = personalClient(origin, pair.token, link.port);
    assert.deepEqual(await client.history(0), { messages: [], latest: 0 });
    assert.equal((await client.original("sample", 1)).byteLength, 5000000);
    assert.equal(link.count(), 1);
    await assert.rejects(link.port(request("/v1/send")), /device unavailable/);
    assert.equal(link.sent().split("/v1/send").length, 2);
    await assert.rejects(client.identity(), /revoked/);
    assert.equal(link.count(), 2);
    await assert.rejects(link.port(request("/v1/stop")));
    await assert.rejects(link.port(request("/v1/originals")));
    assert.equal(link.sent().split("/v1/send").length, 2);
    await client.history(0);
    await assert.rejects(link.port(request("/v1/typing", AbortSignal.timeout(300))));
    assert.ok(link.sent().includes("/v1/typing"));
    const pending = assert.rejects(client.typing(true), /device unavailable/);
    await new Promise<void>((done) => setImmediate(done));
    await link.close();
    await pending;
    await assert.rejects(link.port(request("/v1/pair")));
  } finally {
    await link.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a trusted signing chain alone cannot replace the exact leaf or receive a bearer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "link-"));
  const link = fixture(dir, true);
  try {
    assert.throws(() =>
      pinnedTransport(`${origin}/`, link.cert, link.tunnel, new AbortController().signal),
    );
    for (const path of ["/v1/admin", "/v1/pair?next=1", "/v1/pair#extra"])
      await assert.rejects(link.port(request(path)));
    const invalid = request("/v1/pair");
    invalid.headers.set("authorization", "Bearer short");
    await assert.rejects(link.port(invalid));
    const large = new Request(`${origin}/v1/send`, {
      method: "POST",
      body: "x".repeat(128 * 1024 + 1),
      headers: request("/v1/send").headers,
    });
    await assert.rejects(link.port(large));
    assert.equal(link.count(), 0);
    await assert.rejects(link.port(request("/v1/pair")));
    assert.equal(link.sent(), "");
  } finally {
    await link.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("private connection files, fixed IPv4 and no path disclosure", () => {
  const dir = mkdtempSync(join(tmpdir(), "link folder-"));
  try {
    const file = (name: string, data: string) =>
      writeFileSync(join(dir, name), data, { mode: 0o600 });
    const reject = () => assert.throws(() => ownerLink(dir), { message: "owner link unavailable" });
    file("identity", "synthetic");
    file("known_hosts", "192.0.2.1 ssh-ed25519 AAAA\n");
    symlinkSync(join(dir, "identity"), join(dir, "target"));
    reject();
    rmSync(join(dir, "target"));
    file("target", "192.0.2.1\n-oProxyCommand=anything");
    reject();
    file("target", "192.0.2.1\n");
    const link = ownerLink(dir);
    assert.match(link.fingerprint, /^[0-9a-f]{64}$/u);
    assert.equal(ownerLink(dir).fingerprint, link.fingerprint);
    file("known_hosts", "192.0.2.1 ssh-ed25519 BBBB\n");
    assert.notEqual(ownerLink(dir).fingerprint, link.fingerprint);
    link.close();
    assert.throws(link.control);
    file("known_hosts", "* ssh-ed25519 BBBB\n");
    reject();
    file("known_hosts", "192.0.2.1 ssh-ed25519 AAAA\n");
    chmodSync(join(dir, "identity"), 0o644);
    reject();
    chmodSync(join(dir, "identity"), 0o600);
    chmodSync(dir, 0o755);
    reject();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retiring an excess idle TLS pipe after concurrent polls leaves no orphaned errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "parallel-"));
  const link = fixture(dir);
  try {
    await Promise.all(Array.from({ length: 3 }, () => link.port(request("/v1/ack"))));
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    assert.equal(link.count(), 3);
    assert((await link.port(request("/v1/ack"))).ok);
    assert.equal(link.count(), 3);
  } finally {
    await link.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a broken child pipe fails one request and lets the next read reconnect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "broken-link-"));
  const link = fixture(dir);
  const lifetime = new AbortController();
  let pipes = 0;
  const port = pinnedTransport(
    origin,
    link.cert,
    () => {
      if (++pipes > 1) return link.tunnel();
      return new Duplex({
        read() {},
        write(_bytes, _encoding, done) {
          done(Object.assign(Error("broken pipe"), { code: "EPIPE" }));
        },
      });
    },
    lifetime.signal,
  );
  try {
    await assert.rejects(port(request("/v1/send")), /device unavailable/);
    assert.equal(pipes, 1);
    assert((await port(request("/v1/history"))).ok);
    assert.equal(link.sent(), "/v1/history\n");
  } finally {
    lifetime.abort();
    await link.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
