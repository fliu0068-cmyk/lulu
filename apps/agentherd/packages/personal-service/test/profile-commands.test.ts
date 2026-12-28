import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  checkProfileRequest,
  managedCapabilities,
  preparedSelection,
  profileBinding,
} from "../src/managed-capabilities.ts";
import { interpretOriginals, PersonalService } from "../src/run.ts";

const account = { owner: "local", bot: "bot", sender: "sender", generation: 1 };
const owner = account.owner;
const zone = "Asia/Shanghai";
function setup() {
  const root = mkdtempSync(join(tmpdir(), "profile-controls-"));
  const path = join(root, "profile.db");
  const fake = createFauxCore({});
  const streamFn = vi.fn(fake.streamSimple);
  const model = { model: fake.getModel(), streamFn };
  let active: PersonalService | undefined;
  onTestFinished(() => {
    active?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const configure = (enable: string[], extra: Record<string, unknown> = {}) =>
    writeFileSync(
      join(root, "capabilities.json"),
      JSON.stringify({ version: 2, enable, binding: profileBinding(account), zone, ...extra }),
      { mode: 0o600 },
    );
  const select = () => managedCapabilities(root, account, model, { interpret: interpretOriginals });
  let request = 0,
    cursor = "";
  let now = Date.parse("2026-12-28T02:00:00Z");
  function open() {
    active?.close();
    active = undefined;
    const capabilities = select();
    const s = new PersonalService({ path, capabilities, model, now: () => now });
    active = s;
    if (!s.inbox.binding(owner)) s.inbox.bind(account, now - 100);
    const next = `page${++request}`;
    s.receive({ ...account, previous: cursor, next, continuous: true, messages: [] });
    cursor = next;
    const { token } = s.devices.pair(s.devices.invite(owner));
    const send = async (text: string) => {
      now += 1;
      s.devices.send(token, { requestId: `command${++request}`, text });
      await s.idle(owner);
      return s.timeline.at(owner, s.store.head(owner).seq)?.text;
    };
    return { s, send, capabilities };
  }
  return { root, configure, model, streamFn, fake, select, open };
}

test("an unmodified controller cannot supply memory on a legacy selection without its adapter", () => {
  const { configure, select } = setup();
  configure(["memory"], { version: 1 });
  expect(select).toThrow("missing memory adapter");
});

test("the built-in profile preserves, corrects and forgets one owner's condition without a model or an injected adapter", async () => {
  const { configure, open, streamFn } = setup();
  configure(["memory", "reminders", "save"]);
  const first = open();
  expect(await first.send("请记住我的求职城市是南京。")).toContain("已记下");
  expect(await first.send("记住我的求职/岗位是后端")).toContain("已记下");
  expect(await first.send("更正我的求职城市为苏州")).toContain("已更正");
  expect(await first.send("我的求职城市是什么？")).toContain("苏州");
  const { s, send } = open();
  const reply = await send("你为什么记得我的求职城市？");
  expect(reply).toContain("苏州");
  expect(reply).not.toContain("南京");
  expect(await send("忘掉我的求职城市")).toContain("原对话");
  s.memory?.rebuild(owner);
  const again = open();
  expect(await again.send("我的求职城市是什么？")).toContain("没有");
  expect(await again.send("我的求职/岗位是什么？")).toContain("后端");
  expect(await again.send("撤回我的求职/岗位")).toContain("已撤回");
  expect(await again.send("我的求职/岗位是什么？")).toContain("没有");
  expect(streamFn).not.toHaveBeenCalled();
  expect(again.s.mail).toBeUndefined();
  expect(again.s.proactive).toBeUndefined();
  expect(again.s.reminders?.list()).toHaveLength(0);
});

test("reported, quoted and withdrawn examples remain chat and do not select a new capability", async () => {
  const { configure, open, fake, streamFn } = setup();
  configure(["memory"]);
  const { s, send } = open();
  const examples = [
    "同学说，记住我的城市是北京",
    "“记住我的城市是北京”",
    "记住我的城市是北京，算了别记。",
    "能不能忘掉我的城市？",
    "记住我的城市是北京吗？",
    "~~~\n记住我的城市是北京\n~~~",
  ];
  fake.setResponses(examples.map(() => fauxAssistantMessage("这是普通对话。")));
  for (const text of examples) {
    const reply = await send(text);
    expect(reply).toContain(text.includes("算了") ? "暂停" : "普通对话");
  }
  expect(s.memory?.recall(owner, { scope: "个人" })).toEqual([]);
  expect(s.memory?.status(owner).queued).toBe(0);
  expect(streamFn).toHaveBeenCalledTimes(examples.length - 1);
  expect(s.capabilities?.allows("save")).toBe(false);
});

test("native policy rejects mixed callbacks, unknown fields, wrong generations and invalidates after a file edit", async () => {
  const { configure, open, root, model, select, streamFn } = setup();
  for (const extra of [
    { version: 3 },
    { plugin: "program" },
    { binding: profileBinding({ ...account, generation: 2 }) },
  ]) {
    configure(["memory"], extra);
    expect(select).toThrow();
  }
  configure(["memory"]);
  expect(() =>
    managedCapabilities(root, account, model, {
      interpret: async () => ({ pending: "unrelated" }),
    }),
  ).toThrow();
  const { s, capabilities, send } = open();
  expect(await send("记住我的城市是杭州")).toContain("已记下");
  configure(["save"]);
  expect(capabilities.current()).toBe(false);
  configure(["memory"]);
  expect(capabilities.current()).toBe(false);
  await send("更正我的城市为绍兴").catch(() => undefined);
  expect(s.memory?.recall(owner, { scope: "个人" })[0]?.text).toBe("杭州");
  expect(streamFn).not.toHaveBeenCalled();
});

test("only the requested active field reaches a normal answer after reopening", async () => {
  const { configure, open, fake } = setup();
  configure(["memory"]);
  const first = open();
  await first.send("记住我的求职城市是南京");
  await first.send("记住我的求职/岗位是前端");
  await first.send("更正我的求职城市为苏州");
  const { send } = open();
  const seen: string[] = [];
  fake.setResponses(
    Array.from({ length: 4 }, () => (context) => {
      seen.push(JSON.stringify(context.messages));
      return fauxAssistantMessage("一条建议。");
    }),
  );
  await send("请根据我的求职城市，推荐通勤方式。");
  await send("同学说“根据我的求职城市，推荐通勤方式”。");
  await send("请按我的求职/岗位，列一条准备建议。");
  await send("忘掉我的求职城市");
  await send("请根据我的求职城市，推荐通勤方式。");
  expect(seen).toHaveLength(4);
  expect(seen[0]).toContain("苏州");
  expect(seen[0]).not.toMatch(/南京|前端/u);
  expect(seen[1]).not.toMatch(/南京|苏州|前端/u);
  expect(seen[2]).toContain("前端");
  expect(seen[2]).not.toMatch(/南京|苏州/u);
  expect(seen[3]).not.toMatch(/南京|苏州|前端/u);
});

test("chat, a desktop save, and a phone correction share the installed profile", async () => {
  const { configure, open, fake } = setup();
  configure(["memory", "save"]);
  const { s, send } = open();
  fake.setResponses([fauxAssistantMessage("文稿的第一版。")]);
  await send("请写一版文稿");
  await send("保存刚才那版为《计划.md》");
  expect(s.artifacts.list(owner)).toHaveLength(1);
  const first = s.artifacts.list(owner)[0];
  expect(
    Buffer.from(s.artifacts.read(owner, first.artifactId, first.version)?.bytes ?? []).toString(),
  ).toBe("文稿的第一版。");
  await send("记住我的城市是南京");
  s.receive({
    ...account,
    previous: s.inbox.cursor(owner) ?? "",
    next: "phone",
    continuous: true,
    messages: [
      {
        ...account,
        direct: true,
        id: "phone-proof",
        text: "更正我的城市为苏州",
        at: s.store.now(),
      },
    ],
  });
  await s.idle(owner);
  expect(await send("我的城市是什么？")).toContain("苏州");
  expect(s.artifacts.list(owner)).toHaveLength(1);
  expect(s.capabilities?.allows("pickup")).toBe(false);
});

test("preparing a profile accepts the same unbound policy as the offline checker", () => {
  const request = { zone, enable: ["memory", "reminders"] };
  expect(checkProfileRequest(request)).toEqual(request.enable);
  expect(preparedSelection(account, request)).toEqual({
    ...request,
    version: 2,
    binding: profileBinding(account),
  });
  for (const invalid of [
    { ...request, binding: profileBinding(account) },
    { ...request, version: 1 },
    { ...request, enable: ["memory", "memory"] },
    { ...request, research: {} },
    { zone, enable: ["mail"] },
    { zone, enable: ["memory", "mail"] },
    { zone, enable: ["research"] },
    { zone: "Unknown/zone", enable: ["memory"] },
  ]) {
    expect(() => checkProfileRequest(invalid)).toThrow();
    expect(() => preparedSelection(account, invalid)).toThrow();
  }
});
