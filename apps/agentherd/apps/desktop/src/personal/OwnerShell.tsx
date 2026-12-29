import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import portrait from "../../../../../../desktop/renderer/lulu.png";
import { PersonalConversation } from "../renderer/src/PersonalConversation.tsx";
import { createPersonalStore, type PersonalStore } from "../renderer/src/personal-store.ts";
import type { OwnerAction, OwnerBridge, OwnerState } from "../shared/personal-owner.ts";
import { guidance, nextStep, pending, replyStatusAt, windowLabel } from "./owner-guidance.ts";
import "./owner.css";

const service = { running: "运行中", stopped: "已暂停", starting: "启动中", failed: "启动失败" };
const usage = { pilot: "试用模式", ongoing: "持续模式", unavailable: "用量配置待核对" };
const model = {
  missing: "未设置",
  configured: "已配置",
  exhausted: "次数已用完",
  unavailable: "暂不可用",
};
const weixin = {
  unbound: "未登录",
  scanning: "等待扫码",
  recovering: "正在补收",
  polling: "正在收信",
  offline: "未收取",
  expired: "登录已失效",
};
const timeline = {
  online: "已同步",
  offline: "离线",
  connecting: "正在同步",
  revoked: "配对已撤销",
};
const statusInterval = 25_000;
const localTime = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function Timeline({ session }: { session: PersonalStore }) {
  const { phase } = useSyncExternalStore(session.subscribe, session.getState);
  return <>{timeline[phase]}</>;
}

function Settings({
  state,
  session,
  act,
  back,
}: {
  state: OwnerState;
  session?: PersonalStore;
  act: (action: OwnerAction) => void;
  back: () => void;
}) {
  const { busy, error, checked, configured, revoked, legacy } = state;
  const [tick, setTick] = useState<{ revision: number; at: number }>();
  const local = Date.now();
  const now = tick?.revision === state.revision ? Math.max(tick.at, local) : local;
  // Reopening settings can expose a stale sample before the next status read starts.
  const stale = checked !== undefined && (local < checked || now - checked >= statusInterval);
  const sample = stale ? { ...state, status: undefined } : state;
  const status = replyStatusAt(sample, now);
  const reply =
    status?.service === "running" && status.weixin === "polling" ? status.replyWindow : undefined;
  const left =
    reply?.state === "open" && reply.expiresAt !== null ? reply.expiresAt - reply.asOf : 0;
  // Refresh the local estimate at the next displayed minute and at expiry, without polling.
  useEffect(() => {
    if (left <= 0) return;
    const delay = Math.min(left, (left % 60_000) + 1);
    const timer = setTimeout(() => setTick({ revision: state.revision, at: now + delay }), delay);
    return () => clearTimeout(timer);
  }, [left, state.revision, now]);
  const [confirm, setConfirm] = useState<
    "forget" | "pause" | "revoke" | "tokenPlan" | "restoreDeepSeek"
  >();
  const title = useRef<HTMLHeadingElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirm) cancel.current?.focus();
  }, [confirm]);
  useEffect(() => {
    title.current?.focus();
  }, []);
  const [action, label, help, heading] = nextStep(sample, now);
  function button(type: OwnerAction, text: string, primary = false) {
    const allowed = type === "cancel" || type === "forget";
    return (
      <button
        type="button"
        className={primary ? "owner-primary" : undefined}
        disabled={!!confirm || (!!busy && !allowed)}
        onClick={() => {
          if (
            type === "forget" ||
            type === "revoke" ||
            type === "pause" ||
            type === "tokenPlan" ||
            type === "restoreDeepSeek"
          )
            setConfirm(type);
          else act(type);
        }}
      >
        {text}
      </button>
    );
  }
  const pause = status?.service === "stopped";
  const tokenPlan = status?.modelRoute === "deepseek-v4.1-flash-1214";
  return (
    <main className="lulu-personal owner-settings">
      <header>
        <img src={portrait} alt="" width={44} height={44} />
        <div>
          <h1 ref={title} tabIndex={-1}>
            {configured || session ? "连接设置" : "连接噜噜"}
          </h1>
          <small>
            {legacy
              ? "临时设备连接"
              : configured
                ? "私人服务 · 这台 Mac"
                : "在 Mac 和微信继续同一段对话"}
          </small>
        </div>
        {session && (
          <button type="button" onClick={back}>
            返回对话
          </button>
        )}
      </header>
      <section aria-label="私人连接">
        {revoked && <p role="alert">这台 Mac 的配对已撤销。重新配对前不会读取对话。</p>}
        {error && <p role="alert">{guidance[error]}</p>}
        {!legacy && (
          <div className="owner-step">
            <h2>{busy ? pending[busy] : heading}</h2>
            <p role="status">
              {busy
                ? busy === "login"
                  ? "请在微信中确认。若扫错账号，请取消后重试。"
                  : "请稍候，完成后会更新此页。"
                : help}
            </p>
            {busy === "login" || busy === "model" || busy === "tokenPlan"
              ? button("cancel", "取消操作")
              : button(action, label, true)}
          </div>
        )}
        {(configured || session) && (
          <>
            <div className="owner-heading">
              <h2>连接状态</h2>
              {!legacy && action !== "refresh" && button("refresh", "刷新状态")}
            </div>
            <dl>
              {!legacy && (
                <>
                  <div>
                    <dt>私人服务</dt>
                    <dd>
                      {status ? service[status.service] : "待核对"}
                      {status?.usagePolicy && <small>{usage[status.usagePolicy]}</small>}
                    </dd>
                  </div>
                  <div>
                    <dt>模型</dt>
                    <dd>
                      {status ? model[status.model] : "待核对"}
                      {status?.modelRoute && (
                        <small>
                          {tokenPlan
                            ? "阿里云 Token Plan · DeepSeek V4.1 Flash 1214"
                            : "DeepSeek Flash"}
                        </small>
                      )}
                      {status && status.attempts !== null && (
                        <small>
                          已请求 {status.attempts}
                          {status.limit !== null ? ` / ${status.limit}` : ""} 次
                        </small>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>微信接收</dt>
                    <dd>{status ? weixin[status.weixin] : "待核对"}</dd>
                  </div>
                  <div>
                    <dt>微信回复</dt>
                    <dd>
                      {status ? (status.canSend ? "具备发送条件" : "暂不能发送") : "待核对"}
                      {status?.submissions != null && (
                        <small>累计提交 {status.submissions} 条</small>
                      )}
                      {status &&
                        status.usagePolicy !== "unavailable" &&
                        status.remainingSends !== null && (
                          <small>试用剩余 {status.remainingSends} 条</small>
                        )}
                    </dd>
                  </div>
                  {reply && (
                    <div>
                      <dt>回复窗口</dt>
                      <dd>
                        {windowLabel(reply)}
                        {reply.state !== "unknown" &&
                          reply.lastInboundAt !== null &&
                          reply.expiresAt !== null && (
                            <>
                              <small>上次来信 {localTime.format(reply.lastInboundAt)}</small>
                              <small>
                                预计截止 {localTime.format(reply.expiresAt)}（本机时间）
                              </small>
                              <small>
                                本轮已记录受理 {reply.accepted} 条
                                {reply.uncertain > 0 && ` · 结果未知 ${reply.uncertain} 条`}
                              </small>
                            </>
                          )}
                      </dd>
                    </div>
                  )}
                </>
              )}
              <div>
                <dt>本机对话</dt>
                <dd>
                  {session ? <Timeline session={session} /> : revoked ? "已撤销" : "尚未配对"}
                </dd>
              </div>
            </dl>
            {checked && (
              <small>
                上次核对 {new Date(checked).toLocaleTimeString()} · 配置模型后，请通过对话验证回复。
              </small>
            )}
          </>
        )}
        {confirm ? (
          <div className="owner-confirm">
            <p role="alert">
              {confirm === "tokenPlan"
                ? "所有功能共用阿里云 Token Plan 的 DeepSeek V4.1 Flash 1214。对话、记忆、提醒和查证会使用这份套餐。请核对套餐适用范围，输入中国站 Token Plan 密钥。"
                : confirm === "restoreDeepSeek"
                  ? "将移除 Token Plan 密钥，所有功能恢复使用原 DeepSeek 官方 API。如原先没有密钥，需先设置。"
                  : confirm === "pause"
                    ? "暂停会中断微信收发和 Mac 对话，也会暂停自动恢复。"
                    : confirm === "revoke"
                      ? "撤销后会清空本窗口的消息和草稿。私人服务保留历史对话。"
                      : legacy
                        ? "将断开这次临时连接并清空窗口草稿。已保存的私人连接会保留，重新打开个人版即可恢复。"
                        : "将清空本机连接和窗口草稿。远端服务和设备授权仍保留。若需取消授权，请先撤销配对。"}
            </p>
            <button ref={cancel} type="button" onClick={() => setConfirm(undefined)}>
              取消
            </button>
            <button
              type="button"
              disabled={!!busy && confirm !== "forget"}
              onClick={() => {
                setConfirm(undefined);
                act(confirm);
              }}
            >
              确认
              {confirm === "tokenPlan"
                ? "使用套餐"
                : confirm === "restoreDeepSeek"
                  ? "切回 DeepSeek 官方 API"
                  : confirm === "pause"
                    ? "暂停"
                    : confirm === "revoke"
                      ? "撤销"
                      : "断开"}
            </button>
          </div>
        ) : (
          <div className="owner-options">
            {pause && !tokenPlan && action !== "model" && button("model", "更换 DeepSeek 官方密钥")}
            {pause &&
              status?.modelRoute &&
              button("tokenPlan", tokenPlan ? "更换 Token Plan 密钥" : "切换到阿里云 Token Plan")}
            {pause && tokenPlan && button("restoreDeepSeek", "切回 DeepSeek 官方 API")}
            {pause && action !== "login" && button("login", "重新扫码")}
            {status?.service === "running" && action !== "pause" && button("pause", "暂停服务")}
            {!legacy &&
              session &&
              status?.service === "running" &&
              button("revoke", "撤销本机配对")}
            {(configured ||
              session ||
              error === "storage" ||
              error === "folder" ||
              error === "pair") &&
              button("forget", legacy ? "断开临时连接" : "断开本机")}
          </div>
        )}
      </section>
    </main>
  );
}

export function OwnerShell({ owner }: { owner: OwnerBridge }) {
  const [state, setState] = useState<OwnerState>();
  const [settings, setSettings] = useState(false);
  const [error, setError] = useState(false);
  const scope = state?.scope;
  const paired = state?.paired;
  const session = useMemo(
    () => (paired && scope !== undefined ? createPersonalStore(owner.chat(scope)) : undefined),
    [owner, scope, paired],
  );
  const receive = useCallback((value: OwnerState) => {
    setState((previous) => (!previous || previous.revision < value.revision ? value : previous));
    setError(false);
  }, []);
  useEffect(() => {
    const off = owner.watch(receive);
    void owner.read().then(receive, () => setError(true));
    return off;
  }, [owner, receive]);
  const show = settings || !session;
  useEffect(() => {
    if (!show || !state?.configured || state.busy || state.error) return;
    const age = Date.now() - (state.checked ?? 0);
    const timer = setTimeout(
      () => {
        void owner.act(state.scope, "refresh").then(receive, () => setError(true));
      },
      age < 0 ? 0 : Math.max(0, statusInterval - age),
    );
    return () => clearTimeout(timer);
  }, [show, state, owner, receive]);
  if (!state || error)
    return (
      <main className="lulu-personal owner-settings">
        <section>
          <p role="status">
            {error ? "无法读取连接状态，请重新打开个人版。" : "正在打开个人对话…"}
          </p>
        </section>
      </main>
    );
  function act(action: OwnerAction) {
    if (scope === undefined) return;
    void owner.act(scope, action).then(
      (next) => {
        receive(next);
        if (action === "connect" && next.paired && !next.error) setSettings(false);
      },
      () => setError(true),
    );
  }
  return (
    <>
      {session && (
        <div hidden={show}>
          <PersonalConversation
            key={scope}
            session={session}
            onSettings={() => setSettings(true)}
            active={!show}
          />
        </div>
      )}
      {show && (
        <Settings
          key={scope}
          state={state}
          session={session}
          act={act}
          back={() => setSettings(false)}
        />
      )}
    </>
  );
}
