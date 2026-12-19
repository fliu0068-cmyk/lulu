import { isLuluMemoryRequest } from "@agentherd/herder";
// Share command syntax with the phone dispatcher. Control messages never
// become prompt text for another task, even if a client skips local checks.
export const taskCommand =
  /^(查询|查看|补充|续做|继续|恢复|停止|提交补充|清空补充)\s*(?:任务)?\s*#?(\d+)(?:[，,：:\s]+([\s\S]+))?$/u;
export const createTaskCommand = /^(?:新建(?:任务)?|创建任务)[：:\s]+([\s\S]+)$/u;
export const batchTaskCommand = /^批量新建(?:任务)?[：:]?\s*\n/u;

// Keep phone-only aliases read-only. Never infer an edit from a question.
export function phoneMemory(text: string) {
  const line = text.trim().replace(/[。！!？?]$/u, "");
  if (/^(?:你|噜噜)?(?:还)?记住了什么$|^(?:查看|看看)(?:我的)?跨端记忆$/u.test(line))
    return { command: "查看跨端记忆" };
  if (/^(?:查看回答方式|我的回答方式是什么|你记得我的回答方式吗)$/u.test(line))
    return { command: "查看回答方式" };
  if (/^(?:以后叫我|记住我的(?:身份|称呼)是).+|^忘掉我的(?:称呼|身份)$/u.test(line))
    return {
      reply: "称呼和身份只能在电脑桌宠里修改。微信没有保存，也没有发给模型。",
    };
  if (isLuluMemoryRequest(text)) return { command: text };
}

export const deliveryControl =
  /^(?:(?:上一份|刚才的)?(?:附件|文件)(?:「([^」]+)」)?(?:没收到|未收到|收到了?|已收到|已打开|打开了|发送状态)|(?:没收到|未收到|收到了?|已收到|已打开)(?:上一份|刚才的)?(?:附件|文件)|(?:重发|再发一次)(?:上一份|刚才的)?(?:附件|文件)(?:「([^」]+)」)?)[。！!]?$/u;

export function isWeixinControl(raw: string): boolean {
  const text = raw.trim();
  return (
    deliveryControl.test(text) ||
    !!phoneMemory(text) ||
    taskCommand.test(text) ||
    createTaskCommand.test(text) ||
    batchTaskCommand.test(text) ||
    /^(?:[!！/／]|同意|拒绝|批准|确认|授权|撤销|停止|取消|待审批|直连|接入|接管|电脑任务|待核对|任务列表|历史任务|新版模式|切回新版|旧版模式|切回旧版|别发|先别发|转接进度|退出转接|结束转接|切回噜噜|返回噜噜|退出直连|(?:查询|查看|补充|继续|续做|恢复|提交补充|清空补充)\s*(?:任务)?\s*#?\d)/u.test(
      text,
    ) ||
    /^(?:批量新建(?:任务)?|主管版本|P2版本|多任务帮助|主管帮助|P2帮助|放弃草稿|查看授权|查看任务通知|今日用量|近七天用量|上一页|下一页)$/iu.test(
      text,
    )
  );
}
