// The Pi experiment runs in a separate process anchored to a disposable cwd.
// No network, model credentials, owner's data or production registration.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function worker(t) {
  const root = mkdtempSync(join(tmpdir(), "checked-page-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "task");
  mkdirSync(cwd);
  const file = join(cwd, "hello.html");
  const outside = join(root, "draft");
  writeFileSync(outside, "original");
  function run(script) {
    const module = new URL("./fixtures/create-checked.mjs", import.meta.url);
    const body = `
      import checked from ${JSON.stringify(module.href)};
      import assert from "node:assert/strict";
      import { renameSync, mkdirSync, unlinkSync } from "node:fs";
      let tool;
      checked({registerTool(t) { tool = t; }});
      assert.ok(tool);
      const input = {path: "hello.html", content: tool.parameters.properties.content.const};
      const call = (args = input, signal) => tool.execute("fixture", args, signal);
      ${script}
    `;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", body],
      {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        env: {
          LULU_TEST_TASKS: root,
          AGENTHERD_PI_MODEL: JSON.stringify({ baseUrl: "http://127.0.0.1:1" }),
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(outside, "utf8"), "original");
  }
  return { root, cwd, file, outside, run };
}

test("checked page consumes one attempt, even after the file is removed", (t) => {
  const { cwd, run } = worker(t);
  run(`
    const [one, two] = await Promise.allSettled([call(), call()]);
    assert.equal(one.status, "fulfilled");
    assert.equal(one.value.content[0].text, input.content);
    assert.equal(two.status, "rejected");
    unlinkSync(input.path);
    await assert.rejects(call(), /used/);
  `);
  assert.deepEqual(readdirSync(cwd), []);
});

for (const kind of ["existing", "symlink", "hardlink"]) {
  test("checked page preserves an existing target: " + kind, (t) => {
    const { file, outside, run } = worker(t);
    if (kind === "existing") writeFileSync(file, "original");
    if (kind === "symlink") symlinkSync(outside, file);
    if (kind === "hardlink") linkSync(outside, file);
    run('await assert.rejects(call(), { code: "EEXIST" });');
    assert.equal(readFileSync(file, "utf8"), "original");
  });
}

test("checked page rejects replacement of its directory before execution", (t) => {
  const { root, cwd, run } = worker(t);
  run(`
    const dir = process.cwd();
    renameSync(dir, dir + "-moved");
    mkdirSync(dir);
    await assert.rejects(call(), /outside fixture/);
  `);
  for (const name of [cwd, join(root, "task-moved")])
    assert.deepEqual(readdirSync(name), []);
});

test("checked page rejects cancellation, other paths, content and extra actions", (t) => {
  const { root, cwd, run } = worker(t);
  for (const args of [
    "input, AbortSignal.abort()",
    '{...input, path: "../other.html"}',
    '{...input, path: "new/hello.html"}',
    '{...input, content: "<script>fetch(1)</script>"}',
    '{...input, command: "pwd"}',
  ]) {
    run(
      `await assert.rejects(call(${args})); await assert.rejects(call(), /used/);`,
    );
    assert.deepEqual(readdirSync(cwd), []);
    assert.deepEqual(readdirSync(root).sort(), ["draft", "task"]);
  }
});

test("the ordinary Pi page turn still asks for writes and restores tools for follow-ups", async () => {
  const { default: gate } = await import(
    "../../../apps/agentherd/packages/pi-acp/extension/gate.ts"
  );
  const env = process.env.AGENTHERD_PI_NEW_PAGE;
  const handlers = new Map();
  let active = ["bash", "write", "read", "ls"];
  const original = [...active];
  try {
    process.env.AGENTHERD_PI_NEW_PAGE = "demo.html";
    gate({
      on: (name, fn) => handlers.set(name, fn),
      getActiveTools: () => [...active],
      setActiveTools: (names) => {
        active = [...names];
      },
    });
  } finally {
    if (env === undefined) delete process.env.AGENTHERD_PI_NEW_PAGE;
    else process.env.AGENTHERD_PI_NEW_PAGE = env;
  }
  handlers.get("session_start")();
  assert.deepEqual(active.sort(), ["read", "write"]);
  let asks = 0;
  const call = (toolName, input) =>
    handlers.get("tool_call")(
      { toolName, input, toolCallId: "fixture" },
      {
        cwd: "/project",
        hasUI: true,
        ui: {
          select: async () => {
            asks++;
            return "deny";
          },
        },
      },
    );
  assert.ok((await call("bash", { command: "pwd && ls -la" })).block);
  assert.ok((await call("read", { path: "../draft.html" })).block);
  assert.ok((await call("write", { path: "other.html" })).block);
  assert.equal(asks, 0);
  assert.ok((await call("write", { path: "demo.html" })).block);
  assert.equal(asks, 1);
  handlers.get("agent_end")();
  assert.deepEqual(active, original);
  assert.ok((await call("bash", { command: "pwd && ls -la" })).block);
  assert.equal(asks, 2);
});
