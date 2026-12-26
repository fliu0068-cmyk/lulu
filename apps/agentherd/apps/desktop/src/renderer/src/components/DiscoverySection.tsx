import type {
  DiscoveryChange,
  DiscoveryCheck,
  DiscoveryItem,
  DiscoveryView,
} from "@agentherd/host/api";
import { ExternalLink, LoaderCircle, Radar } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { DiscoveryStudies } from "./DiscoveryStudies";
import { Badge, Button, Group, IconTile, Row, Section, Switch } from "./ui";

const outcomes: Record<DiscoveryCheck["outcome"], string> = {
  empty: "这次没有合适的发现",
  verified: "已核实一条发现",
  unchanged: "原文没有实质变化，已更新核实时间",
  expired: "原始事项已失效",
  unavailable: "未能从原文核实，请稍后再试",
  model: "模型未给出有效结果，请检查模型设置或重试",
  stale: "依据或状态已变化，已放弃这次结果",
  timeout: "检查超时，已停止",
  budget: "已达今日预算，检查暂停",
};

const ranks = { now: "值得现在看", digest: "可留到摘要", noted: "仅记录" };
const roles = {
  owner: "本人消息",
  memory: "有效记忆",
  mailbox: "信箱来信",
  notice: "本人提供的原文",
};
const when = (iso: string) =>
  new Date(iso).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

function OriginalLink({ url }: { url: string }) {
  if (
    !/^https:\/\/(?:github\.com\/|yzb\.seu\.edu\.cn\/\d{4}\/\d{4}\/c(?:6677|6667)a\d+\/page\.htm$|arxiv\.org\/abs\/\d{4}\.\d{4,5}v\d+$|careers\.tencent\.com\/jobdesc\.html\?postId=\d+$|(?:job-)?boards\.greenhouse\.io\/(?:canonical|cloudflare)\/jobs\/\d+$)/.test(
      url,
    )
  )
    return null;
  return (
    <Button
      variant="link"
      size="sm"
      title={url}
      onClick={() => window.open(url, "_blank", "noopener,noreferrer")}
    >
      查看原文 <ExternalLink size={12} />
    </Button>
  );
}

function Finding({
  item,
  paused,
  received,
  change,
  first,
  busy,
}: {
  item: DiscoveryItem;
  paused: boolean;
  received: boolean;
  change: (action: DiscoveryChange) => void;
  first: boolean;
  busy: boolean;
}) {
  const historical = item.status === "unavailable";
  const label = item.resolved
    ? "已解决"
    : paused
      ? "来源已暂停"
      : item.status === "expired"
        ? "已失效"
        : item.status === "unavailable"
          ? "待核实"
          : ranks[item.decision];
  return (
    <details className="px-4 py-3 text-sm" open={first}>
      <summary className="cursor-pointer text-ink">
        <span className="ml-1 mr-2 font-medium">{item.source}</span>
        <Badge tone={label === ranks.now ? "blue" : "gray"}>{label}</Badge>
        <span className="ml-2 text-ink-muted">
          {historical ? "上次核实" : "核实于"} {when(item.checkedAt)}
        </span>
      </summary>
      <div className="mt-2 flex flex-col gap-2 break-words text-ink-2">
        {item.messageId && (
          <div>
            已在桌宠提醒 · 发现 {item.messageId}
            {item.delivery === "accepted"
              ? " · 微信接口已接受，手机实收未知"
              : item.delivery === "unknown"
                ? " · 微信发送未确认"
                : item.delivery === "unavailable"
                  ? " · 微信未发送"
                  : ""}
          </div>
        )}
        {item.correction && <div>你的纠正：{item.correction}</div>}
        {item.academic && <div className="font-medium text-ink">{item.academic.title}</div>}
        {item.academic?.audience && <p>适用对象 · {item.academic.audience}</p>}
        {item.academic?.timing && <p>原文时间 · {item.academic.timing}</p>}
        {item.academic?.previous && <p>上一版 · {item.academic.previous}</p>}
        {item.academic?.material && <p>手头材料 · {item.academic.material}</p>}
        {item.opportunity && <div className="font-medium text-ink">{item.opportunity.title}</div>}
        {item.opportunity?.kind === "job" && (
          <p>
            招聘页面列出 · {item.opportunity.location} ·{" "}
            {item.opportunity.deadline
              ? `截止于 ${when(item.opportunity.deadline)}`
              : "未核实截止日期"}
          </p>
        )}
        <div className="font-medium text-ink">{item.question}</div>
        <p>{historical ? "本次未能核实之前的结论。以下摘录仅作历史参考。" : item.reason}</p>
        <blockquote className="border-line-strong border-l-2 pl-3 text-ink-muted">
          <span className="mr-1 font-medium">{historical ? "上次原文摘录" : "原文摘录"}</span>{" "}
          {item.fact}
        </blockquote>
        {item.opportunity?.kind === "job" && item.opportunity.requirement && (
          <blockquote className="border-line-strong border-l-2 pl-3 text-ink-muted">
            {historical ? "上次条件摘录" : "岗位条件"} · {item.opportunity.requirement}
          </blockquote>
        )}
        {!historical && <p>尚未确认 · {item.unknown}</p>}
        <details>
          <summary className="cursor-pointer text-ink-muted">查看选题依据</summary>
          {item.basis.map((b) => (
            <p key={b.ref} className="mt-1 text-ink-muted">
              {roles[b.role]} · {when(b.at)} · {b.excerpt ?? b.ref}
            </p>
          ))}
        </details>
        <div className="flex flex-wrap items-center gap-2">
          <OriginalLink url={item.url} />
          {received ? (
            <span>已确认本次提交成功</span>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() =>
                change({
                  kind: "resolve",
                  id: item.id,
                  version: item.version,
                  resolved: !item.resolved,
                })
              }
            >
              {item.resolved ? "重新关注此事" : "标为已解决"}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => change({ kind: "pause", topic: item.topic, paused: !paused })}
          >
            {paused ? "恢复此来源" : "暂停此来源"}
          </Button>
        </div>
      </div>
    </details>
  );
}

export function DiscoverySection() {
  const [view, setView] = useState<DiscoveryView>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    try {
      const next = await window.agentherd.host.discovery();
      if (generation.current === request) setView(next);
    } catch {
      if (generation.current === request) setView(undefined);
    }
  }, []);
  useEffect(() => {
    const bridge = window.agentherd;
    const off = bridge.onEvent((event) => {
      if (event.topic === "discovery") void refresh();
    });
    const connection = bridge.onConnection((connected) => {
      generation.current++;
      setView(undefined);
      if (connected) void refresh();
    });
    void refresh();
    return () => {
      generation.current++;
      off();
      connection();
    };
  }, [refresh]);

  async function change(action: DiscoveryChange) {
    if (!view?.session || busy) return false;
    setBusy(true);
    setError("");
    try {
      await window.agentherd.host.changeDiscovery(view.session, action);
      return true;
    } catch {
      setError("未能确认这次操作，已重新读取当前档案。");
      return false;
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  const { last, current } = view ?? {};
  return (
    <Section
      title="主动发现"
      hint="每 6 小时从招聘、论文、东南大学研招网、已分享的通知和 GitHub 中选题。收到符合条件的订阅来信也会检查。每次选一件事核实。你可以只在这里查看，也可以让噜噜主动开口。"
    >
      <Group>
        <Row
          icon={
            <IconTile tone="blue">
              <Radar size={16} />
            </IconTile>
          }
          title="从近期对话和记忆中选题"
          description="会将相关片段交给已配置的模型，可能产生费用。只查预设的公开来源和你分享的资料，不会代投、联系他人或创建任务。"
          trailing={
            <Switch
              label="主动发现"
              checked={view?.enabled ?? false}
              disabled={busy || !view?.session}
              onChange={(enabled) => void change({ kind: "enable", enabled })}
            />
          }
        />
        {view?.enabled && (
          <Row
            title="在桌宠主对话提醒"
            description="有时效的变化及时告诉你。其他内容留到下一次晨间摘要，免打扰时保持安静。"
            trailing={
              <Switch
                label="在桌宠主对话提醒"
                checked={view.conversation === true}
                disabled={busy}
                onChange={(enabled) => void change({ kind: "conversation", enabled })}
              />
            }
          />
        )}
        {view?.enabled && view.conversation && (
          <>
            <Row
              title="发现摘要"
              description="只汇总重新核实后仍有效的内容。没有新发现时不发消息。"
              trailing={
                <Button
                  size="sm"
                  disabled={busy || view.running || view.reviewingDigest}
                  onClick={() => void change({ kind: "digest" })}
                >
                  {view.reviewingDigest ? "正在复核…" : "现在汇总"}
                </Button>
              }
            />
            {view.paired && (
              <Row
                title="同步到本人微信"
                description="仅向已配对的本人微信发送提醒编号。用文字追问时会在微信回复原文片段、材料和个人关联。关闭后不再同步。"
                trailing={
                  <Switch
                    label="同步到本人微信"
                    checked={view.weixin === true}
                    disabled={busy}
                    onChange={(enabled) => void change({ kind: "weixin", enabled })}
                  />
                }
              />
            )}
          </>
        )}
        {!view?.session && (
          <Row
            title="当前档案未连接"
            trailing={
              <Button size="sm" onClick={() => void refresh()}>
                刷新状态
              </Button>
            }
          />
        )}
        {view?.enabled && (
          <Row
            title={
              view.running
                ? current
                  ? `正在核实 ${current.source}`
                  : "正在选题…"
                : last
                  ? outcomes[last.outcome]
                  : "可以先检查一次，无需输入关键词"
            }
            description={
              <span aria-live="polite">
                {last && `上次检查 ${when(last.at)}${last.source ? ` · ${last.source}` : ""}　`}
                {view.nextAt && `下次定时检查 ${when(view.nextAt)}`}
                {last?.url && ["unavailable", "expired"].includes(last.outcome) && (
                  <OriginalLink url={last.url} />
                )}
              </span>
            }
            trailing={
              current ? (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void change({ kind: "pause", topic: current.topic, paused: true })}
                >
                  暂停此来源
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={busy || view.running}
                  onClick={() => void change({ kind: "check" })}
                >
                  {view.running && <LoaderCircle size={13} className="animate-spin" />}
                  {view.running ? "检查中" : "检查一次"}
                </Button>
              )
            }
          />
        )}
        {error && (
          <p role="alert" className="px-4 py-2 text-danger-text text-sm">
            {error}
          </p>
        )}
        {view?.paused.map((p) => (
          <Row
            key={p.topic}
            title={p.source}
            description="已暂停主动发现，原订阅不受影响"
            trailing={
              <Button
                size="sm"
                disabled={busy}
                onClick={() => void change({ kind: "pause", topic: p.topic, paused: false })}
              >
                恢复
              </Button>
            }
          />
        ))}
      </Group>
      {view?.session && (
        <DiscoveryStudies key={view.session} view={view} busy={busy} change={change} />
      )}
      {!!view?.items.length && (
        <Group>
          <Row title="本地记录" description="展开查看依据、核实时间、提醒编号和微信发送状态。" />
          {view.items.map((item, i) => (
            <Finding
              key={item.id}
              item={item}
              first={i === 0}
              change={change}
              busy={busy}
              received={!!view.studies?.some((s) => `study:${s.id}` === item.id && s.receipt)}
              paused={view.paused.some((p) => p.topic === item.topic)}
            />
          ))}
        </Group>
      )}
    </Section>
  );
}
