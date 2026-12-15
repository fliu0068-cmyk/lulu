// Adapted from AgentHerd's ACP client. See THIRD_PARTY_NOTICES.txt.
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";

export function decision(options, allow) {
  const choice = options.find(
    (o) => o.kind === (allow ? "allow_once" : "reject_once"),
  );
  return choice
    ? { outcome: "selected", optionId: choice.optionId }
    : { outcome: "cancelled" };
}

export async function runCodex(cwd, text, { signal, approve, status }) {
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
  const child = spawn(process.execPath, [entry], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"],
    detached: true,
  });
  child.stdin.on("error", () => {});
  let result = "",
    sessionId;
  const failure = new Promise((_, reject) => {
    child.once("error", reject);
    child.once("exit", () => reject(Error("Codex 已退出")));
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
  const app = client({ name: "lulu" })
    .onNotification(methods.client.session.update, ({ params }) => {
      if (params.sessionId !== sessionId) return;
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
        params.sessionId === sessionId &&
        !signal.aborted &&
        detail.length <= 6000 &&
        params.options.some((o) => o.kind === "allow_once") &&
        (await approve(detail));
      return { outcome: decision(params.options, ok && !signal.aborted) };
    });
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout),
  );
  const { agent } = app.connect(stream);
  const request = (method, args) =>
    Promise.race([agent.request(method, args), failure]);
  try {
    await request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "lulu", version: "0.1.0" },
    });
    const session = await request(methods.agent.session.new, {
      cwd,
      mcpServers: [],
    });
    sessionId = session.sessionId;
    await request(methods.agent.session.setConfigOption, {
      sessionId,
      configId: "model",
      value: process.env.LULU_CODEX_MODEL || "gpt-6-astra",
    });
    if (session.modes?.currentModeId !== "read-only")
      throw Error("Codex 未确认只读起始模式");
    const answer = await request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    if (answer.stopReason !== "end_turn" || !result.trim())
      throw Error("Codex 没有返回完整结果");
    return result;
  } finally {
    child.stdin.end();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
    }
  }
}
