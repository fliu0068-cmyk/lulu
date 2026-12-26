// Load the production Pi gate in a separate process anchored to a disposable cwd.
// Only the Pi callbacks and owner decision are simulated.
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
    const module = new URL("../../../apps/agentherd/packages/pi-acp/extension/gate.ts", import.meta.url);
    const body = `
      import gate, { CREATE_PAGE, decodeQuestion } from ${JSON.stringify(module.href)};
      import assert from "node:assert/strict";
      import { renameSync, mkdirSync, unlinkSync } from "node:fs";
      const handlers = new Map();
      let active = ["write","read","bash"], tool, aborted = false;
      gate({
        on: (name, fn) => handlers.set(name, fn),
        getActiveTools: () => active,
        setActiveTools: (names) => { active = names; },
        registerTool: (value) => { tool = value; active.push(tool.name); },
      });
      handlers.get("session_start")();
      assert.deepEqual(active, [CREATE_PAGE]);
      const input = {path: "hello.html", content: "<p>你好</p>"};
      const request = (select) => handlers.get("tool_call")(
        {toolCallId:"fixture",toolName:CREATE_PAGE,input},
        {cwd:process.cwd(),hasUI:true,ui:{select}},
      );
      const decision = await request(async (title) => {
        assert.deepEqual(decodeQuestion(title).input, input);
        return "allow";
      });
      assert.equal(decision, undefined);
      const call = (args = input, signal, id = "fixture") =>
        tool.execute(id, args, signal, undefined, {abort(){aborted=true;}});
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
          AGENTHERD_PI_NEW_PAGE: "hello.html",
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
    await assert.rejects(call(), /matching page approval/);
  `);
  assert.deepEqual(readdirSync(cwd), []);
});

for (const kind of ["existing", "symlink", "hardlink"]) {
  test("checked page preserves an existing target: " + kind, (t) => {
    const { file, outside, run } = worker(t);
    if (kind === "existing") writeFileSync(file, "original");
    if (kind === "symlink") symlinkSync(outside, file);
    if (kind === "hardlink") linkSync(outside, file);
    run('await assert.rejects(call(), /Could not create/); assert.ok(aborted);');
    assert.equal(readFileSync(file, "utf8"), "original");
  });
}

test("checked page rejects replacement of its directory before execution", (t) => {
  const { root, cwd, run } = worker(t);
  run(`
    const dir = process.cwd();
    renameSync(dir, dir + "-moved");
    mkdirSync(dir);
    await assert.rejects(call(), /matching page approval/);
  `);
  for (const name of [cwd, join(root, "task-moved")])
    assert.deepEqual(readdirSync(name), []);
});

test("checked page rejects cancellation, other paths, content and extra actions", (t) => {
  const { root, cwd, run } = worker(t);
  for (const args of [
    "input, AbortSignal.abort()",
    'input, undefined, "another-call"',
    '{...input, path: "../other.html"}',
    '{...input, path: "new/hello.html"}',
    '{...input, content: "<script>fetch(1)</script>"}',
    '{...input, command: "pwd"}',
  ]) {
    run(
      `await assert.rejects(call(${args})); await assert.rejects(call(), /matching page approval/);`,
    );
    assert.deepEqual(readdirSync(cwd), []);
    assert.deepEqual(readdirSync(root).sort(), ["draft", "task"]);
  }
});

test("a second question or an ended turn cannot reuse the first approval", (t) => {
  const { cwd, run } = worker(t);
  run(`
    assert.ok((await request(() => assert.fail("asked twice"))).block);
    handlers.get("agent_end")();
    await assert.rejects(call(), /matching page approval/);
    assert.deepEqual(active, ["write","read","bash"]);
  `);
  assert.deepEqual(readdirSync(cwd), []);
});

test("the first page requires one approval and restores ordinary tools for later edits", async () => {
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
      registerTool: (tool) => active.push(tool.name),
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
  assert.deepEqual(active, ["lulu_create_html"]);
  let asks = 0;
  const call = (toolName, input) =>
    handlers.get("tool_call")(
      { toolName, input, toolCallId: "fixture" },
      {
        cwd: process.cwd(),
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
  assert.equal(asks, 0);
  assert.ok((await call("lulu_create_html", { path: "demo.html", content: "<p>test</p>" })).block);
  assert.equal(asks, 1);
  assert.ok((await call("lulu_create_html", { path: "demo.html", content: "<p>retry</p>" })).block);
  assert.equal(asks, 1);
  handlers.get("agent_end")();
  assert.deepEqual(active, original);
  assert.ok((await call("bash", { command: "pwd && ls -la" })).block);
  assert.equal(asks, 2);
});

test("an initial restricted turn cannot add missing tools or accept a late approval", async () => {
  const { default: gate, CREATE_PAGE } = await import(
    "../../../apps/agentherd/packages/pi-acp/extension/gate.ts"
  );
  for (const original of [["read"], ["write"], ["write", "read"]]) {
    let active = original.slice(), tool;
    const events = new Map();
    const env = process.env.AGENTHERD_PI_NEW_PAGE;
    try {
      process.env.AGENTHERD_PI_NEW_PAGE = "demo.html";
      gate({
        registerTool: (value) => { tool = value; active.push(value.name); },
        on: (name, callback) => events.set(name, callback),
        getActiveTools: () => active,
        setActiveTools: (names) => { active = names; },
      });
    } finally {
      if (env === undefined) delete process.env.AGENTHERD_PI_NEW_PAGE;
      else process.env.AGENTHERD_PI_NEW_PAGE = env;
    }
    events.get("session_start")();
    const input = { path: "demo.html", content: "<p>new</p>" };
    const decision = Promise.withResolvers();
    let asks = 0;
    const pending = events.get("tool_call")(
      { toolCallId: "late", toolName: CREATE_PAGE, input },
      { cwd: process.cwd(), hasUI: true, ui: { select: () => { asks++; return decision.promise; } } },
    );
    assert.deepEqual(active, original.length === 2 ? [CREATE_PAGE] : []);
    assert.equal(asks, original.length === 2 ? 1 : 0);
    events.get("agent_end")();
    decision.resolve("allow");
    assert.ok((await pending).block);
    assert.deepEqual(active, original);
    await assert.rejects(tool.execute("late", input), /matching page approval/);
  }
});
