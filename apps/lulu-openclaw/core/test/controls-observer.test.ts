import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ControlBook, LayerStore } from "../index.ts";
import { configureBudget, ensureBudget } from "../budget/index.ts";

const DAY = 86_400_000;
const MINUTE = 60_000;
const EPOCH = Date.parse("2027-01-04T02:00:00.000Z"); // F0: 10:00 Asia/Shanghai

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

interface ObserverLike {
  admit(input: { source: "pet"; sessionId: string; runId: string; messageId: string; text: string }): void;
  complete(runId: string, anchor: { sessionId: string; entryId: string }): void;
  snapshot(): { scopeRef: string; bindingEpoch: string; file: string; counts: { applied: number } };
  shutdown(): void;
}

type ObserverCtor = new (
  config: unknown, host: unknown, options: unknown,
) => ObserverLike;

const catalog = {
  targets: [{ id: "A", label: "摄影器材周报" }, { id: "B" }, { id: "C" }],
  globalTargets: ["global_all"], newSlots: [],
};

async function loadObserver(t: { skip: (message?: string) => void }): Promise<ObserverCtor | null> {
  try {
    const mod = await import("../../src/observation/controller.ts") as { Layer10Observer: ObserverCtor };
    return mod.Layer10Observer;
  } catch {
    t.skip("lulu-openclaw runtime dependencies are not installed in this environment");
    return null;
  }
}

function makeHost(clock: { at: number }, directory: string, handler: (events: { event: string; text: string }[]) => Record<string, unknown>) {
  const jobs = new Map<string, { job: { run: () => void | Promise<void> }; dueAt: number }>();
  const logs: string[] = [];
  const now = () => clock.at;
  const host = {
    directory, now, signal: new AbortController().signal, log: (event: string) => { logs.push(event); },
    schedule: (job: { id: string; delayMs?: number; atMs?: number; run: () => void | Promise<void> }) => {
      const delay = job.delayMs ?? Math.max(0, (job.atMs ?? now()) - now());
      jobs.set(job.id, { job, dueAt: now() + delay });
    },
    model: async (prompt: string) => {
      const request = JSON.parse(prompt.split("\n").at(-1)!) as { events: { event: string; text: string }[] };
      return handler(request.events);
    },
  };
  async function runDue() {
    for (let guard = 0; guard < 40; guard++) {
      let next: [string, { job: { run: () => void | Promise<void> }; dueAt: number }] | undefined;
      for (const entry of jobs) {
        if (entry[1].dueAt > now()) continue;
        if (!next || entry[1].dueAt < next[1].dueAt || (entry[1].dueAt === next[1].dueAt && entry[0] < next[0])) {
          next = entry;
        }
      }
      if (!next) return;
      jobs.delete(next[0]);
      await next[1].job.run();
    }
    throw Error("runDue did not settle");
  }
  return { host, jobs, logs, runDue, now };
}

function tempFile(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), "lulu-controls-observer-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, file: join(directory, "layer10.db") };
}

test("IR-05.b end-to-end in the opt-in observer: m11 creates only A's scoped hold, B/C and R continue", async (t) => {
  const Observer = await loadObserver(t);
  if (!Observer) return;
  const { directory, file } = tempFile(t);
  const clock = { at: EPOCH };
  const seeded = LayerStore.open({
    file, scopeRef: "scope", bindingEpoch: "b", create: true, now: () => clock.at,
  });
  // Use the same scope/binding the observer derives for this synthetic owner.
  seeded.close();
  rmSync(file, { force: true });

  const ownerId = "owner-jia";
  const deviceId = "pet-device";
  const scopeRef = "lulu.scope." + sha(JSON.stringify([ownerId])).slice(0, 32);
  const bindingEpoch = "b." + sha(JSON.stringify([ownerId, deviceId, null, null, null])).slice(0, 32);
  const store = LayerStore.open({ file, scopeRef, bindingEpoch, create: true, now: () => clock.at });
  const book = new ControlBook(store, { now: () => clock.at });
  for (const target of ["A", "B", "C"]) {
    const grant = book.grant({
      target, purpose: "opening", evidence: { eventId: "seed:" + target, quote: "授权 " + target },
      expiresAt: clock.at + 45 * DAY,
    });
    assert.equal(grant.result, "applied");
  }
  // This test advances the virtual clock by 30 days across an observer
  // restart. Observation now reserves a W04 observation_model unit, so the
  // W04 clock-trust threshold must cover that deliberate test jump.
  store.transaction((tx) => {
    ensureBudget(tx, { timeZone: "Asia/Shanghai" });
    configureBudget(tx, { maxClockAdvanceMs: 31 * DAY });
  });
  store.close();

  const reminders = [{ id: "R", dueAt: clock.at + 5 * MINUTE, delivered: 0 }];
  const tickReminders = () => {
    for (const reminder of reminders) if (!reminder.delivered && clock.at >= reminder.dueAt) reminder.delivered++;
  };
  const host = makeHost(clock, directory, (events) => ({
    format: "observation.v1",
    items: events.map((event) => ({
      event: event.event, controls: [], interests: [], feedback: [], amends: [],
      unresolved: event.text === "别了"
        ? [{ targets: ["A"], purpose: "opening", quote: "别了", reason: "direction" }]
        : [],
    })),
  }));
  const config = { ownerId, deviceId, sessionKey: "agent:main:main" };
  const options = { file, create: false, catalog };
  let observer = new Observer(config, host.host, options);
  observer.admit({ source: "pet", sessionId: "session", runId: "run-m11", messageId: "m11", text: "别了" });
  observer.complete("run-m11", { sessionId: "session", entryId: "entry-m11" });
  clock.at += 1_600;
  await host.runDue();
  const snapshot = observer.snapshot();
  assert.equal(snapshot.counts.applied, 1);
  observer.shutdown();

  const readOnly = LayerStore.open({
    file, scopeRef: snapshot.scopeRef, bindingEpoch: snapshot.bindingEpoch, readOnly: true, now: () => clock.at,
  });
  t.after(() => { try { readOnly.close(); } catch { /* closed */ } });
  let controls = new ControlBook(readOnly, { now: () => clock.at });
  assert.equal(readOnly.inboundEvents()[0]!.status, "applied");
  assert.equal(readOnly.holds().filter((hold) => hold.state === "active").length, 1);
  assert.equal(controls.evaluate({ target: "A", purpose: "opening", now: clock.at }).reason, "hold:unresolved:direction");
  assert.equal(controls.evaluate({ target: "B", purpose: "opening", now: clock.at }).allowed, true);
  assert.equal(controls.evaluate({ target: "C", purpose: "opening", now: clock.at }).allowed, true);
  assert.equal(controls.restrictions().length, 0, "the ambiguity did not become a global wait or a stop");
  clock.at = EPOCH + 5 * MINUTE;
  tickReminders();
  assert.equal(reminders[0]!.delivered, 1, "the independent reminder still ran");
  readOnly.close();

  // Virtual 30-day advance and restart: the hold remains, B/C remain usable.
  clock.at = EPOCH + 30 * DAY;
  observer = new Observer(config, host.host, options);
  observer.shutdown();
  const restarted = LayerStore.open({
    file, scopeRef: snapshot.scopeRef, bindingEpoch: snapshot.bindingEpoch, readOnly: true, now: () => clock.at,
  });
  t.after(() => { try { restarted.close(); } catch { /* closed */ } });
  controls = new ControlBook(restarted, { now: () => clock.at });
  assert.equal(controls.evaluate({ target: "A", purpose: "opening", now: clock.at }).reason, "hold:unresolved:direction");
  assert.equal(controls.evaluate({ target: "B", purpose: "opening", now: clock.at }).allowed, true);
  assert.equal(controls.evaluate({ target: "C", purpose: "opening", now: clock.at }).allowed, true);
  restarted.close();

  // A new direct reply is still admitted and observed.
  observer = new Observer(config, host.host, options);
  observer.admit({ source: "pet", sessionId: "session", runId: "run-m12", messageId: "m12", text: "今天问个问题" });
  observer.complete("run-m12", { sessionId: "session", entryId: "entry-m12" });
  clock.at += 1_600;
  await host.runDue();
  assert.equal(observer.snapshot().counts.applied, 1, "the restarted observer applied the new reply");
  observer.shutdown();
});

test("P03.e end-to-end in the opt-in observer: a verified stop takes effect only for its purpose", async (t) => {
  const Observer = await loadObserver(t);
  if (!Observer) return;
  const { directory, file } = tempFile(t);
  const clock = { at: EPOCH };
  const ownerId = "owner-jia";
  const deviceId = "pet-device";
  const scopeRef = "lulu.scope." + sha(JSON.stringify([ownerId])).slice(0, 32);
  const bindingEpoch = "b." + sha(JSON.stringify([ownerId, deviceId, null, null, null])).slice(0, 32);
  const store = LayerStore.open({ file, scopeRef, bindingEpoch, create: true, now: () => clock.at });
  const book = new ControlBook(store, { now: () => clock.at });
  for (const [target, purpose] of [["A", "opening"], ["A", "research"], ["B", "opening"]] as const) {
    assert.equal(book.grant({
      target, purpose, evidence: { eventId: "seed:" + target + ":" + purpose, quote: "授权 " + target },
      expiresAt: clock.at + 45 * DAY,
    }).result, "applied");
  }
  store.close();
  const host = makeHost(clock, directory, (events) => ({
    format: "observation.v1",
    items: events.map((event) => ({
      event: event.event,
      controls: event.text === "以后别推器材周报"
        ? [{ kind: "stop", target: "A", purpose: "opening", quote: "以后别推器材周报" }]
        : [],
      interests: [], feedback: [], amends: [], unresolved: [],
    })),
  }));
  const observer = new Observer(
    { ownerId, deviceId, sessionKey: "agent:main:main" }, host.host, { file, create: false, catalog },
  );
  observer.admit({ source: "pet", sessionId: "session", runId: "run-stop", messageId: "m11", text: "以后别推器材周报" });
  observer.complete("run-stop", { sessionId: "session", entryId: "entry-stop" });
  clock.at += 1_600;
  await host.runDue();
  const snapshot = observer.snapshot();
  assert.equal(snapshot.counts.applied, 1);
  const readOnly = LayerStore.open({
    file, scopeRef: snapshot.scopeRef, bindingEpoch: snapshot.bindingEpoch, readOnly: true, now: () => clock.at,
  });
  t.after(() => { try { readOnly.close(); } catch { /* closed */ } });
  const controls = new ControlBook(readOnly, { now: () => clock.at });
  assert.equal(controls.evaluate({ target: "A", purpose: "opening", now: clock.at }).reason, "restricted:stop");
  assert.equal(controls.evaluate({ target: "A", purpose: "research", now: clock.at }).allowed, true,
    "stopping the push does not delete independently granted research");
  assert.equal(controls.evaluate({ target: "B", purpose: "opening", now: clock.at }).allowed, true);
  assert.equal(controls.restrictions().filter((row) => row.state === "active").length, 1);
  assert.equal(controls.grants().find((row) => row.targetId === "A" && row.purpose === "research")?.state, "active");
  assert.equal(controls.grants().find((row) => row.targetId === "A" && row.purpose === "opening")?.state, "revoked");
  // W02's inert audit hold is still present for compatibility.
  assert.equal(readOnly.holds().some((hold) => hold.reason === "verified_control:stop" && hold.state === "active"), true);
  observer.shutdown();
});
