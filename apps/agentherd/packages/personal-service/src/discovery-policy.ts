import { validLabel } from "./interest-evidence.ts";
import type { Topic } from "./interests.ts";
import type { SourceEvidence } from "./public-evidence.ts";
import type { ResearchView } from "./public-research.ts";
import { clean } from "./store.ts";

export interface OpportunityView {
  now: number;
  until: number;
  goal: ResearchView["goal"];
  previous?: { at: number; result: string; gaps: string[]; version?: string };
}

export interface Opportunity {
  action: "research" | "defer";
  reason: "initial" | "gap" | "change" | "deadline" | "unlikely";
  nextAt: number;
}

export interface OpeningView {
  evidence: string;
  topic: string;
  ownerExcerpt: string;
  ownerAt: number;
  now: number;
  expires: number;
  /** No original means a due, unresolved statement from this owner. */
  original?: Pick<
    SourceEvidence,
    "subject" | "publisher" | "version" | "supersedes" | "unknown" | "fetchedAt"
  > & {
    facts: { field: string; value: string }[];
  };
}

export type OpeningDecision = {
  evidence: string;
  value: number;
  timing: number;
} & (
  | { action: "say" | "skip" }
  | { action: "later"; condition: "idle" | "time"; after: number; by: number }
);

export interface ExpressionView extends OpeningView {
  /** Use each marker once. The service supplies the exact evidence and source attribution. */
  required: readonly string[];
  recent: readonly { role: "owner" | "assistant"; text: string }[];
}

export interface VerificationView extends OpeningView {
  text: string;
}
export interface DiscoveryPolicy {
  version: string;
  /** Read only a local activity bit. Unknown means busy. */
  busy?: (owner: string) => boolean;
  opportunity: (view: OpportunityView, signal: AbortSignal) => Promise<Opportunity | null>;
  decide: (view: OpeningView, signal: AbortSignal) => Promise<OpeningDecision | null>;
  compose: (
    view: ExpressionView,
    signal: AbortSignal,
  ) => Promise<{ evidence: string; text: string } | null>;
  /** Independent, tool-free check of the whole draft for invented claims, instructions or audience. */
  verify: (
    view: VerificationView,
    signal: AbortSignal,
  ) => Promise<{ evidence: string; text: string; grounded: true } | null>;
}

export function validOpportunity(choice: Opportunity | null, now: number): choice is Opportunity {
  return (
    !!choice &&
    (choice.action === "research" || choice.action === "defer") &&
    ["initial", "gap", "change", "deadline", "unlikely"].includes(choice.reason) &&
    Number.isSafeInteger(choice.nextAt) &&
    choice.nextAt > now
  );
}

export function validDecision(
  choice: OpeningDecision | null,
  view: OpeningView,
): choice is OpeningDecision {
  const score = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;
  return (
    !!choice &&
    choice.evidence === view.evidence &&
    score(choice.value) &&
    score(choice.timing) &&
    (choice.action === "say" ||
      choice.action === "skip" ||
      (choice.action === "later" &&
        (choice.condition === "idle" || choice.condition === "time") &&
        Number.isSafeInteger(choice.after) &&
        Number.isSafeInteger(choice.by) &&
        choice.after > view.now &&
        choice.after < choice.by &&
        choice.by <= view.expires))
  );
}

/** Insert exact claims and links locally. Free prose still requires a separate semantic check. */
export function groundedText(
  output: Awaited<ReturnType<DiscoveryPolicy["compose"]>>,
  evidence: string,
  t: Topic,
  source?: SourceEvidence,
) {
  if (
    !output ||
    output.evidence !== evidence ||
    typeof output.text !== "string" ||
    !output.text.trim() ||
    output.text.length > 240 ||
    !validLabel(t.topic)
  )
    return;
  const draft = output.text;
  if (
    draft.split("{{topic}}").length !== 2 ||
    draft.split("{{original}}").length !== (source ? 2 : 1)
  )
    return;
  const prose = draft.replace("{{topic}}", "").replace("{{original}}", "").normalize("NFKC");
  if (
    !/[\p{Script=Han}]/u.test(prose) ||
    /[^\p{Script=Han}\s,。.!?、…“”「」()~—]/u.test(prose) ||
    /[零一二三四五六七八九十百千万亿两]+(?:元|人|日|年|月|点|名|小时|分钟|周|天|倍|个职位)/u.test(
      prose,
    ) ||
    /(?:发送|发给|传给|转给|通知|收件|提交|报名|投递|上传|付款|支付|点击|登录|打开|联系|转发|下载|执行|批准|保证|肯定|确定|已经|取消|承诺|同意|成功|失败|委托|答应|授权)/u.test(
      prose.replace(/[^\p{Script=Han}]/gu, ""),
    )
  )
    return;
  let text = draft.replace("{{topic}}", () => `「${t.topic}」`);
  if (!source) {
    if (!/[？?]$/u.test(text.trim())) return;
  } else {
    if (!validLabel(source.location)) return;
    const edition = source.supersedes
      ? `${source.version} 更正了 ${source.supersedes}`
      : source.version;
    const facts = source.facts.map((f) => f.quote).join("，");
    text = text.replace("{{original}}", () => `${source.subject}（${edition}）「${facts}」`);
    if (source.unknown.length) text += `\n还有这些信息没有核实　${source.unknown.join("、")}`;
    text += `\n出处　${source.publisher} · ${source.location}　${source.url}`;
  }
  if (text.length <= 1800 && clean(text) === text) return text;
}
