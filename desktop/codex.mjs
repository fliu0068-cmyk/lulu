// Adapted from AgentHerd's ACP client. See THIRD_PARTY_NOTICES.txt.
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";

// Only these local messages may be surfaced in the queue. Do not persist raw
// transport errors (which can include command arguments or file contents).
export class AcpSessionError extends Error {}

export function decision(options, allow) {
  const choice = options.find(
    (o) => o.kind === (allow ? "allow_once" : "reject_once"),
  );
  return choice
    ? { outcome: "selected", optionId: choice.optionId }
    : { outcome: "cancelled" };
}

export async function runCodex(cwd, text, {
  signal, approve, status, sessionId: previous, onSession = () => {},
  launch = spawn,
}) {
  signal.throwIfAborted();
  const entry = fileURLToPath(
    new URL(
      "./node_modules/@agentclientprotocol/codex-acp/dist/index.js",
      import.meta.url,
    ),
  );
  const env = {
    ELECTRON_RUN_AS_NODE: "1",
    INITIAL_AGENT_MODE: "read-only",
    NO_BROWSER: "1",
  };
  for (const k of [
    "HOME",
    "USER",
    "PATH",
    "TMPDIR",
    "LANG",
    "SHELL",
    "CODEX_HOME",
  ])
    if (process.env[k]) env[k] = process.env[k];
  const child = launch(process.execPath, [entry], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"],
    detached: true,
  });
  child.stdin.on("error", () => {});
  let result = "",
    sessionId;
  const exited = new Promise(resolve => {
    child.once("error", resolve);
    child.once("exit", resolve);
  });
  let rejectTurn;
  const failure = new Promise((_, reject) => {rejectTurn = reject;});
  // The peer may exit between requests or while the session ID is being saved.
  failure.catch(() => {});
  exited.then(() => rejectTurn(Error("Codex 已退出")));
  const abort = () => rejectTurn(signal.reason);
  signal.addEventListener("abort", abort, {once: true});
  const app = client({ name: "lulu" })
    .onNotification(methods.client.session.update, ({ params }) => {
      // session/load replays previous messages. Only accept events during this prompt.
      if (!sessionId || params.sessionId !== sessionId || signal.aborted) return;
      const u = params.update;
      if (
        u.sessionUpdate === "agent_message_chunk" &&
        u.content.type === "text"
      )
        result = (result + u.content.text).slice(-10000);
      if (u.sessionUpdate === "tool_call")
        status(String(u.title || "正在执行").slice(0, 100));
    })
    .onRequest(methods.client.session.requestPermission, async ({ params }) => {
      const detail = JSON.stringify(params.toolCall, null, 2);
      const ok =
        Boolean(sessionId) && params.sessionId === sessionId &&
        !signal.aborted &&
        detail.length <= 6000 &&
        params.options.some((o) => o.kind === "allow_once") &&
        (await Promise.resolve().then(() => approve(detail)).catch(() => false)) === true;
      const stillOpen = Boolean(sessionId) && params.sessionId === sessionId && !signal.aborted;
      return { outcome: decision(params.options, ok && stillOpen) };
    });
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout),
  );
  const { agent } = app.connect(stream);
  const request = (method, args) => {
    signal.throwIfAborted();
    return Promise.race([agent.request(method, args), failure]);
  };
  try {
    const init = await request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "lulu", version: "0.1.0" },
    });
    const options = {cwd, mcpServers: []};
    if (previous && init.agentCapabilities?.loadSession !== true)
      throw new AcpSessionError("当前 Codex 不支持恢复会话，未重新执行。");
    // Never fall back to a new prompt if the saved session is unavailable.
    const session = previous
      ? await request(methods.agent.session.load, { ...options, sessionId: previous }).catch(() => {
          throw new AcpSessionError("原 Codex 会话无法加载，未重新执行。请检查登录和会话记录。");
        })
      : await request(methods.agent.session.new, options);
    if (previous && session.sessionId != null && session.sessionId !== previous)
      throw new AcpSessionError("Codex 返回了不同的会话，已停止继续执行。");
    const id = previous || session.sessionId;
    if (typeof id !== "string" || !id || session.modes?.currentModeId !== "read-only")
      throw new AcpSessionError("Codex 未确认只读起始模式，未发送任务。");
    await request(methods.agent.session.setConfigOption, {
      sessionId: id,
      configId: "model",
      value: process.env.LULU_CODEX_MODEL || "gpt-6-astra",
    });
    signal.throwIfAborted();
    await onSession(id);
    sessionId = id;
    const answer = await request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    if (answer.stopReason !== "end_turn" || !result.trim())
      throw Error("Codex 没有返回完整结果");
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
    if (signal.aborted && sessionId) {
      await Promise.race([agent.notify(methods.agent.session.cancel, {sessionId}).catch(()=>{}), delay(150)]);
    }
    sessionId = undefined;
    child.stdin.end();
    // Do not release the directory to another job while Codex is still stopping.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGTERM"); } catch {}
      await Promise.race([exited, delay(1200, undefined, {ref:false})]);
      if (child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
        await exited;
      }
    }
  }
}
