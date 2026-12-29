import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import type { Host, Original } from "../index.ts";
import { example, first, hour, privateFile, scope, start, watch } from "./support.ts";

function deferred<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { release = resolve; });
  return { promise, release };
}

test("an immediate stop aborts a pending read, even if the provider ignores the signal", async (t) => {
  const { engine, host, sent, control, source } = example(t);
  engine.observe(first, [watch]);
  const entered = deferred<AbortSignal>();
  const result = deferred<Original>();
  const run = engine.cycle({
    ...host, research: (_, signal) => { entered.release(signal); return result.promise; },
  });
  const signal = await entered.promise;
  control("stop");
  assert.equal(signal.aborted, true);
  assert.equal(await run, "cancelled");
  result.release(source());
  assert.equal(engine.list()[0]!.state, "stopped");
  assert.deepEqual(sent, []);
  assert.deepEqual(engine.receipts(), []);
});

test("an independent connection sees the lease and can still stop the selected topic", async (t) => {
  const { engine, host, source, open, sent, clock } = example(t, {}, privateFile(t));
  const second = open();
  engine.observe(first, [watch]);
  const entered = deferred<void>();
  const result = deferred<Original>();
  const run = engine.cycle({
    ...host, recheck: () => { entered.release(); return result.promise; },
  });
  await entered.promise;
  assert.equal(await engine.cycle(host), "deferred");
  assert.equal(await second.cycle(host), "deferred");
  const turn = { ...first, at: clock.at, id: "stop", text: "别跟踪可解释性" };
  second.observe(turn, [{ action: "stop", topic: watch.topic, excerpt: turn.text }]);
  result.release(source());
  assert.equal(await run, "changed");
  assert.deepEqual(sent, []);
  assert.deepEqual(engine.receipts(), []);
});

test("automatic cancellation is bounded even when a host ignores abort", async (t) => {
  const { engine, host, clock } = example(t, { timeoutMs: 40 });
  engine.observe(first, [watch]);
  let attempts = 0;
  const run: Host = {
    ...host, research: () => { attempts++; return new Promise<Original>(() => {}); },
  };
  assert.equal(await engine.cycle(run), "cancelled");
  assert.equal(attempts, 1);
  assert.equal(await engine.cycle(run), "idle");
  clock.at += hour;
  assert.equal(await engine.cycle(host), "accepted");
});

test("a failed model decision consumes one review, grants nothing and never retries in that cycle", async (t) => {
  const { engine, host, sent } = example(t);
  engine.observe(first, [watch]);
  let requests = 0;
  const failing: Host = { ...host, decide: () => { requests++; throw Error("offline"); } };
  assert.equal(await engine.cycle(failing), "failed");
  assert.equal(await engine.cycle(failing), "idle");
  assert.equal(requests, 1);
  assert.deepEqual(sent, []);
  assert.deepEqual(engine.receipts(), []);
});

test("a missing acknowledgment does not make the same edition eligible again", async (t) => {
  const { engine, host, open, clock } = example(t, { cooldownMs: 0 }, privateFile(t));
  engine.observe(first, [watch]);
  const sent: string[] = [];
  const uncertain: Host = {
    ...host, publish: ({ id }) => { sent.push(id); throw Error("lost response"); },
  };
  assert.equal(await engine.cycle(uncertain), "unknown");
  engine.close();
  clock.at += hour;
  const next = open();
  assert.equal(await next.cycle(uncertain), "skipped");
  assert.equal(next.receipts()[0]!.id, sent[0]);
  assert.equal(next.receipts()[0]!.receipt, "unknown");
  assert.equal(next.lastOpening(), undefined);
  assert.equal(sent.length, 1);
});

test("a definitive rejection is separate from a missing acknowledgment", async (t) => {
  const { engine, host } = example(t);
  engine.observe(first, [{ ...watch, action: "followup" }]);
  assert.equal(await engine.cycle({ ...host, publish: () => "rejected" }), "rejected");
  assert.equal(engine.lastOpening(), undefined);
  assert.equal(engine.receipts()[0]?.receipt, "rejected");
  assert.equal(engine.list()[0]?.state, "resolved");
});

test("a process exit inside publish leaves a durable claim and no invented receipt", async (t) => {
  const file = privateFile(t);
  const entry = new URL("../index.ts", import.meta.url).href;
  const options = { ...scope, file };
  const script = `
    import { Initiative } from ${JSON.stringify(entry)};
    const engine = new Initiative({ ...${JSON.stringify(options)}, now: () => ${start + hour} });
    engine.observe(${JSON.stringify(first)}, [${JSON.stringify(watch)}]);
    const original = {
      url: "https://publisher.example/paper/42", version: "v2", title: "研究进展",
      excerpt: "论文已发布第二版", fetchedAt: ${start + hour}
    };
    await engine.cycle({
      attention: () => "idle", research: () => original, recheck: () => original,
      decide: () => ({ action: "say", text: "论文有新版" }),
      publish: () => process.exit(88)
    });
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-"], {
    input: script, encoding: "utf8", timeout: 8_000,
  });
  assert.equal(child.status, 88, child.stderr);
  const { engine, host, clock, sent } = example(t, {}, file);
  assert.equal(engine.receipts().length, 1);
  assert.equal(engine.receipts()[0]?.receipt, "unknown");
  assert.equal(engine.lastOpening(), undefined);
  clock.at += 4 * hour;
  assert.equal(await engine.cycle(host), "skipped");
  assert.deepEqual(sent, []);
});

test("host mutations during delivery cannot restore a forgotten opening", async (t) => {
  const { engine, control, host, open } = example(t, {}, privateFile(t));
  engine.observe(first, [watch]);
  const delivery: Host = {
    ...host,
    publish: () => { control("forget"); return "accepted"; },
  };
  assert.equal(await engine.cycle(delivery), "unknown");
  engine.close();
  const next = open();
  assert.equal(next.lastOpening(), undefined);
  assert.deepEqual(next.list(), []);
  assert.equal(next.receipts()[0]?.receipt, "unknown");
});
