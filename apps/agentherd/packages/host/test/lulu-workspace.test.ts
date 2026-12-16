import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { workFiles, workspace } from "../src/lulu-workspace.ts";

function command(reply: unknown) {
  return String(reply).match(/\/确认操作 \d+/u)?.[0] ?? "missing";
}
it("limits writes, copies and opening to unchanged single-use previews", async () => {
  const home = mkdtempSync(join(tmpdir(), "lulu-work-"));
  try {
    let now = 0;
    const open = vi.fn(async (_args: string[]) => {});
    const run = workspace(home, true, open, () => now);
    const files = workFiles(home);
    const create = command(await run("/写文件 讨论.txt 剧本要点"));
    expect(files.list()).toEqual([]);
    expect(await run(create)).toContain("已写入");
    expect(await run(create)).toContain("无效");
    expect(await run(command(await run("/写文件 讨论.txt 覆盖")))).toContain("未完成");
    expect(await run("/读文件 讨论.txt")).toBe("剧本要点");
    expect(await run("/查文件 剧本")).toContain("讨论.txt");
    const send = command(await run("/回传 讨论.txt"));
    writeFileSync(join(files.dir(), "讨论.txt"), "changed");
    expect(await run(send)).toContain("已变化");
    expect(await run(command(await run("/复制文件 讨论.txt 备份.txt")))).toContain("已复制");
    expect(await run("/读文件 备份.txt")).toBe("changed");
    const expired = command(await run("/打开应用 计算器"));
    now = 121000;
    expect(await run(expired)).toContain("过期");
    expect(await run("/打开网页 file:///tmp/test")).toContain("HTTPS");
    expect(await run("/打开应用 终端")).toContain("支持");
    expect(open).not.toHaveBeenCalled();
    await run(command(await run("/打开网页 https://example.org")));
    expect(open).toHaveBeenCalledWith(["https://example.org/"]);
    await run(command(await run("/打开应用 计算器")));
    expect(open).toHaveBeenCalledWith(["-b", "com.apple.calculator"]);
    expect(() => files.read("../test.txt")).toThrow();
    symlinkSync(join(files.dir(), "讨论.txt"), join(files.dir(), "link.txt"));
    expect(() => files.read("link.txt")).toThrow();
    linkSync(join(files.dir(), "讨论.txt"), join(files.dir(), "hard.txt"));
    expect(() => files.read("hard.txt")).toThrow();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
it.skipIf(process.platform !== "darwin")(
  "computes CSV summaries without evaluating formulas and exports Word",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "lulu-csv-"));
    try {
      const files = workFiles(home),
        run = workspace(home);
      files.save("表.csv", Buffer.from('标题,金额\n"甲,乙",1.25\n丙,2.75\n丁,\n戊,=4+4'));
      const result = await run("/表格统计 表.csv 金额");
      expect(result).toContain("合计 4.00");
      expect(result).toContain("非数值 1");
      files.save("摘要.txt", Buffer.from(String(result)));
      expect(await run(command(await run("/导出文档 摘要.txt 报告.docx")))).toContain("已导出");
      const preview = run.previewDocument("多行.docx", "第一段 🐱\n第二段：蓝色信封");
      expect(await run(command(preview))).toContain("已导出");
      const repeat = run.previewDocument("多行.docx", "第二次");
      expect(await run(command(repeat))).toContain("未完成");
      files.save("无效.txt", Buffer.from([255, 255]));
      expect(await run(command(await run("/导出文档 无效.txt 无效.docx")))).toContain("未完成");
      expect(files.list()).not.toContain("无效.docx");
      expect(files.read("报告.docx").subarray(0, 2).toString()).toBe("PK");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
it("pages Unicode without loss and refuses a changed merge preview", async () => {
  const home = mkdtempSync(join(tmpdir(), "lulu-pages-"));
  try {
    const files = workFiles(home),
      run = workspace(home);
    const text = "甲".repeat(1499) + "🐱结尾";
    files.save("前 文.txt", Buffer.from(text));
    expect(await run("/读文件 前 文.txt")).toContain("/读文件 前 文.txt 2");
    expect(await run("/读文件 前 文.txt 2")).toContain("🐱结尾");
    expect(await run("/读文件 前 文.txt 3")).toContain("页码无效");
    expect(await run("/查文件 结尾")).toContain("结尾");
    for (let i = 0; i < 42; i++) files.save("稿" + i + ".txt", Buffer.from("段" + i));
    expect(await run("/工作文件")).toContain("/工作文件 2");
    expect(await run("/工作文件 2")).toContain("2/2");
    const merge = "/合并文本 稿1.txt 稿2.txt 全文.md";
    const stale = command(await run(merge));
    writeFileSync(join(files.dir(), "稿2.txt"), "更新");
    expect(await run(stale)).toContain("变化");
    expect(files.list()).not.toContain("全文.md");
    expect(await run(command(await run(merge)))).toContain("已合并");
    expect(await run("/读文件 全文.md")).toBe("段1\n\n更新");
    expect(await run(command(await run(merge)))).toContain("未完成");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
