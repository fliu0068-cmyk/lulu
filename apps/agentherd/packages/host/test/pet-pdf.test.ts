import { expect, it } from "vitest";
import { pageMatches, pdfLookup } from "../src/pet-pdf.ts";

it("shows literal text and physical page numbers, including blank pages", () => {
  expect(pageMatches("unrelated\f\fReview\ncode: CARNELIAN-748\f", "review code")).toBe(
    "第 3 页 · Review code: CARNELIAN-748",
  );
  expect(pageMatches("编号：a+b\f编号：aab", "a+b")).toBe("第 1 页 · 编号：a+b");
  expect(pageMatches("first\fsecond", "first second")).toContain("未找到");
  expect(pageMatches("\f\n", "a")).toContain("扫描件");
  const many = pageMatches("示例\f".repeat(7), "示例");
  expect(many).toContain("前 5 个匹配页");
  expect(many).not.toContain("第 6 页");
});

it("keeps incomplete local PDF queries out of ordinary chat", async () => {
  expect(await pdfLookup("普通问题", ["/a.pdf"])).toBeUndefined();
  for (const paths of [[], ["/a.pdf", "/b.pdf"], ["/a.txt"], ["a.pdf"]])
    expect(await pdfLookup("／查pdf 内容", paths)).toContain("拖入");
  expect(await pdfLookup("/查PDF", ["/a.pdf"])).toContain("关键词");
});
