// Literal, local lookup for a single user-selected PDF. No model or task fallback.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const usage = "拖入一份文字版 PDF，输入 /查PDF 关键词（最多 80 字）。";
const binaries = ["/opt/homebrew/bin/pdftotext", "/usr/local/bin/pdftotext", "/usr/bin/pdftotext"];

export function pageMatches(text: string, query: string): string {
  const pages = text.split("\f");
  if (!text.trim()) return "未提取到文字。扫描件需要先做文字识别。";
  const lines: string[] = [];
  const needle = query.toLowerCase();
  for (const [i, page] of pages.entries()) {
    const line = page.replace(/\s+/gu, " ").trim();
    const at = line.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    if (lines.length === 5) {
      lines.push("仅显示前 5 个匹配页。");
      break;
    }
    const start = Math.max(0, at - 65),
      end = at + query.length + 85;
    lines.push(
      `第 ${i + 1} 页 · ${start ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`,
    );
  }
  return lines.join("\n") || "未找到匹配的文字，请尝试更短的关键词。";
}

export async function pdfLookup(
  text: string,
  paths: readonly string[],
): Promise<string | undefined> {
  const cmd = text.trim();
  if (!/^[/／]查PDF/iu.test(cmd)) return;
  const query = cmd
    .replace(/^[/／]查PDF/iu, "")
    .trim()
    .replace(/\s+/gu, " ");
  const file = paths[0];
  if (
    !query ||
    query.length > 80 ||
    paths.length !== 1 ||
    !file ||
    !isAbsolute(file) ||
    !/[.]pdf$/iu.test(file)
  )
    return usage;
  const binary = binaries.find((p) => existsSync(p));
  if (!binary) return "本机缺少 pdftotext，请安装 Poppler 后再查询。";
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 32 * 1024 * 1024) return "请选择不超过 32 MB 的 PDF 文件。";
    const { stdout } = await run(binary, ["-enc", "UTF-8", file, "-"], {
      timeout: 10000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8",
    });
    return `${basename(file)}\n${pageMatches(stdout, query)}`;
  } catch {
    return "无法读取这份 PDF，请检查文件、密码或文档大小。未发送给模型。";
  }
}
