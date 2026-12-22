import type { AgentView, MailboxView, PetView, TasksView } from "@agentherd/host/api";
import { useEffect, useRef, useState } from "react";
import {
  agentDraft,
  followTasks,
  localDate,
  nudge,
  stalledAdvice,
  taskBrief,
  utilities,
} from "./assistant";

const key = "lulu.assist.";
function useOption(name: string) {
  const [value, set] = useState(() => Number(localStorage.getItem(key + name)) || 0);
  return [
    value,
    (n: number) => {
      localStorage.setItem(key + name, String(n));
      set(n);
    },
  ] as const;
}
export function useAssistant(
  tasks: TasksView["tasks"],
  active: boolean,
  enabled: boolean,
  blocked: boolean,
  notify: (s: string, joy?: boolean) => void,
) {
  const [follow, setFollow] = useOption("follow");
  const tracker = useRef(followTasks());
  const [daily, setDaily] = useOption("daily");
  const [limit, setLimit] = useOption("limit");
  const [mail, setMail] = useOption("mail");
  const [rest, setRest] = useOption("rest");
  const [meter, setMeter] = useState<PetView["meter"]>();
  const [usage, setUsage] = useState<PetView["usageToday"]>();
  const [box, setBox] = useState<MailboxView>();
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [check, setCheck] = useState(0);
  const next = useRef(Date.now());
  const latest = useRef(notify);
  latest.current = notify;
  useEffect(() => {
    next.current = Date.now() + rest * 60000;
  }, [rest]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh restarts the poll immediately
  useEffect(() => {
    if (!enabled || (!active && !limit && !mail && !rest && !daily && !follow)) return;
    let live = true,
      busy = false;
    const poll = async () => {
      if (busy) return;
      busy = true;
      try {
        const h = window.agentherd.host;
        const [v, b] = await Promise.all([
          active || limit ? h.pet(true) : undefined,
          active || mail ? h.mailbox() : undefined,
        ]);
        if (!live) return;
        setUsage(v?.usageToday);
        setMeter(v?.meter);
        setBox(b);
        setError(false);
        setCheck(Date.now());
      } catch {
        if (live) setError(true);
      } finally {
        busy = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 60000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [active, enabled, limit, mail, rest, daily, follow, revision]);
  useEffect(() => {
    const event = tracker.current(
      tasks,
      Date.now(),
      blocked || error || !check,
      enabled ? follow : 0,
    );
    if (!enabled || error || !check) return;
    if (event) {
      latest.current(event.line, event.joy);
      return;
    }
    const today = localDate(Date.now());
    const mark = today + "-" + limit;
    const atLimit =
      !!usage &&
      usage.day === today &&
      limit > 0 &&
      usage.requests >= limit &&
      localStorage.getItem(key + "warn") !== mark;
    const newest = box?.letters.reduce((n, l) => Math.max(n, l.id), 0) ?? 0;
    const fresh = !!mail && newest > Number(localStorage.getItem(key + "seen"));
    const due = !!rest && Date.now() >= next.current;
    if (
      !blocked &&
      daily &&
      new Date().getHours() >= daily &&
      localStorage.getItem(key + "brief") !== today
    ) {
      localStorage.setItem(key + "brief", today);
      const brief = taskBrief(tasks, today);
      latest.current(
        brief.attention
          ? "待关注 " + brief.attention + " 项"
          : "今天完成 " + brief.finished + " 项",
      );
      return;
    }
    const message = nudge({ blocked, limit: atLimit, mail: fresh, rest: due });
    if (!message) return;
    if (atLimit) localStorage.setItem(key + "warn", mark);
    else if (fresh) localStorage.setItem(key + "seen", String(newest));
    else next.current = Date.now() + rest * 60000;
    latest.current(message);
  }, [enabled, error, check, usage, box, limit, mail, rest, blocked, tasks, daily, follow]);
  return {
    follow,
    setFollow,
    daily,
    setDaily,
    brief: taskBrief(tasks, localDate(Date.now())),
    advice: stalledAdvice(tasks, Date.now())?.line,
    usage,
    meter,
    box,
    limit,
    setLimit,
    mail,
    setMail,
    rest,
    setRest,
    error,
    refresh: () => setRevision(revision + 1),
  };
}
export function LuluAssistant({
  weixin,
  height,
  state,
  draft,
  fill,
  reply,
  react,
  calm,
  toggleCalm,
}: {
  weixin: boolean;
  height: number;
  state: ReturnType<typeof useAssistant>;
  draft: string;
  fill: (s: string) => void;
  reply: string;
  react: (s: string) => void;
  calm: boolean;
  toggleCalm: () => void;
}) {
  const { usage, box, limit, setLimit, mail, setMail, rest, setRest, error, refresh } = state;
  const meter = state.meter;
  const rows = meter?.rows ?? [];
  const today = rows.filter((r) => r.day === usage?.day);
  const cost = today.reduce((n, r) => n + r.cost, 0);
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [feedback, setFeedback] = useState("");
  const [checking, setChecking] = useState("");
  const [reading, setReading] = useState(false);
  const bridge = window.agentherd;
  useEffect(() => {
    window.speechSynthesis?.getVoices();
    void bridge.host
      .agents()
      .then(setAgents)
      .catch(() => setFeedback("无法读取执行器"));
    return () => window.speechSynthesis?.cancel();
  }, []);
  const verify = async (id: string) => {
    setChecking(id);
    try {
      const r = await bridge.host.verifyAgent(id);
      setFeedback(id + (r.ok ? " 连接通过" : r.needsLogin ? " 需要登录" : " 暂时不可用"));
    } catch {
      setFeedback("连接检查失败");
    } finally {
      setChecking("");
    }
  };
  const speak = () => {
    const engine = window.speechSynthesis;
    if (!engine) return setFeedback("系统朗读不可用");
    engine.cancel();
    if (reading) {
      setReading(false);
      return;
    }
    const voice = engine.getVoices().find((v) => v.localService && /^zh/i.test(v.lang));
    if (!voice) return setFeedback("未找到本机中文语音，请检查系统语音设置");
    const msg = new SpeechSynthesisUtterance(reply.slice(0, 1000));
    msg.voice = voice;
    msg.lang = voice.lang;
    msg.onend = () => setReading(false);
    msg.onerror = () => {
      setReading(false);
      setFeedback("朗读已停止");
    };
    setReading(true);
    engine.speak(msg);
  };
  return (
    <div className="lulu-gallery lulu-assist" style={{ height }}>
      <b>双端工作 · 微信与桌宠</b>
      {weixin ? (
        <span>
          桌宠中输入的内容、回复、任务报告和审批请求也可能发到本人微信。请勿填写敏感内容。右键点击程序坞中的噜噜查看微信连接状态。
        </span>
      ) : (
        <>
          <span>
            仅共享选定的话题、流程和工作记忆。分析时会把相关文字发给模型，请勿填写敏感内容。
          </span>
          <div className="la-tools">
            {[
              ["新建话题", "/话题 "],
              ["接着聊", "接着聊，"],
              ["上次方法", "按上次的方法，"],
              ["保存流程", "/保存流程 "],
              ["工作记忆", "/工作记忆 "],
            ].map(([label, prefix]) => (
              <button key={label} type="button" onClick={() => fill(prefix + draft)}>
                {label}
              </button>
            ))}
          </div>
          <span>新建时填写「名称 内容」，例如「短剧 开场是雨夜」。按钮只填草稿。</span>
          <div className="la-tools">
            {["话题列表", "流程列表", "技能列表", "工作记忆列表"].map((label) => (
              <button
                key={label}
                type="button"
                disabled={!!draft}
                title={draft ? "请先保留或清空当前草稿" : label}
                onClick={() => fill("/" + label)}
              >
                {label}
              </button>
            ))}
          </div>
        </>
      )}
      <div className="la-line">
        <b>今日用量</b>
        <button type="button" onClick={refresh}>
          刷新
        </button>
      </div>
      {error ? (
        <span>连接中断，请刷新</span>
      ) : usage ? (
        <>
          <strong>
            {meter ? today.reduce((n, r) => n + r.requests, 0) : usage.requests} 次 ·{" "}
            {(meter
              ? today.reduce((n, r) => n + r.tokens, 0)
              : usage.input + usage.output + usage.cacheRead + usage.cacheWrite
            ).toLocaleString()}{" "}
            tokens
          </strong>
          {meter && (
            <>
              {today.map((r) => (
                <span key={r.source}>
                  {
                    (
                      {
                        herder: "主管",
                        weixin: "微信",
                        voice: "语聊",
                        background: "后台与分析",
                      } as Record<string, string>
                    )[r.source]
                  }{" "}
                  · {r.requests} 次 · ${r.cost.toFixed(4)}
                </span>
              ))}
              <b>
                今日已报 ${cost.toFixed(4)} {meter.dailyUSD > 0 ? " / $" + meter.dailyUSD : ""}
              </b>
              {meter.dailyUSD > 0 && (
                <progress value={Math.min(cost, meter.dailyUSD)} max={meter.dailyUSD} />
              )}
              <span>
                近七天已报 ${rows.reduce((n, r) => n + r.cost, 0).toFixed(4)} · 失败{" "}
                {rows.reduce((n, r) => n + r.failed, 0)} 次 · 零价或未报价{" "}
                {rows.reduce((n, r) => n + r.unknown, 0)} 次
              </span>
              <span>
                不含外部执行器。达到预算后暂停新对话、语聊和手动分析，后台和已启动任务仍可能计费。
              </span>
              <div className="la-tools">
                <button type="button" disabled={!!draft} onClick={() => fill("/每日预算 2.50")}>
                  设置预算草稿
                </button>
                <button type="button" disabled={!!draft} onClick={() => fill("/每日预算 关闭")}>
                  关闭预算草稿
                </button>
              </div>
            </>
          )}
        </>
      ) : (
        <span>用量暂不可用</span>
      )}
      <label>
        主管请求提醒（不拦截）
        <select value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
          {[0, 10, 30, 60, 100, 200].map((n) => (
            <option key={n} value={n}>
              {n ? n + " 次" : "关"}
            </option>
          ))}
        </select>
      </label>
      {limit > 0 && usage && <progress value={usage.requests} max={limit} />}
      <b>工作文件与时间安排</b>
      <div className="la-tools">
        {[
          "/工作文件",
          "/读文件 ",
          "/合并文本 ",
          "我只有15分钟，先做什么",
          "今日用量",
          "权限与决策",
          "查看跨端记忆",
          "/联合分析 自动 ",
          "/复盘 ",
          "/查看经验 ",
        ].map((cmd) => (
          <button type="button" disabled={!!draft} key={cmd} onClick={() => fill(cmd)}>
            {cmd.replace("/", "").replace("我只有15分钟，先做什么", "安排15分钟")}
          </button>
        ))}
      </div>
      <span>
        读文件可加页码。合并示例：/合并文本 前篇.txt 后篇.txt 合集.txt。核对后确认，不覆盖原件。
      </span>
      <span>
        联合分析会并行调用多个模型请求。复盘示例：/复盘 剧评
        先列原文证据。确认后用于双端同名分析。自动自检提示可在「查看经验」里查阅。
      </span>
      <b>今日任务</b>
      {state.advice && <span>{state.advice}</span>}
      <span>
        完成 {state.brief.finished} · 进行中 {state.brief.running} · 待关注 {state.brief.attention}
      </span>
      <label>
        任务计数气泡
        <select value={state.daily} onChange={(e) => state.setDaily(Number(e.target.value))}>
          {[0, 9, 12, 18, 21].map((h) => (
            <option key={h} value={h}>
              {h ? h + ":00" : "关"}
            </option>
          ))}
        </select>
      </label>
      <label>
        任务变化气泡
        <select value={state.follow} onChange={(e) => state.setFollow(Number(e.target.value))}>
          {[0, 5, 15, 30].map((n) => (
            <option key={n} value={n}>
              {n ? "间隔至少 " + n + " 分钟" : "关"}
            </option>
          ))}
        </select>
      </label>
      <span>
        开启任务变化气泡后，卡住或等你处理满 15
        分钟、排队或运行一小时未更新时，会额外提醒一次。忙碌时暂缓。以下按钮填入草稿，发送后生效。
      </span>
      <div className="la-tools">
        <button type="button" disabled={!!draft} onClick={() => fill("/简报")}>
          查看目标简报
        </button>
        <button type="button" disabled={!!draft} onClick={() => fill("/目标 简报 09:00")}>
          定时目标简报
        </button>
        <button type="button" disabled={!!draft} onClick={() => fill("/目标 简报 关闭")}>
          关闭目标简报
        </button>
      </div>
      <b>信箱 · {box?.sources.length ?? 0} 个来源</b>
      <label>
        新消息提醒
        <input
          type="checkbox"
          checked={!!mail}
          onChange={(e) => {
            if (e.target.checked)
              localStorage.setItem(
                key + "seen",
                String(Math.max(0, ...(box?.letters ?? []).map((l) => l.id))),
              );
            setMail(Number(e.target.checked));
          }}
        />
      </label>
      {box?.letters
        .slice()
        .sort((a, b) => b.id - a.id)
        .slice(0, 3)
        .map((l) => (
          <span key={l.id}>
            {l.source} · {l.title.slice(0, 48)}
          </span>
        ))}
      {!box?.sources.length && <span>可在主窗口的信箱添加来源</span>}
      <b>任务执行器 · 选择后编辑草稿</b>
      {agents
        .filter((a) => ["pi", "codex", "dsh"].includes(a.id))
        .map((a) => (
          <div className="la-line" key={a.id}>
            <button
              type="button"
              disabled={a.state !== "ready"}
              onClick={() => fill(agentDraft(a.id, draft))}
            >
              {a.name}
            </button>
            <button
              type="button"
              disabled={!!checking || a.state !== "ready"}
              onClick={() => void verify(a.id)}
            >
              {checking === a.id ? "检查中" : a.state === "ready" ? "检查连接" : "不可用"}
            </button>
          </div>
        ))}
      <b>本机快捷打开</b>
      <div className="la-tools">
        {utilities.map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={async () => {
              try {
                setFeedback(
                  (await bridge.pet?.utility?.(id)) ? "已打开" + label : "无法打开" + label,
                );
              } catch {
                setFeedback("打开失败");
              }
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <b>陪伴与语音</b>
      <button type="button" aria-pressed={calm} onClick={toggleCalm}>
        {calm ? "恢复日常互动" : "安静陪伴 30 分钟"}
      </button>
      <span>
        安静期间暂停闲逛和主动气泡，保留系统通知与审批。说“我有点累”或“我有点难过”可安静陪伴 15
        分钟。
      </span>
      <label>
        休息提醒
        <select value={rest} onChange={(e) => setRest(Number(e.target.value))}>
          {[0, 15, 30, 45, 60, 90].map((n) => (
            <option value={n} key={n}>
              {n ? n + " 分钟" : "关"}
            </option>
          ))}
        </select>
      </label>
      <div className="la-tools">
        <button type="button" onClick={() => react("抱抱，慢慢来")}>
          有点累
        </button>
        <button type="button" onClick={() => react("一起庆祝！")}>
          好开心
        </button>
        <button type="button" disabled={!reply} onClick={speak}>
          {reading ? "停止朗读" : "朗读最近回复"}
        </button>
        <button type="button" onClick={() => fill(draft)}>
          聚焦输入框听写
        </button>
      </div>
      <span>对话框可开启本机听写或语聊，也可使用 macOS 听写快捷键。朗读限前 1000 字。</span>
      {feedback && <output>{feedback}</output>}
    </div>
  );
}
