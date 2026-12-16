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

import { styleHint } from "../src/lulu-memory.ts";

it("only suggests repeated feedback and accepts explicit corrections", () => {
  const db = Store.open(":memory:");
  try {
    const m = db.memory;
    expect(styleHint(m, "简洁一点")).toBeUndefined();
    expect(styleHint(m, "再精简一些")).toContain("以后回答简短");
    expect(m.list()).toHaveLength(0);
    for (const line of [
      "这次先给结论",
      "朋友说以后直奔主题",
      "我偏好分条吗？",
      "以后不要分条",
      "我更喜欢简短的回答，但今天详细一些",
    ]) {
      expect(luluMemory(m, line, true)).toBeUndefined();
    }
    expect(sharedStyle(m)).toBeUndefined();
    luluMemory(m, "我更喜欢简短的回答", true);
    expect(sharedStyle(m)).toBe("简短");
    luluMemory(m, "从现在开始，回答都先给结论");
    expect(sharedStyle(m)).toBe("先说结论");
    expect(styleHint(m, "详细点", 0)).toBeUndefined();
    expect(styleHint(m, "详细点", 86400001)).toBeUndefined();
    luluMemory(m, "忘掉回答方式", true);
    expect(sharedStyle(m)).toBeUndefined();
  } finally {
    db.close();
  }
});

it("summarizes only shared fields and keeps the phase on a repeated category", () => {
  const store = Store.open(":memory:");
  try {
    const m = store.memory;
    luluMemory(m, "以后叫我小林");
    luluMemory(m, "我最近在做短剧项目，以后回答分点");
    luluMemory(m, "项目进入拍摄阶段", true);
    luluMemory(m, "我最近在做短剧项目");
    expect(isLuluMemoryRequest("两端记住了什么？")).toBe(true);
    const summary = luluMemory(m, "两端记住了什么？", true);
    expect(summary).toContain("短剧项目，拍摄");
    expect(summary).toContain("分点");
    expect(summary).not.toContain("小林");
    luluMemory(m, "我现在在做软件项目", true);
    expect(luluMemory(m, "查看跨端记忆")).not.toContain("拍摄");
    luluMemory(m, "忘掉当前项目");
    expect(luluMemory(m, "/跨端记忆", true)).not.toContain("软件");
  } finally {
    store.close();
  }
});

it("does not echo a noncanonical current project into a phone query", () => {
  const store = Store.open(":memory:");
  try {
    const m = store.memory;
    m.write([{ op: "add", kind: "project", abstract: "短剧项目，拍摄，私人备注" }], {
      actor: "owner",
      source: "owner_edit",
      sourceRef: "lulu:current-project",
    });
    for (const line of ["我最近在忙什么", "两端记住了什么", "项目进入剪辑阶段"])
      expect(luluMemory(m, line, true)).not.toContain("私人备注");
  } finally {
    store.close();
  }
});
