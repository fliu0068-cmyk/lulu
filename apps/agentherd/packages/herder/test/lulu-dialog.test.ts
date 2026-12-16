import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { goalDialog } from "../src/lulu-dialog.ts";

const phases = JSON.stringify([
  { name: "收集", end: 2, check: "列出清单" },
  { name: "练习", end: 6, check: "模拟一次" },
]);
const review = JSON.stringify({ observation: "已有记录", adjust: "调整节奏", next: "模拟练习" });
it("keeps local commands private and scopes cached analysis to one goal and revision", async () => {
  const home = mkdtempSync(join(tmpdir(), "lulu-dialog-"));
  const calls: string[] = [];
  const send = (text: string, files = false) =>
    goalDialog(home, text, files, async (system, user) => {
      calls.push(user);
      return system.includes("返回数组") ? phases : review;
    });
  try {
    expect(await send("你好")).toBeUndefined();
    expect(await send("/目标 复盘 1", true)).toContain("附件");
    await send("/目标 新增 2099-01-01 6 20 面试");
    await send("/目标 新增 2099-01-02 4 15 其他私有目标");
    expect(await send("/目标 阶段 1")).toContain("还没有");
    expect(calls).toHaveLength(0);
    expect(await send("/目标 复盘 1")).toContain("近七天记录 0 天");
    expect(await send("/目标 拆解 1")).toContain("[当前] 第1至2份");
    await send("/目标 复盘 1");
    expect(calls).toHaveLength(3);
    await send("/目标 记录 1 1 2");
    expect(await send("/目标 阶段 1")).toContain("[当前] 第3至6份");
    expect(await send("/目标 复盘 1")).toContain("估计 40 分钟");
    await send("/目标 复盘 1");
    await send("/目标 拆解 1");
    expect(calls).toHaveLength(4);
    expect(calls.join("")).not.toContain("其他私有目标");
    expect(JSON.parse(calls[3]).phases[1].end).toBe(6);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
it("discards malformed and stale model replies without changing progress", async () => {
  const home = mkdtempSync(join(tmpdir(), "lulu-dialog-"));
  const ask = (cmd: string, model = async () => phases) =>
    goalDialog(home, `/目标 ${cmd}`, false, model);
  try {
    await ask("新增 2099-01-01 6 20 面试");
    for (const invalid of [
      "broken",
      phases.replace('"end":6', '"end":5'),
      phases.replace('"end":2', '"end":6'),
    ]) {
      expect(await ask("拆解 1", async () => invalid)).toContain("暂不可用");
    }
    let busy: string | undefined;
    const result = await ask("拆解 1", async () => {
      busy = await ask("拆解 1");
      await ask("记录 1 1 1");
      return phases;
    });
    expect(busy).toContain("正在分析");
    expect(result).toContain("已变化");
    expect(await ask("阶段 1")).toContain("还没有");
    expect(await ask("列表")).toContain("1/6");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
