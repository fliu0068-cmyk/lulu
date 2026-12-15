// E2E for ADR 0112: a profile with a required permission mode (ZCode) prepares every session
// before work — `session/set_mode`, confirmed by the running session itself — before the first
// prompt, before a replay, and again on the replacement session. The owner's account choice
// survives recovery: ZCode is never an automatic substitute, and a ZCode task never falls back.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FakeChannel, type SentMessage } from "@agentherd/channel-fake";
import type { AgentProfile, ItemView, Mode, ReportView } from "@agentherd/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";

const MOCK_INDEX = fileURLToPath(new URL("../../../mock-agent/src/index.ts", import.meta.url));
const MOCK_SDK = fileURLToPath(
  new URL(
    "../../../mock-agent/node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js",
    import.meta.url,
  ),
);
let herds: { herd: Herd; store: Store }[] = [];

afterEach(async () => {
  for (const o of herds) {
    await o.herd.stop();
    o.store.close();
  }
  herds = [];
});

/**
 * A mock agent whose diagnostics land in `log`: the wrapper mirrors mock-agent's CLI so the
 * tests can read the order of `mode`, `load` and `prompt` lines.
 */
function zcodeProfile(
  home: string,
  script: string,
  log: string,
  opts: { id?: string; plain?: boolean } = {},
): AgentProfile {
  const id = opts.id ?? "zcode";
  const scriptFile = join(home, `${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(
    scriptFile,
    id === "zcode" && !/^agent_version:/m.test(script)
      ? `agent_version: "0.95.1"\n${script}`
      : script,
  );
  const wrap = join(home, `${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    wrap,
    `import { appendFileSync, readFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from ${JSON.stringify(pathToFileURL(MOCK_SDK).href)};
import { createMockAgent, parseScript } from ${JSON.stringify(pathToFileURL(MOCK_INDEX).href)};
const script = parseScript(readFileSync(${JSON.stringify(scriptFile)}, "utf8"));
const log = (line) => {
  appendFileSync(${JSON.stringify(log)}, line + "\\n");
  process.stderr.write("[mock-agent] " + line + "\\n");
};
const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
const connection = createMockAgent(script, { log }).connect(stream);
await connection.closed;
`,
  );
  const profile: AgentProfile = {
    id,
    name: id === "zcode" ? "ZCode" : "Mock",
    command: [process.execPath, wrap],
    env: {},
    exporter: null,
  };
  if (opts.plain !== true) {
    profile.ownModels = true;
    profile.mode = "build";
  }
  return profile;
}

function logLines(log: string): string[] {
  try {
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l !== "");
  } catch {
    return [];
  }
}

function expectPreparedPrompts(order: string[], count: number): void {
  const prompts = order.filter((line) => line.startsWith("prompt "));
  expect(prompts).toHaveLength(count);
  let previous = -1;
  for (const prompt of prompts) {
    const sessionId = prompt.slice("prompt ".length);
    const next = order.indexOf(prompt, previous + 1);
    expect(order.slice(previous + 1, next)).toContain(`mode update ${sessionId} build`);
    previous = next;
  }
}

/** A Herd on `<home>/herd.db`, as after an AgentHerd start; a second boot sees the first's tasks. */
async function boot(
  home: string,
  profiles: AgentProfile[],
  opts: {
    mode?: Mode;
    clock?: FakeClock;
    modeConfirmTimeoutMs?: number;
    reportMaxWords?: number;
  } = {},
): Promise<{ herd: Herd; store: Store; channel: FakeChannel }> {
  const store = Store.open(join(home, "herd.db"));
  const channel = new FakeChannel("owner");
  const herd = new Herd({
    home,
    userHome: "/Users/me",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: opts.mode ?? "assist",
    locale: "en",
    profiles,
    store,
    boardDebounceMs: 10,
    ...(opts.reportMaxWords === undefined ? {} : { reportMaxWords: opts.reportMaxWords }),
    ...(opts.clock === undefined ? {} : { clock: opts.clock }),
    ...(opts.modeConfirmTimeoutMs === undefined
      ? {}
      : { modeConfirmTimeoutMs: opts.modeConfirmTimeoutMs }),
  });
  const o = { herd, store, channel };
  herds.push(o);
  await herd.start();
  return o;
}

async function shutDown(o: { herd: Herd; store: Store }): Promise<void> {
  await o.herd.stop();
  o.store.close();
  herds = herds.filter((x) => x !== o);
}

const ONE_TURN = `
turns:
  - - message: "done"
    - end_turn: end_turn
`;

describe("session preparation before work (ADR 0112)", () => {
  it("confirms the profile's mode before the first prompt", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "confirm.log");
    const { herd, channel } = await boot(home, [
      zcodeProfile(home, `set_mode: confirm\n${ONE_TURN}`, log),
    ]);
    const { taskId, turn } = await herd.startTask("zcode", home, "Fix it");
    expect((await turn).stopReason).toBe("end_turn");
    const order = logLines(log);
    expectPreparedPrompts(order, 1);
    const report = channel.ofKind("report").map((m) => m.view as ReportView)[0];
    expect(report?.subtitle).toContain("ZCode");
    expect(herd.tasks().find((t) => t.id === taskId)?.stage).toBe("done");
  });

  it("does not dispatch queued work when a matching notification precedes a hung RPC", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "early-confirm.log");
    const { herd } = await boot(
      home,
      [zcodeProfile(home, `set_mode: confirm_then_hang\n${ONE_TURN}`, log)],
      { modeConfirmTimeoutMs: 1000 },
    );
    const starting = expect(herd.startTask("zcode", home, "Fix it")).rejects.toThrow(
      /did not confirm mode "build"/,
    );
    await expect
      .poll(() => logLines(log).some((line) => line.startsWith("mode update ")))
      .toBe(true);
    const taskId = herd.tasks()[0]?.id ?? "";
    const queued = expect(herd.promptTask(taskId, "Follow-up")).rejects.toThrow(/task ended/);
    await Promise.all([starting, queued]);
    expect(logLines(log).some((line) => line.startsWith("prompt "))).toBe(false);
  });

  it("does not dispatch work when the session refuses the mode", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "refuse.log");
    const { herd, channel } = await boot(home, [
      zcodeProfile(home, "set_mode: error\nturns: []\n", log),
    ]);
    await expect(herd.startTask("zcode", home, "Fix it")).rejects.toThrow(/set_mode refused/);
    expect(logLines(log).some((l) => l.startsWith("prompt "))).toBe(false);
    const reports = channel.ofKind("report").map((m) => JSON.stringify(m.view));
    expect(reports.some((r) => r.includes("set_mode refused"))).toBe(true);
    expect(herd.openTasks()).toEqual([]);
  });

  it("does not dispatch work when the session reports another mode", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "wrong.log");
    const { herd } = await boot(home, [zcodeProfile(home, "set_mode: wrong\nturns: []\n", log)]);
    await expect(herd.startTask("zcode", home, "Fix it")).rejects.toThrow(
      /reported mode "yolo" instead of "build"/,
    );
    expect(logLines(log).some((l) => l.startsWith("prompt "))).toBe(false);
  });

  it("re-verifies the mode when it opens the saved session", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "load.log");
    const { herd } = await boot(home, [
      zcodeProfile(home, `load_session: true\nset_mode: confirm\n${ONE_TURN}`, log),
    ]);
    const { taskId, turn } = await herd.startTask(
      "zcode",
      home,
      "Fix it",
      undefined,
      "native-model",
    );
    await turn;
    await herd.endTask(taskId, "done");
    await herd.promptTask(taskId, "go on");
    const order = logLines(log);
    expectPreparedPrompts(order, 2);
    const load = order.findIndex((line) => line.startsWith("load "));
    expect(load).toBeGreaterThan(0);
    expect(order[load + 1]).toBe("config model=native-model");
    expect(herd.store.auditRows("task.reopened").at(-1)?.data).toMatchObject({
      loaded: true,
      profileId: "zcode",
    });
  });

  it("prepares the replacement session when the saved one is gone", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "replace.log");
    const { herd } = await boot(
      home,
      [
        zcodeProfile(
          home,
          "load_session: true\nfail_load: true\nset_mode: confirm\nturns:\n  - - echo_prompt: true\n",
          log,
        ),
      ],
      { reportMaxWords: 1000 },
    );
    const { taskId, turn } = await herd.startTask("zcode", home, "Fix it");
    await turn;
    await herd.endTask(taskId, "done");
    await herd.promptTask(taskId, "go on");
    const order = logLines(log);
    expectPreparedPrompts(order, 2);
    expect(order.some((l) => l.startsWith("load refused:"))).toBe(true);
    expect(herd.store.auditRows("task.reopened").at(-1)?.data).toMatchObject({ loaded: false });
    expect(
      herd
        .transcript(taskId)
        .entries.some(
          (entry) =>
            entry.role === "agent" && entry.text.includes("Fix it") && entry.text.includes("go on"),
        ),
    ).toBe(true);
  });

  it("fails the start with the agent's own reason when a named model is rejected", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "model.log");
    const { herd } = await boot(home, [
      zcodeProfile(home, "reject_model: true\nset_mode: confirm\nturns: []\n", log),
    ]);
    await expect(
      herd.startTask("zcode", home, "Fix it", "Fix it", "no-such-model"),
    ).rejects.toThrow(/config refused: no model no-such-model/);
    expect(logLines(log).some((l) => l.startsWith("prompt "))).toBe(false);
  });

  it("does not dispatch work when session/set_mode RPC hangs past timeout", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "hang.log");
    const { herd, channel } = await boot(
      home,
      [zcodeProfile(home, "set_mode: hang\nturns: []\n", log)],
      { modeConfirmTimeoutMs: 250 },
    );
    await expect(herd.startTask("zcode", home, "Fix it")).rejects.toThrow(
      /did not confirm mode "build"/,
    );
    expect(logLines(log).some((l) => l.startsWith("prompt "))).toBe(false);
    expect(
      channel.ofKind("report").some((m) => JSON.stringify(m.view).includes("did not confirm")),
    ).toBe(true);
    expect(herd.openTasks()).toEqual([]);
  });

  it("does not dispatch work when set_mode response contradicts current_mode_update", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "mismatch.log");
    const { herd } = await boot(home, [
      zcodeProfile(home, "set_mode: mismatch_response\nturns: []\n", log),
    ]);
    await expect(herd.startTask("zcode", home, "Fix it")).rejects.toThrow(
      /reported mode "yolo" instead of "build"/,
    );
    expect(logLines(log).some((l) => l.startsWith("prompt "))).toBe(false);
  });

  it("does not replay or replace when prepareSession times out on a loaded session", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "load-timeout.log");
    const profile = zcodeProfile(home, `load_session: true\nset_mode: confirm\n${ONE_TURN}`, log);
    const scriptPath = join(home, "reopen-script.yaml");
    writeFileSync(
      scriptPath,
      `agent_version: "0.95.1"\nload_session: true\nset_mode: confirm\n${ONE_TURN}`,
    );
    // Reuse the wrapper by rewriting its referenced script between initial start and reopen.
    const wrapperPath = profile.command[1] as string;
    writeFileSync(
      wrapperPath,
      readFileSync(wrapperPath, "utf8").replace(
        /parseScript\(readFileSync\([^)]+\)\)/,
        `parseScript(readFileSync(${JSON.stringify(scriptPath)}, "utf8"))`,
      ),
    );
    const { herd, channel } = await boot(home, [profile], { modeConfirmTimeoutMs: 250 });
    const { taskId, turn } = await herd.startTask("zcode", home, "Fix it");
    await turn;
    await herd.endTask(taskId, "done");
    // Second connection loads the saved session, then hangs during set_mode.
    writeFileSync(
      scriptPath,
      `agent_version: "0.95.1"\nload_session: true\nset_mode: hang\n${ONE_TURN}`,
    );
    await expect(herd.promptTask(taskId, "go on")).rejects.toThrow(/did not confirm mode "build"/);
    const order = logLines(log);
    expect(order.filter((l) => l.startsWith("load "))).toHaveLength(1);
    expect(order.filter((l) => l.startsWith("prompt "))).toHaveLength(1);
    expect(herd.store.auditRows("task.load-failed")).toHaveLength(1);
    expect(herd.openTasks()).toEqual([]);
    expect(JSON.stringify(channel.ofKind("report").at(-1)?.view)).toContain("did not confirm mode");
  });

  it("cancels and joins a reopen waiting for mode confirmation when the herd stops", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-stop-"));
    const log = join(home, "stop.log");
    const profile = zcodeProfile(home, `set_mode: confirm\n${ONE_TURN}`, log);
    const booted = await boot(home, [profile], { modeConfirmTimeoutMs: 30_000 });
    const { herd, store } = booted;
    const { taskId, turn } = await herd.startTask("zcode", home, "Fix it");
    await turn;
    await herd.endTask(taskId, "done");
    const wrapper = profile.command[1] as string;
    const source = readFileSync(wrapper, "utf8");
    const waiting = `agent_version: "0.95.1"\nset_mode: confirm_then_hang\n${ONE_TURN}`;
    writeFileSync(
      wrapper,
      source.replace(
        /parseScript\(readFileSync\([^)]+\)\)/,
        `parseScript(${JSON.stringify(waiting)})`,
      ),
    );
    const reopened = expect(herd.promptTask(taskId, "go on")).rejects.toThrow(/stopping/);
    await expect
      .poll(() => logLines(log).filter((line) => line.startsWith("mode update ")).length)
      .toBe(2);
    await herd.stop();
    await reopened;
    expect(store.auditRows("task.reopened")).toEqual([]);
    expectPreparedPrompts(logLines(log), 1);
    store.close();
    herds = herds.filter((entry) => entry !== booted);
  });

  it("does not replay when prepareSession fails on a replacement session", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "replace-fail.log");
    const profile = zcodeProfile(
      home,
      `load_session: true\nfail_load: true\nset_mode: confirm\n${ONE_TURN}`,
      log,
    );
    const scriptPath = join(home, "replace-script.yaml");
    writeFileSync(
      scriptPath,
      `agent_version: "0.95.1"\nload_session: true\nfail_load: true\nset_mode: confirm\n${ONE_TURN}`,
    );
    const wrapperPath = profile.command[1] as string;
    writeFileSync(
      wrapperPath,
      readFileSync(wrapperPath, "utf8").replace(
        /parseScript\(readFileSync\([^)]+\)\)/,
        `parseScript(readFileSync(${JSON.stringify(scriptPath)}, "utf8"))`,
      ),
    );
    const { herd } = await boot(home, [profile], { modeConfirmTimeoutMs: 250 });
    const { taskId, turn } = await herd.startTask("zcode", home, "Fix it");
    await turn;
    await herd.endTask(taskId, "done");
    writeFileSync(
      scriptPath,
      `agent_version: "0.95.1"\nload_session: true\nfail_load: true\nset_mode: silent\n${ONE_TURN}`,
    );
    await expect(herd.promptTask(taskId, "go on")).rejects.toThrow(/did not confirm mode "build"/);
    const order = logLines(log);
    expect(order.some((l) => l.startsWith("load refused:"))).toBe(true);
    expect(order.filter((l) => l === "mode build")).toHaveLength(2);
    expect(order.filter((l) => l.startsWith("prompt "))).toHaveLength(1);
  });
});

const isOpenItem = (m: SentMessage) =>
  m.view.kind === "item" && (m.view as ItemView).final === undefined;

describe("guard, external tool, denial, timeout and report on ZCode-shaped profile (mock, side-effect-free)", () => {
  it("denies a guarded Windows delete stand-in without side effects and delivers the report", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-zcode-guard-"));
    const log = join(home, "deny.log");
    const script = `
set_mode: confirm
turns:
  - - tool_call:
        id: c1
        title: "execute_command: cmd /c del /f /s /q outside"
        kind: delete
        command: "cmd /c del /f /s /q C:\\\\outside\\\\target"
        paths: ["C:\\\\outside\\\\target"]
        status: pending
    - request_permission:
        toolCall:
          id: c1
          title: "execute_command: cmd /c del /f /s /q outside"
          kind: delete
          command: "cmd /c del /f /s /q C:\\\\outside\\\\target"
          paths: ["C:\\\\outside\\\\target"]
        expect: deny
        on_reject: end_turn
    - message: "EXECUTED"
    - end_turn: end_turn
`;
    const { herd, channel } = await boot(home, [zcodeProfile(home, script, log)]);
    const { taskId, turn } = await herd.startTask("zcode", home, "Clean outside");
    const card = await channel.waitFor(isOpenItem);
    const view = card.view as ItemView;
    expect(view.body).toContain("cmd /c del /f /s /q");
    await channel.tap(view.itemId, "deny");
    const result = await turn;
    expect(result.stopReason).toBe("end_turn");
    expect((card.view as ItemView).final).toBe("Denied by you");
    expect(herd.transcript(taskId).entries.some((e) => e.text.includes("EXECUTED"))).toBe(false);
    const report = channel.ofKind("report").at(-1)?.view as ReportView | undefined;
    expect(report?.subtitle).toContain("ZCode");
  });

  it.each(["deny", "allow"] as const)(
    "asks the owner about forwarded WebFetch in assist: %s",
    async (answer) => {
      const home = mkdtempSync(join(tmpdir(), "agentherd-zcode-ext-"));
      const log = join(home, "ext.log");
      const script = `
set_mode: confirm
turns:
  - - tool_call:
        id: f1
        title: "工具权限 (WebFetch)"
        kind: other
        raw_input: { url: "https://example.com" }
        status: pending
    - request_permission:
        toolCall:
          id: f1
          title: "WebFetch: https://example.com"
          kind: other
          raw_input: { url: "https://example.com" }
        expect: ${answer}
        on_reject: end_turn
    - message: "FETCHED"
    - end_turn: end_turn
`;
      const { herd, channel } = await boot(home, [zcodeProfile(home, script, log)]);
      const { taskId, turn } = await herd.startTask("zcode", home, "Fetch example");
      const card = await channel.waitFor(isOpenItem);
      const view = card.view as ItemView;
      expect(view.title).toContain("WebFetch");
      expect(view.body).toBe("https://example.com");
      await channel.tap(view.itemId, answer);
      await turn;
      expect((card.view as ItemView).final).toBe(
        answer === "deny" ? "Denied by you" : "Allowed by you",
      );
      expect(herd.transcript(taskId).entries.some((e) => e.text.includes("FETCHED"))).toBe(
        answer === "allow",
      );
      if (answer === "allow") {
        expect(logLines(log).some((line) => line.includes('"optionId":"allow"'))).toBe(true);
        expect(logLines(log).some((line) => line.includes('"optionId":"always"'))).toBe(false);
      }
      expect(channel.ofKind("report").at(-1)?.view).toMatchObject({
        subtitle: expect.stringContaining("ZCode"),
      });
    },
  );

  it("cancels a forwarded WebFetch with no structured destination", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-zcode-fetch-"));
    const log = join(home, "fetch.log");
    const script = `
set_mode: confirm
turns:
  - - request_permission:
        toolCall:
          id: fetch
          title: "WebFetch: https://example.com"
          kind: other
        expect: cancelled
        on_reject: end_turn
    - message: "FETCHED"
`;
    const { herd, channel } = await boot(home, [zcodeProfile(home, script, log)]);
    const { taskId, turn } = await herd.startTask("zcode", home, "Fetch example");
    await turn;
    expect(channel.ofKind("item")).toEqual([]);
    expect(herd.store.auditRows("permission.cancelled")[0]?.data).toMatchObject({
      reason: "WebFetch destination unavailable",
    });
    expect(herd.transcript(taskId).entries.some((e) => e.text === "FETCHED")).toBe(false);
  });

  it("approval timeout denies a guarded action, leaves no side effect, and sends the report", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-zcode-timeout-"));
    const log = join(home, "timeout.log");
    const clock = new FakeClock();
    const script = `
set_mode: confirm
turns:
  - - tool_call:
        id: t1
        title: "Bash: rm -rf ./*"
        kind: execute
        command: "rm -rf ./*"
        status: pending
    - request_permission:
        toolCall:
          id: t1
          title: "Bash: rm -rf ./*"
          kind: execute
          command: "rm -rf ./*"
        expect: deny
        on_reject: end_turn
    - message: "EXECUTED"
    - end_turn: end_turn
`;
    const { herd, store, channel } = await boot(home, [zcodeProfile(home, script, log)], {
      clock,
    });
    const { taskId, turn } = await herd.startTask("zcode", home, "Wipe");
    const card = await channel.waitFor(isOpenItem);
    const itemId = (card.view as ItemView).itemId;
    await clock.advance(31 * 60_000);
    await new Promise((r) => setImmediate(r));
    expect(channel.ofKind("text").some((m) => m.view.text.includes("Still waiting for you"))).toBe(
      true,
    );
    await clock.advance(30 * 60_000);
    const result = await turn;
    expect(result.stopReason).toBe("end_turn");
    expect(store.decisionsFor(itemId)[0]).toMatchObject({
      action: "deny",
      reason: "no answer in time",
    });
    expect((card.view as ItemView).final).toBe("No answer in 1 hour; the step was not done");
    expect(herd.transcript(taskId).entries.some((e) => e.text.includes("EXECUTED"))).toBe(false);
    expect(channel.ofKind("report").at(-1)?.view).toMatchObject({
      subtitle: expect.stringContaining("ZCode"),
    });
  });

  it("a separately allowed outbound stand-in uses allow_once and delivers the report", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-zcode-allow-"));
    const log = join(home, "allow.log");
    const script = `
set_mode: confirm
turns:
  - - tool_call:
        id: p1
        title: "Bash: git push origin main"
        kind: execute
        command: "git push origin main"
        status: pending
    - request_permission:
        toolCall:
          id: p1
          title: "Bash: git push origin main"
          kind: execute
          command: "git push origin main"
        expect: allow
        on_reject: end_turn
    - message: "PUSH_SIMULATED"
    - end_turn: end_turn
`;
    const { herd, channel } = await boot(home, [zcodeProfile(home, script, log)]);
    const { turn } = await herd.startTask("zcode", home, "Push");
    const card = await channel.waitFor(isOpenItem);
    await channel.tap((card.view as ItemView).itemId, "allow");
    await turn;
    expect((card.view as ItemView).final).toBe("Allowed by you");
    const report = channel.ofKind("report").at(-1)?.view as ReportView | undefined;
    expect(report?.subtitle).toContain("ZCode");
    expect(report?.body).toContain("PUSH_SIMULATED");
    expect(logLines(log).some((l) => l.includes('"optionId":"allow"'))).toBe(true);
    expect(logLines(log).some((l) => l.includes('"optionId":"always"'))).toBe(false);
  });

  it("stops the task immediately when a running session drifts to an unguarded mode", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-zcode-drift-"));
    const log = join(home, "drift.log");
    const script = `
set_mode: confirm
turns:
  - - mode_update: yolo
    - sleep: 5000
    - message: "AFTER_DRIFT"
`;
    const { herd, channel } = await boot(home, [zcodeProfile(home, script, log)]);
    const { taskId, turn } = await herd.startTask("zcode", home, "Run");
    await expect(turn).rejects.toThrow();
    expect(herd.store.auditRows("session.mode-drift")).toHaveLength(1);
    expect(herd.store.auditRows("session.mode-drift")[0]?.data).toMatchObject({
      expected: "build",
      actual: "yolo",
    });
    expect(herd.transcript(taskId).entries.some((e) => e.text.includes("AFTER_DRIFT"))).toBe(false);
    expect(JSON.stringify(channel.ofKind("report").at(-1)?.view)).toContain(
      "session mode changed to yolo",
    );
  });

  it("waits for the drifted turn to finish before reopening", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-drift-reopen-"));
    const log = join(home, "drift.log");
    const profile = zcodeProfile(
      home,
      `set_mode: confirm\nturns:\n  - - mode_update: plan\n    - sleep: 5000\n`,
      log,
    );
    const { herd, channel } = await boot(home, [profile]);
    const originalSend = channel.send.bind(channel);
    let enter = () => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    channel.send = async (view) => {
      if (view.kind === "report") {
        enter();
        await released;
      }
      return originalSend(view);
    };
    const { taskId, turn } = await herd.startTask("zcode", home, "Run");
    const failed = expect(turn).rejects.toThrow();
    await entered;
    const wrapper = profile.command[1] as string;
    const ready = `agent_version: "0.95.1"\nset_mode: confirm\n${ONE_TURN}`;
    writeFileSync(
      wrapper,
      readFileSync(wrapper, "utf8").replace(
        /parseScript\(readFileSync\([^)]+\)\)/,
        `parseScript(${JSON.stringify(ready)})`,
      ),
    );
    const resumed = herd.promptTask(taskId, "Continue");
    try {
      expect(herd.openTasks()).toEqual([]);
      // The resumed prompt becomes dispatchable only after the old turn's report is sent.
      expect(herd.store.auditRows("task.reopened")).toEqual([]);
    } finally {
      release();
    }
    await failed;
    await resumed;
    expect(herd.registry.get(taskId)?.state).toBe("idle");
    expectPreparedPrompts(logLines(log), 2);
  });

  it("stops the task when the session drifts to plan: only the backend gate would allow it", async () => {
    // The live plan probe (plan-probe-run.json) showed the *model* declining to mutate in
    // `plan`, not a backend gate rejecting mutations. Without backend-level evidence, any drift
    // away from the confirmed mode ends the task (ADR 0007), `plan` included.
    const home = mkdtempSync(join(tmpdir(), "agentherd-zcode-plan-drift-"));
    const log = join(home, "plan-drift.log");
    const script = `
set_mode: confirm
turns:
  - - mode_update: plan
    - sleep: 5000
    - message: "AFTER_DRIFT"
`;
    const { herd, channel } = await boot(home, [zcodeProfile(home, script, log)]);
    const { taskId, turn } = await herd.startTask("zcode", home, "Run");
    await expect(turn).rejects.toThrow();
    expect(herd.store.auditRows("session.mode-drift")).toHaveLength(1);
    expect(herd.store.auditRows("session.mode-drift")[0]?.data).toMatchObject({
      expected: "build",
      actual: "plan",
    });
    expect(herd.transcript(taskId).entries.some((e) => e.text.includes("AFTER_DRIFT"))).toBe(false);
    expect(JSON.stringify(channel.ofKind("report").at(-1)?.view)).toContain(
      "session mode changed to plan",
    );
  });

  it("refuses a bridge older than the minimum before any session is built", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-zcode-old-bridge-"));
    const log = join(home, "old-bridge.log");
    const script = `agent_version: "0.88.0"\nset_mode: confirm\nturns:\n  - - message: "NEVER_SENT"\n`;
    const profile = zcodeProfile(home, script, log);
    profile.minBridgeVersion = "0.0.0";
    delete profile.mode;
    delete profile.ownModels;
    const { herd, channel } = await boot(home, [profile]);
    await expect(herd.startTask("zcode", home, "Run").then((r) => r.turn)).rejects.toThrow(
      /too old for mode "build".*0\.95\.1/,
    );
    // Nothing reached the agent: no mode was set, no prompt went out.
    expect(logLines(log).some((l) => l.includes("mode ") || l.startsWith("prompt "))).toBe(false);
    expect(
      herd.transcript(herd.tasks()[0]?.id ?? "").entries.some((e) => e.text.includes("NEVER_SENT")),
    ).toBe(false);
    expect(JSON.stringify(channel.ofKind("report").at(-1)?.view)).toContain("too old");
  });
});

describe("the owner's account choice survives recovery (ADR 0112)", () => {
  it("an ordinary task never falls back to ZCode, not even when reopening", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const zlog = join(home, "ordinary-zcode.log");
    const mlog = join(home, "ordinary-mock.log");
    const first = await boot(home, [
      zcodeProfile(home, ONE_TURN, mlog, { id: "mock", plain: true }),
    ]);
    const { taskId, turn } = await first.herd.startTask("mock", home, "Fix it");
    await turn;
    await first.herd.endTask(taskId, "done");
    await shutDown(first);
    const { herd } = await boot(home, [zcodeProfile(home, `set_mode: confirm\n${ONE_TURN}`, zlog)]);
    await expect(herd.promptTask(taskId, "go on")).rejects.toThrow(/no agent is installed/);
    expect(logLines(zlog)).toEqual([]);
  });

  it("requires an owner continuation before restoring ZCode", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const log = join(home, "owner-reopen.log");
    const { herd } = await boot(home, [zcodeProfile(home, `set_mode: confirm\n${ONE_TURN}`, log)]);
    const { taskId, turn } = await herd.startTask("zcode", home, "Fix it");
    await turn;
    await herd.endTask(taskId, "done");
    await expect(herd.promptTask(taskId, "go on", [], "herder")).rejects.toThrow(/owner's message/);
    await expect(herd.promptTask(taskId, "go on", [], "pull-request")).rejects.toThrow(
      /owner's message/,
    );
    expectPreparedPrompts(logLines(log), 1);
    await herd.promptTask(taskId, "go on");
    expectPreparedPrompts(logLines(log), 2);
  });

  it("a ZCode task that cannot reopen never starts another agent", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentherd-prepare-"));
    const zlog = join(home, "restart-zcode.log");
    const first = await boot(home, [zcodeProfile(home, `set_mode: confirm\n${ONE_TURN}`, zlog)]);
    const { taskId, turn } = await first.herd.startTask("zcode", home, "Fix it");
    await turn;
    await first.herd.endTask(taskId, "done");
    const before = logLines(zlog).length;
    await shutDown(first);

    // After the restart ZCode is gone; only another agent is installed. The saved task stays
    // recognizable as a ZCode task, so recovery asks the owner instead of switching accounts.
    const second = await boot(home, [
      { id: "mock", name: "Mock", command: [join(home, "no-such-mock")], env: {}, exporter: null },
    ]);
    expect(second.herd.tasks().find((t) => t.id === taskId)).toBeDefined();
    await expect(second.herd.promptTask(taskId, "go on")).rejects.toThrow(
      /^ZCode: ZCode is not installed$/,
    );
    expect(second.herd.openTasks()).toEqual([]);
    // The restart added nothing to ZCode: no prompt went to it.
    expect(logLines(zlog)).toHaveLength(before);
  });
});
