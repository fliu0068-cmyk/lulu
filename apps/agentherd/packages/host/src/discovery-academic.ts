// An original explicitly shared by this owner is local evidence. It never
// grants permission to open a file path, follow a link or read a group chat.
import { createHash, randomUUID } from "node:crypto";
import type { Store } from "@agentherd/core";
import { htmlToText, type LookupOptions, readPublicOriginal } from "@agentherd/herder";
import type { AcademicEvidence, DiscoveryChange, DiscoveryStudy, StudyEntry } from "./api.ts";
import type { Source } from "./discovery-context.ts";
import type { Original, ReadOriginal } from "./discovery-source.ts";

export interface AcademicOriginal extends AcademicEvidence {
  published?: string;
  materialAt?: string;
  previousAt?: string;
}
type Share = Extract<DiscoveryChange, { kind: "shareStudy" }>;
export const studyTopic = (id: string) => `study:${id}`;
function safe(db: Store, value: unknown, min: number, max: number) {
  if (
    typeof value !== "string" ||
    value.length > max ||
    /-----BEGIN [\w ]*PRIVATE KEY-----/.test(value)
  )
    throw Error("请检查资料长度与隐私信息。");
  const text = value.replace(/\s+/g, " ").trim();
  if (
    text.length < min ||
    /[\p{Cc}\p{Cf}]/u.test(text) ||
    db.memory.redact(text) !== text ||
    /«redacted»|https?:\/\/\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\/Users\/|\/home\/|[a-z]:\\)|\b1[3-9]\d{9}\b/i.test(
      text,
    )
  )
    throw Error("请提供脱敏正文，移除链接、路径和联系方式。");
  return text;
}
export function shareStudy(db: Store, studies: DiscoveryStudy[], action: Share): DiscoveryStudy {
  const { kind, at, text } = action.entry;
  if (
    !["notice", "material", "receipt", "forward"].includes(kind) ||
    typeof at !== "string" ||
    !Number.isFinite(Date.parse(at)) ||
    new Date(at).toISOString() !== at ||
    Date.parse(at) > Date.now()
  )
    throw Error("请检查资料类型与原始时间。");
  const entry: StudyEntry = { kind, at, text: safe(db, text, 4, 4000) };
  let study: DiscoveryStudy;
  if ("id" in action) {
    const current = studies.find((s) => s.id === action.id);
    if (!current || current.revision !== action.revision) throw Error("资料已经更新，请刷新。");
    study = { ...current };
  } else {
    if (
      studies.length >= 12 ||
      !["course", "advisor"].includes(action.category) ||
      (kind !== "notice" && kind !== "forward")
    )
      throw Error("请先提供本次通知，最多保留 12 件事。");
    const title = safe(db, action.title, 1, 64);
    if (studies.some((s) => s.category === action.category && s.title === title))
      throw Error("请在已有事项下补充更新。");
    study = {
      id: randomUUID(),
      revision: randomUUID(),
      category: action.category,
      title,
      relation: safe(db, action.relation, 4, 180),
    };
  }
  const last = study[kind];
  if (last?.text === entry.text && (kind === "notice" || last.at === at)) return study;
  if (last && last.at >= at) throw Error("这份资料不比已保存的更新，请检查原始时间。");
  if (kind === "receipt" && (!study.notice || at < study.notice.at))
    throw Error("回执须对应当前通知。");
  if (kind === "notice") {
    study.previous = study.notice;
    if (study.receipt && at <= study.receipt.at)
      throw Error("回执已覆盖这个时间，请核对新版通知。");
    study.receipt = undefined;
  }
  study[kind] = entry;
  study.revision = randomUUID();
  return study;
}

// A forward changes the editable document but has no authority over the
// current finding or a pending assessment. Track these revisions separately.
export function studyVersion(study: DiscoveryStudy) {
  return createHash("sha256")
    .update(JSON.stringify([study.id, study.notice, study.previous, study.material, study.receipt]))
    .digest("hex");
}
export function studySource(study: DiscoveryStudy): Source | undefined {
  const { notice, id, relation, category } = study;
  const revision = studyVersion(study);
  if (!notice || study.receipt) return;
  return {
    kind: "study",
    topic: studyTopic(id),
    source: (category === "advisor" ? "导师通知 · " : "课业 · ") + study.title,
    resource: id,
    repo: "",
    url: "",
    revision,
    personal: { role: "owner", ref: `relation:${id}`, at: notice.at, text: relation },
    event: {
      role: "notice",
      ref: `notice:${revision}`,
      at: notice.at,
      text: notice.text.slice(0, 240),
    },
  };
}

export function studyOriginal(study: DiscoveryStudy | undefined): Original {
  if (!study) throw Error("missing study");
  const { notice, material, previous } = study;
  if (!notice || study.receipt) throw Error("no current original");
  return {
    id: studyTopic(study.id),
    version: studyVersion(study),
    url: "",
    text: notice.text,
    expired: false,
    academic: {
      kind: study.category,
      title: study.title,
      published: notice.at,
      material: material?.text,
      materialAt: material?.at,
      previous: previous?.text,
      previousAt: previous?.at,
    },
  };
}

const base = "https://yzb.seu.edu.cn";
const columns = [
  { column: "6677", label: "博士报名须知", match: /全日制博士研究生报名须知/ },
  { column: "6677", label: "博士综合考核", match: /全日制博士研究生考核下一阶段工作安排/ },
  { column: "6667", label: "硕士招生章程", match: /硕士研究生招生章程/ },
];
export const admissions: Source[] = columns.map(({ column, label }) => ({
  topic: `admission:seu:${label}`,
  kind: "admission",
  source: `东南大学 · ${label}`,
  resource: column,
  repo: "",
  url: `${base}/${column}/list.htm`,
}));

// SEU gives deadlines in China Standard Time, sometimes as a range with the
// year written only once. Do not treat the first day of the range as its end.
export function academicDeadline(value: string): string | undefined {
  const times = [
    ...value.matchAll(
      /(?:(\d{4})[年./-])?(\d{1,2})[月./-](\d{1,2})日?(?:\s*(\d{1,2})[时:：](\d{1,2})?分?)?/g,
    ),
  ];
  if (!times.length || !times[0][1]) return;
  const last = times[times.length - 1];
  const tail = value.slice(last.index + last[0].length).trimStart();
  const range = /^(?:至|到|[-~～—–]+)\s*/.exec(tail);
  const endpoint = range
    ? /^(\d{1,2})日(?:\s*(\d{1,2})[时:：](\d{1,2})?分?)?/.exec(tail.slice(range[0].length))
    : undefined;
  // Never borrow the opening day or hour if the closing date is unclear.
  if (range && (!endpoint || Number(endpoint[1]) < Number(last[3]))) return;
  const clock = endpoint ? endpoint[2] : last[4];
  const [year, month, day, hour, minute] = [
    last[1] ?? times[0][1],
    last[2],
    endpoint?.[1] ?? last[3],
    clock ?? 23,
    (endpoint ? endpoint[3] : last[5]) ?? (clock ? "0" : 59),
  ].map(Number);
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    wall.getUTCFullYear() !== year ||
    wall.getUTCMonth() !== month - 1 ||
    wall.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59
  )
    return;
  return new Date(wall.valueOf() - 8 * 3_600_000).toISOString();
}

/** Show literal times when a generated comparison reverses two explicit dates. */
export function scheduleChange(
  previous: string | undefined,
  current: string,
  reason: string,
): string {
  if (!previous) return reason;
  const date = /\d{4}年\d{1,2}月\d{1,2}日(?:\s*\d{1,2}[时:：](?:\d{1,2}分?)?)?/g;
  const start = previous.match(date);
  const end = current.match(date);
  if (start?.length !== 1 || end?.length !== 1 || start[0] === end[0]) return reason;
  const before = academicDeadline(start[0]);
  const after = academicDeadline(end[0]);
  if (!before || !after || before === after) return reason;
  if (
    (before < after && /提前|提早|更早|往前/.test(reason)) ||
    (before > after && /延后|推迟|更晚|往后|延期/.test(reason))
  )
    return `时间从${start[0]}改为${end[0]}。请按新版通知核对安排和交付内容。`;
  return reason;
}

export function readAdmission(
  redact: (s: string) => string,
  network: Pick<LookupOptions, "fetch" | "resolve">,
): ReadOriginal {
  return async (source, signal, skip, selected) => {
    const index = admissions.findIndex((s) => s.topic === source.topic);
    if (index < 0) return "unavailable";
    const { column, match } = columns[index];
    const html = async (url: string) => {
      signal.throwIfAborted();
      const response = await readPublicOriginal(url, signal, network);
      if (response.status !== 200 || !/^text\/html\b/i.test(response.type))
        throw Error("no article");
      return response.text;
    };
    const normalize = (s: string) => htmlToText(s).text.replace(/\s+/g, "");
    const { saved } = source;
    let href: string;
    let listedTitle: string | undefined;
    if (saved) {
      if (typeof saved.url !== "string" || !saved.url.startsWith(`${base}/`)) return "unavailable";
      href = saved.url.slice(base.length);
    } else {
      const list = await html(admissions[index].url);
      const links = [...list.matchAll(/<a\b[^>]*\bhref=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi)];
      const found = links.find((m) => match.test(normalize(m[2])));
      if (!found) return links.some((m) => m[1].includes(`/c${column}a`)) ? "empty" : "unavailable";
      href = found[1];
      listedTitle = normalize(found[2]);
    }
    const path = /^\/\d{4}\/\d{4}\/c(\d+)a(\d+)\/page\.htm$/.exec(href);
    if (!path || path[1] !== column) return "unavailable";
    const id = `admission:seu:${path[2]}`;
    if (saved && saved.id !== id) return "unavailable";
    if (skip?.has(id)) return "empty";
    selected?.(id);
    const url = base + href;
    const page = await html(url);
    const header = /<span\s+class=['"]Article_Title['"]>([\s\S]*?)<\/span>/i.exec(page);
    const body =
      /<div\s+class=['"]wp_articlecontent['"]>\s*<div\s+class=['"]Article_Content['"]>([\s\S]*?)<\/div>\s*<\/div>/i.exec(
        page,
      );
    const title = header ? normalize(header[1]) : "";
    const year = /(\d{4})年/.exec(title)?.[1];
    if (
      !body ||
      !year ||
      !match.test(title) ||
      (listedTitle !== undefined && listedTitle !== title) ||
      !title.includes("东南大学")
    )
      return "unavailable";
    const text = redact(htmlToText(body[1]).text.replace(/\s+/g, " ").trim());
    if (text.length < 16) return "unavailable";
    const window = /(?:网报时间|网上报名时间|报名截止时间)[：:为\s]+([^。；;]{6,100})/.exec(
      text,
    )?.[1];
    const deadline = window ? academicDeadline(window.replace(/\s+/g, "")) : undefined;
    const expired =
      Number(year) < new Date().getFullYear() || (!!deadline && Date.parse(deadline) <= Date.now());
    return {
      id,
      url,
      text: text.slice(0, 8500),
      expired,
      version: createHash("sha256")
        .update(JSON.stringify([title, text, expired]))
        .digest("hex"),
      academic: { kind: "admission", title, deadline, timing: window },
    };
  };
}
