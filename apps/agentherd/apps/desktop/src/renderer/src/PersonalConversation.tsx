// The personal renderer mounts without the management shell, task loop or notification code.
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import portrait from "../../../../../../../desktop/renderer/lulu.png";
import { PersonalOriginals } from "./personal-originals.tsx";
import type { PersonalStore } from "./personal-store.ts";
import "./personal.css";

const notices = {
  "send-unknown": "还没确认是否发出。请重新同步并核对对话。",
  "stop-unknown": "还没确认停止请求。连接恢复后请核对结果。",
  "stop-submitted": "停止请求已提交，请以实际进度为准。",
  gap: "有消息尚未补齐，请重新同步。",
};

export function PersonalConversation({
  session,
  onSettings,
  active = true,
}: {
  session: PersonalStore;
  onSettings?: () => void;
  active?: boolean;
}) {
  const state = useSyncExternalStore(session.subscribe, session.getState, session.getState);
  const { messages, phase, draft, sending, stopping, notice, lastSyncAt } = state;
  const online = phase === "online";
  const visible = online || phase === "offline";
  const reply = messages.find((message) => message.id === state.replyTo);
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);

  // The form is unmounted while authentication is pending. Capture the caret
  // before React removes it. The store clears identity on any device change.
  const selection = useRef<{
    start: number;
    end: number;
    direction: HTMLTextAreaElement["selectionDirection"];
  } | null>(null);
  useLayoutEffect(() => {
    selection.current = null;
    return session.subscribe((next, previous) => {
      if (!next.identity) selection.current = null;
      else if (next.phase === "connecting" && previous.phase !== "connecting") {
        const area = input.current;
        selection.current =
          area && document.activeElement === area
            ? {
                start: area.selectionStart,
                end: area.selectionEnd,
                direction: area.selectionDirection,
              }
            : null;
      }
    });
  }, [session]);
  useLayoutEffect(() => {
    if (!visible || !selection.current) return;
    const saved = selection.current;
    selection.current = null;
    const area = input.current;
    if (!active || !area || document.activeElement !== document.body) return;
    area.focus({ preventScroll: true });
    area.setSelectionRange(saved.start, saved.end, saved.direction);
  }, [visible, active]);

  useEffect(() => {
    const visibility = () => session.setVisible(active && !document.hidden);
    visibility();

    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [session, active]);
  useEffect(() => session.start(), [session]);
  useEffect(() => {
    const connect = () => {
      if (session.getState().phase === "offline") void session.reconnect();
    };
    window.addEventListener("online", connect);
    return () => window.removeEventListener("online", connect);
  }, [session]);
  useEffect(() => {
    if (visible && messages.length) end.current?.scrollIntoView({ block: "nearest" });
  }, [messages, visible]);

  return (
    <main className="lulu-personal">
      <header>
        <img src={portrait} width={42} height={42} alt="" />
        <div>
          <strong>噜噜</strong>
          <small role="status">
            {online && "已连接"}
            {phase === "connecting" && "正在同步…"}
            {phase === "revoked" && "这台设备已解除绑定，请重新配对。"}
            {phase === "offline" &&
              (lastSyncAt === undefined
                ? "离线 · 尚未同步"
                : `离线 · 上次同步于 ${new Date(lastSyncAt).toLocaleString()}`)}
          </small>
        </div>
        {session.canPickUp && visible && (
          <button
            type="button"
            disabled={!online || !!state.originals?.saving}
            aria-expanded={!!state.originals}
            aria-controls={state.originals ? "personal-originals" : undefined}
            onClick={() =>
              state.originals ? session.closeOriginals() : void session.listOriginals()
            }
          >
            {state.originals ? "收起原件" : "我的原件"}
          </button>
        )}
        {phase === "offline" && (
          <button type="button" onClick={() => void session.reconnect()}>
            重新同步
          </button>
        )}
        {onSettings && (
          <button type="button" onClick={onSettings}>
            设置
          </button>
        )}
      </header>
      {online && state.originals && (
        <PersonalOriginals session={session} originals={state.originals} />
      )}
      <section aria-label="对话记录">
        {online && !messages.length && <p className="personal-empty">想从哪件事聊起？</p>}
        {visible &&
          messages.map((message) => (
            <article key={message.id} data-role={message.role}>
              <small>
                {message.role === "owner"
                  ? message.source === "weixin"
                    ? "我 · 微信"
                    : "我"
                  : "噜噜"}
                {message.corrected && !message.removed && " · 已更正"}
                {message.kind === "correction" && " · 更正"}
              </small>
              <p>{message.removed ? "这条消息已删除" : message.text}</p>
              {!message.removed && (
                <button
                  type="button"
                  onClick={() => {
                    session.reply(message.id);
                    input.current?.focus();
                  }}
                >
                  引用
                </button>
              )}
            </article>
          ))}
        <div ref={end} />
      </section>
      {visible && state.identity && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void session.send();
          }}
        >
          {notice && <small role="status">{notices[notice]}</small>}
          {reply && (
            <div className="personal-reply">
              <span>引用 · {reply.text}</span>
              <button type="button" onClick={() => session.reply()}>
                取消引用
              </button>
            </div>
          )}
          <textarea
            ref={input}
            aria-label="给噜噜的消息"
            value={draft}
            rows={2}
            placeholder={online ? "和噜噜说点什么…" : "可以先写草稿，联网后手动发送"}
            onChange={(event) => session.edit(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing &&
                online
              ) {
                event.preventDefault();
                void session.send();
              }
            }}
          />
          <footer>
            <small>
              {online ? (onSettings ? "Shift + 回车换行" : "编程扩展未安装") : "草稿仅保留在本窗口"}
            </small>
            <button
              type="button"
              disabled={!online || stopping}
              onClick={() => void session.stop()}
            >
              {stopping ? "正在停止…" : "停止当前操作"}
            </button>
            <button type="submit" disabled={!online || sending || !draft.trim()}>
              {sending ? "提交中…" : "发送"}
            </button>
          </footer>
        </form>
      )}
    </main>
  );
}
