// Lulu's transparent clips already contain timed frames. Only choose the *action*
// here; the host still owns task state, the fidget timer and the walking path.
import manifest from "../../../../../../../../desktop/renderer/poses/manifest.json";
import type { Mood } from "./pet-state";

const sources = import.meta.glob<string>("../../../../../../../../desktop/renderer/poses/*.webp", {
  import: "default",
  query: "?url",
  eager: true,
});
const urls = new Map(Object.entries(sources).map(([path, url]) => [path.split("/").at(-1), url]));

export const clips = manifest.items.map((item) => ({
  mood: item.state,
  src: urls.get(item.file),
  hold: item.hold_ms,
  label: item.label,
}));
export type LuluClip = (typeof clips)[number];

export function chooseClip(
  mood: Mood | "activities",
  last?: LuluClip,
  random = Math.random(),
): LuluClip | undefined {
  const list = clips.filter((clip) => clip.mood === mood && clip.src);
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
