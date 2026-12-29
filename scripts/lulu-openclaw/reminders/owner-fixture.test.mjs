import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import test from "node:test";
import { checkSavedReminder, watchLuluService } from "./owner-fixture.mjs";

const active = { id: "lulu", enabled: true, runtime: { state: "active" } };
function fixture(t) {
  const child = { stdout: new PassThrough(), stderr: new PassThrough() };
  t.after(() => { child.stdout.destroy(); child.stderr.destroy(); });
  const check = watchLuluService(child);
  return {
    ...child,
    ready: (plugins = [active]) => check(async name => {
      assert.equal(name, "plugins.list");
      return { plugins };
    }, new AbortController().signal, 0),
  };
}

test("a healthy endpoint or a ready log alone cannot admit an absent or inactive plugin", async t => {
  const process = fixture(t);
  process.stdout.write("lulu:ready:initiative\n");
  for (const plugins of [[], [{ ...active, id: "other" }], [{ ...active, enabled: false }],
    [{ id: "lulu", enabled: true }], [{ ...active, runtime: { state: "failed" } }]]) {
    await assert.rejects(process.ready(plugins), /plugin is not active/);
  }
});

test("both starts require the initiative service from that specific process", async t => {
  const first = fixture(t);
  first.stdout.write("lulu:ready:ini");
  first.stdout.write("tiative\n");
  await first.ready();
  const restarted = fixture(t);
  restarted.stderr.write("lulu:ready:chat\n");
  await assert.rejects(restarted.ready(), /service has not reported ready/);
  restarted.stderr.write("[plugin] lulu:ready:initiative\n");
  await restarted.ready();
});

test("a registered job must include an empty tool grant and a fresh UUID marker instead of owner text", () => {
  const body = "喝水";
  const saved = { id: "job", name: body, sessionTarget: "main",
    payload: { kind: "systemEvent", toolsAllow: [], text: "LULU_NOTICE_" + randomUUID() } };
  checkSavedReminder(saved, body);
  for (const patch of [{ text: body }, { text: "LULU_NOTICE_fake" }, { text: saved.payload.text + " " + body },
    { text: "LULU_NOTICE_00000000-0000-0000-0000-000000000000" }, { text: undefined },
    { toolsAllow: undefined }, { toolsAllow: ["memory_get"] }, { kind: "agentTurn" }]) {
    assert.throws(() => checkSavedReminder({ ...saved, payload: { ...saved.payload, ...patch } }, body));
  }
  assert.throws(() => checkSavedReminder({ ...saved, delivery: { mode: "announce" } }, body));
});
