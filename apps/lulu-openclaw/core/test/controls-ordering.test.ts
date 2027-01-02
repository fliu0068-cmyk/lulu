import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ControlBook, REMINDER_PURPOSE, applyObservationControls,
  type ControlProposalInput, type ControlPurpose,
} from "../index.ts";
import { newStore, bindingEpoch, scopeRef } from "./store-support.ts";

const DAY = 86_400_000;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const catalog = {
  targets: [{ id: "A" }, { id: "B" }, { id: "C" }], globalTargets: ["global_all"], newSlots: [],
};

function seed(book: ControlBook, now: () => number, target: string, purpose: ControlPurpose) {
  const result = book.grant({
    target, purpose,
    evidence: { eventId: "seed:" + target + ":" + purpose, quote: "授权 " + target },
    expiresAt: now() + 45 * DAY,
  });
  assert.equal(result.result, "applied");
}

test("P02.b: all six completion orders end A active, B stopped, C once; a late duplicate cannot revive an old decision", (t) => {
  const orders = ["123", "132", "213", "231", "312", "321"];
  for (const order of orders) {
    const env = newStore(t);
    const { store, clock, now } = env;
    const book = new ControlBook(store, { now });
    seed(book, now, "A", "opening");
    seed(book, now, "B", "opening");
    seed(book, now, "C", "opening");

    const texts: Record<string, string> = {
      m11: "先暂停器材周报", m12: "以后别发展讯，器材周报继续", m13: "继续关注跑步",
    };
    const events: Record<string, string> = {};
    for (const id of ["m11", "m12", "m13"]) {
      const reg = store.registerInbound({
        sourceNamespace: "pet", sourceMessageId: id, contentFingerprint: sha(texts[id]!), receivedAt: clock.at,
      });
      assert.equal(reg.outcome, "applied");
      assert.ok(reg.event);
      const ready = store.setInboundStatus(reg.event.id, reg.event.revision, "ready");
      assert.equal(ready.outcome, "applied");
      events[id] = reg.event.id;
    }
    const proposals: Record<string, ControlProposalInput[]> = {
      m11: [{ kind: "pause", target: "A", purpose: "opening", quote: "先暂停器材周报" }],
      m12: [
        { kind: "stop", target: "B", purpose: "opening", quote: "以后别发展讯" },
        { kind: "resume", target: "A", purpose: "opening", quote: "器材周报继续" },
      ],
      m13: [{ kind: "followup", target: "C", purpose: "opening", quote: "继续关注跑步" }],
    };
    for (const digit of order) {
      const id = "m1" + digit;
      const submitted = book.submitResult({
        incidentId: "incident." + id, eventId: events[id]!, controls: proposals[id], catalog,
      });
      assert.ok(["applied", "held", "applied_earlier"].includes(submitted.outcome), submitted.outcome);
      const pending = store.inboundEvents().some((event) => event.status !== "applied");
      if (pending) {
        assert.equal(book.evaluate({ target: "A", purpose: "opening", now: clock.at }).allowed, false,
          "an unverified control is never bypassed in an intermediate state");
        assert.equal(book.evaluate({ target: "B", purpose: "opening", now: clock.at }).reason, "pending_input");
      }
    }
    assert.deepEqual(book.drainPending(), [], "all queued results were drained once earlier inputs committed");
    assert.deepEqual(store.inboundEvents().map((event) => event.status), ["applied", "applied", "applied"]);
    assert.equal(book.evaluate({ target: "A", purpose: "opening", now: clock.at }).allowed, true);
    assert.equal(book.evaluate({ target: "B", purpose: "opening", now: clock.at }).reason, "restricted:stop");
    assert.equal(book.subscriptions().filter((row) => row.targetId === "C" && row.kind === "followup").length, 1);
    assert.equal(book.log().filter((row) => row.action === "followup" && row.result === "applied").length, 1,
      "C's single contribution is recorded once");
    assert.equal(book.log().filter((row) => row.action === "resume" && row.result === "applied").length, 1);

    // A late copy of the first result changes nothing.
    const late = book.submitResult({
      incidentId: "incident.m11", eventId: events.m11!, controls: proposals.m11, catalog,
    });
    assert.equal(late.outcome, "duplicate");
    assert.equal(book.evaluate({ target: "A", purpose: "opening", now: clock.at }).allowed, true);
    assert.equal(book.evaluate({ target: "B", purpose: "opening", now: clock.at }).reason, "restricted:stop");
    const subscriptionsBefore = book.subscriptions().length;
    const logsBefore = book.log().length;
    assert.equal(book.submitResult({
      incidentId: "incident.m11", eventId: events.m11!, controls: proposals.m11, catalog,
    }).outcome, "duplicate");
    assert.equal(book.subscriptions().length, subscriptionsBefore);
    assert.equal(book.log().length, logsBefore);
  }
});

test("P02.d: exits before, during and after the local hold leave only the original protection or the committed hold", (t) => {
  const indexUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "index.ts")).href;
  const windowScript = [
    "import { LayerStore, ControlBook, applyObservationControls } from " + JSON.stringify(indexUrl) + ";",
    "const store = LayerStore.open({ file: process.env.FILE, scopeRef: process.env.SCOPE, bindingEpoch: process.env.BIND, now: () => Number(process.env.NOW) });",
    "const book = new ControlBook(store, { now: () => Number(process.env.NOW) });",
    "const event = store.inboundEvents()[0];",
    "const catalog = { targets: [{id:'A'},{id:'B'},{id:'C'}], globalTargets: [], newSlots: [] };",
    "const mode = process.env.MODE;",
    "if (mode === 'before-hold') {",
    "  store.commitObservation({ incidentId: 'incident.m11', inboundIds: [event.id], apply: () => { process.exit(8); } });",
    "} else if (mode === 'after-hold') {",
    "  store.commitObservation({ incidentId: 'incident.m11', inboundIds: [event.id], apply: (tx) => {",
    "    applyObservationControls(tx, { incidentId: 'incident.m11', eventId: event.id, inputSeq: event.inputSeq, receivedAt: event.receivedAt, text: '别了', catalog, unresolved: [{ targets: ['A'], purpose: 'opening', quote: '别了', reason: 'direction' }] });",
    "    process.exit(9);",
    "  } });",
    "} else {",
    "  const result = store.commitObservation({ incidentId: 'incident.m11', inboundIds: [event.id], apply: (tx) => {",
    "    applyObservationControls(tx, { incidentId: 'incident.m11', eventId: event.id, inputSeq: event.inputSeq, receivedAt: event.receivedAt, text: '别了', catalog, unresolved: [{ targets: ['A'], purpose: 'opening', quote: '别了', reason: 'direction' }] });",
    "  } });",
    "  process.exit(result.outcome === 'applied' ? 0 : 10);",
    "}",
  ].join("\n");
  for (const mode of ["before-hold", "after-hold", "after-commit"] as const) {
    const env = newStore(t);
    const { store, clock, now, file } = env;
    const book = new ControlBook(store, { now });
    seed(book, now, "A", "opening");
    seed(book, now, "B", "opening");
    seed(book, now, "C", "opening");
    const reg = store.registerInbound({
      sourceNamespace: "pet", sourceMessageId: "m11", contentFingerprint: sha("别了"), receivedAt: clock.at,
    });
    assert.equal(reg.outcome, "applied");
    assert.ok(reg.event);
    store.setInboundStatus(reg.event.id, reg.event.revision, "ready");
    store.close();

    const run = spawnSync(process.execPath, ["--input-type=module", "-e", windowScript], {
      encoding: "utf8",
      env: { ...process.env, FILE: file, SCOPE: scopeRef, BIND: bindingEpoch, NOW: String(clock.at), MODE: mode },
    });
    assert.equal(run.status, mode === "before-hold" ? 8 : mode === "after-hold" ? 9 : 0,
      mode + ": " + run.stderr);
    const reopened = env.open();
    t.after(() => { try { reopened.close(); } catch { /* closed */ } });
    const restarted = new ControlBook(reopened, { now });
    const activeHolds = reopened.holds().filter((hold) => hold.state === "active");
    if (mode === "after-commit") {
      assert.equal(reopened.inboundEvents()[0]!.status, "applied");
      assert.equal(reopened.pendingInputCount(), 0);
      assert.equal(activeHolds.length, 1);
      assert.equal(activeHolds[0]!.targetId, "A");
      assert.equal(activeHolds[0]!.reason, "unresolved:direction");
      assert.equal(restarted.evaluate({ target: "A", purpose: "opening", now: clock.at }).reason, "hold:unresolved:direction");
      assert.equal(restarted.evaluate({ target: "B", purpose: "opening", now: clock.at }).allowed, true);
      assert.equal(restarted.evaluate({ target: "C", purpose: "opening", now: clock.at }).allowed, true);
    } else {
      assert.equal(reopened.inboundEvents()[0]!.status, "ready", mode + ": original generic protection remains");
      assert.equal(reopened.pendingInputCount(), 1);
      assert.equal(activeHolds.length, 0, mode + ": no half-written local hold exists");
      assert.equal(restarted.evaluate({ target: "A", purpose: "opening", now: clock.at }).reason, "pending_input");
      assert.equal(restarted.evaluate({ target: "B", purpose: "opening", now: clock.at }).reason, "pending_input");
      assert.equal(reopened.holds().length, 0);
    }
  }
});

test("the purpose check never lets a reminder path be handled by optional controls", (t) => {
  const env = newStore(t);
  const book = new ControlBook(env.store, { now: env.now });
  seed(book, env.now, "A", "opening");
  const reminders = [{ id: "R", at: env.clock.at + 60_000, delivered: false }];
  const result = book.observe({
    sourceNamespace: "pet", sourceMessageId: "m-rem", contentFingerprint: sha("明早九点提醒我"),
    receivedAt: env.clock.at, text: "明早九点提醒我", incidentId: "inc.rem",
    controls: [{ kind: "followup", target: "R", purpose: REMINDER_PURPOSE as unknown as ControlPurpose, quote: "明早九点提醒我" }],
  });
  assert.equal(result.results[0]!.result, "invalid");
  assert.equal(result.results[0]!.reason, "purpose_not_managed");
  assert.equal(book.subscriptions().some((row) => row.targetId === "R"), false);
  assert.equal(book.restrictions().some((row) => row.targetId === "R"), false);
  assert.equal(reminders[0]!.delivered, false);
  assert.equal(reminders.length, 1);
});
