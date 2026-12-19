// The model classifies a reply. Only the trusted host may supply its target and operation.
type Question = { op: string; id: string; state: string };
export const replyInstructions = `
有 offer 时先判断这句话是否直接回答当前确认问题。以下独立回复格式优先于普通 actions：
判断的是是否执行 offer.op 指定的结果，而非语气是肯定还是否定。deny 的结果是驳回申请，要求驳回就是接受该操作，反对驳回才是拒绝。stop 是暂停，resume 是恢复。用户直接要求实现问题中的同一结果，视为回答问题。
1. 对当前问题无条件肯定，输出 {"answer":"accept"}。确认的是问题指定的操作，无需再猜任务或填写操作。
2. 对当前问题表示拒绝、不同意执行本次请求，输出 {"answer":"reject"}。拒绝一次请求不同于暂停任务。
3. 确认问题已失效或不唯一时，简短答复输出 {"answer":"unclear"}。
4. 如果附带额外条件或修改原范围，按普通 actions 处理修改，不能作为许可。仅提出前提、等待或犹豫而没有明确新任务要求时，用 unclear。若用户在办理另一件事或独立控制任务，则按普通 actions 路由。不得一起输出 answer 和 actions。`;

const explicit: Record<string, string[]> = {
  send: ["发送", "发出"],
  stop: ["暂停", "停止", "取消"],
  resume: ["恢复", "继续"],
  approve: ["授权", "批准"],
  deny: ["拒绝", "驳回"],
};
export function standalone(text: string, op: string) {
  const value = text
    .normalize("NFKC")
    .trim()
    .replace(/[。!！]$/u, "");
  if (
    /^(同意|确认|可以|好|好的|行|允许|是的|是|没问题|没问题的|确定|同意了|好啊|可以的|嗯|对|好呀|行啊)$/u.test(
      value,
    )
  )
    return true;
  return (
    explicit[op]?.some((verb) =>
      ["确认", "确定", "同意"].some((prefix) => value === prefix + verb),
    ) ?? false
  );
}

export function bindAnswer(decoded: unknown, offer?: Question) {
  if (!decoded || typeof decoded !== "object" || !("answer" in decoded)) return undefined;
  if (
    Object.keys(decoded).length !== 1 ||
    !offer ||
    !["accept", "reject", "unclear"].includes(String(decoded.answer)) ||
    typeof decoded.answer !== "string"
  )
    throw Error("invalid reply");
  if (offer.state !== "valid" || decoded.answer === "unclear") return { op: "clarify" };
  return { op: decoded.answer === "reject" ? "deny" : offer.op, id: offer.id };
}
