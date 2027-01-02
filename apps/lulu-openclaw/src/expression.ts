import { ownerSpan } from "../core/owner-span.ts";
import { safeText } from "../core/policy.ts";
import type { Change, Persona, Turn, View } from "../core/types.ts";

// These are descriptions of Lulu's voice. No owner statement, model prose,
// article text, URL or tool output is written to the expression profile.
const responses = new Map([
  ["appreciation", { mood: "开心", reflection: "我喜欢把眼前的小事讲得有趣一些。" }],
  ["space", { mood: "平静", reflection: "有时候，留一点空白也很好。" }],
  ["clarity", { mood: "若有所思", reflection: "我还可以把复杂的事情讲得更清楚。" }],
  ["wonder", { mood: "好奇", reflection: "一个好问题常常能让我换个角度想。" }],
]);

const directions = ["天文", "自然观察", "建筑", "绘画", "音乐", "故事", "文字游戏", "手工", "生活设计"];
export const feedbackHint = "Feedback about your replies, praise, requests for space or explanations and casual reactions "
  + "are never watches or unfinished topics. For explicit feedback only you may add "
  + '{"feedback":{"kind":"appreciation|space|clarity|wonder","excerpt":"unique literal owner feedback"}}. '
  + "Keep this passage separate from any change. Do not infer personal facts. ";
export const curiosityHint = "Only for a grounded question expressing Lulu's own curiosity, optionally include "
  + '"curiosity" with one exact unquoted label present in the question from this list: ' + directions.join(", ")
  + ". Never infer this from what the owner likes or asked to follow. ";

function span(text: string, literal: string) {
  const start = text.indexOf(literal);
  const range = [start, start + literal.length] as const;
  return start >= 0 && start === text.lastIndexOf(literal) && ownerSpan(text, range) ? range : undefined;
}

function cue(turn: Turn, input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const value = input as Record<string, unknown>;
  if (Object.keys(value).length !== 2 || typeof value.kind !== "string" || !safeText(value.excerpt, 160)) return;
  const patch = responses.get(value.kind);
  const range = span(turn.text, value.excerpt);
  if (range && patch) return { patch, range };
}

export function separateFeedback(turn: Turn, changes: Change[], feedback: unknown) {
  const reaction = cue(turn, feedback);
  // A conflicting interpretation cannot turn a compliment into ongoing work.
  // Preserve independent evidence and always pass controls to the core.
  const independent = feedback === undefined ? changes : changes.filter((change) => {
    if (!["watch", "followup", "resume"].includes(change.action)) return true;
    if (!reaction) return false;
    const start = turn.text.indexOf(change.excerpt);
    return start >= reaction.range[1] || start + change.excerpt.length <= reaction.range[0];
  });
  return { changes: independent, voice: reaction?.patch };
}

// Verification can propose an existing, literal, broad label. It never writes
// a user's watch into Lulu's interests. The host commits only after acceptance.
export function curiosity(view: View, text: string, label: unknown): string | undefined {
  if (view.kind === "followup" || typeof label !== "string" || !directions.includes(label)
    || !/[?？]/u.test(text) || !span(text, label)) return;
  if (view.kind === "update" && !(view.original?.title.includes(label) || view.original?.excerpt.includes(label))) return;
  return label;
}

export function rememberDirection(persona: Persona, label: string) {
  const manual = persona.interests.filter((v) => !directions.includes(v));
  const room = Math.min(3, 12 - manual.length);
  if (room < 1 || !directions.includes(label)) return persona.interests;
  const recent = persona.interests.filter((v) => directions.includes(v) && v !== label);
  return [...manual, ...[...recent, label].slice(-room)];
}

export function clearExpression(persona: Persona): Partial<Persona> {
  // There is no hidden topic-to-owner mapping. Withdraw all generated
  // associations conservatively without touching unrelated manual entries.
  const known = [...responses.values()];
  return {
    interests: persona.interests.filter((v) => !directions.includes(v)),
    ...(known.some((v) => v.mood === persona.mood) ? { mood: "平静" } : {}),
    ...(known.some((v) => v.reflection === persona.reflection) ? { reflection: "" } : {}),
  };
}

// ---- Safe cross-session expression context (W06) ---------------------------
//
// The preview functions above remain unchanged. The helpers below are for
// W08/W10 prompt construction: they accept only already-read, already-scoped
// values. No raw owner statement, message, quote, URL, tool output or model
// prose is accepted. Owner interests and Lulu's own growth stay separate, and
// a new binding receives none of the profile's personal material.

export type ExpressionMode = "live" | "reset" | "new_binding";

export interface ExpressionInterestInput {
  subject?: string;
  label: string;
  state: string;
  confirmed: boolean;
}

export interface ExpressionGrowthInput {
  subject?: string;
  label: string;
  state?: string;
  expiresAt?: number;
}

export interface ExpressionFeedbackInput {
  axis: string;
  value: string;
  count: number;
}

export interface SafeExpressionInput {
  mode?: ExpressionMode;
  persona?: Pick<Persona, "mood" | "reflection">;
  interests?: readonly ExpressionInterestInput[];
  growth?: readonly ExpressionGrowthInput[];
  feedback?: readonly ExpressionFeedbackInput[];
  now?: number;
}

export interface SafeExpressionContext {
  mode: ExpressionMode;
  voice: { mood: string; reflection: string };
  ownerInterests: string[];
  luluGrowth: string[];
  feedback: { axis: string; value: string; count: number }[];
}

const expressionFeedbackAxes = ["content", "style", "timing", "frequency", "accuracy"] as const;

function safeLine(value: unknown, max: number, fallback: string): string {
  return safeText(value, max) && !/[\r\n]/u.test(value) ? value : fallback;
}

function uniqueLines(values: readonly string[], limit: number): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
    if (result.length >= limit) break;
  }
  return result;
}

/**
 * Build the bounded expression input for prompts. Only confirmed, active owner
 * interests are eligible; unconfirmed guesses and raw feedback never become
 * owner facts. Live mode may include non-personal feedback counts separately.
 * Reset mode keeps only confirmed learning and Lulu growth (D01). A new
 * binding gets only the fixed Lulu voice and no profile-specific values.
 */
export function safeExpressionContext(input: SafeExpressionInput = {}): SafeExpressionContext {
  const mode = input.mode ?? "live";
  const now = input.now ?? Date.now();
  const voice = {
    mood: safeLine(input.persona?.mood, 80, "平静"),
    // The preview persona's manual `interests` are deliberately not copied.
    reflection: safeLine(input.persona?.reflection, 240, ""),
  };
  if (mode === "new_binding") {
    return { mode, voice, ownerInterests: [], luluGrowth: [], feedback: [] };
  }
  const ownerInterests = uniqueLines(
    (input.interests ?? [])
      .filter((item) => item.subject === "owner" && item.state === "active" && item.confirmed === true)
      .map((item) => item.label)
      .filter((label) => safeText(label, 80)),
    12,
  );
  const luluGrowth = uniqueLines(
    (input.growth ?? [])
      .filter((item) => item.subject === "lulu")
      .filter((item) => item.state === undefined || item.state === "active")
      .filter((item) => item.expiresAt === undefined || item.expiresAt > now)
      .map((item) => item.label)
      .filter((label) => safeText(label, 80)),
    12,
  );
  const feedback = mode !== "live" ? [] : (input.feedback ?? [])
    .filter((item) => (expressionFeedbackAxes as readonly string[]).includes(item.axis))
    .filter((item) => ["positive", "negative", "correction", "unclear"].includes(item.value))
    .filter((item) => Number.isSafeInteger(item.count) && item.count > 0)
    .map((item) => ({ axis: item.axis, value: item.value, count: Math.min(item.count, 1_000_000) }));
  return { mode, voice, ownerInterests, luluGrowth, feedback };
}
