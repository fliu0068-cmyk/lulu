import type { PersonalOriginalList, PersonalStore } from "./personal-store.ts";

const status = {
  saved: "已保存到你选择的位置。",
  cancelled: "已取消保存。",
  exists: "同名文件已存在，请换个名称再保存。",
  unavailable: "未能保存这个版本，请刷新原件列表后重试。",
  "list-error": "暂时无法读取原件，请稍后刷新。",
};
const kinds = { html: "网页", document: "文稿", attachment: "附件" };

export function PersonalOriginals({
  session,
  originals,
}: {
  session: PersonalStore;
  originals: PersonalOriginalList;
}) {
  const { rows, loading, saving, notice } = originals;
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
      {rows.map((item) => (
        <div key={`${item.artifactId}:${item.version}`}>
          <span>
            <bdi>{item.title}</bdi>
            <small>
              {kinds[item.kind]} · 第 {item.version} 版 · {item.length.toLocaleString()} 字节
              {item.conflict && " · 冲突副本"} · 编号 {item.artifactId.slice(-8)}
            </small>
          </span>
          <button
            type="button"
            disabled={!!saving}
            aria-label={`保存《${item.title}》第 ${item.version} 版`}
            onClick={() => void session.saveOriginal(item.artifactId, item.version)}
          >
            {saving === item ? "保存中…" : "另存为…"}
          </button>
        </div>
      ))}
    </aside>
  );
}
