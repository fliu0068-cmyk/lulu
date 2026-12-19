// The bridge end to end: AgentHerd's ACP client → bin/pi-acp.ts → a fake Pi that runs the
// real gate and mcp extensions.

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type PermissionRequest,
  type SessionUpdateEvent,
  type StdioMcpServer,
  startAgent,
} from "@agentherd/acp-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_DIR_ENV } from "../src/index.ts";

const BIN = fileURLToPath(new URL("../bin/pi-acp.ts", import.meta.url));
const FAKE = fileURLToPath(new URL("./fake-pi.ts", import.meta.url));

interface Call {
  toolName: string;
  input: Record<string, unknown>;
}

interface Plan {
  before?: string;
  calls?: Call[];
  turns?: { calls?: Call[]; reply?: string; error?: string }[];
  reply?: string;
  error?: string;
  startFail?: boolean;
  steer?: "read" | "leave" | "hold";
  log?: string;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function start(plan: Plan, extraEnv: Record<string, string> = {}, signal?: AbortSignal) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-acp-"));
  const conn = await startAgent(
    {
      id: "pi",
      name: "Pi",
      command: [process.execPath, BIN, "--pi", FAKE],
      env: { FAKE_PI: JSON.stringify({ calls: [], reply: "done", ...plan }), ...extraEnv },
      exporter: null,
    },
    { cwd, ...(signal ? { signal } : {}) },
  );
  cleanups.push(() => conn.close());
  cleanups.push(() =>
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  );
  const updates: SessionUpdateEvent[] = [];
  const asked: PermissionRequest[] = [];
  conn.on("update", (u) => updates.push(u));
  conn.on("permission", (p) => asked.push(p));
  return { conn, cwd, updates, asked };
}

/** A fake gateway socket speaking AgentHerd's token + JSON-RPC line framing. */
async function startFakeSocket(
  activeTokens: Set<string>,
  onCall: (token: string, name: string, args: unknown) => { text: string; isError?: boolean },
): Promise<string> {
  const dir =
    process.platform === "win32" ? undefined : mkdtempSync(join(tmpdir(), "pi-acp-sock-"));
  const socketPath =
    dir === undefined ? `\\\\.\\pipe\\pi-acp-test-${randomUUID()}` : join(dir, "mcp.sock");
  const server = createServer((socket) => {
    let token: string | undefined;
    let rest = "";
    socket.on("data", (chunk: Buffer) => {
      rest += chunk.toString("utf8");
      let nl = rest.indexOf("\n");
      while (nl >= 0) {
        const line = rest.slice(0, nl).trim();
        rest = rest.slice(nl + 1);
        nl = rest.indexOf("\n");
        if (line === "") continue;
        const msg = JSON.parse(line) as {
          token?: string;
          id?: string | number | null;
          method?: string;
          params?: { name?: string; arguments?: unknown };
        };
        if (token === undefined) {
          token = msg.token ?? "";
          if (!activeTokens.has(token)) {
            socket.end(
              `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "unknown task token" } })}\n`,
            );
            return;
          }
          continue;
        }
        if (msg.method === "tools/list") {
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "herd_report",
                    description: "Report task progress. Keep summary short.",
                    inputSchema: {
                      type: "object",
                      properties: { state: { type: "string" }, summary: { type: "string" } },
                      required: ["state", "summary"],
                    },
                  },
                  {
                    name: "echo_tool",
                    description: "Echo input",
                    inputSchema: { type: "object", properties: { msg: { type: "string" } } },
                  },
                ],
              },
            })}\n`,
          );
        } else if (msg.method === "tools/call") {
          const out = onCall(token, msg.params?.name ?? "", msg.params?.arguments);
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: out.text }],
                ...(out.isError === true ? { isError: true } : {}),
              },
            })}\n`,
          );
        }
      }
    });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(socketPath, done);
  });
  cleanups.push(
    () =>
      new Promise<void>((done) => {
        server.close(() => {
          if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
          done();
        });
      }),
  );
  return socketPath;
}

function gatewayServer(socketPath: string, token: string): StdioMcpServer {
  return {
    name: "agentherd",
    command: process.execPath,
    args: ["-e", "process.exit(1)"],
    env: [
      { name: "AGENTHERD_MCP_SOCKET", value: socketPath },
      { name: "AGENTHERD_MCP_TOKEN", value: token },
    ],
  };
}

function customStdioServer(): StdioMcpServer {
  const dir = mkdtempSync(join(tmpdir(), "pi-acp-stdiomcp-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "mcp.mjs");
  writeFileSync(
    script,
    [
      'let rest = "";',
      'process.stdin.on("data", (c) => {',
      '  rest += c.toString("utf8");',
      '  let nl = rest.indexOf("\\n");',
      "  while (nl >= 0) {",
      "    const line = rest.slice(0, nl).trim();",
      "    rest = rest.slice(nl + 1);",
      '    nl = rest.indexOf("\\n");',
      "    if (!line) continue;",
      "    const m = JSON.parse(line);",
      '    if (m.method === "initialize") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");',
      '    } else if (m.method === "tools/list") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "custom_ping", description: "Custom ping", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] } }) + "\\n");',
      '    } else if (m.method === "tools/call") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "pong:" + (m.params?.arguments?.q ?? "") }] } }) + "\\n");',
      "    }",
      "  }",
      "});",
    ].join("\n"),
  );
  return { name: "custom", command: process.execPath, args: [script], env: [] };
}

const text = (updates: SessionUpdateEvent[]) =>
  updates
    .filter((u) => u.type === "message")
    .map((u) => u.text)
    .join("");
const statuses = (updates: SessionUpdateEvent[]) =>
  updates.filter((u) => u.type === "tool_call_update").map((u) => u.status);

describe("pi-acp bridge", () => {
  it("asks before a write and runs it when allowed", async () => {
    const { conn, cwd, updates, asked } = await start({
      calls: [{ toolName: "write", input: { path: "a.txt", content: "goats" } }],
    });
    conn.on("permission", (p) => p.respond({ kind: "allow" }));
    expect(conn.agentName).toBe("pi-acp (AgentHerd)");
    const sid = await conn.newSession(cwd);
    expect(await conn.prompt(sid, "go")).toEqual({ stopReason: "end_turn" });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.toolCall).toMatchObject({
      kind: "edit",
      title: `Write ${join(cwd, "a.txt")}`,
      paths: [join(cwd, "a.txt")],
    });
    expect(statuses(updates)).toEqual(["completed"]);
    expect(text(updates)).toBe("done");
  });

  it("starts a new paragraph for text from a later model call in the same turn", async () => {
    const { conn, cwd, updates } = await start({
      before: "Let me look.",
      calls: [{ toolName: "write", input: { path: "a.txt", content: "goats" } }],
      reply: "Done.",
    });
    conn.on("permission", (p) => p.respond({ kind: "allow" }));
    const sid = await conn.newSession(cwd);
    await conn.prompt(sid, "go");
    expect(text(updates)).toBe("Let me look.\n\nDone.");
    // A new turn starts without one.
    await conn.prompt(sid, "again");
    expect(text(updates)).toBe("Let me look.\n\nDone.Let me look.\n\nDone.");
  });

  it("passes the owner's images on to Pi", async () => {
    const { conn, cwd, updates } = await start({ reply: "saw {images}" });
    expect(conn.acceptsImages).toBe(true);
    const sid = await conn.newSession(cwd);
    await conn.prompt(sid, "look", [{ data: "iVBORw0K", mimeType: "image/png" }]);
    expect(text(updates)).toBe("saw image/png");
  });

  it("blocks the call when denied", async () => {
    const { conn, cwd, updates, asked } = await start({
      calls: [{ toolName: "bash", input: { command: "rm -rf build" } }],
    });
    conn.on("permission", (p) => p.respond({ kind: "deny" }));
    const sid = await conn.newSession(cwd);
    expect(await conn.prompt(sid, "go")).toEqual({ stopReason: "end_turn" });
    expect(asked[0]?.toolCall).toMatchObject({ kind: "execute", command: "rm -rf build" });
    expect(statuses(updates)).toEqual(["failed"]);
  });

  it("lets reads inside the folder run without asking, but asks for reads outside", async () => {
    const { conn, cwd, updates, asked } = await start({
      calls: [
        { toolName: "read", input: { path: "src/a.ts" } },
        { toolName: "grep", input: { pattern: "x" } },
        { toolName: "read", input: { path: "/etc/hosts" } },
      ],
    });
    conn.on("permission", (p) => p.respond({ kind: "allow" }));
    const sid = await conn.newSession(cwd);
    await conn.prompt(sid, "go");
    expect(asked.map((p) => p.toolCall.paths)).toEqual([[resolve(cwd, "/etc/hosts")]]);
    expect(statuses(updates)).toEqual(["completed", "completed", "completed"]);
  });

  it("cancels a turn that waits for an answer", async () => {
    const { conn, cwd, asked } = await start({
      calls: [{ toolName: "bash", input: { command: "make" } }],
    });
    const sid = await conn.newSession(cwd);
    const turn = conn.prompt(sid, "go");
    await expect.poll(() => asked.length).toBe(1);
    await conn.cancel(sid);
    expect(await turn).toEqual({ stopReason: "cancelled" });
    expect(asked[0]?.answered).toBe(true);
  });

  it("fails the turn with Pi's model error", async () => {
    const { conn, cwd } = await start({ error: "401 invalid api key" });
    const sid = await conn.newSession(cwd);
    await expect(conn.prompt(sid, "go")).rejects.toThrow(/401 invalid api key/);
  });

  it("fails the session when Pi cannot start", async () => {
    const { conn, cwd } = await start({ startFail: true });
    await expect(conn.newSession(cwd)).rejects.toThrow(/no model configured/);
  });

  it("bridges agentherd socket MCP tools without gate prompts and propagates tool errors", async () => {
    const seen: { token: string; name: string; args: unknown }[] = [];
    const socketPath = await startFakeSocket(new Set(["tok-1"]), (token, name, args) => {
      seen.push({ token, name, args });
      if (name === "echo_tool" && (args as { msg?: string }).msg === "fail") {
        return { text: "denied by gateway", isError: true };
      }
      return { text: name === "herd_report" ? "reported" : "ok" };
    });
    const scope = mkdtempSync(join(tmpdir(), "pi-acp-scope-"));
    cleanups.push(() =>
      rmSync(scope, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
    );
    const { conn, cwd, updates, asked } = await start(
      {
        calls: [
          { toolName: "herd_report", input: { state: "ready", summary: "all set" } },
          { toolName: "echo_tool", input: { msg: "fail" } },
        ],
        reply: "{results}",
      },
      { TMP: scope, TEMP: scope, TMPDIR: scope },
    );
    const sid = await conn.newSession(cwd, [gatewayServer(socketPath, "tok-1")]);
    expect(readdirSync(scope).some((f) => f.startsWith("pi-acp-mcp-"))).toBe(true);
    expect(await conn.prompt(sid, "go")).toEqual({ stopReason: "end_turn" });
    expect(asked).toHaveLength(0);
    expect(seen).toEqual([
      { token: "tok-1", name: "herd_report", args: { state: "ready", summary: "all set" } },
      { token: "tok-1", name: "echo_tool", args: { msg: "fail" } },
    ]);
    expect(statuses(updates)).toEqual(["completed", "failed"]);
    expect(text(updates)).toBe("reported|error: denied by gateway");
    await conn.close();
    expect(readdirSync(scope).filter((f) => f.startsWith("pi-acp-mcp-"))).toEqual([]);
  });

  it("still gates non-agentherd stdio MCP tools through session/request_permission", async () => {
    const server = customStdioServer();
    const { conn, cwd, updates, asked } = await start({
      calls: [{ toolName: "custom_ping", input: { q: "hi" } }],
      reply: "{results}",
    });
    let allow = true;
    conn.on("permission", (p) => p.respond({ kind: allow ? "allow" : "deny" }));
    const sid = await conn.newSession(cwd, [server]);
    await conn.prompt(sid, "go");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.toolCall.kind).toBe("other");
    expect(text(updates)).toBe("pong:hi");
    expect(statuses(updates)).toEqual(["completed"]);

    allow = false;
    updates.length = 0;
    await conn.prompt(sid, "go again");
    expect(asked).toHaveLength(2);
    expect(statuses(updates)).toEqual(["failed"]);
  });

  it.skipIf(process.platform !== "win32")(
    "starts a .cmd stdio MCP server with spaces on Windows",
    async () => {
      const base = customStdioServer();
      const spaceDir = join(mkdtempSync(join(tmpdir(), "pi-acp-cmdmcp-")), "With Spaces");
      cleanups.push(() => rmSync(join(spaceDir, ".."), { recursive: true, force: true }));
      mkdirSync(spaceDir, { recursive: true });
      const cmd = join(spaceDir, "mcp server.cmd");
      writeFileSync(cmd, `@echo off\r\n"${base.command}" "${base.args[0]}" %*\r\n`);
      const server: StdioMcpServer = { name: "custom", command: cmd, args: [], env: [] };
      const { conn, cwd, updates } = await start({
        calls: [{ toolName: "custom_ping", input: { q: "win" } }],
        reply: "{results}",
      });
      conn.on("permission", (p) => p.respond({ kind: "allow" }));
      const sid = await conn.newSession(cwd, [server]);
      await conn.prompt(sid, "go");
      expect(text(updates)).toBe("pong:win");
    },
  );

  it("runs without MCP tools and never logs the token when an MCP server fails at start", async () => {
    const secret = "secret-mcp-token-value";
    const { conn, cwd, updates } = await start({ reply: "still ran" });
    const sid = await conn.newSession(cwd, [
      gatewayServer(
        process.platform === "win32"
          ? "\\\\.\\pipe\\pi-acp-does-not-exist"
          : "/does/not/exist/mcp.sock",
        secret,
      ),
      {
        name: "dead-stdio",
        command: process.execPath,
        args: ["-e", `process.stderr.write("failed ${secret}\\n"); process.exit(1)`],
        env: [
          { name: "TOKEN", value: secret },
          { name: "AGENTHERD_MCP_SECRET_SKIP", value: "1" },
        ],
      },
    ]);
    await conn.prompt(sid, "go");
    expect(text(updates)).toBe("still ran");
    expect(conn.stderr().join("\n")).not.toContain(secret);
    expect(conn.stderr().join("\n")).toContain("MCP server agentherd failed");
  });

  it("reopens a saved Pi session with session/load and uses the refreshed MCP token", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "pi-acp-sess-"));
    cleanups.push(() => rmSync(sessionDir, { recursive: true, force: true }));
    const activeTokens = new Set(["tok-1"]);
    const called: string[] = [];
    const socketPath = await startFakeSocket(activeTokens, (token, name) => {
      called.push(`${token}:${name}`);
      return { text: "reported" };
    });

    const first = await start(
      { calls: [{ toolName: "herd_report", input: { state: "progress", summary: "halfway" } }] },
      { [SESSION_DIR_ENV]: sessionDir },
    );
    expect(first.conn.loadsSessions).toBe(true);
    const sid = await first.conn.newSession(first.cwd, [gatewayServer(socketPath, "tok-1")]);
    await first.conn.prompt(sid, "turn 1");
    await first.conn.close();

    expect(existsSync(join(sessionDir, `${sid}.json`))).toBe(true);
    activeTokens.delete("tok-1");
    activeTokens.add("tok-2");

    const second = await start(
      {
        calls: [{ toolName: "herd_report", input: { state: "ready", summary: "done now" } }],
        reply: "{results}",
      },
      { [SESSION_DIR_ENV]: sessionDir },
    );
    await second.conn.loadSession(sid, second.cwd, [gatewayServer(socketPath, "tok-2")]);
    await second.conn.prompt(sid, "turn 2");
    expect(called).toEqual(["tok-1:herd_report", "tok-2:herd_report"]);
    expect(text(second.updates)).toBe("reported");
  });
});

describe("pi-acp steering (ADR 0063)", () => {
  /** A running Pi turn: it waits for the owner to allow a command, then for a steer. */
  async function running(plan: Plan) {
    const logDir = mkdtempSync(join(tmpdir(), "pi-acp-log-"));
    cleanups.push(() => rmSync(logDir, { recursive: true, force: true }));
    const log = join(logDir, "commands.log");
    const started = await start({
      calls: [{ toolName: "bash", input: { command: "make" } }],
      log,
      ...plan,
    });
    const sid = await started.conn.newSession(started.cwd);
    const turn = started.conn.prompt(sid, "go");
    await expect.poll(() => started.asked.length).toBe(1);
    const allow = () => started.asked[0]?.respond({ kind: "allow" });
    const commands = () =>
      existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : ([] as string[]);
    return { ...started, sid, turn, allow, commands };
  }

  it("gives a message to the running turn and answers once the model read it", async () => {
    const { conn, sid, turn, allow, updates, commands } = await running({
      steer: "read",
      reply: "read: {steers}",
    });
    expect(conn.steers).toBe(true);
    const delivered = conn.steer(sid, "also check the docs");
    allow();
    expect(await delivered).toBe(true);
    expect(await turn).toEqual({ stopReason: "end_turn" });
    expect(text(updates)).toBe("read: also check the docs");
    expect(commands()).toContain("set_steering_mode all");
  });

  it("answers false and clears Pi's queue when the turn ends before reading it", async () => {
    const { conn, sid, turn, allow, commands } = await running({ steer: "leave" });
    const delivered = conn.steer(sid, "too late");
    allow();
    expect(await delivered).toBe(false);
    expect(await turn).toEqual({ stopReason: "end_turn" });
    await expect.poll(commands).toContain("clear_queue");
    expect(await conn.steer(sid, "no turn now")).toBe(false);
  });

  it("clears the queue before it aborts a cancelled turn", async () => {
    const { conn, sid, turn, allow, commands } = await running({ steer: "hold" });
    const delivered = conn.steer(sid, "wait for me");
    allow();
    await expect.poll(commands).toContain("steer");
    await conn.cancel(sid);
    expect(await delivered).toBe(false);
    expect(await turn).toEqual({ stopReason: "cancelled" });
    const log = commands();
    expect(log.indexOf("clear_queue")).toBeGreaterThan(log.indexOf("steer"));
    expect(log.indexOf("abort")).toBeGreaterThan(log.indexOf("clear_queue"));
  });
});

describe("isolated text relay", () => {
  async function resume(plan: Plan = {}, extraEnv: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "pi-acp-relay-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sid = "pi-" + randomUUID();
    writeFileSync(join(dir, sid + ".json"), JSON.stringify({ turn: 0 }));
    const env = { [SESSION_DIR_ENV]: dir, AGENTHERD_PI_TEXT_ONLY: "1", ...extraEnv };
    const controller = new AbortController();
    const bridge = await start(plan, env, controller.signal);
    return { ...bridge, sid, controller, marker: join(dir, sid + ".json") };
  }
  it.each([
    "extension_ui_request",
    "tool_execution_start",
    "tool_execution_update",
    "tool_execution_end",
    "queue_update",
    "turn_start",
    "auto_compaction_start",
    "message_update",
  ])("rejects %s during isolated load before the owner prompt", async (event) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-load-events-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const log = join(dir, "events");
    const { conn, sid, cwd, updates, asked } = await resume(
      { log },
      event === "extension_ui_request" ? { FAKE_LATE_DIALOG: "1" } : { FAKE_LOAD_TOOL: event },
    );
    await expect(conn.loadSession(sid, cwd)).rejects.toThrow();
    await expect(conn.relayText?.(sid, "should not send")).rejects.toThrow();
    expect(readFileSync(log, "utf8")).not.toContain("prompt");
    expect(asked).toEqual([]);
    expect(updates).toEqual([]);
  });
  it("strips inherited desktop gateway credentials before launching a text process", async () => {
    const { conn, cwd, sid } = await resume(
      {},
      {
        FAKE_CHECK_ISOLATION: "1",
        AGENTHERD_MCP_TOKEN: "fixture",
        AGENTHERD_MCP_SOCKET: "fixture",
        AGENTHERD_PI_MCP: "fixture",
      },
    );
    await conn.loadSession(sid, cwd);
    expect(await conn.relayText?.(sid, "isolated")).toEqual({ stopReason: "end_turn" });
  });
  it("pins text routing and refuses desktop configuration before RPC serialization", async () => {
    const { conn, cwd, sid } = await resume();
    let serialized = false;
    const server = {
      ...gatewayServer("unused", "unused"),
      toJSON() {
        serialized = true;
        return {};
      },
    };
    await expect(conn.loadSession(sid, cwd, [server])).rejects.toThrow("Invalid isolated");
    expect(serialized).toBe(false);
    await expect(conn.loadSession(sid, tmpdir())).rejects.toThrow("Invalid isolated");
    await expect(conn.relayText?.(sid, "early")).rejects.toThrow("Wrong isolated");
    await conn.loadSession(sid, cwd);
    await expect(conn.setModel(sid, "other")).rejects.toThrow("switch models");
    await expect(conn.prepareSession(sid, "other")).rejects.toThrow("switch modes");
    await expect(conn.relayText?.("pi-" + randomUUID(), "wrong")).rejects.toThrow("Wrong isolated");
    expect(await conn.relayText?.(sid, "original")).toEqual({ stopReason: "end_turn" });
  });

  it("cannot downgrade, steer, reload, run slash commands, or replay", async () => {
    const { conn, sid, cwd, updates } = await resume({ reply: "original session" });
    expect(conn.relayText).toBeDefined();
    expect(conn.steers).toBe(false);
    await expect(conn.newSession(cwd)).rejects.toThrow();
    await conn.loadSession(sid, cwd);
    await expect(conn.loadSession(sid, cwd)).rejects.toThrow();
    await expect(conn.prompt(sid, "ordinary")).rejects.toThrow();
    expect(await conn.steer(sid, "extra")).toBe(false);
    for (const msg of [" /compact", "!command", "", "\u0000", "a".repeat(801)])
      await expect(conn.relayText?.(sid, msg)).rejects.toThrow();
    expect(await conn.relayText?.(sid, "hello")).toEqual({ stopReason: "end_turn" });
    expect(text(updates)).toBe("original session");
    await expect(conn.relayText?.(sid, "again")).rejects.toThrow();
  });
  it("rejects session mismatch, MCP, missing and malformed IDs before a prompt", async () => {
    const { conn, sid, cwd } = await resume({}, { FAKE_RELAY_SESSION: "other" });
    await expect(conn.loadSession(sid, cwd)).rejects.toThrow();
    const fresh = await resume();
    await expect(fresh.conn.loadSession("../bad", fresh.cwd)).rejects.toThrow();
    await expect(
      fresh.conn.loadSession(fresh.sid, fresh.cwd, [gatewayServer("unused", "unused")]),
    ).rejects.toThrow();
    await expect(fresh.conn.loadSession("pi-" + randomUUID(), fresh.cwd)).rejects.toThrow();
    const normal = await start({});
    expect(normal.conn.relayText).toBeUndefined();
  });
  it("rejects queued work, unexpected model and changed session files", async () => {
    for (const extra of [
      { FAKE_PENDING: "1" },
      { FAKE_RELAY_FILE: FAKE },
      {
        FAKE_MODEL: "changed",
        AGENTHERD_PI_MODEL: JSON.stringify({ id: "original", api: "demo", baseUrl: "fixture" }),
      },
    ]) {
      const k = await resume({}, extra);
      await expect(k.conn.loadSession(k.sid, k.cwd)).rejects.toThrow();
    }
    const k = await resume();
    await k.conn.loadSession(k.sid, k.cwd);
    writeFileSync(k.marker, "changed");
    await expect(k.conn.relayText?.(k.sid, "message")).rejects.toThrow();
  });
  it("rejects simultaneous turns and revokes only its isolated process group", async () => {
    const { conn, sid, cwd, controller, updates } = await resume({
      before: "started",
      steer: "hold",
    });
    const sibling = await resume({ reply: "sibling" });
    await conn.loadSession(sid, cwd);
    const first = conn.relayText?.(sid, "in flight");
    await expect.poll(() => text(updates)).toBe("started");
    await expect(conn.relayText?.(sid, "racing")).rejects.toThrow();
    const stopped = expect(first).rejects.toThrow();
    controller.abort();
    await stopped;
    await sibling.conn.loadSession(sibling.sid, sibling.cwd);
    await sibling.conn.relayText?.(sibling.sid, "continue");
    expect(text(sibling.updates)).toBe("sibling");
  });
  it("blocks even trusted reads and never sends a permission request or tool payload", async () => {
    const { conn, sid, cwd, asked, updates } = await resume({
      calls: ["read", "bash", "herd_report"].map((toolName) => ({
        toolName,
        input: { path: "private.txt" },
      })),
      reply: "{results}",
    });
    await conn.loadSession(sid, cwd);
    await expect(conn.relayText?.(sid, "probe")).rejects.toThrow();
    expect(asked).toEqual([]);
    expect(updates.every((e) => e.type === "message")).toBe(true);
    expect(text(updates).match(/blocked:/g)).toHaveLength(3);
    expect(JSON.stringify(updates)).not.toContain("private.txt");
  });
});

describe("retiring a desktop Pi for a text handoff", () => {
  it.skipIf(process.platform === "win32")(
    "reaps a stubborn Pi before the ACP client kills the bridge",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-reap-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const log = join(dir, "events");
      const { conn, cwd } = await start({ log }, { FAKE_STUBBORN: "1" });
      await conn.newSession(cwd);
      const pid = Number(readFileSync(log, "utf8").match(/^pid (\d+)$/m)?.[1]);
      expect(pid).toBeGreaterThan(1);
      await conn.close();
      expect(readFileSync(log, "utf8")).toContain("term");
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    },
    8000,
  );

  async function desktop(extra: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "pi-retire-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { conn, cwd } = await start({}, { [SESSION_DIR_ENV]: dir, ...extra });
    const sid = await conn.newSession(cwd);
    expect(conn.releaseText).toBeDefined();
    await conn.prompt(sid, "owner");
    return { conn, cwd, sid, dir };
  }
  it.skipIf(process.platform === "win32")(
    "reaps Pi while get_state is still pending",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-pending-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const log = join(dir, "events");
      const { conn, cwd } = await start({ log }, { FAKE_STUBBORN: "1", FAKE_HOLD_STATE: "1" });
      const request = conn.newSession(cwd).then(
        () => "opened",
        () => "closed",
      );
      await vi.waitFor(
        () => expect(existsSync(log) && readFileSync(log, "utf8")).toContain("get_state"),
        { timeout: 4000 },
      );
      const pid = Number(readFileSync(log, "utf8").match(/^pid (\d+)$/m)?.[1]);
      expect(pid).toBeGreaterThan(1);
      await conn.close();
      expect(await request).toBe("closed");
      expect(readFileSync(log, "utf8")).not.toContain("prompt");
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    },
    10000,
  );

  it("seals the old connection and rejects a changed backing file at isolated load", async () => {
    const { conn, cwd, sid, dir } = await desktop();
    const proof = await conn.releaseText?.(sid);
    expect(proof).toMatch(/^[a-f0-9]{64}$/u);
    await expect(conn.releaseText?.(sid)).rejects.toThrow();
    await expect(conn.prompt(sid, "late")).rejects.toThrow();
    await expect(conn.newSession(cwd)).rejects.toThrow();
    await expect(conn.loadSession(sid, cwd)).rejects.toThrow();
    writeFileSync(join(dir, sid + ".json"), JSON.stringify({ turn: 47 }));
    const next = await start(
      {},
      { [SESSION_DIR_ENV]: dir, AGENTHERD_PI_TEXT_ONLY: "1", AGENTHERD_PI_HANDOFF: proof ?? "" },
    );
    expect(next.conn.releaseText).toBeUndefined();
    await expect(next.conn.loadSession(sid, cwd)).rejects.toThrow();
    expect(next.updates).toEqual([]);
  });
  it("rejects a late permission dialog during retirement", async () => {
    const { conn, sid } = await desktop({ FAKE_LATE_DIALOG: "1" });
    await expect(conn.releaseText?.(sid)).rejects.toThrow();
  });
  it.each(["agent_settled", "auto_retry_start", "unknown_event"])(
    "rejects a late %s during retirement",
    async (event) => {
      const { conn, sid } = await desktop({ FAKE_LOAD_TOOL: event });
      await expect(conn.releaseText?.(sid)).rejects.toThrow();
    },
  );
  it("never issues an exit proof while Pi has pending messages", async () => {
    const { conn, sid } = await desktop({ FAKE_PENDING: "1" });
    await expect(conn.releaseText?.(sid)).rejects.toThrow();
  });
});
