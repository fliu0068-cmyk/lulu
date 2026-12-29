import { strict as assert } from "node:assert";
import { linkSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { grantFolder, openPdfNode } from "../pdf.mjs";
import { command } from "../profile.mjs";
import { fakeConnection, fixture, until } from "./fixture.mjs";

async function setup(t, onApprove = async () => true) {
  const profile = fixture(t);
  const root = join(profile.dir, "papers");
  mkdirSync(root);
  writeFileSync(join(root, "北极星研究.pdf"), "not-for-the-network");
  const nodeId = profile.node.deviceId;
  const grant = await grantFolder(root);
  const host = fakeConnection(() => ({}));
  const approvals = [];
  const node = openPdfNode(profile, grant, (query, signal) => {
    approvals.push(query);
    return onApprove(query, signal);
  }, () => {}, host.factory);
  node.start();
  t.after(() => node.revoke());
  const invoke = (id, extra = {}) => host.event("node.invoke.request", {
    id, nodeId, command, sessionKey: profile.sessionKey, paramsJSON: '{"query":"北极星"}', ...extra,
  });
  async function result(id) {
    const find = () => host.calls.find(c => c.params.id === id);
    await until(find);
    assert.equal(find().method, "node.invoke.result");
    return find().params;
  }
  return { nodeId, root, node, host, profile, invoke, result, approvals };
}

test("a selected folder returns matching PDF names only, excluding links, bytes and subfolders", async t => {
  const { root, nodeId, invoke, result, approvals, profile } = await setup(t);
  const other = join(profile.dir, "北极星外部.pdf");
  writeFileSync(other, "private");
  symlinkSync(other, join(root, "北极星软链.pdf"));
  linkSync(other, join(root, "北极星硬链.pdf"));
  writeFileSync(join(root, ".北极星.pdf"), "private");
  writeFileSync(join(root, "北极星脚注.txt"), "private");
  writeFileSync(join(root, "北极星\n新行.pdf"), "private");
  mkdirSync(join(root, "more"));
  writeFileSync(join(root, "more", "北极星深层.pdf"), "private");
  invoke("accepted");
  assert.deepEqual(await result("accepted"),
    { id: "accepted", nodeId, ok: true, payload: { names: ["北极星研究.pdf"], truncated: false } });
  invoke("accepted");
  assert.deepEqual(approvals, ["北极星"]);
  await assert.rejects(grantFolder("/"));
  await assert.rejects(grantFolder(join(root, "北极星研究.pdf")));
  const folderLink = join(profile.dir, "folder-link");
  symlinkSync(root, folderLink);
  await assert.rejects(grantFolder(folderLink));
});

test("the node declines unrelated routes, unsupported commands, paths and extra arguments before prompting", async t => {
  const { invoke, result, approvals, host } = await setup(t);
  for (const [index, extra] of [
    { command: "unrelated" }, { sessionKey: "agent:other:main" }, { sessionKey: undefined },
    { paramsJSON: '{"query":"../paper"}' }, { paramsJSON: '{"query":"paper","directory":"other"}' },
    { paramsJSON: '{"query":".."}' }, { paramsJSON: '{"query":"x"}' }, { paramsJSON: '{not-json' },
    { paramsJSON: '{"query":"a\\nb"}' }, { paramsJSON: '{"query":"音／频"}' },
  ].entries()) {
    invoke(String(index), extra);
    assert.equal((await result(String(index))).ok, false);
  }
  assert.deepEqual(approvals, []);
  const count = host.calls.length;
  invoke("wrong-node", { nodeId: "other" });
  assert.equal(host.calls.length, count);
});

test("denial and a changed folder cannot disclose a stale listing", async t => {
  const denied = await setup(t, async () => false);
  denied.invoke("denied");
  assert.equal((await denied.result("denied")).error.code, "DENIED");
  const { root, invoke, result, host, approvals } = await setup(t);
  renameSync(root, root + "-retired");
  mkdirSync(root);
  writeFileSync(join(root, "北极星替换.pdf"), "private");
  invoke("replaced");
  assert.equal((await result("replaced")).error.code, "UNAVAILABLE");
  renameSync(root, root + "-untrusted");
  renameSync(root + "-retired", root);
  invoke("restored");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(approvals.length, 1);
  assert.equal(host.calls.length, 1);
});

test("caller cancellation, timeout and concurrent work do not release a directory grant", async t => {
  const { nodeId, host, invoke, result, approvals } = await setup(t, () => new Promise(() => {}));
  invoke("blocked");
  invoke("busy");
  assert.equal((await result("busy")).error.code, "BUSY");
  host.event("node.invoke.cancel", { invokeId: "blocked", nodeId });
  assert.equal((await result("blocked")).error.code, "CANCELLED");
  invoke("timeout", { timeoutMs: 12 });
  assert.equal((await result("timeout")).error.code, "CANCELLED");
  assert.deepEqual(approvals, ["北极星", "北极星"]);
});

test("disconnect or revoke during confirmation invalidates even a late positive answer", async t => {
  for (const disconnect of [false, true]) {
    let pending;
    const decision = Promise.withResolvers();
    const { host, invoke, node } = await setup(t, (_, signal) => {
      pending = signal;
      return decision.promise;
    });
    invoke("first");
    if (disconnect) host.callbacks.onClose();
    else await node.revoke();
    assert.equal(pending.aborted, true);
    decision.resolve(true);
    invoke("after");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(host.calls, []);
  }
});

test("the result reports truncation instead of silently presenting a complete inventory", async t => {
  const { root, invoke, result } = await setup(t);
  for (let i = 0; i < 15; i++) writeFileSync(join(root, "北极星" + i + ".PDF"), "");
  invoke("limit");
  const { payload } = await result("limit");
  assert.equal(payload.names.length, 12);
  assert.equal(payload.truncated, true);
});
