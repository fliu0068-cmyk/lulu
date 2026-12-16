import { Store } from "@agentherd/core";
import { expect, it } from "vitest";
import { luluPreference, sharedStyle } from "../src/lulu-memory.ts";

it("keeps a single corrected preference and respects manual fields", () => {
  const store = Store.open(":memory:");
  const m = store.memory;
  for (const line of ["以后回复简短", "以后回复简短", "以后回答详细一点"]) luluPreference(m, line);
  expect(m.list()).toHaveLength(1);
  expect(sharedStyle(m)).toBe("详细");
  luluPreference(m, "忘掉我的回答方式");
  expect(sharedStyle(m)).toBeUndefined();
  luluPreference(m, "以后叫我小林");
  luluPreference(m, "记住我的身份是编剧");
  expect(m.list()).toHaveLength(2);
  luluPreference(m, "忘掉我的称呼");
  m.write([{ op: "add", kind: "profile", abstract: "回答方式：自定义" }], {
    actor: "owner",
    source: "owner_edit",
  });
  luluPreference(m, "以后回答简短", true);
  expect(sharedStyle(m)).toBeUndefined();
  expect(m.list().map((r) => r.abstract)).toContain("回答方式：自定义");
  store.close();
});

import { isLuluMemoryRequest, luluMemory } from "../src/lulu-memory.ts";

it("does not publish questions, quotes, negative statements or private project details", () => {
  const store = Store.open(":memory:");
  for (const text of [
    "我最近在做软件项目？",
    "以后回答详细？",
    "朋友说以后回答简短",
    "以后不要回答详细",
    "我最近在做客户甲的项目",
    "我最近在做短剧项目，地址是公园",
    "以后叫我小松",
    "记住我的身份是编剧",
  ]) {
    expect(isLuluMemoryRequest(text)).toBe(false);
    expect(luluMemory(store.memory, text, true)).toBeUndefined();
  }
  expect(store.memory.list()).toHaveLength(0);
  store.close();
});

it("recognizes durable phrasing only", () => {
  expect(isLuluMemoryRequest("以后，你回答都先说结论")).toBe(true);
  expect(isLuluMemoryRequest("我更喜欢你回复简短一点")).toBe(true);
  expect(isLuluMemoryRequest("这次你回复简短一点")).toBe(false);
});
