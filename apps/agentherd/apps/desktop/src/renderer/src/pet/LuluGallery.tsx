import { useState } from "react";
import { gallery, type IdleOptions, type LuluClip, manualOnly } from "./lulu-clips";

export function LuluGallery({
  options,
  update,
  height,
  selected,
  onSelect,
  still,
  busy,
}: {
  options: IdleOptions;
  update: (opts: IdleOptions) => void;
  height: number;
  selected: LuluClip;
  onSelect: (clip: LuluClip) => void;
  still: boolean;
  busy: boolean;
}) {
  const [fresh, setFresh] = useState(true);
  const [replay, setReplay] = useState(0);
  const current = gallery.find((item) => item.clip === selected) ?? gallery[0];
  return (
    <section className="lulu-gallery" style={{ height }} aria-label="动作图鉴">
      <div className="lulu-preview">
        {still ? (
          <span>已减弱动态效果</span>
        ) : (
          <img key={replay} src={selected.src} alt={current.name} />
        )}
        <div>
          <strong>{current.name}</strong>
          <small>
            {current.group} · {(selected.hold / 1000).toFixed(1)} 秒
          </small>
          <small>
            {still
              ? "关闭系统减弱动态效果后可预览"
              : busy
                ? "桌宠忙碌中，在这里预览"
                : "点选动作，下方桌宠同步播放"}
          </small>
        </div>
      </div>
      <div className="lulu-tuning">
        <label>
          闲置频率{" "}
          <select
            value={options.pace}
            onChange={(e) =>
              update({ ...options, pace: e.currentTarget.value as IdleOptions["pace"] })
            }
          >
            <option value="quiet">安静</option>
            <option value="normal">标准</option>
            <option value="active">活泼</option>
          </select>
        </label>
        {selected.mood === "activities" && selected.label && !manualOnly(selected) && (
          <label>
            <input
              type="checkbox"
              checked={!options.muted.includes(selected.label)}
              onChange={(e) => {
                const label = selected.label;
                if (label)
                  update({
                    ...options,
                    muted: e.currentTarget.checked
                      ? options.muted.filter((k) => k !== label)
                      : [...options.muted, label],
                  });
              }}
            />
            闲置时播放
          </label>
        )}
      </div>
      <div className="lulu-filters">
        <button
          type="button"
          aria-pressed={fresh}
          onClick={() => {
            setFresh(true);
            if (!current.fresh) onSelect(gallery[0].clip);
          }}
        >
          新增 · {gallery.filter((g) => g.fresh).length}
        </button>
        <button type="button" aria-pressed={!fresh} onClick={() => setFresh(false)}>
          全部 · {gallery.length}
        </button>
      </div>
      <div className="lulu-grid" key={String(fresh)}>
        {gallery
          .filter((g) => !fresh || g.fresh)
          .map((g) => (
            <button
              type="button"
              key={g.clip.src}
              aria-pressed={g.clip === selected}
              onClick={() => {
                onSelect(g.clip);
                setReplay((n) => n + 1);
              }}
            >
              {g.name}
              <small>{g.group}</small>
            </button>
          ))}
      </div>
    </section>
  );
}
