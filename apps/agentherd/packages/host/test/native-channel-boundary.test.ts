import { isSharedCommand, isTopic } from "@agentherd/herder";
import { expect, it } from "vitest";
import { HOST_METHODS } from "../src/api.ts";
import { Host } from "../src/host.ts";

it("exposes no second listener, phone task runner or per-task grants over host RPC", () => {
  expect(HOST_METHODS.filter((method) => /^weixin/i.test(method))).toEqual([]);
  expect(
    Object.getOwnPropertyNames(Host.prototype).filter((method) => /^weixin/i.test(method)),
  ).toEqual([]);
});

it("blocks retired commands without intercepting ordinary project requests", () => {
  const blocked = (text: string) => isSharedCommand(text) || isTopic(text);
  for (const text of [
    "/共享 私密笔记",
    " ／话题 私密材料",
    "/写文件 a.txt b",
    "/回传 a.txt",
    "/联合分析 草稿",
  ]) {
    expect(blocked(text)).toBe(true);
  }
  for (const text of ["继续昨天的测试项目", "帮我新建一个测试项目", "以后分析短剧时，请标注转折"]) {
    expect(blocked(text)).toBe(false);
  }
});
