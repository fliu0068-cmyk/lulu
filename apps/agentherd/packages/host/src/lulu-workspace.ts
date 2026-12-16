import { execFile } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

export const maxFile = 8 * 1024 * 1024;
const nameOK = (s: string) =>
  /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,110}\.(?:txt|md|csv|json|pdf|docx|png|jpe?g|webp)$/iu.test(s);
const plain = (s: string) => /\.(txt|md|csv|json)$/iu.test(s);
const launch = async (args: string[]) => {
  await promisify(execFile)("/usr/bin/open", args, { timeout: 8000 });
};
// Data travels on stdin, never through a shell or an executable argument.
function convert(tool: string, args: string[], data: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      tool,
      args,
      { timeout: 12000, maxBuffer: maxFile, encoding: "buffer" },
      (error, out) => (error ? reject(error) : resolve(out)),
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(data);
  });
}
const stats = String.raw`
import csv,sys,re,io
from decimal import Decimal,getcontext
getcontext().prec=64
rows=csv.reader(io.TextIOWrapper(sys.stdin.buffer,encoding="utf-8-sig",newline=""),strict=True)
header=next(rows)
if header.count(sys.argv[1])!=1: raise ValueError()
idx=header.index(sys.argv[1])
count=empty=other=0
total=Decimal(0)
for row in rows:
 if not row: continue
 if len(row)!=len(header): raise ValueError()
 value=row[idx].strip()
 if not value: empty+=1
 elif re.fullmatch(r'[+-]?[0-9]{1,30}(?:[.][0-9]{1,15})?',value):
  count+=1
  total+=Decimal(value)
 else: other+=1
print(f"数值 {count} 项，空白 {empty} 项，非数值 {other} 项。")
if count: print(f"合计 {total:f}，平均 {total/count:.4f}")
`;
export function workFiles(home: string) {
  const root = join(home, "weixin-workspace");
  function dir() {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const info = lstatSync(root);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw Error("private directory required");
    return root;
  }
  function path(name: string) {
    if (!nameOK(name)) throw Error("name");
    return join(dir(), name);
  }
  function read(name: string) {
    const fd = openSync(
      path(name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > maxFile) throw Error("file");
      const data = readFileSync(fd);
      if (data.length > maxFile) throw Error("size");
      return data;
    } finally {
      closeSync(fd);
    }
  }
  function save(name: string, data: Buffer) {
    if (!data.length || data.length > maxFile) throw Error("size");
    writeFileSync(path(name), data, { flag: "wx", mode: 0o600 });
  }
  return {
    dir,
    read,
    save,
    list: () =>
      readdirSync(dir(), { withFileTypes: true })
        .filter((e) => e.isFile() && nameOK(e.name))
        .map((e) => e.name)
        .sort(),
  };
}
export function isWorkCommand(text: string) {
  return /^[/／](电脑操作|表格统计|导出文档|工作文件|读文件|查文件|写文件|复制文件|打开应用|打开网页|打开目录|回传|确认操作|取消操作)(?:\s|$)/u.test(
    text.trim(),
  );
}
const help =
  "用法：/工作文件、/读文件 名称、/查文件 关键词、/写文件 名称.txt 内容、/复制文件 来源 目标、/表格统计 表.csv 列名、/导出文档 来源.txt 报告.docx、/打开目录、/打开网页 https://…、/打开应用 备忘录。微信可用 /回传 名称。";
export function workspace(home: string, phone = false, open = launch, now = Date.now) {
  const files = workFiles(home);
  type Attachment = { name: string; data: Buffer };
  let pending:
    | { code: string; until: number; apply: () => Promise<string | Attachment> }
    | undefined;
  function preview(label: string, apply: () => Promise<string | Attachment>) {
    const code = String(randomInt(100000, 1000000));
    pending = { code, until: now() + 120000, apply };
    return label + "\n两分钟内发送 /确认操作 " + code + " 或 /取消操作。";
  }
  return async (text: string) => {
    const [, cmd = "", raw = ""] = text.trim().match(/^[/／](\S+)(?:\s+([\s\S]+))?$/u) ?? [];
    const arg = raw.trim();
    const old = pending;
    pending = undefined;
    try {
      if (cmd === "取消操作") return "已取消。";
      if (cmd === "确认操作") {
        if (!old || old.code !== arg || old.until <= now()) return "确认码无效或已过期。";
        return await old.apply();
      }
      if (cmd === "工作文件")
        return files.list().slice(0, 40).join("\n").slice(0, 1800) || "工作目录暂无支持的文件。";
      if (cmd === "读文件" && plain(arg)) {
        const data = files.read(arg).toString("utf8");
        return data.slice(0, 1600) + (data.length > 1600 ? "…（已截断）" : "") || "文件为空。";
      }
      if (cmd === "查文件" && arg && arg.length < 81) {
        const out: string[] = [];
        let bytes = 0;
        for (const name of files.list().filter(plain).slice(0, 60)) {
          try {
            const data = files.read(name);
            bytes += data.length;
            if (bytes > 16 * 1024 * 1024) break;
            const line = data
              .toString("utf8")
              .split("\n")
              .find((s) => s.includes(arg));
            if (line) out.push(name + " · " + line.slice(0, 90));
            if (out.length >= 8) break;
          } catch {}
        }
        return out.join("\n") || "已检索范围内没有匹配文字。";
      }
      if (cmd === "表格统计") {
        const [, file = "", column = ""] = arg.match(/^(\S+\.csv)\s+(.+)$/iu) ?? [];
        if (!column) return help;
        return (
          await convert(
            "/usr/bin/python3",
            ["-I", "-X", "utf8", "-c", stats, column],
            files.read(file),
          )
        )
          .toString("utf8")
          .trim();
      }
      if (cmd === "写文件") {
        const [, name = "", body = ""] = arg.match(/^(\S+)\s+([\s\S]+)$/u) ?? [];
        if (!nameOK(name) || !plain(name) || !body || body.length > 2500) return help;
        return preview("新建 " + name + "（不覆盖）\n" + body, async () => {
          files.save(name, Buffer.from(body));
          return "已写入 " + name;
        });
      }
      if (cmd === "导出文档" || cmd === "复制文件" || (phone && cmd === "回传")) {
        const send = cmd === "回传",
          doc = cmd === "导出文档";
        const [src = "", dest = "", extra] = send ? [arg] : arg.split(/\s+/u);
        if (
          !send &&
          (extra ||
            !nameOK(dest) ||
            (doc
              ? !plain(src) || !dest.endsWith(".docx")
              : src.split(".").pop() !== dest.split(".").pop()))
        )
          return help;
        const data = files.read(src);
        const hash = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
        const digest = hash(data);
        return preview(
          (send
            ? "上传并发给本人微信 "
            : (doc ? "转换成 Word 文档 " : "复制到 ") + dest + "，来源 ") +
            src +
            "（" +
            data.length +
            " 字节）",
          async () => {
            const current = files.read(src);
            if (hash(current) !== digest) return "文件已变化，请重新预览。";
            if (send) return { name: src, data: current };
            files.save(
              dest,
              doc
                ? await convert(
                    "/usr/bin/textutil",
                    [
                      "-convert",
                      "docx",
                      "-format",
                      "txt",
                      "-encoding",
                      "UTF-8",
                      "-stdin",
                      "-stdout",
                    ],
                    current,
                  )
                : current,
            );
            return (doc ? "已导出 " : "已复制到 ") + dest;
          },
        );
      }
      if (cmd === "打开目录")
        return preview("在访达打开微信工作目录", async () => {
          await open([files.dir()]);
          return "已请求打开工作目录。";
        });
      if (cmd === "打开应用") {
        const app = new Map([
          ["备忘录", "com.apple.Notes"],
          ["日历", "com.apple.iCal"],
          ["计算器", "com.apple.calculator"],
          ["浏览器", "com.apple.Safari"],
          ["文本编辑", "com.apple.TextEdit"],
        ]).get(arg);
        if (!app) return "支持备忘录、日历、计算器、浏览器和文本编辑。";
        return preview("打开 " + arg, async () => {
          await open(["-b", app]);
          return "已请求打开 " + arg;
        });
      }
      if (cmd === "打开网页") {
        const url = new URL(arg);
        if (url.protocol !== "https:" || url.username || url.password || url.href.length > 1000)
          return "仅支持无登录信息的 HTTPS 地址。";
        return preview("用默认浏览器打开 " + url.href, async () => {
          await open([url.href]);
          return "已请求打开网页。";
        });
      }
      return help;
    } catch {
      return "未完成操作。请核对工作目录、文件名、大小或应用状态，已有文件不会被覆盖。";
    }
  };
}
