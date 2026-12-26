"use strict";
const cells = [...document.querySelectorAll("[data-key]")];
const lists = cells.filter((cell) => !cell.dataset.key.endsWith(":write"));
const hint = document.getElementById("hint");
const all = document.getElementById("all");
const settings = document.getElementById("settings");
const folders = { Documents: "文稿", Desktop: "桌面", Downloads: "下载" };
const labels = {
  listed: "能列出", writable: "试写成功", denied: "未获允许", missing: "目录不存在",
  unsupported: "路径不支持", error: "无法验证", cleanup: "清理未确认",
};
let busy = false;
function status(cell, state) {
  cell.dataset.status = state;
  cell.querySelector("span").textContent = state ? labels[state] : "未检查";
}
function lock(value) {
  busy = value;
  for (const control of [...cells, all, settings]) control.disabled = value;
}
async function check(items) {
  if (busy) return;
  lock(true);
  try {
    for (const cell of items) {
      const key = cell.dataset.key;
      const writing = key.endsWith(":write");
      const folder = folders[key.split(":")[0]];
      if (!writing) {
        // A new listing cannot keep a stale positive write result on screen.
        const write = cells.find((item) => item.dataset.key === key + ":write");
        if (write?.dataset.status === "writable") status(write, "");
      }
      cell.dataset.status = "checking";
      cell.querySelector("span").textContent = "检查中…";
      hint.textContent = "请留意 macOS 提示。此检查不会批准任何任务。";
      const value = await window.access(key).catch(() => "error");
      const allowed = writing ? ["writable", "cleanup"] : ["listed"];
      const result = [...allowed, "denied", "missing", "unsupported"].includes(value) ? value : "error";
      status(cell, result);
      if (result === "cleanup") {
        hint.textContent = folder + "中的临时文件清理未确认。请在该文件夹核对以 .lulu-check- 开头的文件。";
      } else if (writing) {
        hint.textContent = result === "writable"
          ? folder + "中的临时文件已写入并清理。编辑已有文件时会重新核验。"
          : folder + "的写入能力未确认。请检查文件夹的读写权限和系统授权，再点对应按钮复查。";
      } else {
        const count = lists.filter((item) => item.dataset.status === "listed").length;
        hint.textContent = count + " / 3 个文件夹已验证可列目录。如需新建文件，请单独点选临时试写。";
      }
    }
  } finally {
    lock(false);
  }
}
for (const cell of cells) cell.onclick = () => check([cell]);
all.onclick = () => check(lists);
settings.onclick = async () => {
  if (busy) return;
  lock(true);
  try {
    const result = await window.access("settings").catch(() => "error");
    for (const cell of cells) {
      if (cell.dataset.status !== "cleanup") status(cell, "");
    }
    hint.textContent = result === "opened"
      ? "请在「隐私与安全性 → 文件与文件夹」中核对授权，返回后点对应按钮复查。"
      : "请手动打开「系统设置 → 隐私与安全性 → 文件与文件夹」，调整后返回复查。";
  } finally {
    lock(false);
  }
};
document.getElementById("close").onclick = () => window.access("close");
