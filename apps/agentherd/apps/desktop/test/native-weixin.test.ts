import type { ChannelStatus, PetView } from "@agentherd/host/api";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFeishuSetup } from "../src/renderer/src/components/FeishuSetup";
import { DoneBody, FeishuBody } from "../src/renderer/src/firstrun/FirstRunSteps";
import { SettingsPage } from "../src/renderer/src/pages/SettingsPage";
import { TasksPage } from "../src/renderer/src/pages/TasksPage";
import { TaskDetailPane } from "../src/renderer/src/pages/tasks/TaskDetailPane";

let channel: ChannelStatus;
vi.mock("../src/renderer/src/store", () => ({
  call: vi.fn(),
  host: vi.fn(),
  useApp: (pick: (s: object) => unknown) =>
    pick({ status: { channel, mode: "assist", profiles: [] }, tasks: { tasks: [], items: [] } }),
}));
vi.mock("../src/renderer/src/dev-bridge", () => ({ devOpen: () => undefined }));
vi.mock("../src/renderer/src/font-scale", () => ({
  FONT_SCALES: [{ value: "1", label: "标准" }],
  useFontScale: () => "1",
  setFontScale: vi.fn(),
}));

beforeEach(() => {
  channel = { bound: true, weixin: true, connected: true };
  vi.stubGlobal("window", { agentherd: {} });
});
afterEach(() => vi.unstubAllGlobals());

function SetupStep() {
  return createElement(FeishuBody, { flow: useFeishuSetup() });
}

function taskDetail(pet?: PetView) {
  return renderToStaticMarkup(
    createElement(TaskDetailPane, {
      task: {
        id: "test",
        title: "检查合并状态",
        stage: "working",
        startedAt: "2026-12-20T01:00:00Z",
        updatedAt: "2026-12-20T01:00:00Z",
        project: "demo",
        agent: "mock",
        lastReport: "",
        automaticDecisions: [],
      },
      items: [
        {
          id: "item",
          sessionId: "test",
          title: "确认操作",
          body: "",
          cwd: "/demo",
          profileId: "mock",
          risk: "high",
          createdAt: "2026-12-20T01:00:00Z",
        },
      ],
      pet,
    }),
  );
}

it("describes the paired profile without inferring transport health from the Host", () => {
  const settings = renderToStaticMarkup(createElement(SettingsPage));
  expect(settings).toContain("桌宠中输入的内容");
  expect(settings).toContain("程序坞");
  expect(settings).toContain("待审批");
  expect(settings).toContain("选择项目");
  expect(settings).toContain("查看项目授权");
  expect(settings).not.toContain("始终允许这个项目");
  expect(settings).not.toMatch(/飞书|微信直连|本机任务审批|微信已连接|type="radio"/);
  const setup = renderToStaticMarkup(createElement(SetupStep));
  expect(setup).toContain("个人微信已绑定");
  expect(setup).toContain("引用对应的审批消息");
  expect(setup).not.toMatch(/飞书|重新绑定/);
  expect(renderToStaticMarkup(createElement(DoneBody))).toContain("个人微信与桌宠");
});

it("shows the shared task list without legacy Weixin session transfers", () => {
  const page = renderToStaticMarkup(createElement(TasksPage));
  expect(page).toContain("在微信或桌宠");
  expect(page).not.toContain("飞书");
  const detail = taskDetail();
  expect(detail).toContain("核对当前审批状态");
  expect(detail).not.toMatch(/飞书|微信申请|收回微信授权/);
  const live = taskDetail({
    connected: true,
    pending: [
      {
        target: "item",
        title: "确认操作",
        body: "",
        options: [
          { action: "allow", label: "允许" },
          { action: "deny", label: "拒绝" },
        ],
      },
    ],
    cards: [],
    history: [],
  });
  expect(live).toContain("微信审批消息");
  expect(live).toContain("允许</button>");
  expect(live).toContain("拒绝</button>");
});

it("keeps local and Feishu onboarding without legacy phone invitations", () => {
  channel = { bound: true, connected: true, local: true };
  expect(renderToStaticMarkup(createElement(SetupStep))).toContain("切换到飞书");
  expect(renderToStaticMarkup(createElement(SettingsPage))).toContain("本机任务审批");
  expect(renderToStaticMarkup(createElement(SettingsPage))).not.toContain("项目授权");
  expect(renderToStaticMarkup(createElement(SettingsPage))).not.toMatch(/微信直连|微信工作目录/);
  expect(taskDetail()).not.toMatch(/微信申请|收回微信授权/);
  channel = { bound: true, connected: true, appId: "example" };
  expect(renderToStaticMarkup(createElement(SetupStep))).toContain("应用 example");
  expect(renderToStaticMarkup(createElement(SettingsPage))).toContain("已绑定飞书");
});
