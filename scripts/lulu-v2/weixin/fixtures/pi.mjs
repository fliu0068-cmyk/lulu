// A loopback-only, scripted model for the local Pi binary. Each turn can
// write and read hello.html. No provider credentials or live API.
import { createServer } from "node:http";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

export function dirtyProject(home, name) {
  const cwd = join(home, name, "测试项目");
  mkdirSync(cwd, { recursive: true });
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
      },
    });
  git("init", "-q");
  writeFileSync(join(cwd, "index.html"), "staged");
  git("add", "index.html");
  writeFileSync(join(cwd, "index.html"), "unstaged");
  writeFileSync(join(cwd, "draft"), "untracked");
  const state = () => [
    git("status", "--porcelain", "--untracked-files=all"),
    ...[".git/index", "index.html", "draft"].map((file) =>
      readFileSync(join(cwd, file)),
    ),
  ];
  const before = state();
  return () => assert.deepEqual(state(), before);
}

export const html = '<main style="text-align:center">Hello Lulu</main>';

export async function scriptedPi(t, steps = ["write", "read"], page = html, revision) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (
      req.url !== "/v1/chat/completions" ||
      req.method !== "POST" ||
      requests.length >= steps.length + 1
    )
      return res.writeHead(400).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const index = requests.push(JSON.parse(raw)) - 1;
    const name = steps[index];
    const delta = name
      ? {
          tool_calls: [
            {
              index: 0,
              id: "call_" + name + index,
              type: "function",
              function: {
                name,
                arguments: JSON.stringify({
                  path: "hello.html",
                  ...(index === 0
                    ? { content: page }
                    : name === "lulu_edit_heading"
                      ? { heading: revision }
                    : name === "write"
                      ? {
                          content: revision ?? page.replace(
                            "text-align:center",
                            "text-align:center;color:blue",
                          ),
                        }
                      : {}),
                }),
              },
            },
          ],
        }
      : { content: "已创建并读回 hello.html。" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta, finish_reason) =>
      res.write(
        "data: " +
          JSON.stringify({
            id: "fixture-" + index,
            object: "chat.completion.chunk",
            model: "fixture",
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n",
      );
    chunk({ role: "assistant", ...delta }, null);
    chunk({}, name ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return {
    requests,
    env: {
      AGENTHERD_PI_KEY: "fixture",
      AGENTHERD_PI_MODEL: JSON.stringify({
        api: "openai-completions",
        id: "fixture",
        name: "Fixture",
        baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
        input: ["text"],
        reasoning: false,
        contextWindow: 128000,
        maxTokens: 8192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    },
  };
}
