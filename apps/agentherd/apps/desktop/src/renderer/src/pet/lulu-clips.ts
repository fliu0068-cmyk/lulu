// Lulu's transparent clips already contain timed frames. Only choose the *action*
// here; the host still owns task state, the fidget timer and the walking path.
import manifest from "../../../../../../../../desktop/renderer/poses/manifest.json";
import { localRests, previewAsset } from "./local-rests";
import type { Mood } from "./pet-state";

const sources = import.meta.glob<string>(
  [
    "../../../../../../../../desktop/renderer/poses/*.webp",
    "!../../../../../../../../desktop/renderer/poses/resting-{11940,12033}.webp",
    "./figures/lulu/*.webp",
  ],
  {
    import: "default",
    query: "?url",
    eager: true,
  },
);
const urls = new Map<string, string>();
for (const [path, url] of Object.entries(sources)) {
  const file = path.slice(path.lastIndexOf("/") + 1);
  if (urls.has(file) || !url) throw new Error(`Duplicate or empty Lulu asset: ${file}`);
  urls.set(file, url);
}
function source(file: string) {
  const src = urls.get(file);
  if (!src) throw new Error(`Missing Lulu asset: ${file}`);
  return { file, src };
}

// Props and gestures play once on the existing activity clock.
const occasional = new Map([
  ["resting-11938.webp", "wave"],
  ["resting-11829.webp", "panda"],
  ["resting-24430.webp", "nightcap"],
  ["resting-12081.webp", "snack"],
]);
const calm = [
  ["resting-11940.webp", 6000],
  ["resting-12033.webp", 6600],
  ["resting-12024.webp", 5400],
  ["resting-11994.webp", 6500],
] as const;
const additions = [
  { mood: "error", src: "activity-side.webp", hold: 700, label: "side" },
  { mood: "activities", src: "activity-sway.webp", hold: 660, label: "sway" },
  { mood: "activities", src: "activity-greet.webp", hold: 2000, label: "greet" },
  { mood: "celebrate", src: "activity-jump.webp", hold: 2200, label: "jump" },
  { mood: "activities", src: "activity-step.webp", hold: 1800, label: "step" },
  { mood: "celebrate", src: "activity-rose.webp", hold: 3000, label: "rose" },
  { mood: "activities", src: "activity-shades.webp", hold: 3100, label: "shades" },
  { mood: "activities", src: "activity-guitar.webp", hold: 1200, label: "guitar" },
  { mood: "activities", src: "activity-tilt.webp", hold: 2340, label: "tilt" },
  { mood: "activities", src: "activity-spoon.webp", hold: 2400, label: "spoon" },
  { mood: "activities", src: "activity-tongue.webp", hold: 2300, label: "tongue" },
  { mood: "preview", src: "activity-roll.webp", hold: 2700, label: "roll" },
  { mood: "preview", src: "activity-foam.webp", hold: 1300, label: "foam" },
];
const stock = [
  ...additions.map((item) => ({ ...item, ...source(item.src) })),
  ...manifest.items
    .filter((item) => item.state !== "resting" || occasional.has(item.file))
    .map((item) => ({
      mood: occasional.has(item.file) ? "activities" : item.state,
      ...source(item.file),
      hold: item.hold_ms,
      label: occasional.get(item.file) ?? item.label,
    })),
  ...calm.map(([file, hold]) => ({ mood: "resting", ...source(file), hold, label: null })),
];
export type LuluClip = (typeof stock)[number];

declare const __LULU_LOCAL_RESTS__: string[];
const requested = typeof __LULU_LOCAL_RESTS__ === "undefined" ? [] : __LULU_LOCAL_RESTS__;
const selected = localRests.filter((pose) => requested.includes(pose.file));
if (selected.length !== requested.length) throw new Error("Unknown or duplicate preview pose");
const preview = selected.map(({ file, name, frames, first, step }) => ({
  clip: {
    ...sourceForPreview(file),
    mood: "resting",
    hold: first + (frames - 1) * step,
    label: null,
  },
  name,
  fresh: true,
  group: "待机",
}));
function sourceForPreview(file: string) {
  if (urls.has(file)) throw new Error(`Duplicate preview asset: ${file}`);
  return { file, src: `./${previewAsset(file)}` };
}
export const clips: LuluClip[] = [...stock, ...preview.map((row) => row.clip)];

// Entry/exit silhouettes measured on the 192px source canvas. Keep the
// original motion inside each clip and correct only its placement as a whole.
const placements = new Map([
  ["panda", { x: 7, y: 4, scale: 1.02 }],
  ["nightcap", { x: 0, y: 7, scale: 1.04 }],
  ["peek", { x: 4, y: 0, scale: 1.06 }],
  ["snack", { x: 1, y: 2, scale: 1.02 }],
  ["wake", { x: 0, y: 0, scale: 0.96 }],
]);

export function clipTransform(clip?: LuluClip) {
  const pose = clip?.label && placements.get(clip.label);
  return pose
    ? `translate(${(pose.x / 192) * 100}%, ${(pose.y / 192) * 100}%) scale(${pose.scale})`
    : "none";
}

export function chooseClip(
  mood: Mood | "activities",
  last?: LuluClip,
  random = Math.random(),
  muted: string[] = [],
): LuluClip | undefined {
  // These two previews jump over 24px at one end. Retain them in the
  // catalog but keep them out of automatic idle playback.
  const list = clips.filter(
    (clip) =>
      clip.mood === mood && clip.src && !manualOnly(clip) && !muted.includes(clip.label ?? ""),
  );
  const choices = list.length > 1 ? list.filter((clip) => clip !== last) : list;
  return choices[Math.floor(random * choices.length)];
}

export function nextRest(
  history: { current?: LuluClip; previous?: LuluClip },
  random = Math.random(),
) {
  const options = clips.filter(
    (c) => c.mood === "resting" && c.src && c !== history.current && c !== history.previous,
  );
  const current = options.length
    ? options[Math.floor(random * options.length)]
    : chooseClip("resting", history.current, random);
  return { current, previous: history.current };
}

export const manualOnly = (clip: LuluClip) =>
  clip.mood === "preview" || clip.label === "bath" || clip.label === "eat";
export const byLabel = (label: string) => clips.find((c) => c.label === label);
const groups: Record<string, string> = {
  resting: "待机",
  activities: "日常",
  working: "工作",
  waiting: "等审批",
  celebrate: "庆祝",
  error: "疑惑",
  sleeping: "休息",
  preview: "仅点播",
};
const names: Record<string, string> = {
  read: "看书",
  eat: "吃东西",
  peek: "探头",
  bath: "泡澡",
  wake: "睡醒",
  panda: "熊猫装",
  wave: "挥手",
  snack: "零食",
  nightcap: "睡帽",
};
// These names belong to specific files. New poses must never steal an old name or number.
const recent = new Map([
  ["resting-12024.webp", "坐着等候"],
  ["resting-11994.webp", "抬头眨眼"],
  ["activity-side.webp", "皱眉侧看"],
  ["activity-sway.webp", "左右摇摆"],
  ["activity-greet.webp", "举手招呼"],
  ["activity-jump.webp", "张臂蹦跳"],
  ["activity-step.webp", "原地踏步"],
  ["activity-rose.webp", "墨镜送花"],
  ["activity-shades.webp", "墨镜吃零食"],
  ["activity-guitar.webp", "蓝发弹琴"],
  ["activity-tilt.webp", "紫发歪头"],
  ["activity-spoon.webp", "举勺挥手"],
  ["activity-tongue.webp", "吐舌头"],
  ["activity-roll.webp", "翻滚起身"],
  ["activity-foam.webp", "泡沫发呆"],
]);
const byFile = new Map(stock.map((clip) => [clip.file, clip]));
const ordered = [
  ...Array.from(recent.keys(), (file) => {
    const clip = byFile.get(file);
    if (!clip) throw new Error(`Missing gallery item: ${file}`);
    return clip;
  }),
  ...stock.filter((clip) => !recent.has(clip.file)),
];
export const gallery = [
  ...preview,
  ...ordered.map((clip, i) => ({
    clip,
    name:
      recent.get(clip.file) ??
      names[clip.label ?? ""] ??
      groups[clip.mood] +
        " " +
        (1 + ordered.slice(0, i).filter((c) => c.mood === clip.mood).length),
    fresh: !preview.length && recent.has(clip.file),
    group: manualOnly(clip) ? "仅点播" : groups[clip.mood],
  })),
];

export type IdleOptions = { pace: "quiet" | "normal" | "active"; muted: string[] };
export const idleKey = "lulu.idle.v1";
export function readIdle(): IdleOptions {
  try {
    const saved = JSON.parse(localStorage.getItem(idleKey) ?? "null");
    if (
      saved &&
      ["quiet", "normal", "active"].includes(saved.pace) &&
      Array.isArray(saved.muted) &&
      saved.muted.every((v: unknown) => typeof v === "string")
    )
      return saved;
  } catch {}
  return { pace: "normal", muted: [] };
}
export function idleDelay(pace: IdleOptions["pace"], random = Math.random()) {
  const [min, range] = { quiet: [60, 60], normal: [20, 40], active: [10, 15] }[pace];
  return 1000 * (min + random * range);
}
