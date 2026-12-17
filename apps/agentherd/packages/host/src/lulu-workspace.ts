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
  /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,110}\.(?:txt|md|csv|json|pdf|docx|pptx|png|jpe?g|webp)$/iu.test(s);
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
  // Stable, collision-free names for independent task outputs in the existing file picker.
  function outputs() {
    const result = new Map<string, string>();
    for (const entry of readdirSync(home, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^weixin-task-[0-9a-f]{24}$/u.test(entry.name)) continue;
      const folder = join(home, entry.name);
      const stat = lstatSync(folder, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || (stat.mode & 0o077) !== 0) continue;
      for (const file of readdirSync(folder, { withFileTypes: true })) {
        if (!file.isFile() || !nameOK(file.name)) continue;
        const alias = entry.name.slice(12) + "_" + file.name;
        if (!lstatSync(join(root,alias), {throwIfNoEntry:false})) result.set(alias, join(folder,file.name));
      }
    }
    return result;
  }
  function read(name: string) {
    const target = /^[0-9a-f]{24}_/u.test(name) ? outputs().get(name) : undefined;
    const fd = openSync(
      target ?? path(name),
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
        .concat([...outputs().keys()])
        .sort(),
  };
}
// Bound messages by UTF-16 length and never cut a surrogate pair.
export function textPage(text: string, page: number) {
  let start = 0,
    count = 0,
    part = "";
  while (start < text.length) {
    let end = Math.min(text.length, start + 1500);
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1] ?? "")) end--;
    count++;
    if (count === page) part = text.slice(start, end);
    start = end;
  }
  return { part, count };
}
export function previewText(text: string, page: number, command: string) {
  const { part, count } = textPage(text, page);
  if (!count) return "文件为空。";
  if (!part) return "页码无效，共 " + count + " 页。";
  if (count === 1) return part;
  return (
    "第 " +
    page +
    "/" +
    count +
    " 页\n" +
    part +
    (page < count ? "\n下一页：" + command + " " + (page + 1) : "")
  );
}
export function isWorkCommand(text: string) {
  return /^[/／](电脑操作|合并文本|表格统计|导出文档|工作文件|读文件|查文件|写文件|复制文件|打开应用|打开网页|打开目录|回传|确认操作|取消操作)(?:\s|$)/u.test(
    text.trim(),
  );
}
const help =
  "用法：/工作文件 页码、/读文件 名称 页码、/合并文本 甲.txt 乙.txt 合集.txt、/查文件 关键词、/写文件 名称.txt 内容、/复制文件 来源 目标、/表格统计 表.csv 列名、/导出文档 来源.txt 报告.docx、/打开目录、/打开网页 https://…、/打开应用 备忘录。微信可用 /回传 名称。";
export function wordName(name: string) {
  return nameOK(name) && /\.docx$/iu.test(name);
}
async function word(data: Buffer) {
  const original = new TextDecoder("utf-8", { fatal: true }).decode(data);
  const doc = await convert(
    "/usr/bin/textutil",
    ["-convert", "docx", "-format", "txt", "-encoding", "UTF-8", "-stdin", "-stdout"],
    data,
  );
  const check = await convert(
    "/usr/bin/textutil",
    ["-convert", "txt", "-format", "docx", "-encoding", "UTF-8", "-stdin", "-stdout"],
    doc,
  );
  const normalize = (s: string) => s.normalize("NFC").replace(/\r\n?/gu, "\n").trim();
  if (!normalize(original) || normalize(check.toString("utf8")) !== normalize(original))
    throw Error("Word text mismatch");
  return doc;
}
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
  function previewDocument(dest: string, body: string) {
    if (!wordName(dest) || !body.trim() || body.length > 3000)
      return "未生成文档预览，请核对文件名或回复长度。";
    return preview(
      "请核对下面的回复。确认后原样保存为 " + dest + "，不覆盖、不回传。\n" + body,
      async () => {
        const data = await word(Buffer.from(body));
        files.save(dest, data);
        return "已导出 " + dest + "。可用 /提取文件 " + dest + " 检查正文。";
      },
    );
  }
  const run = async (text: string, expectedDigest?: string) => {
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
      if (cmd === "工作文件") {
        if (arg && !/^[1-9]\d{0,6}$/u.test(arg)) return "用法：/工作文件 页码";
        const list = files.list();
        const page = Number(arg || 1);
        if (!list.length) return "工作目录暂无支持的文件。";
        const pages: string[] = [];
        let group: string[] = [];
        for (const name of list) {
          if (group.length === 40 || group.join("\n").length + name.length > 1499) {
            pages.push(group.join("\n"));
            group = [];
          }
          group.push(name);
        }
        pages.push(group.join("\n"));
        if (page > pages.length) return "页码无效，共 " + pages.length + " 页。";
        return pages.length === 1
          ? pages[0]
          : "第 " +
              page +
              "/" +
              pages.length +
              " 页\n" +
              pages[page - 1] +
              (page < pages.length ? "\n下一页：/工作文件 " + (page + 1) : "");
      }
      if (cmd === "读文件") {
        const [, name = "", n = "1"] =
          arg.match(/^(.+\.(?:txt|md|csv|json))(?: +([1-9]\d{0,6}))?$/iu) ?? [];
        if (!name) return "用法：/读文件 名称 页码";
        return previewText(
          new TextDecoder("utf-8", { fatal: true }).decode(files.read(name)),
          Number(n),
          "/读文件 " + name,
        );
      }
      if (cmd === "合并文本") {
        const names = arg.split(/\s+/u);
        const dest = names.pop() ?? "";
        if (
          names.length < 2 ||
          names.length > 8 ||
          new Set(names).size !== names.length ||
          ![...names, dest].every((n) => nameOK(n) && /\.(txt|md)$/iu.test(n)) ||
          names.includes(dest)
        )
          return "用法：/合并文本 甲.txt 乙.md 合集.txt（2 至 8 份，不覆盖）";
        const merge = () => {
          const chunks: string[] = [];
          let bytes = 0;
          for (const name of names) {
            const data = files.read(name);
            bytes += data.length + (chunks.length ? 2 : 0);
            if (bytes > maxFile) throw Error("size");
            chunks.push(new TextDecoder("utf-8", { fatal: true }).decode(data));
          }
          return Buffer.from(chunks.join("\n\n"));
        };
        const digest = createHash("sha256").update(merge()).digest("hex");
        return preview(
          "按顺序合并 " + names.join("、") + " 到 " + dest + "（不覆盖）",
          async () => {
            const data = merge();
            if (createHash("sha256").update(data).digest("hex") !== digest)
              return "来源已变化，请重新预览。";
            files.save(dest, data);
            return "已合并到 " + dest;
          },
        );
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
            if (line) {
              const start = Math.max(0, line.indexOf(arg) - 22);
              out.push(name + " · " + (start ? "…" : "") + line.slice(start, start + 118));
            }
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
        if (send && expectedDigest !== undefined && expectedDigest !== digest)
          return "上次发送的文件已变化，未重发。请说「查看工作文件」重新选择。";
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
            files.save(dest, doc ? await word(current) : current);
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
  return Object.assign(run, { previewDocument, pendingCode: () => pending?.code });
}
