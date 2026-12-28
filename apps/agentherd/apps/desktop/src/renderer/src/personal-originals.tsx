import { useState } from "react";
import type { PersonalOriginalList, PersonalStore } from "./personal-store.ts";

const status = {
  saved: "已保存到你选择的位置。",
  cancelled: "已取消保存。",
  exists: "同名文件已存在，请换个名称再保存。",
  unavailable: "未能保存这个版本，请刷新原件列表后重试。",
  "list-error": "暂时无法读取原件，请稍后刷新。",
};
const kinds = { html: "网页", document: "文稿", attachment: "附件" };

// Use the same civil day as the owner pickup syntax, even on a travelling Mac.
function sourceDate(at: number | undefined) {
  return at === undefined ? "" : new Date(at + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function PersonalOriginals({
  session,
  originals,
}: {
  session: PersonalStore;
  originals: PersonalOriginalList;
}) {
  const { rows, loading, saving, notice } = originals;
  const [filter, setFilter] = useState("");
  const query = filter.trim().toLowerCase();
  const matches = rows.filter(
    (item) =>
      !query ||
      item.title.toLowerCase().includes(query) ||
      sourceDate(item.savedAt).includes(query) ||
      (!item.pending && item.artifactId.slice(-8).toLowerCase().includes(query)),
  );
  return (
    <aside className="personal-originals" aria-label="我的原件" id="personal-originals">
      <div>
        <small role="status">
          {notice
            ? status[notice]
            : loading
              ? "正在读取原件…"
              : rows.length
                ? "选择要保存的版本，保存后不会自动打开。"
                : "还没有可取的原件。"}
        </small>
        <button
          type="button"
          disabled={!!loading || !!saving}
          onClick={() => void session.listOriginals()}
        >
          刷新
        </button>
      </div>
      {rows.length > 0 && (
        <input
          className="personal-original-filter"
          type="search"
          aria-label="筛选原件"
          placeholder="搜标题、编号或日期（北京时间）"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      )}
      {rows.length > 0 && !matches.length && <small>没有匹配的原件。</small>}
      {matches.map((item) => (
        <div key={`${item.artifactId}:${item.version}`}>
          <span>
            <bdi>{item.title}</bdi>
            <small>
              {item.pending ? (
                <>
                  待同步 · 已收到 {item.received?.toLocaleString()} / {item.length.toLocaleString()}{" "}
                  字节
                </>
              ) : (
                <>
                  {kinds[item.kind]} · 第 {item.version} 版 · {item.length.toLocaleString()} 字节
                  {item.savedAt !== undefined && ` · ${sourceDate(item.savedAt)}`}
                  {item.conflict && " · 冲突副本"} · 编号 {item.artifactId.slice(-8)}
                </>
              )}
            </small>
          </span>
          {!item.pending && (
            <button
              type="button"
              disabled={!!saving}
              aria-label={`保存《${item.title}》第 ${item.version} 版`}
              onClick={() => void session.saveOriginal(item.artifactId, item.version)}
            >
              {saving === item ? "保存中…" : "另存为…"}
            </button>
          )}
        </div>
      ))}
    </aside>
  );
}
