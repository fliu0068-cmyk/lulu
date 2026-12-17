import {
  mkdirSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

type Note = {
  course: string;
  at: number;
  file: string;
  body: string;
  kind: string;
};
function folder(home: string, ...parts: string[]) {
  let dir = home;
  for (const part of ["class-notes", ...parts]) {
    dir = join(dir, part);
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const info = lstatSync(dir);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw Error("private folder required");
  }
  return dir;
}
const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
const concepts = [
  [
    "事务",
    "隔离级别",
    "并发",
    "同时改",
    "同时操作",
    "脏读",
    "幻读",
    "丢失更新",
    "不可重复读",
    "排他锁",
    "死锁",
    "acid",
  ],
  ["索引", "b+树", "b树", "查得快", "加快查询", "查询加速", "加速查询", "查得慢", "查询优化"],
  ["范式", "规范化", "函数依赖", "冗余", "重复存储"],
  ["关系代数", "sql", "联表", "连接查询", "join", "多张表"],
  ["反向传播", "梯度下降", "神经网络", "学习率"],
  ["假设检验", "显著性", "p值", "拒绝原假设"],
  ["考试", "必考", "考点", "划重点", "重点", "期末"],
];
export function saveLesson(
  home: string,
  course: string,
  at: number,
  kind: string,
  ext: string,
  bytes: Buffer | undefined,
  body: string,
  related?: string,
) {
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,39}$/u.test(course) || !/^\.[a-z0-9]{1,6}$/.test(ext))
    throw Error("name");
  const date = new Date(at + 8 * 3600000).toISOString().slice(0, 10);
  const dir = folder(home, course, date);
  const id = randomUUID();
  const file = bytes
    ? kind +
      "-" +
      new Date(at + 8 * 3600000).toISOString().slice(11, 19).replaceAll(":", "") +
      "-" +
      id.slice(0, 10) +
      ext
    : (related ?? "");
  if (bytes) writeFileSync(join(dir, file), bytes, { flag: "wx", mode: 0o600 });
  const note: Note = { course, at, kind, file, body: body.slice(0, 60000) };
  const tmp = join(dir, id + ".tmp");
  writeFileSync(tmp, JSON.stringify(note), { mode: 0o600, flag: "wx" });
  renameSync(tmp, join(dir, id + ".json"));
  return file;
}
function notes(home: string) {
  const root = join(home, "class-notes");
  const rows: Note[] = [];
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return rows;
  for (const file of readdirSync(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!file.isFile() || !/^[-a-f0-9]{36}\.json$/.test(file.name)) continue;
    try {
      const row = JSON.parse(readFileSync(join(file.parentPath, file.name), "utf8"));
      if (
        typeof row.course === "string" &&
        typeof row.kind === "string" &&
        typeof row.file === "string" &&
        typeof row.body === "string" &&
        Number.isFinite(row.at)
      )
        rows.push(row);
    } catch {
      continue;
    }
  }
  return rows;
}
export function findLessons(home: string, text: string) {
  if (
    !/(课堂|上课|老师|课上|课里|课的|课讲|笔记|那节课|课件|板书|课堂录音)/u.test(text) ||
    !/(找|查|搜|看|记得|哪|讲了|说过|说的|什么|重点|笔记列表|最近|回顾|复习)/u.test(text)
  )
    return;
  if (/^(?:帮我|请)?(?:把|给|写|发|记一下|新建|创建|整理)|^[/／]/u.test(text.trim())) return;
  const query = normalize(
    text.replace(
      /(?:帮我|给我|搜一下|查一下|找一下|看看|查找|找找|搜索|老师|上课|课堂|课上|那节课|那次|上次|笔记|讲了|讲过|讲的|说的|说过|什么|最近|复习|回顾|关于|查看|列表|一下|那个|在哪里|怎么|[找搜看了的呀啊呢])/gu,
      "",
    ),
  );
  const tokens = new Set(
    Array.from(query)
      .slice(1)
      .map((_, i) => query.slice(i, i + 2)),
  );
  const groups = concepts.filter((g) => g.some((word) => query.includes(normalize(word))));
  const matches = notes(home)
    .map((row) => {
      const content = normalize(row.course + row.kind + row.body);
      const exact = query && content.includes(query);
      const links = groups.filter((g) => g.some((word) => content.includes(normalize(word))));
      const common = [...tokens].filter((token) => content.includes(token));
      const score = exact ? 100 : common.length + links.length * 4;
      const term = [query, ...common, ...links.flat()].find(
        (w) => w && row.body.toLowerCase().includes(w),
      );
      const offset = term ? Math.max(0, row.body.toLowerCase().indexOf(term) - 45) : 0;
      return { row, score, offset };
    })
    .filter((hit) => !query || hit.score > 0)
    .sort((a, b) => b.score - a.score || b.row.at - a.row.at);
  if (!matches.length) return "没找到相关课堂记录。可以换个知识点或课程名试试。";
  return (
    "可能相关的课堂记录（原文摘录）\n" +
    matches
      .slice(0, 5)
      .map(({ row, offset }) => {
        const stamp = new Date(row.at + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ");
        return (
          row.course +
          " · " +
          stamp +
          " · " +
          row.kind +
          "\n｜" +
          (row.body.slice(offset, offset + 210).replace(/\s+/gu, " ") || "暂无可检索文字") +
          (row.file
            ? "\n原件 class-notes/" + row.course + "/" + stamp.slice(0, 10) + "/" + row.file
            : "")
        );
      })
      .join("\n\n")
  );
}
