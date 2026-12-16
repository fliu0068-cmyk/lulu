import { useEffect, useRef, useState } from "react";
import { type VoiceStage, voiceLoop } from "./voice-loop";
export function VoicePanel({
  blocked,
  fill,
  pair,
}: {
  blocked: boolean;
  fill: (s: string) => void;
  pair: (s: string, r: string) => void;
}) {
  const [phase, setPhase] = useState<VoiceStage>("idle");
  const [line, setLine] = useState("");
  const [open, setOpen] = useState(false);
  const actions = useRef({ fill, pair });
  actions.current = { fill, pair };
  const [loop] = useState(() =>
    voiceLoop({
      capture: (id) => window.agentherd.pet?.voice?.(id) ?? Promise.resolve(false),
      answer: (s, h) => window.agentherd.host.voiceReply(s, h),
      draft: (s) => actions.current.fill(s),
      pair: (s, r) => actions.current.pair(s, r),
      silence: () => window.speechSynthesis?.cancel(),
      display: (state, s) => {
        setPhase(state);
        setLine(s);
      },
      speak: (s, end, fail) => {
        const engine = window.speechSynthesis;
        const voice = engine?.getVoices().find((v) => v.localService && /^zh/i.test(v.lang));
        if (!voice) return fail();
        const msg = new SpeechSynthesisUtterance(s);
        msg.lang = voice.lang;
        msg.voice = voice;
        msg.onend = end;
        msg.onerror = fail;
        engine.speak(msg);
      },
    }),
  );
  useEffect(() => {
    const off = window.agentherd.pet?.onVoice?.((e) => void loop.event(e));
    const hidden = () => {
      if (document.hidden) loop.stop();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      off?.();
      document.removeEventListener("visibilitychange", hidden);
      loop.stop();
    };
  }, [loop]);
  useEffect(() => {
    if (blocked) {
      loop.stop();
      setOpen(false);
    }
  }, [loop, blocked]);
  if (!window.agentherd.pet?.voice) return null;
  if (!open)
    return (
      <button
        type="button"
        className="pet-suggest"
        disabled={blocked}
        onClick={() => {
          window.speechSynthesis?.getVoices();
          setOpen(true);
          setLine("");
        }}
      >
        语音
      </button>
    );
  return (
    <div className="lulu-voice">
      <span role="status">
        {line || "听写只填草稿。语聊每轮说“噜噜”加问题，文字发给模型并朗读，最多 6 轮或 3 分钟。"}
      </span>
      <div className="la-tools">
        {phase === "idle" && (
          <>
            <button type="button" disabled={blocked} onClick={() => loop.start(false)}>
              听写
            </button>
            <button type="button" disabled={blocked} onClick={() => loop.start(true)}>
              开启语聊
            </button>
          </>
        )}
        {phase === "speaking" && (
          <button type="button" onClick={() => loop.interrupt()}>
            打断并继续
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            loop.stop();
            setOpen(false);
          }}
        >
          {phase === "idle" ? "关闭" : "停止语音"}
        </button>
      </div>
    </div>
  );
}
