import { useEffect, useRef } from "react";
import { chooseClip, clipTransform, type LuluClip } from "./lulu-clips";
import type { Mood } from "./pet-state";

export function LuluFigure({
  portrait,
  mood,
  activity,
  rest,
  still,
  bounce,
  walking,
}: {
  portrait: string;
  mood: Mood;
  activity?: LuluClip;
  rest?: LuluClip;
  still: boolean;
  bounce: boolean;
  walking: boolean;
}) {
  // Two layers only. Keep the old pose visible until the browser has loaded
  // the incoming WebP. Never schedule a new cycle on the host's 1s tick.
  const first = useRef<HTMLImageElement>(null);
  const second = useRef<HTMLImageElement>(null);
  const active = useRef(0);
  const choices = useRef<Partial<Record<Mood, LuluClip>>>({});
  const lastMood = useRef<Mood>("resting");
  useEffect(() => {
    const layers = [first.current, second.current];
    const prior = layers[active.current];
    const index = 1 - active.current;
    const next = layers[index];
    if (!prior || !next) return;
    const previous = lastMood.current;
    lastMood.current = mood;
    if (
      mood !== "resting" &&
      (!choices.current[mood] ||
        (previous !== mood && !(mood === "working" && previous === "waiting")))
    ) {
      choices.current[mood] = chooseClip(mood, choices.current[mood]);
    }
    const clip = mood === "resting" ? (activity ?? rest) : choices.current[mood];
    const url = still ? portrait : (clip?.src ?? portrait);
    if (prior.getAttribute("src") === url) return;

    next.style.transition = "none";
    next.style.opacity = "0";
    next.style.transform = still ? "none" : clipTransform(clip);
    next.onload = () => {
      const transition = still ? "none" : `opacity ${mood === "resting" ? 195 : 140}ms ease-in-out`;
      next.style.transition = transition;
      prior.style.transition = transition;
      next.style.opacity = "1";
      prior.style.opacity = "0";
      active.current = index;
    };
    next.onerror = () => {
      next.onerror = null;
      next.style.transform = "none";
      next.src = portrait;
    };
    next.src = url;
    return () => {
      next.onload = null;
      next.onerror = null;
    };
  }, [activity, mood, portrait, rest, still]);

  return (
    <span
      className="lulu-motion"
      data-bounce={bounce || undefined}
      data-walk={walking || undefined}
      aria-hidden="true"
    >
      <img ref={first} src={portrait} alt="" draggable={false} />
      <img ref={second} alt="" draggable={false} />
    </span>
  );
}
