// 小红书 in the host (ADR 0058): the server's REST answers become notices, tools get the
// XIAOHONGSHU_ prefix with sign-in tools hidden, writes are not read-only, and Composio and
// 小红书 tools are offered side by side.

import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppTools } from "@agentherd/core";
import { describe, expect, it } from "vitest";
import { findChrome } from "../src/cdp.ts";
import { combineApps, Socials } from "../src/socials.ts";
import { XHS_VERSION, Xiaohongshu, xhsAsset } from "../src/xiaohongshu.ts";
import { Zhihu, type ZhihuBrowser } from "../src/zhihu.ts";

function fakeServer(signedIn: boolean, loginAnswer?: () => Response) {
  const calls: string[] = [];
  const json = (data: unknown) =>
    new Response(JSON.stringify({ success: true, data }), {
      headers: { "content-type": "application/json" },
    });
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const path = url.replace(/^http:\/\/127\.0\.0\.1:\d+/, "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "/health") return new Response("ok");
    if (path === "/api/v1/login/status") {
      if (loginAnswer !== undefined) return loginAnswer();
      return json({ is_logged_in: signedIn, ...(signedIn ? { username: "小羊不吃草" } : {}) });
    }
    if (path === "/api/v1/notifications/unread") {
      // The real server wraps these answers twice.
      return json({ data: { mentions: 2, likes: 0, connections: 1, unread: 3 } });
    }
    if (path === "/api/v1/notifications/list") {
      return json({
        data: {
          tab: "mentions",
          items: [
            {
              id: "n1",
              title: "评论了你的笔记",
              from: { nickname: "阿花" },
              comment_text: "求链接",
              feed_id: "f1",
              feed_xsec_token: "tok=",
              feed_title: "AgentHerd 上手",
            },
          ],
        },
      });
    }
    if (path === "/mcp") {
      const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result =
        body.method === "tools/list"
          ? {
              tools: [
                { name: "search_feeds", inputSchema: {} },
                { name: "publish_content", inputSchema: {} },
                { name: "get_login_qrcode", inputSchema: {} },
                { name: "delete_cookies", inputSchema: {} },
              ],
            }
          : { content: [{ type: "text", text: "ok" }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchFn };
}

function platform(signedIn: boolean, loginAnswer?: () => Response, os?: NodeJS.Platform) {
  const server = fakeServer(signedIn, loginAnswer);
  const env: NodeJS.ProcessEnv[] = [];
  const states: string[] = [];
  const home = join("/tmp", "agentherd-xhs-test");
  const x: Xiaohongshu = new Xiaohongshu({
    home,
    platform: os,
    seed: 7,
    changed: () => states.push(x.state),
    fetch: server.fetchFn,
    binary: async () => "/bin/true",
    launch: (_bin, _args, e) => {
      env.push(e);
      const child = new EventEmitter() as ChildProcess;
      (child as unknown as { kill: () => boolean }).kill = () => true;
      return child;
    },
  });
  return { x, home, server, env, states };
}

function failedLogin(body: unknown): () => Response {
  return () =>
    new Response(JSON.stringify(body), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
}

const leaklessFailure = {
  Op: "fork/exec",
  Path: "C:\\Users\\x\\AppData\\Local\\Temp\\leakless-amd64-adb80298fa6a3af7ced8b1c9b5f18007\\leakless.exe",
  Err: 225,
};

describe("小红书 (ADR 0058)", () => {
  it("starts with its own token and cookie file, and reads the sign-in", async () => {
    const { x, home, env, states } = platform(true);
    await x.start();
    expect(states).toEqual(["starting", "ready"]);
    expect(x.account).toBe("小羊不吃草");
    expect(env[0]?.AUTH_TOKEN).toMatch(/^[0-9a-f]{48}$/);
    expect(env[0]?.COOKIES_PATH).toBe(join(home, "xiaohongshu", "cookies.json"));
    expect(env[0]?.XHS_FP_SEED).toBe("7");
    x.stop();
    expect(x.state).toBe("off");
  });

  it("goes to 小红书 directly, not through the Mac's proxy or VPN", async () => {
    // Through an overseas exit 小红书 sends the browser to RedNote, whose page is too slow
    // for the server's 30-second sign-in check.
    const { x, env } = platform(true);
    await x.start();
    expect(env[0]?.XHS_PROXY).toBe("direct://");
    x.stop();
  });

  it("says what the server's error was, never [object Object]", async () => {
    const cases: [unknown, string][] = [
      [
        { error: "服务器内部错误", code: "INTERNAL_ERROR", details: {} },
        "小红书 login/status: 服务器内部错误",
      ],
      [
        { error: "检查登录状态失败", details: "context deadline exceeded" },
        "小红书 login/status: 检查登录状态失败 (context deadline exceeded)",
      ],
      [
        { error: "服务器内部错误", details: { reason: "browser closed" } },
        '小红书 login/status: 服务器内部错误 ({"reason":"browser closed"})',
      ],
    ];
    for (const [body, problem] of cases) {
      const { x } = platform(true, failedLogin(body));
      await x.start();
      expect(x.state).toBe("failed");
      expect(x.problem).toBe(problem);
      x.stop();
    }
  });

  it("points owners to Protection History when Windows blocks the browser helper", async () => {
    const { x } = platform(
      true,
      failedLogin({ error: "服务器内部错误", details: leaklessFailure }),
      "win32",
    );
    await x.start();
    expect(x.state).toBe("failed");
    expect(x.problem).toBe(
      "小红书 login/status: Windows 报告浏览器辅助程序 leakless.exe 因检测到病毒或潜在有害软件而无法运行（错误 225）。请查看 Windows 安全中心的保护历史记录；上游问题：https://github.com/xpzouying/xiaohongshu-mcp/issues/879",
    );
    x.stop();
  });

  it.each([
    ["access denied", "win32", { ...leaklessFailure, Err: 5 }],
    ["a different operation", "win32", { ...leaklessFailure, Op: "open" }],
    ["a different directory", "win32", { ...leaklessFailure, Path: "C:\\tools\\leakless.exe" }],
    ["a path without a directory", "win32", { ...leaklessFailure, Path: "leakless.exe" }],
    ["a non-Windows host", "linux", leaklessFailure],
  ] as const)("preserves the server error for %s", async (_reason, os, details) => {
    const { x } = platform(true, failedLogin({ error: "服务器内部错误", details }), os);
    await x.start();
    expect(x.problem).toBe(`小红书 login/status: 服务器内部错误 (${JSON.stringify(details)})`);
    x.stop();
  });

  it("gives no tools until signed in", async () => {
    const { x } = platform(false);
    await x.start();
    expect(x.state).toBe("signed-out");
    expect(x.tools()).toBeUndefined();
    x.stop();
  });

  it("reads unread counts and notices", async () => {
    const { x } = platform(true);
    await x.start();
    expect(await x.unread()).toEqual({ mentions: 2, likes: 0, follows: 1 });
    expect(await x.notices("mentions")).toEqual([
      {
        id: "n1",
        kind: "mentions",
        who: "阿花",
        text: "求链接",
        on: "AgentHerd 上手",
        url: "https://www.xiaohongshu.com/explore/f1?xsec_token=tok%3D",
      },
    ]);
    x.stop();
  });

  it("names tools XIAOHONGSHU_, hides sign-in, and marks writes", async () => {
    const { x, server } = platform(true);
    await x.start();
    const tools = x.tools() as AppTools;
    expect((await tools.list()).map((t) => t.name)).toEqual([
      "XIAOHONGSHU_SEARCH_FEEDS",
      "XIAOHONGSHU_PUBLISH_CONTENT",
    ]);
    const info = await tools.describe(["XIAOHONGSHU_SEARCH_FEEDS", "XIAOHONGSHU_PUBLISH_CONTENT"]);
    expect(info.get("XIAOHONGSHU_SEARCH_FEEDS")?.hints?.readOnly).toBe(true);
    expect(info.get("XIAOHONGSHU_PUBLISH_CONTENT")?.hints?.readOnly).toBe(false);
    await tools.call("XIAOHONGSHU_SEARCH_FEEDS", { keyword: "agent" });
    expect(server.calls.filter((c) => c === "POST /mcp").length).toBeGreaterThan(0);
    await expect(tools.call("XIAOHONGSHU_DELETE_COOKIES", {})).rejects.toThrow(/unknown tool/);
    x.stop();
  });
});

describe("combineApps", () => {
  const source = (names: string[], calls: string[]): AppTools => ({
    list: async () => names.map((name) => ({ name, inputSchema: {} })),
    describe: async (slugs) =>
      new Map(slugs.map((s) => [s, { title: s.toLowerCase(), toolkit: names[0] ?? "" }])),
    call: async (name) => {
      calls.push(name);
      return {};
    },
  });

  it("sends each call to the source that listed the tool", async () => {
    const a: string[] = [];
    const b: string[] = [];
    const both = combineApps([
      source(["COMPOSIO_MULTI_EXECUTE_TOOL"], a),
      source(["XIAOHONGSHU_SEARCH_FEEDS"], b),
    ]) as AppTools;
    expect((await both.list()).map((t) => t.name)).toEqual([
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "XIAOHONGSHU_SEARCH_FEEDS",
    ]);
    await both.call("XIAOHONGSHU_SEARCH_FEEDS", {});
    await both.call("COMPOSIO_MULTI_EXECUTE_TOOL", {});
    expect(a).toEqual(["COMPOSIO_MULTI_EXECUTE_TOOL"]);
    expect(b).toEqual(["XIAOHONGSHU_SEARCH_FEEDS"]);
  });

  it("is the one source when there is only one", () => {
    const only = source([], []);
    expect(combineApps([undefined, only])).toBe(only);
    expect(combineApps([undefined])).toBeUndefined();
  });
});

/** A 知乎 page that answers like the site, signed in or not. */
function fakeZhihu(signedIn = true) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  let stopped = false;
  const browser: ZhihuBrowser = {
    start: async () => {
      stopped = false;
    },
    running: () => !stopped,
    signedIn: async () => signedIn,
    qrCode: async () => "data:image/png;base64,QR",
    doneSignIn: async () => {},
    clearCookies: async () => {
      signedIn = false;
    },
    stop: () => {
      stopped = true;
    },
    pageData: async (url) => ({
      initialState: {
        entities: {
          articles: { [url.split("/").pop() as string]: { title: "文章", content: "<p>正文</p>" } },
        },
      },
    }),
    call: async (method, path, body) => {
      calls.push({ method, path, body });
      if (!signedIn) return [401, { error: { message: "请登录" } }];
      if (path.startsWith("/api/v4/me")) return [200, { name: "我借此火", url_token: "me" }];
      if (path.startsWith("/api/v4/notifications/v2/default")) {
        return [
          200,
          {
            data: [
              {
                id: "1",
                is_read: false,
                content: {
                  verb: "评论了你的回答",
                  actors: [{ name: "小王" }],
                  target: {
                    text: "如何学 Agent",
                    link: "https://www.zhihu.com/question/9/answer/8",
                  },
                  extend: { text: "<p>写得好</p>" },
                },
              },
              {
                id: "2",
                is_read: false,
                content: { verb: " 的提问等你来答", actors: [{ name: "某人" }], target: {} },
              },
            ],
          },
        ];
      }
      if (path.startsWith("/api/v4/notifications/v2/")) return [200, { data: [] }];
      if (path.startsWith("/api/v4/comment_v5/")) return [200, { id: 77 }];
      return [404, { error: { message: "没有" } }];
    },
  };
  return { browser, calls };
}

describe("知乎 (ADR 0058)", () => {
  it("reads the sign-in from the page and the account from /me", async () => {
    const { browser } = fakeZhihu(true);
    const z = new Zhihu({ home: "/tmp/none", changed: () => {}, browser });
    await z.start();
    expect(z.state).toBe("ready");
    expect(z.account).toBe("我借此火");

    const out = fakeZhihu(false);
    const signedOut = new Zhihu({ home: "/tmp/none", changed: () => {}, browser: out.browser });
    await signedOut.start();
    expect(signedOut.state).toBe("signed-out");
    expect(signedOut.tools()).toBeUndefined();
    expect((await signedOut.loginCode()).image).toBe("data:image/png;base64,QR");
    signedOut.kill();
  });

  it("counts unread notices and leaves invitations out", async () => {
    const { browser } = fakeZhihu();
    const z = new Zhihu({ home: "/tmp/none", changed: () => {}, browser });
    await z.start();
    expect(await z.unread()).toEqual({ mentions: 1, likes: 0, follows: 0 });
    expect(await z.notices("mentions")).toEqual([
      {
        id: "1",
        kind: "mentions",
        who: "小王",
        text: "评论了你的回答：写得好",
        on: "如何学 Agent",
        url: "https://www.zhihu.com/question/9/answer/8",
      },
    ]);
  });

  it("names tools ZHIHU_, marks writes, and comments as the owner", async () => {
    const { browser, calls } = fakeZhihu();
    const z = new Zhihu({ home: "/tmp/none", changed: () => {}, browser });
    await z.start();
    const tools = z.tools() as AppTools;
    const names = (await tools.list()).map((t) => t.name);
    expect(names).toContain("ZHIHU_SEARCH");
    expect(names).toContain("ZHIHU_POST_COMMENT");
    const info = await tools.describe(["ZHIHU_SEARCH", "ZHIHU_POST_COMMENT", "ZHIHU_VOTE_UP"]);
    expect(info.get("ZHIHU_SEARCH")?.hints?.readOnly).toBe(true);
    expect(info.get("ZHIHU_POST_COMMENT")?.hints?.readOnly).toBe(false);
    expect(info.get("ZHIHU_VOTE_UP")?.hints?.readOnly).toBe(false);

    await tools.call("ZHIHU_POST_COMMENT", {
      on: "answer",
      id: "https://www.zhihu.com/question/9/answer/123456",
      content: "谢谢",
    });
    expect(calls.at(-1)).toEqual({
      method: "POST",
      path: "/api/v4/comment_v5/answers/123456/comment",
      body: { content: "谢谢" },
    });
    const article = (await tools.call("ZHIHU_GET_ARTICLE", { article_id: "555555" })) as {
      content: { text: string }[];
    };
    expect(article.content[0]?.text).toContain("正文");
  });

  it("turns signed-out when the site says so", async () => {
    const fake = fakeZhihu();
    const z = new Zhihu({ home: "/tmp/none", changed: () => {}, browser: fake.browser });
    await z.start();
    await z.logout();
    expect(z.state).toBe("signed-out");
    await expect(z.unread()).rejects.toThrow("知乎登录已失效");
  });

  it("resolves Windows Chrome/Edge paths and xiaohongshu-mcp Windows binary", async () => {
    expect(
      findChrome(
        "win32",
        { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" },
        (p) => p === "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      ),
    ).toBe("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
    expect(
      findChrome(
        "win32",
        { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" },
        (p) => p === "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      ),
    ).toBe("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");

    expect(xhsAsset("win32", "x64")).toBe("xiaohongshu-mcp-windows-amd64.exe");
    expect(xhsAsset("win32", "arm64")).toBe("xiaohongshu-mcp-windows-amd64.exe");
    expect(xhsAsset("darwin", "arm64")).toBe("xiaohongshu-mcp-darwin-arm64");
    expect(xhsAsset("linux", "x64")).toBe("xiaohongshu-mcp-linux-amd64");

    const home = mkdtempSync(join(tmpdir(), "xhs-win-"));
    const fetchedUrls: string[] = [];
    const launchedBins: string[] = [];
    const server = fakeServer(true);
    const x = new Xiaohongshu({
      home,
      seed: 1,
      platform: "win32",
      arch: "x64",
      changed: () => {},
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith("https://github.com/")) {
          fetchedUrls.push(url);
          return new Response(Buffer.from("MZ"));
        }
        return server.fetchFn(input, init);
      },
      launch: (bin) => {
        launchedBins.push(bin);
        const child = new EventEmitter() as ChildProcess;
        (child as unknown as { kill: () => boolean }).kill = () => true;
        return child;
      },
    });
    await x.start();
    expect(fetchedUrls[0]).toContain("xiaohongshu-mcp-windows-amd64.exe");
    expect(launchedBins[0]).toBe(join(home, "bin", `xiaohongshu-mcp-${XHS_VERSION}.exe`));
    x.stop();

    const socials = new Socials({
      home,
      changed: () => {},
      xiaohongshu: x,
      zhihu: new Zhihu({ home, changed: () => {}, browser: fakeZhihu(true).browser }),
    });
    expect(socials.views().map((v) => [v.platform, v.available])).toEqual([
      ["xiaohongshu", true],
      ["zhihu", true],
    ]);
  });
});
