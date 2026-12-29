// Explicitly invoked, real-scheduler smoke test. No user-selected profile or delivery target.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createProfile, launchOptions, mainSession } from "../profile.mjs";
import { openProfile } from "../../../apps/lulu-pet/profile.mjs";
import { modelFixture, watchLuluService } from "./owner-fixture.mjs";
import { verify } from "./scenario.mjs";

const run = promisify(execFile);
const [flag, file, ...rest] = process.argv.slice(2);
if (flag !== "--cli" || !file || rest.length) throw Error("Use --cli /path/to/openclaw.mjs");
const cli = resolve(file);
const fixture = modelFixture();
const model = fixture.server;

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

const scratch = mkdtempSync(join(tmpdir(), "lulu-reminder-"));
const root = join(scratch, "profile");
const cancel = new AbortController();
const { signal } = cancel;
for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => cancel.abort());

async function start(port, dueAt = Infinity) {
  const options = launchOptions(root, cli);
  const env = { ...options.env, OPENCLAW_NO_RESPAWN: "1", OPENCLAW_OFFLINE: "1", CI: "1" };
  // End a slow restart before its pending job can become due without Lulu.
  const budget = Math.min(60_000, dueAt - Date.now() - 2_000);
  assert.ok(budget > 0, "No time left to verify Lulu before the pending reminder");
  const startup = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
  const child = spawn(process.execPath, [options.cli, ...options.args], {
    env, cwd: root, stdio: ["ignore", "pipe", "pipe"],
  });
  const checkService = watchLuluService(child);
  const closed = once(child, "close");
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return closed;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    try { await closed; } finally { clearTimeout(timer); }
  }
  async function rpc(name, params = {}, requestSignal = signal) {
    const args = [options.cli, "gateway", "call", name, "--params", JSON.stringify(params),
      "--json", "--timeout", "15000"];
    let result;
    try {
      result = await run(process.execPath, args, { env, cwd: root, signal: requestSignal, timeout: 25_000 });
    } catch (err) {
      throw Error("Local Gateway RPC failed at " + name + " (" + err.code + ")");
    }
    return JSON.parse(result.stdout);
  }
  try {
    while (true) {
      startup.throwIfAborted();
      assert.ok(child.exitCode === null && child.signalCode === null, "Gateway exited during startup");
      const response = await fetch("http://127.0.0.1:" + port + "/readyz", {
        signal: AbortSignal.any([startup, AbortSignal.timeout(1_000)]), redirect: "error",
      }).catch(() => undefined);
      if (response?.ok) {
        await checkService(name => rpc(name, {}, startup), startup);
        startup.throwIfAborted();
        return { rpc, stop, token: env.OPENCLAW_GATEWAY_TOKEN };
      }
      await delay(300, undefined, { signal: startup });
    }
  } catch (err) { await stop(); throw err; }
}

let gateway;
try {
  const modelPort = await listen(model);
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(done => probe.close(done));
  const profile = openProfile({ LULU_PET_HOME: join(scratch, "pet"),
    LULU_GATEWAY_URL: "ws://127.0.0.1:" + port }, true);
  createProfile(root, {
    ownerId: "test-only", deviceId: profile.operator.deviceId, port,
    model: { id: "fixture", baseUrl: "http://127.0.0.1:" + modelPort + "/v1" },
    proactive: true, deliver: false, policy: { dailyLimit: 0 },
  });
  gateway = await start(port);
  const { due, at, cancelled, lastDue } = await fixture.arrange(profile, gateway.token, signal);
  await gateway.stop();
  gateway = await start(port, at);
  const { jobs } = await gateway.rpc("cron.list", { includeDisabled: true });
  assert.deepEqual(jobs.map(job => job.id), [due], "Only the due job should survive restart");
  assert.ok(jobs[0].enabled && jobs[0].schedule.at === new Date(at).toISOString());
  assert.ok(Date.now() < at, "Restart did not finish before the due time");
  await delay(lastDue + 1_000 - Date.now(), undefined, { signal });
  let runs;
  do {
    runs = (await gateway.rpc("cron.runs", { scope: "all" })).entries;
    if (runs.length) break;
    await delay(1_000, undefined, { signal });
  } while (Date.now() < at + 60_000);
  const history = await gateway.rpc("chat.history", { sessionKey: mainSession, limit: 20 });
  fixture.check();
  const { chat, observe, due: calls } = fixture.counts;
  const result = verify({ runs, due, at, cancelled, history, calls });
  console.log(JSON.stringify({ ...result, chatCalls: chat, observationCalls: observe }));
} finally {
  try { await gateway?.stop(); } finally {
    model.closeAllConnections();
    await new Promise(done => model.close(done));
    rmSync(scratch, { recursive: true, force: true });
  }
}
