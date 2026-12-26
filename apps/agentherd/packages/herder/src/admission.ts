// Only the host can admit a task. Keep evidence local to a single owner turn.
export type Admission = {
  accepted: number;
  failed: number;
  reason?: "stopping" | "desktop" | "changed" | "unknown" | "timeout";
};

export function dispatchError(evidence: Admission | undefined, error: unknown): void {
  if (!evidence) return;
  const message = error instanceof Error ? error.message : "";
  // Never forward a worker exception, which may include paths or account information.
  if (/Lulu is stopping/.test(message)) evidence.reason = "stopping";
  else if (/Task reopen timed out/.test(message)) evidence.reason = "timeout";
  else if (/desktop owner must resume/.test(message)) evidence.reason = "desktop";
  else if (/no longer current|no longer open|Task changed/.test(message))
    evidence.reason = "changed";
  else if (/could not be verified/.test(message)) evidence.reason = "unknown";
}

// A final backstop for ungrounded progress in free-form prose. Never use model prose to
// select a task, infer approval or award a receipt. Questions and instructions stay open-ended.
function claimsDispatch(text: string): boolean {
  const s = text.normalize("NFKC").replace(/[*_~`]/gu, "");
  return s.split(/[。！!\n]/u).some((part) => {
    const line = part.trim();
    if (/[?？]$/u.test(line) || /^(?:如果|例如|示例|假如|if |for example)/iu.test(line))
      return false;
    const status =
      /(?:已(?:经)?|正在|刚刚|刚才|正)(?:帮你|给你|为你|把[^，,。]{1,18})?(?:交办|安排|接单|派给|派发|交给|下发|转交|开始(?:处理|执行)|排队|提交任务|执行|完成(?:修改|任务|截图)|截好|发出去了)/u;
    const delegation =
      /(?:我|已经|刚才)(?:已经|刚刚|刚才|帮你|给你)?让(?:执行器|助手|它|他|她).{0,12}(?:做|处理|执行)/u;
    const english =
      /\b(?:I(?:['’]ve| have)?|we(?:['’]ve| have)?|the task (?:is|was))\s+(?:already\s+)?(?:queued|assigned|dispatched|handed (?:it |this )?off|sent (?:it|the task)|started (?:the task|working)|scheduled|running)\b/iu;
    return status.test(line) || delegation.test(line) || english.test(line);
  });
}

export function admissionReply(e: Admission, reply: string, en: boolean): string | undefined {
  if (e.accepted) {
    if (e.failed)
      return en
        ? "Only part of the request was accepted. Check the task reports before retrying."
        : "只有部分请求已接单。请先核对任务报告，再决定是否重试其余部分";
    return en
      ? "The task accepted this request. Its report will show the outcome."
      : "任务已接单，执行结果请看任务报告";
  }
  if (!e.failed && !claimsDispatch(reply)) return undefined;
  switch (e.reason) {
    case "stopping":
      return en
        ? "Lulu is stopping. No task accepted this request."
        : "噜噜正在退出，这次未接单。请在重新打开后核对任务";
    case "timeout":
      return en
        ? "Reopening took too long. This prompt was not queued."
        : "恢复任务超时，这次未接单。请先核对原任务状态";
    case "desktop":
      return en
        ? "This request was not accepted. Resume the task on the desktop first."
        : "这次未接单。请先在桌宠恢复原任务";
    case "changed":
      return en
        ? "The task or pairing changed. Check the target before trying again."
        : "任务或配对已变化，这次未接单。请重新核对目标";
    case "unknown":
      return en
        ? "Acceptance is unconfirmed. Check the task before retrying."
        : "暂时无法核实是否接单。请先查看任务状态，避免重复提交";
    default:
      return en
        ? "No task accepted this request. Check the target or choose another task."
        : e.failed
          ? "这次未接单。请核对目标任务是否仍可继续，或重新选择任务"
          : "本轮未接单，没有可核实的新任务进展。可以先查看任务列表";
  }
}
