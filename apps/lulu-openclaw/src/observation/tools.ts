// Layer-10 W02: restricted main-session tools.
//
// These tools only forward the model's bounded proposal to the Service. The
// Service re-checks the current admitted owner turn, validates the owner
// literal evidence against that turn's text and lets W03 compute the final
// lifetime/permission. No tool exposes a timestamp, recipient, URL, query,
// platform id, authorization boolean or command, and none of them waits for a
// background observation, research round or Python work.
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { main, sessionKey } from "../config.ts";
import { record } from "../model.ts";

export type RegistrationView =
  | "pending_verification" | "pending_registration" | "executable" | "restricted" | "failed" | "ended";

export interface Layer10ToolResult {
  op_id: string;
  outcome: string;
  reason: string | null;
  current_revision: number;
  next_condition: string | null;
  registration_state: RegistrationView;
}

export interface Layer10ToolService {
  requestDelegation(runId: string, sessionId: string, args: unknown): Layer10ToolResult;
  answerClarification(runId: string, sessionId: string, args: unknown): Layer10ToolResult;
  ownerStatusForTurn(runId: string, sessionId: string, args: unknown): unknown;
}

export function toolResponse(details: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

export function deniedToolResult(reason: string, outcome = "denied"): Layer10ToolResult {
  return {
    op_id: "not-authorized", outcome, reason, current_revision: 0,
    next_condition: "use_current_verified_owner_turn", registration_state: "failed",
  };
}

function toolContext(ctx: OpenClawPluginToolContext): boolean {
  return ctx.agentId === main.agentId && ctx.sessionKey === sessionKey && !ctx.backgroundRun
    && !ctx.memoryFlush && !ctx.sandboxed
    && (!ctx.inputProvenance || ctx.inputProvenance.kind === "external_user");
}

function gate(ctx: OpenClawPluginToolContext, signal?: AbortSignal): boolean {
  signal?.throwIfAborted();
  ctx.assertInvocationCurrent?.();
  return !!ctx.runId && !!ctx.sessionId && toolContext(ctx);
}

export const delegationGuidance = "仅在本人明确说「帮我研究/关注并以后告诉我」等直接委托时调用 "
  + "lulu_request_delegation。quote 必须是本人本轮原话中的唯一逐字片段；不要自行给出截止时间、"
  + "收件地址、查询词、链接或权限。普通兴趣、转述、引用和 Lulu 自己的想法都不授权。"
  + "工具返回 registration_state：pending_verification 表示仍待核实，pending_registration 表示待登记，"
  + "executable 才表示可执行，restricted/failed/ended 分别表示受限/失败/已结束。"
  + "只有工具确认 applied 才说已经记下；不得说已交给微信或已送达。";

export const answerGuidance = "本人回答待澄清问题时调用 lulu_answer_clarification。只使用目录提供的问题引用、"
  + "版本和本人本轮逐字原话；direction 只能为 yes、no 或 unclear。旧按钮、重复点击或晚到回答不能改写决定；"
  + "unclear 只保留限制。";

export const statusGuidance = "本人询问「你在跟进什么」「为什么没提醒我」时调用 lulu_owner_status 查询；"
  + "可附 target 查看单个对象。此工具只读：不续期、不补建、不解禁、不联网、不触发开场或提醒。";

export const hostToolGuidance = delegationGuidance + "\n" + answerGuidance + "\n" + statusGuidance;

const delegateParameters = {
  type: "object", additionalProperties: false,
  required: ["target", "purpose", "quote", "term"],
  properties: {
    target: { type: "string", minLength: 1, maxLength: 200 },
    purpose: { type: "string", enum: ["research", "opening"] },
    quote: { type: "string", minLength: 1, maxLength: 400 },
    term: { type: "string", enum: ["explicit", "short", "ongoing", "unclear"] },
    new_label: { type: "string", minLength: 1, maxLength: 80 },
    time_quote: { type: "string", minLength: 1, maxLength: 400 },
    source_quote: { type: "string", minLength: 1, maxLength: 400 },
  },
};

const answerParameters = {
  type: "object", additionalProperties: false,
  required: ["question_ref", "expected_version", "quote", "direction"],
  properties: {
    question_ref: { type: "string", minLength: 1, maxLength: 200 },
    expected_version: { type: "integer", minimum: 1 },
    quote: { type: "string", minLength: 1, maxLength: 400 },
    direction: { type: "string", enum: ["yes", "no", "unclear"] },
  },
};

const statusParameters = {
  type: "object", additionalProperties: false,
  properties: { target: { type: "string", minLength: 1, maxLength: 200 } },
};

export function requestDelegationTool(ctx: OpenClawPluginToolContext, service: () => Layer10ToolService | undefined) {
  if (!toolContext(ctx)) return null;
  return {
    name: "lulu_request_delegation",
    label: "Request one explicit owner delegation",
    description: delegationGuidance,
    parameters: delegateParameters,
    async execute(_id: string, args: unknown, signal?: AbortSignal) {
      if (!gate(ctx, signal)) return toolResponse(deniedToolResult("not_authorized_current_turn"));
      if (!record(args)) return toolResponse(deniedToolResult("args_not_object", "invalid"));
      const target = service();
      if (!target) return toolResponse(deniedToolResult("layer10_unavailable", "unavailable"));
      try {
        return toolResponse(target.requestDelegation(ctx.runId!, ctx.sessionId!, args));
      } catch {
        return toolResponse(deniedToolResult("tool_unavailable", "unavailable"));
      }
    },
  };
}

export function answerClarificationTool(
  ctx: OpenClawPluginToolContext, service: () => Layer10ToolService | undefined,
) {
  if (!toolContext(ctx)) return null;
  return {
    name: "lulu_answer_clarification",
    label: "Answer one current owner clarification",
    description: answerGuidance,
    parameters: answerParameters,
    async execute(_id: string, args: unknown, signal?: AbortSignal) {
      if (!gate(ctx, signal)) return toolResponse(deniedToolResult("not_authorized_current_turn"));
      if (!record(args)) return toolResponse(deniedToolResult("args_not_object", "invalid"));
      const target = service();
      if (!target) return toolResponse(deniedToolResult("layer10_unavailable", "unavailable"));
      try {
        return toolResponse(target.answerClarification(ctx.runId!, ctx.sessionId!, args));
      } catch {
        return toolResponse(deniedToolResult("tool_unavailable", "unavailable"));
      }
    },
  };
}

export function ownerStatusTool(ctx: OpenClawPluginToolContext, service: () => Layer10ToolService | undefined) {
  if (!toolContext(ctx)) return null;
  return {
    name: "lulu_owner_status",
    label: "Read the current owner's Lulu status",
    description: statusGuidance,
    parameters: statusParameters,
    async execute(_id: string, args: unknown, signal?: AbortSignal) {
      if (!gate(ctx, signal)) {
        return toolResponse({ outcome: "denied", reason: "not_authorized_current_turn", view: null });
      }
      if (!record(args)) return toolResponse({ outcome: "denied", reason: "args_not_object", view: null });
      const target = service();
      if (!target) return toolResponse({ outcome: "denied", reason: "layer10_unavailable", view: null });
      try {
        return toolResponse(target.ownerStatusForTurn(ctx.runId!, ctx.sessionId!, args));
      } catch {
        return toolResponse({ outcome: "denied", reason: "tool_unavailable", view: null });
      }
    },
  };
}
