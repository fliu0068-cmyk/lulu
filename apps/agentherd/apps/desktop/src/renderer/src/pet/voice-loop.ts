import type { VoiceEvent } from "../../../shared/bridge";

export type VoiceStage = "idle" | "starting" | "listening" | "waiting" | "speaking";
export type VoiceIO = {
  capture: (id: string | null) => Promise<boolean>;
  answer: (text: string, history: string[]) => Promise<string>;
  speak: (text: string, end: () => void, fail: () => void) => void;
  silence: () => void;
  draft: (text: string) => void;
  display: (stage: VoiceStage, message: string) => void;
  pair: (text: string, answer: string) => void;
};
export function voiceLoop(io: VoiceIO) {
  let token = "",
    chat = false,
    rounds = 0,
    history: string[] = [];
  let stage: VoiceStage = "idle";
  let timer: ReturnType<typeof setTimeout> | undefined;
  function show(phase: VoiceStage, line: string) {
    stage = phase;
    io.display(phase, line);
  }
  function stop(message = "已停止语音。") {
    const active = stage !== "idle";
    token = "";
    history = [];
    rounds = 0;
    clearTimeout(timer);
    if (active) {
      void io.capture(null).catch(() => {});
      io.silence();
    }
    show("idle", message);
  }
  async function listen() {
    const id = crypto.randomUUID();
    token = id;
    show("starting", "正在启动本机识别…");
    try {
      const ok = await io.capture(id);
      if (!ok && token === id) stop("本机语音组件不可用，请使用系统听写。");
    } catch {
      if (token === id) stop("无法启动语音。");
    }
  }
  function start(continuous: boolean) {
    if (stage !== "idle") return;
    chat = continuous;
    timer = setTimeout(() => stop("本次语音已到时。"), continuous ? 180000 : 65000);
    void listen();
  }
  function interrupt() {
    if (stage !== "speaking") return;
    token = "";
    io.silence();
    if (rounds >= 6) stop("本次语聊已结束。");
    else void listen();
  }
  async function event(e: VoiceEvent) {
    if (e.id !== token || !["starting", "listening"].includes(stage)) return;
    if (e.kind === "error") {
      stop(e.text);
      return;
    }
    if (e.kind !== "final") {
      show("listening", e.text || (chat ? "请说“噜噜”加问题" : "请说话，停顿后填入草稿"));
      return;
    }
    let text = e.text.trim();
    if (!text) {
      stop("未听清，请重试。");
      return;
    }
    if (!chat) {
      io.draft(text);
      stop("已转成草稿，请核对后发送。");
      return;
    }
    if (!/^噜噜/u.test(text)) {
      stop("没有听到“噜噜”，未发送。");
      return;
    }
    text = text.replace(/^噜噜[，,。！!：:\s]*/u, "").trim();
    if (!text || /^(停止|结束|退出)(语聊|语音)?[。！!]?$/u.test(text)) {
      stop();
      return;
    }
    const id = e.id;
    show("waiting", "正在回答…");
    try {
      const reply = await io.answer(text, [...history]);
      if (token !== id) return;
      io.pair(text, reply);
      history = [...history, text, reply].slice(-6);
      rounds++;
      show("speaking", "正在朗读");
      io.speak(
        reply,
        () => {
          if (token !== id || stage !== "speaking") return;
          if (rounds >= 6) stop("已完成 6 轮语聊。");
          else void listen();
        },
        () => {
          if (token === id) stop("朗读不可用，已保留文字回复。");
        },
      );
    } catch (error) {
      if (token === id)
        stop(String(error).includes("预算") ? "今日已达预算。" : "语聊中断，请检查模型或连接。");
    }
  }
  return { start, stop, interrupt, event };
}
