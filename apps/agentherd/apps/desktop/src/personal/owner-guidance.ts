import type { OwnerAction, OwnerError, OwnerState, ReplyWindow } from "../shared/personal-owner.ts";

export const guidance: Record<OwnerError, string> = {
  invalid: "请核对连接或所选模型的密钥。阿里云选项需要中国站 Token Plan 密钥。",
  busy: "另一项操作正在进行。请稍后刷新状态。",
  unconfigured: "请先设置模型密钥，再用本人微信扫码。",
  expired: "验证已过期。若服务正在运行，请先暂停，再重新扫码。",
  identity: "微信账号与上次不同。请用原来绑定的本人微信重新扫码。",
  cancelled: "已取消。可以刷新状态后重新操作。",
  login: "微信没有完成登录。请检查网络，再次扫码并在手机确认。",
  storage: "私人配置无法读写。请核对文件权限和可用空间，保留原有资料。",
  startup: "服务没有启动。请刷新状态，核对模型配置和微信登录。",
  stopped: "服务已暂停。请刷新状态后继续。",
  device: "已找不到这台设备。请刷新状态并核对配对。",
  unavailable: "没有收到服务确认。请检查网络和私人连接，刷新状态后再决定是否重试。",
  folder: "无法核对文件夹或主机身份。请先确认来源和访问权限，再选择可信的连接。",
  pair: "无法核对对话服务的证书或配对结果。请先核对服务身份，再手动连接。",
  prompt: "无法完成私人窗口中的操作。请确认个人版组件完整，再试一次。",
};
export const pending: Record<OwnerAction, string> = {
  choose: "请选择私人连接文件夹",
  refresh: "正在核对服务状态…",
  model: "请在私人窗口中输入 DeepSeek 密钥",
  tokenPlan: "请在私人窗口输入阿里云中国站 Token Plan 密钥",
  restoreDeepSeek: "正在恢复 DeepSeek 配置…",
  login: "请在私人窗口中扫码或输入验证码",
  connect: "正在连接同一段对话…",
  pause: "正在暂停服务…",
  revoke: "正在撤销这台设备…",
  forget: "正在断开…",
  cancel: "正在取消…",
};
// Use the server's clock for the estimate. Local elapsed time may only narrow availability.
export function replyStatusAt({ status, checked }: OwnerState, now: number) {
  const window = status?.replyWindow;
  if (!status || !window || window.state !== "open") return status;
  if (checked === undefined || now < checked || window.expiresAt === null)
    return { ...status, canSend: false, replyWindow: { ...window, state: "unknown" as const } };
  const asOf = window.asOf + (now - checked);
  if (asOf >= window.expiresAt)
    return { ...status, canSend: false, replyWindow: { ...window, state: "elapsed" as const } };
  return { ...status, replyWindow: { ...window, asOf } };
}

export function windowLabel(window: ReplyWindow) {
  if (window.state === "waiting") return "等待微信来信";
  if (window.state === "limited") return "发送受限";
  if (window.state === "elapsed") return "预计已结束";
  if (window.state === "unknown" || window.expiresAt === null) return "暂时无法判断";
  const left = window.expiresAt - window.asOf;
  if (left <= 0) return "预计已结束";
  if (left < 60_000) return "预计不足 1 分钟";
  const minutes = Math.floor(left / 60_000);
  const hours = Math.floor(minutes / 60);
  return `预计还剩 ${hours ? `${hours} 小时 ` : ""}${minutes % 60 ? `${minutes % 60} 分钟` : ""}`.trim();
}

type Step = [action: OwnerAction, label: string, help: string, heading: string];
export function nextStep(state: OwnerState, now = Date.now()): Step {
  const { configured, paired, revoked } = state;
  const status = replyStatusAt(state, now);
  if (!configured)
    return [
      "choose",
      "选择连接文件夹",
      "选择为你准备的私人文件夹。确认来源可信后再打开，密钥和二维码只在独立窗口中处理。",
      "先连接私人服务",
    ];
  if (!status) return ["refresh", "刷新状态", "先核对服务状态，随后可以继续设置。", "等待服务确认"];
  if (status.service === "failed")
    return ["pause", "暂停服务", "服务启动遇到问题。先暂停，再核对设置。", "暂时无法启动"];
  if (status.service === "starting" || status.weixin === "scanning")
    return ["refresh", "刷新状态", "服务正在准备，请稍后再检查。", "正在准备连接"];
  if (status.usagePolicy === "unavailable")
    return [
      "refresh",
      "刷新状态",
      "请联系管理这台私人服务的人，暂停后核对用量配置，再恢复服务。",
      "用量配置待核对",
    ];
  if (status.service === "stopped") {
    if (status.model === "missing")
      return [
        "model",
        "设置 DeepSeek 密钥",
        "请准备 DeepSeek API 密钥。密钥保存在私人服务中。",
        "还需设置模型",
      ];
    if (status.weixin === "unbound" || status.weixin === "expired")
      return [
        "login",
        "用本人微信扫码",
        "在手机上确认登录。若提示验证，请在私人窗口里输入验证码。",
        "等待微信登录",
      ];
    return [
      "connect",
      paired ? "恢复服务" : revoked ? "启动并重新配对" : "启动并连接",
      "将启动私人服务，接收本人微信，并在这台 Mac 上同步对话。",
      paired ? "服务已暂停" : "已准备好连接",
    ];
  }
  if (!paired)
    return [
      "connect",
      revoked ? "重新配对这台 Mac" : "连接这台 Mac",
      "配对后，Mac 和微信使用同一段对话。",
      "本机尚未配对",
    ];
  if (status.weixin === "offline")
    return [
      "refresh",
      "刷新状态",
      "遇到临时网络故障，服务会自动重试。请稍后刷新状态。若持续显示「未收取」，请检查网络和私人服务。",
      "微信收信中断",
    ];
  if (status.weixin === "expired")
    return [
      "pause",
      "暂停后重新设置",
      "Mac 仍可查看对话。请先暂停服务，再用原账号扫码。",
      "微信登录已失效",
    ];
  if (status.model === "unavailable" || status.model === "missing")
    return [
      "pause",
      "暂停后检查密钥",
      "模型暂不可用。先检查网络和额度，如需更换密钥，请暂停服务。",
      "模型暂不可用",
    ];
  if (status.model === "exhausted")
    return [
      "refresh",
      "刷新状态",
      "模型请求次数已用完。仍可查看已同步的对话。",
      "模型请求已达上限",
    ];
  if (status.weixin === "recovering")
    return ["refresh", "刷新状态", "微信正在补收消息。完成前不会发送回复。", "正在补收微信消息"];
  if (status.remainingSends === 0)
    return [
      "refresh",
      "刷新状态",
      "微信试用发送次数已用完。重新扫码不会增加次数。",
      "微信试用发送已达上限",
    ];
  if (status.weixin === "polling" && status.replyWindow) {
    const reason = status.replyWindow.state;
    if (reason === "limited")
      return [
        "refresh",
        "刷新状态",
        "仍在收信。请用本人微信发来一条文字消息，再刷新状态，查看能否恢复发送。",
        "微信发送暂时受限",
      ];
    if (reason === "elapsed")
      return [
        "refresh",
        "刷新状态",
        "仍在收信。请用本人微信发来一条文字消息，刷新回复窗口。在 Mac 上聊天不会延长窗口。",
        "微信回复窗口预计已结束",
      ];
    if (reason === "unknown")
      return [
        "refresh",
        "刷新状态",
        "仍在收信。请刷新状态，或用本人微信发来一条文字消息后再检查。",
        "暂时无法确认微信回复窗口",
      ];
    if (reason === "open" && !status.canSend)
      return [
        "refresh",
        "刷新状态",
        "还在预计回复时间内，但当前无法发送。请稍后刷新状态。",
        "微信暂时不能发送",
      ];
    if (reason === "waiting")
      return [
        "refresh",
        "刷新状态",
        "请用本人微信发来一条文字消息，再刷新状态。只有微信来信能开启回复窗口。",
        "等待微信发来消息",
      ];
  }
  return [
    "refresh",
    "刷新状态",
    status.canSend
      ? "可以回到对话继续聊。微信是否收到消息，请在手机上确认。"
      : "微信还不能回复。请从本人微信发来一条私聊消息，再刷新状态。",
    status.canSend ? "微信已具备回复条件" : "等待微信发来消息",
  ];
}
