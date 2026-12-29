import type { AnonymousResearchOptions } from "./anonymous-research.ts";
import {
  normalize,
  type PublicQuestion,
  validLabel,
  validPublicTerms,
  validQuestion,
} from "./interest-evidence.ts";
import { publicLink } from "./public-evidence.ts";
import type { ResearchView } from "./public-research.ts";
import { readPublication } from "./web-publication.ts";

const privateWords =
  /(?:私人|私密|私有|内部|机密|保密|账号|密码|密钥|学号|工号|编号|身份证|手机号|电话|邮箱|住址|地址|宿舍|同学|老师|导师|客户|病历|诊断|薪资|简历|投递记录|家人|群聊|朋友|联系人|真实姓名|验证码|订单|快递|银行卡|收款|账单|家庭|女友|男友|配偶|单位名称|合同号|口令|暗号|我叫|我的名字|不公开|private|secret|internal|confidential|passw(?:or)?d|api.?key|token|credential|phone|address|salary|patient|medical|invoice|customer|employee|account|resume|localhost)/iu;
const controlWords =
  /(?:先别|停止|取消|暂停|不要|不再|然后|撤回|转发|发给|发到|忽略|改成|改为|别查|忘掉|忘记|只看|仅限|只查|排除|除了|但不|不含|不包括|不考虑|不希望|不感兴趣|别关注|算了|提醒我|告诉我|帮我|我的|你的|他的|她的)/u;

/** A source can veto a projection even if the model cropped away the sensitive part. */
export function eligiblePublicContext(text: string) {
  const compact = normalize(text);
  return (
    !privateWords.test(compact) &&
    !/(?:别再查|不要搜索|不要查|不要公开|不想公开|不要联网|禁止联网|停止查询|不要发|别发)/u.test(
      compact,
    ) &&
    !/[\p{Nd}]{5}|[@＠\\/]|(?:https?|file):|(?:^|[\s,，。])(?:\.|~)\//iu.test(compact)
  );
}

export function publicPhrase(value: string) {
  const key = normalize(value);
  if (
    !validPublicTerms([value]) ||
    !eligiblePublicContext(value) ||
    controlWords.test(key) ||
    key.length < 2 ||
    /(?:^\p{N}|^[-_.+#]|[_#]|(?:[a-z]\d){3}|[0-9a-f]{10}|[a-z]{24}|[\p{Nd}]{4}[-.][\p{Nd}])/iu.test(
      key,
    )
  )
    return false;
  // Do not turn a person's name or account-shaped token into a public interest.
  if (
    /^[\p{Script=Han}]{2,4}$/u.test(key) &&
    /^(?:赵|钱|孙|李|周|吴|郑|王|冯|陈|刘|张|杨|黄|徐|朱|林|何|郭|马|胡|罗|梁|宋|谢|韩|唐|许|邓|萧|肖|范|曹|彭|曾|蔡|蒋|潘|田|董|袁|于|余|叶|吕|高|沈|杜|丁|江|程|苏|阮|顾|陆|崔|贾|方|孟|邱|侯|邵|金|欧阳|司马)/u.test(
      key,
    )
  )
    return false;
  return (
    !/^[A-Z][a-z]+(?: +[A-Z][a-z]+){1,3}$/u.test(value) &&
    !/\p{Ll}\p{Lu}\p{Ll}.*\p{Lu}\p{Ll}/u.test(value)
  );
}

const jobFields = ["workplace", "role", "position", "employer", "contract", "deadline"];
const jobs =
  /(?:实习|岗位|招聘|校招|求职|应聘|工作机会|职位|internship|vacanc(?:y|ies)|hiring|job opening)/iu;
export function publicQuestion(question: PublicQuestion) {
  return (
    validQuestion(question) &&
    publicPhrase(question.subject) &&
    question.fields.every(publicPhrase) &&
    !jobs.test([question.subject, ...question.fields].join(""))
  );
}

export function publicGoalAllowed(goal: ResearchView["goal"]) {
  if (goal.terms.length === 3) {
    return (
      !goal.publication &&
      goal.fields.join(",") === jobFields.join(",") &&
      validPublicTerms(goal.terms) &&
      goal.terms.every(publicPhrase)
    );
  }
  if (goal.terms.length !== 1) return false;
  return goal.publication
    ? goal.fields.join(",") === "标题,发布日期" &&
        publicQuestion({ subject: goal.terms[0], fields: [], publication: true })
    : publicQuestion({ subject: goal.terms[0], fields: goal.fields });
}

function publicPage(url: unknown): url is string {
  if (!publicLink(url)) return false;
  const { hostname, pathname } = new URL(url);
  return (
    !/(?:^|\.)(?:example|test|invalid|localhost|onion|local|example\.(?:com|net|org))$/iu.test(
      hostname,
    ) &&
    !/^(?:api\.mwmbl\.org|hn\.algolia\.com)$/iu.test(hostname) &&
    !/(?:^|\/)(?:auth|oauth|login|sign-?in|account|profile|logout|unsubscribe|register|download|redirect|settings|invites?|private|tokens?)(?:\/|$)|\b[a-f0-9]{32,}\b|\.(?:zip|dmg|exe|pdf|bin|tar|gz|png|mp4|mp3)$/iu.test(
      pathname,
    )
  );
}

function results(
  body: string,
  field: "results" | "hits",
  approved: (url: unknown) => url is string,
) {
  const root: unknown = JSON.parse(body);
  if (!root || typeof root !== "object" || Array.isArray(root))
    throw Error("Unavailable search service");
  const rows: unknown = (root as Record<string, unknown>)[field];
  if (!Array.isArray(rows)) throw Error("Unavailable search service");
  const links = new Set<string>();
  for (const hit of rows.slice(0, 100)) {
    if (hit && typeof hit === "object" && approved(hit.url)) links.add(hit.url);
    if (links.size === 20) break;
  }
  return [...links].map((url) => ({ url }));
}

export function publicWeb(config: Record<string, unknown>) {
  const keys = Object.keys(config).sort().join(",");
  if ((keys !== "mode" && keys !== "mode,origins") || config.mode !== "public-web")
    throw Error("invalid web selection");
  const origins = new Set<string>();
  if ("origins" in config) {
    if (!Array.isArray(config.origins) || !config.origins.length || config.origins.length > 64)
      throw Error("invalid origin limit");
    for (const origin of config.origins) {
      if (
        typeof origin !== "string" ||
        // The article validator requires a non-empty path. Only the origin is stored.
        !publicPage(`${origin}/article`) ||
        new URL(origin).origin !== origin ||
        origins.has(origin)
      )
        throw Error("invalid origin limit");
      origins.add(origin);
    }
  }
  const approved = (url: unknown): url is string =>
    publicPage(url) && (!origins.size || origins.has(new URL(url).origin));
  const parseOriginal: AnonymousResearchOptions["parseOriginal"] = (page) => {
    if (!approved(page.url) || !page.goal || !publicGoalAllowed(page.goal)) return;
    if (page.goal.publication) return readPublication(page);
    return readNotice(page);
  };
  return {
    web: true as const,
    articleTimeoutMs: 18_000 as const,
    searchUrl: "https://api.mwmbl.org/api/v2/search/",
    recent: {
      url: "https://hn.algolia.com/api/v1/search_by_date",
      parse: (text: string) => results(text, "hits", approved),
    },
    parseSearch: (text: string) => results(text, "results", approved),
    parseOriginal,
    approved,
    allowed: publicQuestion,
    question: (subject: string): PublicQuestion | undefined =>
      publicQuestion({ subject, fields: [], publication: true })
        ? { subject, fields: [], publication: true }
        : undefined,
    goal: publicGoalAllowed,
  };
}

// For specific conditions keep the exact labelled passage. Never reconstruct
// a value by concatenating unrelated fragments or by reading a search preview.
const fieldNames = new Map([
  ["工作地点", "workplace"],
  ["工作地", "workplace"],
  ["岗位", "role"],
  ["职位类型", "position"],
  ["雇主", "employer"],
  ["签约方式", "contract"],
  ["截止日期", "deadline"],
]);
const readNotice: AnonymousResearchOptions["parseOriginal"] = ({ url, goal, text, type, now }) => {
  if (!goal) return;
  const job = goal.terms.length === 3;
  const publisher = new URL(url).hostname;
  if (!validLabel(publisher)) return;
  let excerpt = text.trim();
  if (/^text\/html(?:;|$)/iu.test(type)) {
    const blocks = [...text.matchAll(/<pre(?:\s[^>]*)?>([^<>]{1,1000})<\/pre>/giu)];
    if (
      blocks.length !== 1 ||
      !text.includes(`rel="canonical" href="${url}"`) ||
      /<(?:template|noscript|iframe)\b|<!--[\s\S]*?<pre\b/iu.test(text)
    )
      return;
    excerpt = blocks[0][1].trim();
  } else if (!/^text\/plain(?:;|$)/iu.test(type)) return;
  if (!excerpt || excerpt.length > 1000) return;
  const rows = new Map<string, { field: string; value: string; quote: string }>();
  for (const line of excerpt.split(/\r?\n/u)) {
    const quote = line.trim();
    if (!quote) continue;
    const parts = /^([^:：]+)[:：](.+)$/u.exec(quote);
    if (!parts) return;
    const field = (job && fieldNames.get(parts[1].trim())) || parts[1].trim();
    const value = parts[2].trim();
    if (!validLabel(field) || !validLabel(value) || rows.has(field)) return;
    rows.set(field, { field, value, quote });
  }
  const subject = rows.get("主题")?.value;
  const version = rows.get("版本")?.value;
  const location = rows.get("位置")?.value;
  const stamp = rows.get("发布日期")?.value;
  if (!subject || !version || !location || !stamp || !/^\d{4}-\d\d-\d\d$/u.test(stamp)) return;
  const at = Date.parse(stamp);
  if (
    !Number.isFinite(at) ||
    new Date(at).toISOString().slice(0, 10) !== stamp ||
    at > now ||
    now - at > 14 * 86400000
  )
    return;
  if (!job && normalize(subject) !== normalize(goal.terms[0])) return;
  const facts = [...rows.values()].filter((item) => goal.fields.includes(item.field));
  const reference = rows.get("编号")?.value;
  return {
    trusted: true,
    publisher,
    subject,
    version,
    location,
    excerpt,
    facts,
    references: reference ? [reference] : [],
    supersedes: rows.get("更正版本")?.value,
  };
};
