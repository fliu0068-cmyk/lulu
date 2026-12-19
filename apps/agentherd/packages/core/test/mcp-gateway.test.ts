import { describe, expect, it } from "vitest";
import type { AppCall } from "../src/app-calls.ts";
import {
  type AppToolInfo,
  type AppTools,
  type HerdReport,
  McpGateway,
  parseReport,
  UnknownTokenError,
} from "../src/mcp-gateway.ts";
import { ToolCatalog } from "../src/tool-catalog.ts";

function gateway() {
  const reports: [string, HerdReport][] = [];
  const g = new McpGateway((taskId, report) => reports.push([taskId, report]));
  return { g, reports, token: g.register("task-1") };
}

const call = (id: number, method: string, params?: unknown) => ({
  jsonrpc: "2.0" as const,
  id,
  method,
  ...(params === undefined ? {} : { params }),
});

describe("McpGateway", () => {
  it("gives each registration a fresh 64-hex token", async () => {
    const g = new McpGateway(() => {});
    const a = g.register("t");
    const b = g.register("t");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).not.toBe(a);
    expect(g.taskOf(a)).toBeUndefined();
    expect(g.taskOf(b)).toBe("t");
  });

  it("refuses an unknown or revoked token", async () => {
    const { g, token } = gateway();
    expect(() => g.handle("nope", call(1, "ping"))).toThrow(UnknownTokenError);
    g.revoke("task-1");
    expect(() => g.handle(token, call(1, "ping"))).toThrow(UnknownTokenError);
  });

  it("answers initialize with a version it speaks", async () => {
    const { g, token } = gateway();
    const known = await g.handle(token, call(1, "initialize", { protocolVersion: "2025-03-26" }));
    expect(known?.result).toMatchObject({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "agentherd" },
    });
    const other = await g.handle(token, call(2, "initialize", { protocolVersion: "2099-01-01" }));
    expect(other?.result).toMatchObject({ protocolVersion: "2025-06-18" });
  });

  it("answers ping, lists herd_report and ignores notifications", async () => {
    const { g, token } = gateway();
    expect(await g.handle(token, call(1, "ping"))).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    const list = (await g.handle(token, call(2, "tools/list")))?.result as {
      tools: { name: string }[];
    };
    expect(list.tools.map((t) => t.name)).toEqual(["herd_report"]);
    expect(
      await g.handle(token, { jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeUndefined();
  });

  it("allows MCP setup but refuses tool calls until this session is ready", async () => {
    const { g, reports } = gateway();
    let ready = false;
    const token = g.register("task-1", () => ready);
    const report = call(2, "tools/call", {
      name: "herd_report",
      arguments: { state: "blocked", summary: "waiting" },
    });
    expect((await g.handle(token, call(1, "tools/list")))?.result).toHaveProperty("tools");
    expect((await g.handle(token, report))?.result).toMatchObject({ isError: true });
    expect(reports).toEqual([]);
    ready = true;
    await g.handle(token, report);
    expect(reports).toEqual([["task-1", { state: "blocked", summary: "waiting" }]]);
  });

  it("hands a valid herd_report to the core for the token's task", async () => {
    const { g, token, reports } = gateway();
    const answer = await g.handle(
      token,
      call(1, "tools/call", {
        name: "herd_report",
        arguments: { state: "blocked", summary: "need keys", risks: ["no tests"] },
      }),
    );
    expect(answer?.result).toEqual({ content: [{ type: "text", text: "reported" }] });
    expect(reports).toEqual([
      ["task-1", { state: "blocked", summary: "need keys", risks: ["no tests"] }],
    ]);
  });

  it("answers a bad report or unknown tool as a tool error", async () => {
    const { g, token, reports } = gateway();
    const bad = await g.handle(
      token,
      call(1, "tools/call", { name: "herd_report", arguments: { state: "great" } }),
    );
    expect(bad?.result).toMatchObject({ isError: true });
    const unknown = await g.handle(token, call(2, "tools/call", { name: "rm_rf", arguments: {} }));
    expect(unknown?.result).toMatchObject({ isError: true });
    expect(reports).toEqual([]);
  });

  it("answers other methods with -32601", async () => {
    const { g, token } = gateway();
    expect((await g.handle(token, call(1, "resources/list")))?.error).toMatchObject({
      code: -32601,
    });
  });
});

describe("McpGateway with apps", () => {
  const SEND: AppToolInfo = {
    title: "Gmail: Send email",
    toolkit: "gmail",
    hints: { readOnly: false, create: true, update: false, destructive: false },
  };

  function withApps(answer: boolean) {
    const ran: [string, unknown][] = [];
    const asked: [string, AppCall[]][] = [];
    const apps: AppTools = {
      list: async () => [
        { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: {} },
        { name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: {} },
        { name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: {} },
        { name: "COMPOSIO_REMOTE_WORKBENCH", inputSchema: {} },
      ],
      describe: async (slugs) =>
        new Map(slugs.filter((s) => s === "GMAIL_SEND_EMAIL").map((s) => [s, SEND])),
      call: async (name, args) => {
        ran.push([name, args]);
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
    const g = new McpGateway(() => {}, {
      apps: () => apps,
      approve: async (taskId, calls) => {
        asked.push([taskId, calls]);
        return answer;
      },
      denied: (t) => `no: ${t}`,
    });
    return { g, ran, asked, token: g.register("task-1") };
  }

  it("lists no source tool directly when there is no catalog", async () => {
    const { g, token } = withApps(true);
    const list = (await g.handle(token, call(1, "tools/list")))?.result as {
      tools: { name: string }[];
    };
    expect(list.tools.map((t) => t.name)).toEqual(["herd_report"]);
  });

  it("runs a search without asking", async () => {
    const { g, token, ran, asked } = withApps(false);
    const args = { queries: [{ use_case: "send mail" }] };
    const answer = await g.handle(
      token,
      call(1, "tools/call", { name: "COMPOSIO_SEARCH_TOOLS", arguments: args }),
    );
    expect(answer?.result).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(asked).toEqual([]);
    expect(ran).toEqual([["COMPOSIO_SEARCH_TOOLS", args]]);
  });

  it("asks about each tool of a multi-execute call and runs it when allowed", async () => {
    const { g, token, ran, asked } = withApps(true);
    const args = {
      tools: [
        { tool_slug: "GMAIL_SEND_EMAIL", arguments: { to: "a@b.c" } },
        { tool_slug: "SLACK_POST", arguments: { text: "hi" } },
      ],
      sync_response_to_workbench: false,
    };
    await g.handle(
      token,
      call(1, "tools/call", { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: args }),
    );
    expect(asked).toEqual([
      [
        "task-1",
        [
          {
            slug: "GMAIL_SEND_EMAIL",
            title: "Gmail: Send email",
            toolkit: "gmail",
            hints: SEND.hints,
            arguments: { to: "a@b.c" },
          },
          { slug: "SLACK_POST", title: "SLACK_POST", toolkit: "slack", arguments: { text: "hi" } },
        ],
      ],
    ]);
    expect(ran).toEqual([["COMPOSIO_MULTI_EXECUTE_TOOL", args]]);
  });

  it("answers a denied call with a tool error and does not run it", async () => {
    const { g, token, ran } = withApps(false);
    const answer = await g.handle(
      token,
      call(1, "tools/call", {
        name: "COMPOSIO_MULTI_EXECUTE_TOOL",
        arguments: {
          tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }],
          sync_response_to_workbench: false,
        },
      }),
    );
    expect(answer?.result).toEqual({
      content: [{ type: "text", text: "no: Gmail: Send email" }],
      isError: true,
    });
    expect(ran).toEqual([]);
  });

  it("refuses hidden meta tools and a multi-execute without slugs", async () => {
    const { g, token, ran } = withApps(true);
    const hidden = await g.handle(
      token,
      call(1, "tools/call", { name: "COMPOSIO_REMOTE_WORKBENCH", arguments: {} }),
    );
    expect(hidden?.result).toMatchObject({ isError: true });
    const bad = await g.handle(
      token,
      call(2, "tools/call", { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{}] } }),
    );
    expect(bad?.result).toMatchObject({ isError: true });
    expect(ran).toEqual([]);
  });
});

describe("McpGateway app preflight", () => {
  const name = "WECOM_MESSAGE_SEND";
  const info = { title: "WeCom: Send message", toolkit: "builtin:wecom" };

  it("rejects invalid arguments before looking up or asking about a call", async () => {
    const effects: string[] = [];
    const apps = {
      list: async () => [],
      describe: async () => {
        effects.push("describe");
        return new Map();
      },
      preflight: async () => {
        throw new Error("Invalid WeCom CLI tool arguments.");
      },
      call: async () => {
        effects.push("call");
      },
    } satisfies AppTools;
    const g = new McpGateway(() => {}, {
      apps: () => apps,
      approve: async () => {
        effects.push("approve");
        return true;
      },
    });
    const answer = await g.handle(
      g.register("task-1"),
      call(1, "tools/call", {
        name,
        arguments: { access_token: "not-a-real-credential" },
      }),
    );

    expect({ result: answer?.result, effects }).toEqual({
      result: {
        isError: true,
        content: [{ type: "text", text: "app call failed: Invalid WeCom CLI tool arguments." }],
      },
      effects: [],
    });
  });

  it("gives approval only the preflight summary and runs only the prepared call if allowed", async () => {
    const asked: AppCall[] = [];
    const ran: string[] = [];
    const args = { text: "private office content" };
    const apps = {
      list: async () => [],
      describe: async () => new Map([[name, info]]),
      preflight: () => {
        const text = args.text;
        return {
          approvalArguments: { text: "omitted" },
          execute: async () => {
            ran.push(text);
            return { content: [{ type: "text", text: "ok" }] };
          },
        };
      },
      call: async () => {
        ran.push("unprepared call");
      },
    } satisfies AppTools;
    const g = new McpGateway(() => {}, {
      apps: () => apps,
      approve: async (_taskId, calls) => {
        expect(ran).toEqual([]);
        asked.push(...calls);
        args.text = "changed while waiting";
        return true;
      },
    });
    const answer = await g.handle(
      g.register("task-1"),
      call(1, "tools/call", {
        name,
        arguments: args,
      }),
    );

    expect(answer?.result).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(asked).toEqual([{ slug: name, ...info, arguments: { text: "omitted" } }]);
    expect(ran).toEqual(["private office content"]);
  });

  it.each(["WECOM_MESSAGE_SEND", "COMPOSIO_MULTI_EXECUTE_TOOL"])(
    "rejects WeCom arguments without a prepared call when invoked via %s",
    async (toolName) => {
      const effects: string[] = [];
      const apps: AppTools = {
        list: async () => [],
        describe: async () => {
          effects.push("describe");
          return new Map();
        },
        call: async () => {
          effects.push("call");
        },
      };
      const g = new McpGateway(() => {}, {
        apps: () => apps,
        approve: async () => {
          effects.push("approve");
          return true;
        },
      });
      const args = { text: "private office content" };
      const answer = await g.handle(
        g.register("task-1"),
        call(1, "tools/call", {
          name: toolName,
          arguments: toolName === name ? args : { tools: [{ tool_slug: name, arguments: args }] },
        }),
      );

      expect(answer?.result).toMatchObject({ isError: true });
      expect(effects).toEqual([]);
    },
  );
});

describe("McpGateway with a catalog", () => {
  const READ: AppToolInfo = {
    title: "Gmail: List emails",
    toolkit: "gmail",
    hints: { readOnly: true, create: false, update: false, destructive: false },
  };
  const WRITE: AppToolInfo = {
    title: "Gmail: Send email",
    toolkit: "gmail",
    hints: { readOnly: false, create: true, update: false, destructive: false },
  };

  function withCatalog() {
    const ran: [string, unknown][] = [];
    const asked: AppCall[][] = [];
    const apps: AppTools = {
      list: async () => [
        { name: "DOCS_CHECK", description: "Check a document", inputSchema: {} },
        { name: "GMAIL_LIST_EMAILS", description: "List emails", inputSchema: {} },
        { name: "GMAIL_SEND_EMAIL", description: "Send an email", inputSchema: {} },
      ],
      describe: async (slugs) => {
        const out = new Map<string, AppToolInfo>();
        if (slugs.includes("GMAIL_LIST_EMAILS")) out.set("GMAIL_LIST_EMAILS", READ);
        if (slugs.includes("GMAIL_SEND_EMAIL")) out.set("GMAIL_SEND_EMAIL", WRITE);
        return out;
      },
      call: async (name, args) => {
        ran.push([name, args]);
        return { content: [{ type: "text", text: `${name} ran` }] };
      },
    };
    const catalog = new ToolCatalog([
      { connection: "小红书", tools: () => undefined },
      { connection: "Gmail", tools: () => apps },
    ]);
    const g = new McpGateway(() => {}, {
      apps: () => apps,
      catalog: () => catalog,
      approve: async (_taskId, calls) => {
        asked.push(calls);
        return true;
      },
    });
    return { g, ran, asked, token: g.register("task-1") };
  }

  const textOf = (answer: { result?: unknown } | undefined): string => {
    const result = answer?.result as { content?: { text?: string }[]; isError?: boolean };
    return result.content?.[0]?.text ?? "";
  };

  it("lists the fixed set, not the source's tools", async () => {
    const { g, token } = withCatalog();
    const list = (await g.handle(token, call(1, "tools/list")))?.result as {
      tools: { name: string }[];
    };
    expect(list.tools.map((t) => t.name)).toEqual([
      "herd_report",
      "DOCS_CHECK",
      "tool_search",
      "tool_show",
      "tool_call",
    ]);
  });

  it("tool_search finds a tool and says which connection is off", async () => {
    const { g, token } = withCatalog();
    const found = await g.handle(
      token,
      call(1, "tools/call", { name: "tool_search", arguments: { query: "send" } }),
    );
    expect(textOf(found)).toContain("GMAIL_SEND_EMAIL");
    expect(textOf(found)).toContain("write");
    const off = await g.handle(
      token,
      call(2, "tools/call", { name: "tool_search", arguments: { query: "小红书" } }),
    );
    expect(textOf(off)).toContain("小红书");
    expect(textOf(off)).toContain("connection_open");
    const on = await g.handle(token, call(3, "tools/call", { name: "tool_search", arguments: {} }));
    expect(textOf(on)).toContain("- Gmail: 3 tools");
  });

  it("tool_show explains a tool and names one that is missing", async () => {
    const { g, token } = withCatalog();
    const shown = await g.handle(
      token,
      call(1, "tools/call", { name: "tool_show", arguments: { name: "GMAIL_LIST_EMAILS" } }),
    );
    expect(textOf(shown)).toContain("read-only");
    expect(textOf(shown)).toContain("Arguments:");
    const missing = await g.handle(
      token,
      call(2, "tools/call", { name: "tool_show", arguments: { name: "NOPE" } }),
    );
    expect(textOf(missing)).toContain("no tool or skill named NOPE");
    expect((missing?.result as { isError?: boolean } | undefined)?.isError).toBe(true);
  });

  it("tool_call hands every call to the same pipeline, hints and all", async () => {
    const { g, token, ran, asked } = withCatalog();
    const read = await g.handle(
      token,
      call(1, "tools/call", {
        name: "tool_call",
        arguments: { name: "GMAIL_LIST_EMAILS", args: {} },
      }),
    );
    expect(textOf(read)).toBe("GMAIL_LIST_EMAILS ran");
    const write = await g.handle(
      token,
      call(2, "tools/call", {
        name: "tool_call",
        arguments: { name: "GMAIL_SEND_EMAIL", args: { to: "a@b.c" } },
      }),
    );
    expect(textOf(write)).toBe("GMAIL_SEND_EMAIL ran");
    // The gateway does not decide: `approveAppCalls` runs the read-only rule and keeps reads off
    // the owner's screen.
    expect(asked.map((calls) => calls.map((c) => c.slug))).toEqual([
      ["GMAIL_LIST_EMAILS"],
      ["GMAIL_SEND_EMAIL"],
    ]);
    expect(asked[0]?.[0]?.hints?.readOnly).toBe(true);
    expect(asked[1]?.[0]?.hints?.create).toBe(true);
    expect(ran).toEqual([
      ["GMAIL_LIST_EMAILS", {}],
      ["GMAIL_SEND_EMAIL", { to: "a@b.c" }],
    ]);
  });

  it("tool_call refuses the entry tools and unknown names", async () => {
    const { g, token } = withCatalog();
    const entry = await g.handle(
      token,
      call(1, "tools/call", { name: "tool_call", arguments: { name: "tool_search", args: {} } }),
    );
    expect(textOf(entry)).toContain("called directly");
    const unknown = await g.handle(
      token,
      call(2, "tools/call", { name: "tool_call", arguments: { name: "NOPE", args: {} } }),
    );
    expect(textOf(unknown)).toContain("no tool named NOPE");
    expect((unknown?.result as { isError?: boolean } | undefined)?.isError).toBe(true);
  });
});

describe("parseReport", () => {
  it("cuts a long summary to 600 characters", async () => {
    const r = parseReport({ state: "ready", summary: "x".repeat(700) });
    expect(typeof r === "string" ? r : r.summary.length).toBe(600);
  });

  it("rejects a missing summary and non-string lists", async () => {
    expect(typeof parseReport({ state: "ready" })).toBe("string");
    expect(typeof parseReport({ state: "ready", summary: "s", tests: [1] })).toBe("string");
    expect(typeof parseReport("nope")).toBe("string");
  });
});

it("revoking the desktop token during approval suppresses dispatch even without a mode guard", async () => {
  const calls: string[] = [];
  let release!: (answer: boolean) => void;
  const approval = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  let requested!: () => void;
  const seen = new Promise<void>((resolve) => {
    requested = resolve;
  });
  const g = new McpGateway(() => {}, {
    apps: () => ({
      list: async () => [],
      describe: async () => new Map(),
      call: async (name) => {
        calls.push(name);
        return {};
      },
    }),
    approve: async () => {
      requested();
      return approval;
    },
  });
  const token = g.register("desktop");
  const first = g.handle(token, call(1, "tools/call", { name: "FIXTURE_ACTION", arguments: {} }));
  await seen;
  expect(g.hasPendingCall("desktop")).toBe(true);
  expect(g.hasPendingCall("other")).toBe(false);
  g.register("desktop");
  expect(g.hasPendingCall("desktop")).toBe(true);
  release(true);
  expect((await first)?.result).toMatchObject({ isError: true });
  expect(calls).toEqual([]);
  expect(g.hasPendingCall("desktop")).toBe(false);
});
