import type {
  DiscoveryChange,
  DiscoveryStudy,
  DiscoveryView,
  StudyEntry,
} from "@agentherd/host/api";
import { useState } from "react";
import { Button, Field, Group, inputClass, Row } from "./ui";

const names = {
  notice: "通知原文",
  material: "手头材料",
  receipt: "本次提交成功回执",
  forward: "未核实的转发",
};
const localTime = () => {
  const now = new Date();
  return new Date(now.valueOf() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
};
type Change = (a: DiscoveryChange) => Promise<boolean>;
function Entry({
  study,
  busy,
  change,
  close,
}: {
  study?: DiscoveryStudy;
  busy: boolean;
  change: Change;
  close: () => void;
}) {
  const [category, setCategory] = useState<DiscoveryStudy["category"]>("course");
  const [title, setTitle] = useState("");
  const [relation, setRelation] = useState("");
  const [kind, setKind] = useState<StudyEntry["kind"]>("notice");
  const [at, setAt] = useState(localTime);
  const [text, setText] = useState("");
  const [warning, setWarning] = useState("");
  async function save() {
    if (!Number.isFinite(Date.parse(at))) return;
    const entry = { kind, at: new Date(at).toISOString(), text };
    const ok = await change(
      study
        ? { kind: "shareStudy", id: study.id, revision: study.revision, entry }
        : { kind: "shareStudy", category, title, relation, entry },
    );
    if (ok) close();
    else
      setWarning(
        "未能保存。请核对原始时间、是否已有同名事项，并移除链接、路径、联系方式和敏感信息。",
      );
  }
  return (
    <div className="space-y-3 px-4 py-3">
      {study ? (
        <p className="font-medium text-ink">补充 · {study.title}</p>
      ) : (
        <>
          <Field label="事项类型">
            <select
              className={inputClass}
              value={category}
              onChange={(e) => setCategory(e.target.value === "course" ? "course" : "advisor")}
            >
              <option value="course">重要课业</option>
              <option value="advisor">导师通知</option>
            </select>
          </Field>
          <Field label="事项名称">
            <input
              className={inputClass}
              maxLength={64}
              value={title}
              placeholder="例如，实验室周会"
              onChange={(e) => setTitle(e.target.value)}
            />
          </Field>
          <Field label="与你的关系" hint="只写自己的职责或安排，不需要姓名。">
            <input
              className={inputClass}
              value={relation}
              maxLength={180}
              placeholder="例如，我负责汇报本周实验"
              onChange={(e) => setRelation(e.target.value)}
            />
          </Field>
        </>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label="资料类型">
          <select
            className={inputClass}
            value={kind}
            onChange={(e) => setKind(e.target.value as StudyEntry["kind"])}
          >
            <option value="notice">{study?.notice ? "新版通知原文" : "通知原文"}</option>
            {study?.notice && (
              <>
                <option value="material">{names.material}</option>
                <option value="receipt">{names.receipt}</option>
              </>
            )}
            <option value="forward">{names.forward}</option>
          </select>
        </Field>
        <Field label="原始时间">
          <input
            className={inputClass}
            type="datetime-local"
            step="1"
            max={localTime()}
            value={at}
            onChange={(e) => setAt(e.target.value)}
          />
        </Field>
      </div>
      <Field
        label="脱敏正文"
        hint="最多 4,000 字。保存在当前档案，核对时会把相关片段交给配置的模型。"
      >
        <textarea
          className={`${inputClass} min-h-24 resize-y`}
          rows={4}
          maxLength={4000}
          value={text}
          placeholder="粘贴通知、手头材料说明或回执，去掉姓名、学号、链接和密钥。"
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      {kind === "receipt" && (
        <p className="text-ink-2 text-sm">
          仅在你已确认本次提交成功时保存。这会停止当前提醒，之后的新通知会重新核对。
        </p>
      )}
      {kind === "forward" && (
        <p className="text-ink-2 text-sm">转发只留在本地。确认和你有关后，再补充通知原文。</p>
      )}
      {warning && (
        <p role="alert" className="text-sm text-danger-text">
          {warning}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          variant="primary"
          disabled={
            busy ||
            !at ||
            (!study && (!title.trim() || relation.trim().length < 4)) ||
            text.trim().length < 4
          }
          onClick={() => void save()}
        >
          {kind === "receipt" ? "确认本次已提交" : kind === "forward" ? "仅保存" : "保存并核对"}
        </Button>
        <Button disabled={busy} onClick={close}>
          取消
        </Button>
      </div>
    </div>
  );
}

function RecordRow({
  study,
  enabled,
  busy,
  change,
}: {
  study: DiscoveryStudy;
  enabled: boolean;
  busy: boolean;
  change: Change;
}) {
  const [edit, setEdit] = useState(false);
  const [remove, setRemove] = useState(false);
  return (
    <div className="px-4 py-3 text-sm">
      <details>
        <summary className="cursor-pointer text-ink">
          {study.title} ·{" "}
          {study.receipt
            ? "已确认回执"
            : !study.notice
              ? "等待本人核实"
              : study.category === "course"
                ? "重要课业"
                : "导师通知"}
        </summary>
        <p className="mt-2 break-words text-ink-2">{study.relation}</p>
        {[study.notice, study.previous, study.material, study.receipt, study.forward].map(
          (entry) =>
            entry && (
              <p
                key={entry === study.previous ? "previous" : entry.kind}
                className="mt-2 break-words text-ink-muted"
              >
                {entry === study.previous ? "上一版" : names[entry.kind]} ·{" "}
                {new Date(entry.at).toLocaleString("zh-CN")}
                <br />
                {entry.text}
              </p>
            ),
        )}
      </details>
      {edit ? (
        <Entry study={study} busy={busy} change={change} close={() => setEdit(false)} />
      ) : (
        <div className="mt-2 flex items-center gap-2">
          {remove ? (
            <>
              <span>一并撤回本地资料和对应发现？</span>
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void change({ kind: "removeStudy", id: study.id, revision: study.revision })
                }
              >
                确认撤回
              </Button>
              <Button size="sm" onClick={() => setRemove(false)}>
                取消
              </Button>
            </>
          ) : (
            <>
              {enabled && (
                <Button size="sm" disabled={busy} onClick={() => setEdit(true)}>
                  补充资料
                </Button>
              )}
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemove(true)}>
                撤回资料
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function DiscoveryStudies({
  view,
  busy,
  change,
}: {
  view: DiscoveryView;
  busy: boolean;
  change: Change;
}) {
  const [add, setAdd] = useState(false);
  if (!view.enabled && !view.studies?.length) return null;
  return (
    <Group>
      <Row
        title="课业与导师通知"
        description="只核对你提供的原文和材料，不读取群聊。请在同一事项下补充新版或回执。"
        trailing={
          view.enabled && !add ? (
            <Button size="sm" disabled={busy} onClick={() => setAdd(true)}>
              添加通知
            </Button>
          ) : undefined
        }
      />
      {view.enabled && add && <Entry change={change} busy={busy} close={() => setAdd(false)} />}
      {view.studies?.map((s) => (
        <RecordRow
          key={`${s.id}:${s.revision}`}
          study={s}
          change={change}
          busy={busy}
          enabled={view.enabled}
        />
      ))}
    </Group>
  );
}
