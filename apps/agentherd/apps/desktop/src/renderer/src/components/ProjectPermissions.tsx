// Settings lets the owner choose a folder, inspect the same card as the
// paired phone, and retire a permission. There is no unconditional grant RPC.
import type { PetPending, ProjectPermission } from "@agentherd/host/api";
import { FolderOpen, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { call } from "../store";
import { Badge, Button, Group, IconTile, Row, Section } from "./ui";

const projectCards = (pending: PetPending[]) =>
  pending.filter(
    (card) =>
      card.target.startsWith("grant:") &&
      card.options.some((option) => option.action === "grant-project"),
  );

export function ProjectPermissions() {
  const [entries, setEntries] = useState<ProjectPermission[]>();
  const [cards, setCards] = useState<PetPending[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [failed, setFailed] = useState(false);
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const run = ++version.current;
    try {
      const entries = await window.agentherd.host.projectPermissions();
      if (run !== version.current) return;
      setFailed(false);
      setEntries(entries);
    } catch {
      if (run !== version.current) return;
      setFailed(true);
      setEntries(undefined);
    }
  }, []);

  useEffect(() => {
    const bridge = window.agentherd;
    let current = true;
    const stop = bridge.onEvent((event) => {
      if (event.topic === "project-permissions") {
        setNotice("");
        void refresh();
      } else if (event.topic === "pet") {
        current = false;
        setCards(projectCards(event.data.pending));
      }
    });
    void bridge.host
      .pet()
      .then((pet) => {
        if (current) setCards(projectCards(pet.pending));
      })
      .catch(() => {});
    const connection = bridge.onConnection((connected) => {
      if (connected) {
        void refresh();
      } else {
        current = false;
        version.current++;
        setEntries(undefined);
        setFailed(true);
        setCards([]);
        setNotice("");
      }
    });
    const focus = () => void refresh();
    window.addEventListener("focus", focus);
    return () => {
      current = false;
      version.current++;
      window.removeEventListener("focus", focus);
      connection();
      stop();
    };
  }, [refresh]);

  async function perform(run: () => Promise<void>) {
    setBusy(true);
    setNotice("");
    try {
      await run();
    } catch {
      setNotice("操作未确认，请刷新后核对项目授权。");
    } finally {
      setBusy(false);
    }
  }

  const choose = () =>
    perform(async () => {
      const root = await window.agentherd.chooseProjectDirectory?.();
      if (!root) return;
      if (!root.startsWith("/") || /[「」\p{C}\p{Zl}\p{Zp}]/u.test(root)) {
        setNotice("无法完整显示目录名，请选择其他项目。");
        return;
      }
      const view = await call((h) => h.petSay(`授权项目「${root}」`));
      if (!view) return;
      const pending = projectCards(view.pending);
      setCards(pending);
      if (!pending.some((card) => card.body.includes(root)))
        setNotice(view.goalReply ?? "未生成申请，请检查目录权限和已有的项目授权。");
    });

  const answer = (target: string, action: string) =>
    perform(async () => {
      const view = await call((h) => h.petPress(target, action));
      if (view) setCards(projectCards(view.pending));
      await refresh();
      if (view && action === "grant-project" && !view.last?.text.includes("已授权项目"))
        setNotice("请核对生效列表。项目或配对发生变化时，需要重新申请。");
    });
  const revoke = (code: string) =>
    perform(async () => {
      const removed = await call((h) => h.revokeProjectPermission(code));
      await refresh();
      setNotice(
        removed
          ? "已撤销。后续修改将重新询问，已经开始的一处修改可能完成。"
          : "未能确认撤销结果，请刷新后核对。",
      );
    });

  return (
    <Section
      title="项目授权"
      hint="你明确指定文件和新旧文字后，已授权项目内的单处文案修改无需再次确认。"
      actions={
        <>
          <Button
            variant="ghost"
            size="sm"
            aria-label="刷新项目授权"
            onClick={() => void refresh()}
            disabled={busy}
          >
            <RefreshCw size={14} />
          </Button>
          <Button
            size="sm"
            onClick={() => void choose()}
            disabled={busy || failed || !window.agentherd.chooseProjectDirectory}
          >
            <FolderOpen size={14} />
            选择项目
          </Button>
        </>
      }
    >
      {cards.map((card) => (
        <Group key={card.target}>
          <div className="flex flex-col gap-2.5 px-4 py-3">
            <strong className="font-medium text-ink">{card.title}</strong>
            <div className="whitespace-pre-wrap break-all text-ink-2 text-sm">{card.body}</div>
            <div className="flex flex-wrap gap-2">
              {card.options.map((option) => (
                <Button
                  key={option.action}
                  disabled={busy}
                  onClick={() => void answer(card.target, option.action)}
                >
                  {option.label}
                </Button>
              ))}
            </div>
          </div>
        </Group>
      ))}
      {entries?.length || !cards.length ? (
        <Group>
          {entries?.length ? (
            entries.map((entry) => (
              <Row
                key={entry.code}
                icon={
                  <IconTile tone={entry.active ? "green" : "amber"}>
                    <FolderOpen size={15} />
                  </IconTile>
                }
                title={
                  <span className="flex items-center gap-2">
                    精确修改文案
                    <Badge tone={entry.active ? "green" : "amber"}>
                      {entry.active ? "生效中" : "暂不可用"}
                    </Badge>
                  </span>
                }
                description={
                  <>
                    <bdi className="block break-all" dir="ltr">
                      {entry.root}
                    </bdi>
                    含子目录 · {entry.source === "weixin" ? "微信确认" : "Mac 确认"} ·{" "}
                    {new Date(entry.created).toLocaleDateString("zh-CN")}
                  </>
                }
                trailing={
                  <Button
                    size="sm"
                    disabled={busy}
                    aria-label={`撤销 ${entry.root} 的文案修改权限`}
                    onClick={() => void revoke(entry.code)}
                  >
                    撤销
                  </Button>
                }
              />
            ))
          ) : (
            <Row
              title={
                failed ? "暂时无法核实项目授权" : entries ? "尚未授权任何项目" : "正在核对项目授权…"
              }
              description={
                failed
                  ? "请检查微信配对和本机服务，然后刷新。"
                  : "选择目录后还需确认。仅限已有的 .md 和 .txt 文件，不含归档、运行命令或外发。"
              }
            />
          )}
        </Group>
      ) : null}
      <div className="text-ink-muted text-sm">在微信发送「查看项目授权」也可以查看和撤销。</div>
      {notice && (
        <div role="status" className="text-ink-2 text-sm">
          {notice}
        </div>
      )}
    </Section>
  );
}
