// Lulu's transparent clips already contain timed frames. Only choose the *action*
// here; the host still owns task state, the fidget timer and the walking path.
import manifest from "../../../../../../../../desktop/renderer/poses/manifest.json";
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
const urls = new Map(Object.entries(sources).map(([path, url]) => [path.split("/").at(-1), url]));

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
export const clips = [
  ...manifest.items
    .filter((item) => item.state !== "resting" || occasional.has(item.file))
    .map((item) => ({
      mood: occasional.has(item.file) ? "activities" : item.state,
      src: urls.get(item.file),
      hold: item.hold_ms,
      label: occasional.get(item.file) ?? item.label,
    })),
  ...calm.map(([file, hold]) => ({ mood: "resting", src: urls.get(file), hold, label: null })),
];
export type LuluClip = (typeof clips)[number];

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
): LuluClip | undefined {
  // These two previews jump over 24px at one end. Retain them in the
  // catalog but keep them out of automatic idle playback.
  const list = clips.filter(
    (clip) =>
      clip.mood === mood &&
      clip.src &&
      !(mood === "activities" && (clip.label === "bath" || clip.label === "eat")),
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
