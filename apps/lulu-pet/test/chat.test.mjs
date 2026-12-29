import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GatewayClientRequestError } from "@openclaw/gateway-client";
import { openChat } from "../chat.mjs";
import { deviceStorage, openReceipts } from "../profile.mjs";
import { fakeConnection, fixture, testGateway, until } from "./fixture.mjs";

test("the pinned SDK restores Weixin history, submits once and receives an opening after reconnect", async t => {
  const host = await testGateway();
  const profile = fixture(t, host.url);
  const { sessionKey, operator } = profile;
  deviceStorage(profile, "operator").storeDeviceAuthToken({
    role: "operator", deviceId: operator.deviceId, token: "isolated-token", scopes: ["operator.read", "operator.write"],
  });
  const states = [];
  const chat = openChat(profile, state => states.push(state));
  try {
    chat.start();
    await until(() => chat.snapshot().status === "online");
    const handshake = host.calls[0].params;
    assert.equal(handshake.role, "operator");
    assert.deepEqual(handshake.scopes, ["operator.read", "operator.write"]);
    assert.equal(handshake.device.id, operator.deviceId);
    assert.equal(handshake.device.nonce, "fixture-nonce");
    assert.deepEqual(handshake.auth, { deviceToken: "isolated-token" });
    assert.deepEqual(chat.snapshot().rows.map(m => m.text), ["微信里的北极星", "记住了。"]);
    assert.equal(await chat.send("从桌宠继续"), "accepted");
    await until(() => chat.snapshot().rows.length === 4 && !chat.snapshot().pending);
    const submission = host.calls.find(c => c.method === "chat.send").params;
    assert.equal(submission.sessionKey, sessionKey);
    assert.equal(submission.deliver, false);
    assert.equal(submission.expectedSessionId, "test-session");
    assert.equal(submission.message, "从桌宠继续");
    assert.ok(submission.idempotencyKey);
    host.disconnect();
    await until(() => chat.snapshot().status === "offline");
    assert.equal(await chat.send("离线消息"), "blocked");
    host.messages.push({ role: "assistant", content: "有一篇新的论文。" });
    await until(() => chat.snapshot().rows.length === 5, 9000);
    assert.equal(chat.snapshot().rows.at(-1).text, "有一篇新的论文。");
    assert.equal(chat.snapshot().unresolved, 0);
    assert.equal(host.calls.filter(c => c.method === "chat.send").length, 1);
    assert.equal(host.calls.filter(c => c.method === "sessions.messages.subscribe").length, 2);
    assert.doesNotMatch(JSON.stringify(states), /isolated-token|PRIVATE KEY|file:\/\//);
  } finally {
    await chat.close();
    await host.close();
  }
});

test("an unacknowledged send survives a restart by ID, without a text copy or resubmission", async t => {
  const profile = fixture(t);
  let id;
  const host = fakeConnection((method, params) => {
    if (method === "chat.send") {
      id = params.idempotencyKey;
      throw Error("socket lost");
    }
    return { sessionKey: profile.sessionKey, messages: [] };
  });
  const chat = openChat(profile, () => {}, host.factory);
  chat.start();
  await until(() => chat.snapshot().status === "online");
  assert.equal(await chat.send("仅用于测试的机密消息"), "unknown");
  assert.equal(chat.snapshot().unresolved, 1);
  await chat.close();
  const saved = readFileSync(join(profile.dir, "inputs.json"), "utf8");
  assert(!saved.includes("仅用于测试的机密消息"));
  let queried;
  const restored = fakeConnection((_method, params) => {
    queried = params.inputRunIds;
    return {
      sessionKey: profile.sessionKey, messages: [{ role: "user", content: "服务器已接收" }],
      inputReceipts: [{ runId: id, state: "consumed" }],
    };
  });
  const again = openChat(profile, () => {}, restored.factory);
  again.start();
  await until(() => again.snapshot().status === "online");
  assert.deepEqual(queried, [id]);
  assert.equal(again.snapshot().unresolved, 0);
  assert.equal(restored.calls.filter(c => c.method === "chat.send").length, 0);
  await again.close();
});

test("unknown Gateway errors keep the same ID through an error event, restart and later receipt", async t => {
  for (const [timing, details] of [
    ["after", undefined], ["before", { reason: "future-admission-outcome" }],
    ["none", { reason: "chat-input-failed" }],
  ]) {
    const profile = fixture(t);
    const { sessionKey } = profile;
    let id;
    const errorEvent = () => host.event("chat", {
      sessionKey, runId: id, state: "error", errorMessage: "private failure detail",
    });
    const host = fakeConnection((method, params) => {
      if (method === "chat.send") {
        id = params.idempotencyKey;
        if (timing === "before") errorEvent();
        throw new GatewayClientRequestError({
          code: "UNAVAILABLE", message: "private failure detail", details, retryable: timing === "none",
        });
      }
      return { sessionKey, messages: [] };
    });
    const chat = openChat(profile, () => {}, host.factory);
    chat.start();
    await until(() => chat.snapshot().status === "online");
    assert.equal(await chat.send("one submission"), "unknown");
    if (timing === "after") errorEvent();
    assert.equal(chat.snapshot().unresolved, 1);
    assert.match(chat.snapshot().note, /待核对/);
    assert.doesNotMatch(chat.snapshot().note, /拒绝|private/);
    assert.deepEqual(openReceipts(profile).pending(), [id]);
    assert.equal(host.calls.filter(c => c.method === "chat.send").length, 1);
    await chat.close();

    let consumed = false;
    const restored = fakeConnection((_method, params) => {
      assert.deepEqual(params.inputRunIds, [id]);
      return { sessionKey, messages: [], inputReceipts: [
        consumed ? { runId: id, state: "consumed", consumedByEventId: "owner-event" }
          : { runId: id, state: "pending", queued: true },
      ] };
    });
    const again = openChat(profile, () => {}, restored.factory);
    again.start();
    await until(() => again.snapshot().status === "online");
    assert.equal(again.snapshot().unresolved, 1);
    consumed = true;
    await again.refresh();
    assert.equal(again.snapshot().unresolved, 0);
    assert.deepEqual(openReceipts(profile).pending(), []);
    assert.equal(restored.calls.some(c => c.method === "chat.send"), false);
    await again.close();
  }
});

test("only a confirmed SDK rejection clears this submission without a history receipt", async t => {
  for (const [code, reason] of [
    ["UNAVAILABLE", "chat-input-failed"], ["INVALID_REQUEST", "chat-request-conflict"],
    ["INVALID_REQUEST", "session-incarnation-changed"],
  ]) {
    const profile = fixture(t);
    const { sessionKey } = profile;
    const host = fakeConnection((method) => {
      if (method === "chat.send") {
        throw new GatewayClientRequestError({ code, details: { reason }, message: "private rejection" });
      }
      return { sessionKey, messages: [] };
    });
    const chat = openChat(profile, () => {}, host.factory);
    chat.start();
    await until(() => chat.snapshot().status === "online");
    assert.equal(await chat.send("one submission"), "rejected");
    assert.match(chat.snapshot().note, /拒绝/);
    assert.equal(chat.snapshot().unresolved, 0);
    assert.deepEqual(openReceipts(profile).pending(), []);
    assert.equal(host.calls.filter(c => c.method === "chat.send").length, 1);
    await chat.close();
  }
});

test("wire-level SDK refusals cannot discard a different unresolved input", async t => {
  const ids = [];
  const host = await testGateway({ rejectSend(runId) {
    ids.push(runId);
    return {
      error: { code: "UNAVAILABLE", message: "private storage failure",
        ...(ids.length === 1 ? {} : { details: { reason: "chat-input-failed" } }) },
      payload: { status: "error", runId: ids.length === 2 ? "another-input" : runId },
    };
  } });
  const profile = fixture(t, host.url);
  deviceStorage(profile, "operator").storeDeviceAuthToken({
    role: "operator", deviceId: profile.operator.deviceId, token: "fixture", scopes: ["operator.read", "operator.write"],
  });
  const chat = openChat(profile, () => {});
  try {
    chat.start();
    await until(() => chat.snapshot().status === "online");
    assert.equal(await chat.send("first"), "unknown");
    assert.equal(await chat.send("second"), "unknown");
    assert.equal(await chat.send("third"), "rejected");
    assert.equal(ids.length, 3);
    assert.deepEqual(openReceipts(profile).pending(), ids.slice(0, 2));
    assert.equal(chat.snapshot().unresolved, 2);
    assert.doesNotMatch(chat.snapshot().note, /private/);
  } finally {
    await chat.close();
    await host.close();
  }
});

test("an early chat error and started acknowledgment alone cannot prove a transcript write", async t => {
  for (const committed of [true, false]) {
    const profile = fixture(t);
    const { sessionKey } = profile;
    const host = fakeConnection((method, params) => {
      if (method !== "chat.send") return { sessionKey, messages: [] };
      const runId = params.idempotencyKey;
      host.event("chat", { sessionKey, runId, state: "error" });
      return { runId, status: "started", ...(committed ? { messageSeq: 1 } : {}) };
    });
    const chat = openChat(profile, () => {}, host.factory);
    chat.start();
    await until(() => chat.snapshot().status === "online");
    assert.equal(await chat.send("once"), committed ? "accepted" : "unknown");
    assert.equal(chat.snapshot().unresolved, committed ? 0 : 1);
    assert.equal(chat.snapshot().pending, false);
    assert.match(chat.snapshot().note, committed ? /失败/ : /待核对/);
    assert.equal(host.calls.filter(c => c.method === "chat.send").length, 1);
    await chat.close();
  }
});

test("a stale history response and another session cannot overwrite the current projection", async t => {
  const profile = fixture(t);
  const previous = Promise.withResolvers();
  let reads = 0;
  const host = fakeConnection(() => {
    reads++;
    if (reads === 1) return previous.promise;
    return { sessionKey: profile.sessionKey, messages: [
      { role: "assistant", content: [{ type: "thinking", text: "internal" }, { type: "text", text: "<b>literal</b>" }] },
      { role: "toolResult", content: "local data" }, { role: "user", content: "hidden", hidden: true },
      { role: "custom", customType: "run-failed-before-reply", content: "sensitive failure" },
    ] };
  });
  const chat = openChat(profile, () => {}, host.factory);
  chat.start();
  await until(() => reads === 1);
  host.callbacks.onClose();
  host.connect();
  await until(() => chat.snapshot().status === "online");
  previous.resolve({ sessionKey: profile.sessionKey, messages: [{ role: "user", content: "old" }] });
  host.event("session.message", { sessionKey: "agent:other:main" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.deepEqual(chat.snapshot().rows.map(row => row.text), ["<b>literal</b>", "主机未能完成这次回答。"]);
  host.callbacks.onGap();
  await until(() => reads === 3);
  await chat.close();
});

test("only a confirmed local run can be cancelled and a host error never submits twice", async t => {
  const profile = fixture(t);
  const { sessionKey } = profile;
  const host = fakeConnection((method, params) => {
    if (method === "chat.send") return { runId: "owned" };
    if (method === "chat.abort") {
      assert.equal(params.runId, "owned");
      assert.equal(params.preserveSideRuns, true);
      return { aborted: true };
    }
    return { sessionKey, messages: [], inFlightRun: { runId: "someone-else" } };
  });
  const chat = openChat(profile, () => {}, host.factory);
  chat.start();
  await until(() => chat.snapshot().status === "online");
  assert.equal(await chat.cancel(), false);
  assert.equal(await chat.send("first"), "accepted");
  assert.equal(await chat.send("second"), "blocked");
  host.event("chat", { sessionKey, runId: "other", state: "final" });
  assert.equal(chat.snapshot().pending, true);
  assert.equal(await chat.cancel(), true);
  assert.equal(chat.snapshot().pending, false);
  await chat.send("another");
  host.event("chat", { sessionKey, runId: "owned", state: "error", errorMessage: "private" });
  assert.match(chat.snapshot().note, /失败/);
  assert.doesNotMatch(JSON.stringify(chat.snapshot()), /private/);
  assert.equal(host.calls.filter(c => c.method === "chat.send").length, 2);
  await chat.close();
});

test("an unexpected route, missing scopes or malformed input cannot submit", async t => {
  const profile = fixture(t);
  const host = fakeConnection(() => ({ sessionKey: "agent:other:main", messages: [] }));
  const chat = openChat(profile, () => {}, host.factory);
  chat.start();
  await until(() => chat.snapshot().status === "stale");
  assert.equal(await chat.send("do not submit"), "blocked");
  host.callbacks.onHelloOk({ auth: { role: "operator", scopes: ["operator.read"] } });
  assert.equal(chat.snapshot().status, "unpaired");
  assert.equal(await chat.send({ message: "invalid" }), "blocked");
  assert.equal(host.calls.some(c => c.method === "chat.send"), false);
  await chat.close();
});

test("an acknowledged input can finish after a missed final event without getting stuck", async t => {
  const profile = fixture(t);
  const { sessionKey } = profile;
  let active = false;
  let submitted;
  const host = fakeConnection((method, params) => {
    if (method === "chat.send") {
      active = true;
      submitted = params.idempotencyKey;
      return { runId: submitted };
    }
    return {
      sessionKey, sessionInfo: { hasActiveRun: active }, messages: [],
      inputReceipts: params.inputRunIds?.map(runId => ({ runId, state: "consumed" })),
    };
  });
  const chat = openChat(profile, () => {}, host.factory);
  chat.start();
  await until(() => chat.snapshot().status === "online");
  assert.equal(await chat.send("once"), "accepted");
  await until(() => chat.snapshot().waiting);
  assert.equal(chat.snapshot().canCancel, true);
  active = false;
  host.callbacks.onGap();
  await until(() => !chat.snapshot().pending);
  assert.equal(chat.snapshot().unresolved, 0);
  assert.equal(host.calls.filter(c => c.method === "chat.send").length, 1);
  await chat.close();
});
