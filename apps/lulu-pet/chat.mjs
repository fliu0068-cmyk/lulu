import { randomUUID } from "node:crypto";
import { GatewayClientRequestError } from "@openclaw/gateway-client";
import { chatScopes, gateway, openReceipts } from "./profile.mjs";

const uncertain = "发送结果待核对。请先查看对话，不会自动重发。";
const failed = "这次回答失败，桌宠没有重发。";
const failedUnconfirmed = "这次回答失败，发送结果待核对。桌宠没有重发。";

// RPC errors also represent unknown writes. Only exact, non-retryable
// refusals described by the pinned chat.send protocol settle this input.
function confirmedRejection(error, submission) {
  if (!(error instanceof GatewayClientRequestError) || error.retryable) return false;
  const returned = error.responsePayload;
  if (returned?.runId !== undefined && returned.runId !== submission) return false;
  if (returned?.status !== undefined && returned.status !== "error") return false;
  const reason = error.details?.reason;
  if (error.gatewayCode === "UNAVAILABLE") return reason === "chat-input-failed";
  return error.gatewayCode === "INVALID_REQUEST" && [
    "chat-request-conflict", "chat-input-cancelled", "session-incarnation-changed", "active-leaf-changed",
  ].includes(reason);
}

function displayText(message) {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("\n");
}

// A snapshot is the only source of visible rows. A new connection discards
// all local ordering assumptions. No tool arguments, hidden reasoning or
// arbitrary Gateway fields cross the preload bridge.
function rowsOf(history, sessionKey) {
  if (history?.sessionKey !== sessionKey || !Array.isArray(history.messages)) {
    throw Error("Unexpected conversation.");
  }
  const rows = [];
  for (const item of history.messages.slice(-150)) {
    if (item?.role === "custom" && item.customType === "run-failed-before-reply" &&
        item.display !== false && item.hidden !== true) {
      rows.push({ role: "status", text: "主机未能完成这次回答。" });
      continue;
    }
    if (!["user", "assistant"].includes(item?.role) || item.hidden === true) continue;
    const text = displayText(item);
    if (text.trim()) rows.push({ role: item.role, text });
  }
  return rows;
}

export function openChat(profile, notify, makeClient = gateway) {
  const sessionKey = profile.sessionKey;
  const receipts = openReceipts(profile);
  let generation = 0;
  let ended = false;
  let sync;
  let sessionId;
  let ownRun;
  let settledTimer;
  let syncingSubscription = false;
  let waiting = false;
  let page = { status: "connecting", rows: [], note: "" };
  const snapshot = () => ({
    ...page, pending: !!ownRun, canCancel: !!ownRun?.accepted, waiting,
    unresolved: receipts.pending().filter(id => id !== ownRun?.submission).length,
  });
  const update = (changes) => {
    if (ended) return;
    page = { ...page, ...changes };
    notify(snapshot());
  };

  function drop(status) {
    generation++;
    clearTimeout(settledTimer);
    syncingSubscription = false;
    sync = undefined;
    waiting = false;
    const note = ownRun ? "连接已中断，请核对最近的消息。桌宠不会重发。" : page.note;
    ownRun = undefined;
    sessionId = undefined;
    update({ status, note });
  }

  // Coalesce events received during a read without losing the last change.
  async function refresh() {
    if (ended || !sync) return;
    const current = sync;
    if (current.busy) {
      current.dirty = true;
      return;
    }
    current.busy = true;
    try {
      do {
        current.dirty = false;
        const pending = receipts.pending();
        const history = await client.request("chat.history", {
          sessionKey, limit: 150, maxBytes: 512 * 1024,
          ...(pending.length ? { inputRunIds: pending } : {}),
        });
        if (current !== sync || ended) return;
        const rows = rowsOf(history, sessionKey);
        const confirmed = (history.inputReceipts ?? []).filter(input => pending.includes(input.runId) &&
          (input.state === "consumed" || input.cancelled === true)).map(input => input.runId);
        receipts.settle(confirmed);
        sessionId = typeof history.sessionId === "string" ? history.sessionId : undefined;
        waiting = !!history.inFlightRun || history.sessionInfo?.hasActiveRun === true;
        if (ownRun && confirmed.includes(ownRun.submission)) ownRun.consumed = true;
        if (ownRun?.accepted && ownRun.consumed &&
            history.sessionInfo?.hasActiveRun === false && !waiting) ownRun = undefined;
        const reconciled = confirmed.length && receipts.pending().length === 0;
        const note = reconciled && page.note === uncertain ? "" :
          reconciled && page.note === failedUnconfirmed ? failed : page.note;
        update({ rows, status: "online", note });
      } while (current.dirty && current === sync && !ended);
    } catch {
      if (!ended && current === sync) update({ status: "stale" });
    } finally {
      current.busy = false;
    }
  }

  async function subscribe() {
    if (syncingSubscription || ended) return;
    syncingSubscription = true;
    const epoch = generation;
    try {
      const subscription = await client.request("sessions.messages.subscribe", { key: sessionKey });
      if (ended || epoch !== generation) return;
      if (!subscription?.subscribed || subscription.key !== sessionKey) throw Error("Route mismatch.");
      sync = { busy: false, dirty: false };
      await refresh();
    } catch {
      if (!ended && epoch === generation) update({ status: "stale" });
    } finally {
      if (epoch === generation) syncingSubscription = false;
    }
  }

  function handleHello(hello) {
    if (ended) return;
    drop("syncing");
    if (hello?.auth?.role !== "operator" || !chatScopes.every(s => hello.auth.scopes?.includes(s))) {
      update({ status: "unpaired" });
      client.stop();
      return;
    }
    void subscribe();
  }

  function handleEvent({ event, payload }) {
    if (ended || !sync || payload?.sessionKey !== sessionKey) return;
    if (event === "session.message" || event === "session.compacted") {
      void refresh();
      return;
    }
    if (event !== "chat") return;
    if (payload.state === "status" && payload.retry) {
      update({ note: "主机报告模型调用重试，桌宠没有重发消息。" });
    }
    if (["final", "aborted", "error"].includes(payload.state)) {
      const belongs = ownRun && payload.runId === ownRun.id;
      // A storage failure and an unknown write can both emit a chat error,
      // including before the RPC settles. Neither event is an input receipt.
      if (belongs && !ownRun.accepted && payload.state === "error") {
        ownRun.earlyError = true;
        return;
      }
      const submission = belongs ? ownRun.submission : payload.runId;
      const unconfirmed = payload.state === "error" && receipts.pending().includes(submission) &&
        !(belongs && ownRun.committed);
      try {
        if (!unconfirmed) receipts.settle([submission]);
      } catch {
        update({ status: "stale", note: "发送回执暂时无法保存，请核对主机会话。" });
      }
      if (belongs) {
        ownRun = undefined;
        const note = unconfirmed ? failedUnconfirmed : payload.state === "error" ? failed :
          payload.state === "aborted" ? "已停止这次回答。" : "";
        update({ note });
      } else if (payload.state === "error") {
        update({ note: unconfirmed ? uncertain : "主机未能完成这次回答。" });
      }
      void refresh();
      // A final event can precede removal from the active-run list.
      clearTimeout(settledTimer);
      settledTimer = setTimeout(() => { if (waiting) void refresh(); }, 650);
    }
  }

  const client = makeClient(profile, "operator", {
    onHelloOk: (hello) => { void handleHello(hello); },
    onClose: () => drop(page.status === "unpaired" ? "unpaired" : "offline"),
    onConnectError: () => drop("offline"),
    onReconnectPaused: () => drop("unpaired"),
    onGap: () => { void refresh(); },
    onEvent: handleEvent,
  });
  return {
    start() { client.start(); },
    snapshot,
    async refresh() {
      if (sync) await refresh();
      else if (page.status === "stale" && client.connected) await subscribe();
    },
    async send(raw) {
      if (ended || page.status !== "online" || ownRun || typeof raw !== "string" ||
          !raw.trim() || Buffer.byteLength(raw) > 16_384) return "blocked";
      const submission = randomUUID();
      const run = { id: submission, submission, accepted: false };
      try {
        receipts.reserve(submission);
      } catch {
        update({ note: "无法记录本次发送，未提交。请核对未确认的消息和本地空间。" });
        return "blocked";
      }
      const epoch = generation;
      ownRun = run;
      update({ note: "" });
      try {
        const result = await client.request("chat.send", {
          sessionKey, message: raw.trim(), idempotencyKey: run.id, deliver: false,
          ...(sessionId ? { expectedSessionId: sessionId } : {}),
        });
        if (epoch !== generation || ended) return "unknown";
        if (typeof result?.runId !== "string" || !result.runId || result.status === "error") {
          throw Error("Missing run receipt.");
        }
        if (run === ownRun) {
          run.id = result.runId;
          run.accepted = true;
          run.committed = Number.isSafeInteger(result.messageSeq) && result.messageSeq > 0;
          if (run.earlyError) {
            handleEvent({ event: "chat", payload: { sessionKey, runId: run.id, state: "error" } });
            return receipts.pending().includes(submission) ? "unknown" : "accepted";
          }
          update({});
        }
        void refresh();
        return "accepted";
      } catch (error) {
        if (epoch !== generation || ended) return "unknown";
        const rejected = confirmedRejection(error, submission);
        if (rejected) {
          try { receipts.settle([submission]); } catch { update({ status: "stale" }); }
        }
        if (run === ownRun) {
          ownRun = undefined;
          update({
            note: rejected ? "主机拒绝了这次请求，请刷新后核对。" : uncertain,
          });
        }
        void refresh();
        return rejected ? "rejected" : "unknown";
      }
    },
    async cancel() {
      const run = ownRun;
      if (!run?.accepted || ended || page.status !== "online") return false;
      try {
        const result = await client.request("chat.abort", {
          sessionKey, runId: run.id, userInitiated: true, preserveSideRuns: true,
        });
        if (run === ownRun && !ended) {
          if (result?.aborted === true) {
            receipts.settle([run.submission]);
            ownRun = undefined;
          }
          update({ note: result?.aborted === true ? "已停止这次回答。" : "停止结果待核对。" });
          void refresh();
        }
        return result?.aborted === true;
      } catch {
        if (run === ownRun) update({ note: "停止结果待核对。" });
        return false;
      }
    },
    async close() {
      ended = true;
      drop("offline");
      await client.stopAndWait();
    },
  };
}
