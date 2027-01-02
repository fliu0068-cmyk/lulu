// L10-0101-F step 2 host E2 (synthetic only): the real locked OpenClaw host,
// real Lulu Service/W03/W07/W08/W10/W11 books, real SQLite and local synthetic
// full-text pages run together. A permitted claim is established with a fixed
// source id/url/params/body; the same body is then re-read with a changed
// publisher, revoked official duty, unknown provenance, missing identity, a
// changed source id, a changed canonical address and a changed tail. Every
// negative variant must be discarded before any host handoff and W08 must
// recompute affected evidence/claims/findings instead of retaining the old
// affirmative. Independent remaining evidence may still publish a revised
// positive; the original unchanged source publishes once more at the end.
// No real model/API/network/WeChat/phone/personal data is used.
//
// Opt-in: node --test apps/lulu-openclaw/integration/f-source.test.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gateway, isPaired, openProfile } from "../../lulu-pet/profile.mjs";
import { startModel } from "./fixture.mjs";
import { createProfile, launchOptions, servicesReady } from "../../../scripts/lulu-openclaw/profile.mjs";
import { SYNTHETIC_PUBLIC_UPDATE_CLAIM } from "../index.ts";

const cli = process.env.LULU_OPENCLAW_CLI
  ? resolve(process.env.LULU_OPENCLAW_CLI)
  : resolve(dirname(fileURLToPath(import.meta.resolve("openclaw"))), "../openclaw.mjs");
const SEARCH_PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), "../node_modules/@openclaw/duckduckgo-plugin");

const runCli = promisify(execFile);
const OWNER = "fixture";
const T0 = Date.parse("2027-02-01T02:00:00Z"); // 10:00 Asia/Shanghai
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const ORIGINS = ["https://alpha.example", "https://beta.example", "https://gamma.example"];
const URLS = {
  alpha: ORIGINS[0] + "/updates/alpha",
  beta: ORIGINS[1] + "/updates/alpha",
  gamma: ORIGINS[2] + "/updates/alpha",
};
const TARGET = "alpha-release";
const NEVER_CLAIM = "Project Alpha uses a new signer";
const EXPLICIT_CATALOG = {
  targets: [{
    targetId: TARGET, label: "Alpha Release Notes",
    dimensions: [{
      dimensionId: "release-notes", label: "Alpha Release Notes",
      hypothesis: "Alpha release 2.1 is publicly described as stable",
      claims: [
        { claimRef: "c1", text: SYNTHETIC_PUBLIC_UPDATE_CLAIM },
        // A second, unsupported claim keeps the question open after c1 reaches
        // support so the third independent source family can still be read.
        { claimRef: "c2", text: NEVER_CLAIM },
      ],
      terms: ["acoustics"], origins: ORIGINS, sourceTypes: ["page"],
    }],
  }],
};
const sha = (value, n = 32) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, n);

async function freePort() {
  const socket = createServer();
  const port = await new Promise((done) => {
    socket.listen(0, "127.0.0.1");
    socket.once("listening", () => done(socket.address().port));
  });
  socket.close();
  await once(socket, "close");
  return port;
}

async function until(condition, description, timeout = 25_000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= end) throw Error("Timed out waiting for " + description);
    await delay(100);
  }
}

async function controlTest(port, method, path, body) {
  const response = await fetch("http://127.0.0.1:" + port + path, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  assert.equal(response.ok, true, "test control " + method + " " + path + " -> " + response.status);
  return response.json();
}

function spawnHost(root, cmd, profile, extraEnv = {}) {
  const token = cmd.env.OPENCLAW_GATEWAY_TOKEN;
  const child = spawn(process.execPath, [cmd.cli, ...cmd.args], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1", OPENCLAW_NO_RESPAWN: "1", ...extraEnv },
  });
  let log = "";
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding("utf8").on("data", (part) => { log = (log + part).slice(-400_000); });
  }
  const stopped = once(child, "exit");
  const closed = () => child.exitCode !== null || child.signalCode !== null;
  return {
    profile, token, root,
    getLog: () => log,
    async waitFor(line, timeout = 50_000) {
      await until(() => {
        if (closed()) throw Error("Isolated Gateway exited before " + line + " | " + log.slice(-3000));
        return log.includes(line) && (!line.startsWith("lulu:ready:") ||
          servicesReady(cmd.env.LULU_SERVICE_READY, child.pid, cmd.binding));
      }, line, timeout);
    },
    async close() {
      if (closed()) return;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
      try { await stopped; } finally { clearTimeout(timer); }
    },
    spawnAgain: () => spawnHost(root, launchOptions(root, cli), profile, extraEnv),
  };
}

async function boot(dir, model, options = {}) {
  const socket = createServer();
  const port = await new Promise((done) => {
    socket.listen(0, "127.0.0.1");
    socket.once("listening", () => done(socket.address().port));
  });
  socket.close();
  await once(socket, "close");
  const root = join(dir, "private");
  const petProfile = openProfile({
    LULU_PET_HOME: join(dir, "pet"), LULU_GATEWAY_URL: "ws://127.0.0.1:" + port,
  }, true);
  createProfile(root, {
    model: { id: "fixture", baseUrl: model.url }, port,
    proactive: options.proactive ?? true, intervalMinutes: 1, ownerId: OWNER,
    deviceId: petProfile.operator.deviceId,
    policy: { social: true, idleMs: 0, cooldownMs: 0, quietStart: 0, quietEnd: 0 },
    ...(options.searchPlugin ? { searchPlugin: options.searchPlugin } : {}),
    ...(options.publicSources ? { publicSources: options.publicSources } : {}),
    ...(options.layer10 ? { layer10: options.layer10 } : {}),
  });
  return spawnHost(root, launchOptions(root, cli), petProfile, options.extraEnv ?? {});
}

async function connect(host, role, bootstrap, onEvent) {
  const hello = Promise.withResolvers();
  const client = gateway(host.profile, role, {
    onHelloOk: hello.resolve, onConnectError: hello.reject, onEvent,
    onClose: () => hello.reject(Error("Fixture client closed before hello")),
  }, bootstrap ? host.token : undefined);
  const timeout = setTimeout(() => hello.reject(Error("Gateway hello timeout")), 15_000);
  try {
    client.start();
    assert.equal((await hello.promise).auth?.role, role);
    assert.ok(isPaired(host.profile, role));
    return client;
  } catch (error) {
    await client.stopAndWait();
    throw error;
  } finally { clearTimeout(timeout); }
}

async function pair(host, role) {
  const client = await connect(host, role, true);
  await client.stopAndWait();
}

async function gatewayCall(host, name, params = {}) {
  const cmd = launchOptions(host.root, cli);
  const result = await runCli(process.execPath, [cmd.cli, "gateway", "call", name,
    "--params", JSON.stringify(params), "--json", "--timeout", "15000"], {
    cwd: host.root, env: { ...cmd.env, CI: "1", OPENCLAW_OFFLINE: "1" },
    timeout: 25_000, maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(result.stdout);
}

function reader(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const exists = (table) => !!db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(table);
  return {
    all: (sql, ...params) => { try { return db.prepare(sql).all(...params); } catch { return []; } },
    row: (sql, ...params) => { try { return db.prepare(sql).get(...params); } catch { return undefined; } },
    count: (table, where = "1 = 1", ...params) => exists(table)
      ? Number(db.prepare("SELECT count(*) AS n FROM " + table + " WHERE " + where).get(...params).n) : 0,
    close: () => db.close(),
  };
}

test("E2 F-source host: unchanged publishes once; changed qualification/duty/provenance/identity/id/url/body discards before handoff and recomputes W08; remaining independent evidence still publishes",
  { timeout: 600_000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "lulu-f-source-e2-"));
    let model, host, client;
    try {
      model = await startModel();
      const layer10Root = join(dir, "layer10");
      const layer10 = {
        observation: true, learning: false, research: true, opening: true,
        query: { publicScope: ["acoustics"], timeWindows: [{ startHour: 0, endHour: 0 }] },
        budget: {
          openingAttempt: 10, openingModel: 40, plannedModelTotal: 100, researchModel: 60, externalRead: 12,
        },
        store: { root: layer10Root, provision: true },
      };
      const controlPort = await freePort();
      const env = {
        LULU_TEST_CONTROL_PORT: String(controlPort),
        LULU_TEST_CONTROL_NOW: String(T0),
        LULU_TEST_SOURCE_FIXTURE: "1",
        LULU_TEST_CLAIM_EXTRACTOR: "1",
        LULU_TEST_RESEARCH_CATALOG: JSON.stringify(EXPLICIT_CATALOG),
      };
      host = await boot(dir, model, {
        layer10,
        searchPlugin: SEARCH_PLUGIN,
        publicSources: ORIGINS.map((origin, index) => ({
          topic: ["acoustics-alpha", "acoustics-beta", "acoustics-gamma"][index], query: "acoustics", origin,
        })),
        extraEnv: env,
      });
      try {
        await host.waitFor("[gateway] ready");
        await host.waitFor("lulu:ready:initiative");
      } catch (error) {
        const lines = host.getLog().split("\n").filter((line) =>
          /lulu|plugin|error|invalid|failed/i.test(line));
        throw Error(error.message + "\nHOST LOG:\n" + lines.slice(-80).join("\n"));
      }
      await controlTest(controlPort, "POST", "/set", { now: T0 });
      await pair(host, "operator");
      const { sessionKey } = host.profile;
      const deviceId = host.profile.operator.deviceId;
      const bindingEpoch = "b." + sha([OWNER, deviceId, null, null, null]);
      const scopeRef = "lulu.scope." + sha([OWNER]);
      const file = join(layer10Root, bindingEpoch + ".db");

      // One owner turn through the real host: chat + observation under the
      // controllable clock (used only for the real delegation tool).
      const done = new Map();
      client = await connect(host, "operator", false, ({ event, payload }) => {
        if (event === "chat" && payload && ["final", "error", "aborted"].includes(payload.state)) {
          done.set(payload.runId, payload.state);
        }
      });
      async function send(message, toolQueue, layer10Items) {
        const start = model.calls.length;
        model.plan.toolQueue = toolQueue;
        model.plan.layer10Items = layer10Items;
        const id = randomUUID();
        const accepted = await client.request("chat.send", {
          sessionKey, message, deliver: false, idempotencyKey: id,
        });
        const run = accepted.runId ?? id;
        await until(() => done.has(run), "chat completion", 45_000);
        assert.equal(done.get(run), "final");
        await delay(150);
        await controlTest(controlPort, "POST", "/advance", { ms: 2_000 });
        await controlTest(controlPort, "POST", "/run-due", {});
        await until(() => model.calls.slice(start).some((call) => call.kind === "LAYER10_OBSERVE"),
          "layer-10 observation", 30_000);
        await delay(400);
        model.plan.layer10Items = undefined;
        return model.calls.slice(start);
      }

      // Seed one real W03 watch so the delegation tool can name a known
      // target (same style as the existing E research harness). No question,
      // source record, evidence or finding is preset.
      {
        const { LayerStore, ControlBook } = await import("../core/index.ts");
        const seed = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => T0,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          const controls = new ControlBook(seed, { now: () => T0 });
          const watchText = "关注 alpha-release";
          const observed = controls.observe({
            sourceNamespace: "pet", sourceMessageId: "seed-watch:" + TARGET,
            contentFingerprint: sha("seed-watch:" + TARGET), receivedAt: T0, text: watchText,
            incidentId: "seed-watch:" + TARGET,
            controls: [{ kind: "watch", target: TARGET, purpose: "research", quote: watchText }],
            catalog: { targets: [{ id: TARGET, label: "Alpha Release Notes" }], globalTargets: ["*"], newSlots: [] },
          });
          assert.equal(observed.outcome, "applied", JSON.stringify(observed));
        } finally { seed.close(); }
      }

      // Real owner delegation -> real W03 registration -> real W08 question
      // and complete guarded full-text reads of the synthetic pages.
      const text = "未来两周帮我查公开项目甲的官方更新，有影响升级的变化就告诉我";
      const quote = "未来两周帮我查公开项目甲的官方更新";
      const calls = await send(text, [{
        name: "lulu_request_delegation",
        args: { target: TARGET, purpose: "research", quote, term: "explicit", time_quote: "未来两周" },
      }], undefined);
      const chats = calls.filter((call) => call.kind === "CHAT");
      assert.equal(chats[1].toolResult.outcome, "applied", JSON.stringify(chats[1].toolResult));
      const db0 = reader(file);
      async function researchUntil(predicate, description) {
        for (let attempt = 0; attempt < 12; attempt += 1) {
          await controlTest(controlPort, "POST", "/run", { id: "lulu-research" });
          if (predicate()) return;
          await controlTest(controlPort, "POST", "/advance", { ms: 31 * MINUTE });
        }
        assert.ok(predicate(), description);
      }
      await researchUntil(() => db0.count("control_registration", "target_id = ? AND state = 'registered'", TARGET) === 1,
        "W08 registration consumed by the real research wake");
      assert.equal(db0.count("research_question"), 1, "one real W08 question");
      await researchUntil(() => db0.count("research_evidence_link",
        "claim_ref = 'c1' AND state = 'current' AND verdict = 'supports' AND independent = 1") >= 3,
      "three current independent source families support the permitted claim");
      const questionId = String(db0.row("SELECT question_id FROM control_registration WHERE target_id = ?", TARGET).question_id);
      const currentSupportOn = (reader) => reader.all(
        "SELECT * FROM research_evidence_link WHERE question_id = ? AND claim_ref = 'c1' "
        + "AND state = 'current' AND verdict = 'supports' AND independent = 1", questionId);
      assert.equal(currentSupportOn(db0).length, 3, "three families (alpha/beta/gamma) are current");
      assert.equal(String(db0.row("SELECT status FROM research_claim WHERE question_id = ? AND claim_ref = 'c1'", questionId).status),
        "support", "the permitted claim is supported");
      const docs = new Map();
      for (const key of ["alpha", "beta", "gamma"]) {
        const row = db0.row("SELECT record_json FROM research_document WHERE state = 'current' AND canonical_url = ?", URLS[key]);
        assert.ok(row, "complete current source record for " + key);
        const record = JSON.parse(row.record_json);
        assert.equal(record.completeness, "complete");
        assert.equal(record.integrity, "verified");
        assert.equal(record.publisher, new URL(ORIGINS[key === "alpha" ? 0 : key === "beta" ? 1 : 2]).hostname);
        assert.equal(record.role, "publisher");
        assert.equal(record.originFamily, ORIGINS[key === "alpha" ? 0 : key === "beta" ? 1 : 2]);
        assert.equal(record.lineage, "original");
        docs.set(key, record);
      }
      const links = new Map(currentSupportOn(db0).map((row) => [String(row.canonical_url), row]));
      const evidenceByUrl = new Map(currentSupportOn(db0).map((row) => [String(row.canonical_url), String(row.evidence_id)]));
      const sourceId = { alpha: docs.get("alpha").sourceId, beta: docs.get("beta").sourceId, gamma: docs.get("gamma").sourceId };
      const version0 = {
        alpha: docs.get("alpha").version, beta: docs.get("beta").version, gamma: docs.get("gamma").version,
      };
      const betaEvidence = evidenceByUrl.get(URLS.beta);
      const gammaEvidence = evidenceByUrl.get(URLS.gamma);
      for (const key of ["alpha", "beta", "gamma"]) {
        assert.equal(String(links.get(URLS[key]).source_id), sourceId[key]);
        assert.ok(evidenceByUrl.get(URLS[key]), "a current W01 evidence id exists for " + key);
      }
      const findingBefore = Number(db0.row(
        "SELECT version FROM research_finding WHERE question_id = ? AND state = 'current'", questionId).version);
      db0.close();
      await client.stopAndWait();
      client = undefined;
      await host.close();

      // Same-store fixture data only: an opening grant and factual candidates
      // that reference the freshly verified W08 source versions/evidence.
      const { LayerStore, ControlBook, OpeningBook } = await import("../core/index.ts");
      const candidateIds = {};
      {
        const seed = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => T0,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          const controls = new ControlBook(seed, { now: () => T0 });
          assert.equal(controls.grant({
            target: TARGET, purpose: "opening",
            evidence: { eventId: "seed-opening:" + TARGET, quote: "授权 " + TARGET },
            expiresAt: T0 + 60 * DAY,
          }).result, "applied");
          const book = new OpeningBook({
            store: seed, now: () => T0, controls, rules: { timeZone: "Asia/Shanghai" },
          });
          const add = (key, reads, groups) => {
            const added = book.registerCandidate({
              contentEventId: "ce:f-source-" + key, version: "v1", origin: "owner_update", target: TARGET,
              contentKey: "ck:f-source-" + key, classId: "owner_update", factual: true,
              validUntil: T0 + 60 * DAY, requiredGrants: [{ target: TARGET, purpose: "opening" }],
              sourceVersions: Object.fromEntries(reads.map((name) => [sourceId[name], version0[name]])),
              supportGroups: groups,
              requiredReads: reads.map((name) => ({ sourceId: sourceId[name], version: version0[name] })),
              title: "公开更新", body: "公开项目甲有新的公开更新。",
            });
            assert.equal(added.outcome, "applied", key + ": " + JSON.stringify(added));
            candidateIds[key] = added.candidate.candidateId;
          };
          const ev = (name) => ({ kind: "evidence", id: evidenceByUrl.get(URLS[name]) });
          add("c0-unchanged", ["alpha", "beta", "gamma"], [[ev("alpha"), ev("beta"), ev("gamma")]]);
          for (const key of ["c1-publisher", "c2-duty", "c3-unknown", "c4-missing", "c5-id", "c6-url", "c7-body"]) {
            add(key, ["alpha"], [[{ kind: "evidence", id: betaEvidence }]]);
          }
          add("c3b-independent", ["beta", "gamma"], [[{ kind: "evidence", id: betaEvidence }, { kind: "evidence", id: gammaEvidence }]]);
        } finally { seed.close(); }
      }

      // Restart the real host on the same store; one opening run per variant.
      host = host.spawnAgain();
      await host.waitFor("[gateway] ready");
      await host.waitFor("lulu:ready:initiative");
      await controlTest(controlPort, "POST", "/set", { now: T0 + DAY });
      await gatewayCall(host, "sessions.create", { key: sessionKey });
      const db = reader(file);
      const findingVersion = () => Number(db.row(
        "SELECT version FROM research_finding WHERE question_id = ? AND state = 'current'", questionId).version);
      const attempts = () => db.count("publication_attempt_meta");
      let clockNow = T0 + DAY;
      const nextDay = async () => {
        clockNow += 25 * HOUR;
        await controlTest(controlPort, "POST", "/advance", { ms: 25 * HOUR });
      };
      // Same-store fixture candidate added just-in-time because its required
      // source version is the fresh version accepted by W08 after the prior
      // recheck (a body change produces a new version; a pre-seeded candidate
      // with the old version would be rejected by W11 before any re-read).
      const addLive = (key, reads, groups) => {
        const seed = LayerStore.open({
          file, scopeRef, bindingEpoch, create: false, now: () => clockNow,
          busyTimeoutMs: 5_000, timeZone: "Asia/Shanghai",
        });
        try {
          const controls = new ControlBook(seed, { now: () => clockNow });
          const book = new OpeningBook({
            store: seed, now: () => clockNow, controls, rules: { timeZone: "Asia/Shanghai" },
          });
          const sourceVersions = Object.fromEntries(reads.map((name) => [sourceId[name], record(name).version]));
          const added = book.registerCandidate({
            contentEventId: "ce:f-source-" + key, version: "v1", origin: "owner_update", target: TARGET,
            contentKey: "ck:f-source-" + key, classId: "owner_update", factual: true,
            validUntil: T0 + 60 * DAY, requiredGrants: [{ target: TARGET, purpose: "opening" }],
            sourceVersions, supportGroups: groups,
            requiredReads: reads.map((name) => ({ sourceId: sourceId[name], version: sourceVersions[sourceId[name]] })),
            title: "公开更新", body: "公开项目甲有新的公开更新。",
          });
          assert.equal(added.outcome, "applied", key + ": " + JSON.stringify(added));
          candidateIds[key] = added.candidate.candidateId;
        } finally { seed.close(); }
      };
      async function runOpening(key) {
        const before = host.getLog().length;
        model.plan.compareReply = { action: "say", candidateId: candidateIds[key], text: "公开项目甲有新的公开更新。" };
        await controlTest(controlPort, "POST", "/run", { id: "lulu-openings" });
        return host.getLog().slice(before);
      }
      const assertDiscarded = (segment, label) => {
        assert.ok(segment.includes("lulu:openings-say"), label + ": W10 selected the factual candidate: " + segment.slice(-2500));
        assert.equal(segment.includes("lulu:publication-published"), false, label + ": never published: " + segment.slice(-2500));
        assert.ok(segment.includes("lulu:publication-discarded"), label + ": W11 discarded before handoff: " + segment.slice(-2500));
      };
      const record = (key) => JSON.parse(db.row(
        "SELECT record_json FROM research_document WHERE state = 'current' AND canonical_url = ?", URLS[key]).record_json);
      const currentUrls = () => currentSupportOn(db).map((row) => String(row.canonical_url)).sort();
      const link = (key) => db.row(
        "SELECT * FROM research_evidence_link WHERE question_id = ? AND claim_ref = 'c1' AND canonical_url = ?", questionId, URLS[key]);
      const claimStatus = () => String(db.row(
        "SELECT status FROM research_claim WHERE question_id = ? AND claim_ref = 'c1'", questionId).status);

      // (1) unchanged positive publishes exactly once.
      let segment = await runOpening("c0-unchanged");
      assert.ok(segment.includes("lulu:openings-say"), segment.slice(-2500));
      assert.ok(segment.includes("lulu:publication-published"), "unchanged full text is publishable: " + segment.slice(-2500));
      assert.equal(attempts(), 1, "one publication attempt for the unchanged source");
      assert.equal(findingVersion(), findingBefore, "unchanged recheck does not churn W08");
      let prevFinding = findingVersion();

      // (2) publisher changed while id/url/body stay fixed: discard before
      // handoff; W08 receives the fresh qualification and recomputes.
      await controlTest(controlPort, "POST", "/source-metadata", { metadata: {
        sourceId: sourceId.alpha, publisher: "Beta News", role: "publisher", roleScope: [],
        originFamily: ORIGINS[0], lineage: "original", sourceType: "page", identityVerified: true,
      } });
      await nextDay();
      segment = await runOpening("c1-publisher");
      assertDiscarded(segment, "publisher change");
      assert.equal(attempts(), 1, "no host handoff/attempt for the stale publisher draft");
      assert.equal(record("alpha").publisher, "Beta News", "W08 stored the fresh publisher");
      assert.equal(record("alpha").version, version0.alpha, "the substantive body version stayed identical");
      assert.equal(record("alpha").role, "publisher");
      assert.equal(claimStatus(), "support", "three independent families (beta/gamma/alpha) still support c1");
      assert.ok(findingVersion() > prevFinding, "W08 finding was recomputed (version advanced)");
      assert.equal(String(link("alpha").independent), "1", "the changed publisher is still an independent publisher");
      prevFinding = findingVersion();

      // (3) official duty revoked (role official, empty roleScope) with the
      // same body: discard; the official source adds no vote; beta/gamma keep
      // the claim supported.
      await controlTest(controlPort, "POST", "/source-metadata", { metadata: {
        sourceId: sourceId.alpha, publisher: "alpha.example", role: "official", roleScope: [],
        originFamily: ORIGINS[0], lineage: "original", sourceType: "page", identityVerified: true,
      } });
      await nextDay();
      segment = await runOpening("c2-duty");
      assertDiscarded(segment, "revoked official duty");
      assert.equal(attempts(), 1);
      assert.equal(record("alpha").role, "official");
      assert.deepEqual(JSON.parse(db.row("SELECT role_scope_json FROM research_document WHERE state = 'current' AND canonical_url = ?", URLS.alpha).role_scope_json), []);
      assert.equal(claimStatus(), "support");
      assert.deepEqual(currentUrls(), [URLS.beta, URLS.gamma].sort(), "the revoked official duty is not a current support family; links="
        + JSON.stringify(db.all("SELECT canonical_url, claim_ref, state, verdict, independent, role_applicable, evidence_id, role, origin_family FROM research_evidence_link WHERE question_id = ?", questionId))
        + " claim=" + JSON.stringify(db.row("SELECT status, independent_families_json FROM research_claim WHERE question_id = ? AND claim_ref = 'c1'", questionId)));
      assert.equal(String(link("alpha").independent), "0");
      assert.equal(String(link("alpha").role_applicable), "0");
      assert.equal(link("alpha").evidence_id, null, "the old alpha evidence id is no longer current");
      assert.ok(findingVersion() > prevFinding);
      prevFinding = findingVersion();

      // (4) unknown provenance (and identityVerified false in the same seam
      // payload) with identical id/url/body: discard; unknown provenance is
      // not an independent family even when a domain-like family string was
      // present before; beta/gamma remain the only current support.
      const unknownReply = await controlTest(controlPort, "POST", "/source-metadata", { metadata: {
        sourceId: sourceId.alpha, publisher: "unknown", role: "unknown", roleScope: [],
        originFamily: null, lineage: "unknown", sourceType: "page", identityVerified: false,
      } });
      assert.equal(unknownReply.metadata.identityVerified, false);
      await nextDay();
      segment = await runOpening("c3-unknown");
      assertDiscarded(segment, "unknown provenance");
      assert.equal(attempts(), 1);
      assert.equal(record("alpha").publisher, "unknown");
      assert.equal(record("alpha").role, "unknown");
      assert.equal(record("alpha").originFamily, null);
      assert.equal(record("alpha").lineage, "unknown");
      assert.equal(claimStatus(), "support");
      assert.deepEqual(currentUrls(), [URLS.beta, URLS.gamma].sort(), "unknown provenance adds no independent vote");
      assert.equal(String(link("alpha").independent), "0");
      assert.equal(link("alpha").evidence_id, null);
      assert.ok(findingVersion() > prevFinding);
      prevFinding = findingVersion();

      // (4b) revised positive from the other independent evidence: restore the
      // normal registry metadata and publish a candidate that only depends on
      // beta+gamma. Alpha's invalid qualification is never needed or reused.
      await controlTest(controlPort, "POST", "/source-metadata", { metadata: null });
      await nextDay();
      segment = await runOpening("c3b-independent");
      assert.ok(segment.includes("lulu:openings-say"), segment.slice(-2500));
      assert.ok(segment.includes("lulu:publication-published"), "remaining independent evidence publishes a revised positive: " + segment.slice(-2500));
      assert.equal(attempts(), 2, "the revised positive is one new attempt");
      assert.equal(claimStatus(), "support", "beta/gamma still support c1");
      assert.deepEqual(currentUrls(), [URLS.beta, URLS.gamma].sort(), "alpha does not revive with the positive");
      prevFinding = findingVersion();

      // (5) missing identity: only identityVerified is supplied, so publisher/
      // role/roleScope/originFamily/lineage are absent. Missing identity is
      // never treated as the old verified qualification: discard before
      // handoff; the fresh unqualified record cannot become a vote.
      await controlTest(controlPort, "POST", "/source-metadata", { metadata: { identityVerified: false } });
      await nextDay();
      segment = await runOpening("c4-missing");
      assertDiscarded(segment, "missing identity");
      assert.equal(attempts(), 2);
      assert.equal(record("alpha").role, "unknown");
      assert.equal(record("alpha").originFamily, null);
      assert.equal(record("alpha").lineage, "unknown");
      assert.equal(record("alpha").publisher, sourceId.alpha, "missing publisher does not become host-verified identity");
      assert.equal(claimStatus(), "support");
      assert.deepEqual(currentUrls(), [URLS.beta, URLS.gamma].sort());
      assert.equal(String(link("alpha").independent), "0");
      assert.equal(link("alpha").evidence_id, null);
      assert.ok(findingVersion() > prevFinding);
      prevFinding = findingVersion();

      // (6) source id changed with the same canonical URL/body/params: the
      // fresh read is a different source identity, so no record is accepted
      // and W08 is not updated. No publish/handoff.
      await controlTest(controlPort, "POST", "/source-metadata", { metadata: {
        sourceId: "pub-someone-else", publisher: "alpha.example", role: "publisher", roleScope: [],
        originFamily: ORIGINS[0], lineage: "original", sourceType: "page", identityVerified: true,
      } });
      await nextDay();
      segment = await runOpening("c5-id");
      assertDiscarded(segment, "source id change");
      assert.equal(attempts(), 2);
      assert.equal(record("alpha").role, "unknown", "a different sourceId is not accepted as the known source");
      assert.equal(claimStatus(), "support");
      assert.deepEqual(currentUrls(), [URLS.beta, URLS.gamma].sort());
      assert.equal(findingVersion(), prevFinding, "no W08 recompute from a rejected source identity");

      // (7) canonical address changed while the body/id/params stay the same:
      // the fresh read reports a different final URL, so the known version is
      // rejected (canonical_mismatch) before any record/evidence acceptance.
      await controlTest(controlPort, "POST", "/source-metadata", {
        metadata: null, canonicalUrl: URLS.alpha + "/moved",
      });
      await nextDay();
      segment = await runOpening("c6-url");
      assertDiscarded(segment, "canonical url change");
      assert.equal(attempts(), 2);
      assert.equal(record("alpha").role, "unknown", "the moved address is not accepted for the known URL");
      assert.equal(claimStatus(), "support");
      assert.equal(findingVersion(), prevFinding, "no W08 recompute from a canonical mismatch");
      await controlTest(controlPort, "POST", "/source-metadata", { canonicalUrl: null });

      // (8) body changed (synthetic variant 1) with the normal registry
      // metadata: discard; W08 accepts the fresh complete body version and
      // recomputes alpha back to an independent current family.
      await controlTest(controlPort, "POST", "/source-variant", { variant: 1 });
      await nextDay();
      segment = await runOpening("c7-body");
      assertDiscarded(segment, "body change");
      assert.equal(attempts(), 2);
      const version1 = record("alpha").version;
      assert.notEqual(version1, version0.alpha, "the changed body has a new substantive version");
      assert.equal(record("alpha").publisher, "alpha.example");
      assert.equal(record("alpha").role, "publisher");
      assert.equal(record("alpha").originFamily, ORIGINS[0]);
      assert.equal(claimStatus(), "support");
      assert.deepEqual(currentUrls(), Object.values(URLS).sort(), "alpha is valid again as its own independent family");
      assert.equal(String(link("alpha").independent), "1");
      assert.ok(link("alpha").evidence_id, "fresh evidence for the changed body is current");
      assert.ok(findingVersion() > prevFinding);
      prevFinding = findingVersion();

      // (9) restore the original body (variant 0): the known version differs,
      // so this draft is discarded and W08 recomputes to the original version.
      await controlTest(controlPort, "POST", "/source-variant", { variant: 0 });
      addLive("c8-restore", ["alpha"], [[{ kind: "evidence", id: betaEvidence }]]);
      await nextDay();
      segment = await runOpening("c8-restore");
      assertDiscarded(segment, "body restore");
      assert.equal(attempts(), 2);
      assert.equal(record("alpha").version, version0.alpha);
      assert.equal(claimStatus(), "support");
      assert.deepEqual(currentUrls(), Object.values(URLS).sort());
      assert.ok(findingVersion() > prevFinding);
      prevFinding = findingVersion();

      // (10) unchanged valid source again publishes once; the earlier
      // negative drafts never caused a handoff and are not retried.
      addLive("c9-again", ["alpha"], [[{ kind: "evidence", id: betaEvidence }]]);
      await nextDay();
      segment = await runOpening("c9-again");
      assert.ok(segment.includes("lulu:openings-say"), segment.slice(-2500));
      assert.ok(segment.includes("lulu:publication-published"), "unchanged valid source publishes again: " + segment.slice(-2500));
      assert.equal(attempts(), 3, "three published attempts in total (initial, independent revised, final unchanged)");
      assert.equal(claimStatus(), "support");
      assert.deepEqual(currentUrls(), Object.values(URLS).sort());
      assert.equal(findingVersion(), prevFinding, "an unchanged valid recheck does not churn W08");

      // The negative variants left no publication attempt metadata behind:
      // attempts are exactly the three positive publishes.
      const attemptRows = db.all("SELECT delivery_requested, external_requested FROM publication_attempt_meta");
      assert.equal(attemptRows.length, 3);
      assert.ok(attemptRows.every((row) => Number(row.delivery_requested) === 0 && Number(row.external_requested) === 0),
        "production main-session-only path; no external delivery requested");
      db.close();
      await client?.stopAndWait();
      client = undefined;
      t.diagnostic("E2 F-source: unchanged published once; changed publisher/duty/provenance/identity/id/url/body "
        + "discarded before handoff; W08 recomputed; remaining independent evidence published a revised positive");
    } finally {
      try { await client?.stopAndWait(); } catch { /* closed */ }
      try { await host?.close(); } catch { /* closed */ }
      try { model?.close(); } catch { /* closed */ }
      await rm(dir, { recursive: true, force: true });
    }
  });
