import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { DEFAULT_PET } from "@agentherd/host/api";
import { describe, expect, it } from "vitest";

import {
  chooseClip,
  clips,
  clipTransform,
  gallery,
  idleDelay,
  nextRest,
} from "../src/renderer/src/pet/lulu-clips";
import { MOODS } from "../src/renderer/src/pet/pet-state";

const DIR = join(import.meta.dirname, "../src/renderer/src/pet/figures");
const NOTICE = readFileSync(join(DIR, "NOTICE.md"), "utf8");
describe("Lulu uses standalone animations", () => {
  it("ships only Lulu artwork, including the edge grip", () => {
    expect(
      readdirSync(DIR, { recursive: true }).filter(
        (f) => /\.(webp|png|gif|jpg)$/i.test(f) && !f.startsWith("lulu" + sep),
      ),
    ).toEqual([]);
    expect(existsSync(join(DIR, "../../components/FigurePicker.tsx"))).toBe(false);
  });
  it("selects the working default from the host and a static fallback from the same set", () => {
    expect(DEFAULT_PET).toMatchObject({ on: true, figure: "lulu" });
    expect(NOTICE).toContain("lulu.png");
    expect(existsSync(join(import.meta.dirname, "../../../../../desktop/renderer/lulu.png"))).toBe(
      true,
    );
    expect(clips.length).toBe(38);
    expect(new Set(clips.map((c) => c.src)).size).toBe(clips.length);
    for (const clip of clips) {
      expect(clip.src).toBeTruthy();
      expect(clip.hold).toBeGreaterThan(0);
    }
  });
  it("lists the entire third batch and respects idle preferences", () => {
    expect(gallery.filter((g) => g.fresh)).toHaveLength(15);
    expect(gallery.filter((g) => g.group === "仅点播")).toHaveLength(4);
    expect(new Set(gallery.map((g) => g.name)).size).toBe(38);
    expect(idleDelay("active", 0)).toBe(10000);
    expect(idleDelay("quiet", 0)).toBe(60000);
    const muted = clips.filter((c) => c.mood === "activities").map((c) => c.label ?? "");
    expect(chooseClip("activities", undefined, 0, muted)).toBeUndefined();
  });
  it("reserves long quiet clips for idle and keeps gestures on the activity clock", () => {
    const rests = clips.filter((c) => c.mood === "resting");
    expect(rests).toHaveLength(4);
    for (const clip of rests) expect(clip.hold).toBeGreaterThanOrEqual(5000);
    const labels = clips.filter((c) => c.mood === "activities").map((c) => c.label);
    expect(new Set(labels).size).toBe(17);
    expect(labels).toEqual(expect.arrayContaining(["wave", "nightcap", "snack", "panda"]));
  });
  it("keeps unstable edges out of automatic play and resets placement on rest", () => {
    const selected = new Set(
      Array.from({ length: 70 }, (_, i) => chooseClip("activities", undefined, i / 70)?.label),
    );
    expect(selected.size).toBe(15);
    expect(selected.has("eat")).toBe(false);
    expect(selected.has("bath")).toBe(false);
    expect(clipTransform(clips.find((c) => c.label === "panda"))).toContain("translate");
    expect(clipTransform(chooseClip("resting"))).toBe("none");
    expect(clipTransform()).toBe("none");
  });
  it("encodes the quiet pause in the WebP without slowing the moving frames", () => {
    const dir = join(DIR, "lulu");
    for (const file of readdirSync(dir).filter(
      (f) => f.startsWith("resting-") && f.endsWith(".webp"),
    )) {
      const data = readFileSync(join(dir, file));
      const durations: number[] = [];
      // RIFF chunks carry an eight-byte header and word-aligned payload.
      for (let offset = 12; offset + 8 <= data.length; ) {
        const size = data.readUInt32LE(offset + 4);
        if (data.toString("ascii", offset, offset + 4) === "ANMF")
          durations.push(data.readUIntLE(offset + 20, 3));
        offset += 8 + size + (size % 2);
      }
      expect(durations.length).toBeGreaterThan(1);
      expect(durations[0]).toBeGreaterThanOrEqual(3000);
      expect(Math.max(...durations.slice(1))).toBeLessThanOrEqual(150);
      const clip = clips.find((c) => c.src?.endsWith("/" + file));
      expect(clip?.hold).toBe(durations.reduce((total, ms) => total + ms, 0));
    }
  });
  it("avoids cycling back to the first resting pose after two activities", () => {
    let history = nextRest({}, 0);
    for (const random of [0, 0, 0, 0.99, 0.5, 0.5]) {
      const next = nextRest(history, random);
      expect(next.current?.mood).toBe("resting");
      expect(next.current).not.toBe(history.current);
      expect(next.current).not.toBe(history.previous);
      history = next;
    }
  });
  it("can return from an activity to every other resting pose without repeating", () => {
    const rests = clips.filter((clip) => clip.mood === "resting");
    expect(rests.length).toBeGreaterThan(1);
    for (const previous of rests) {
      const others = rests.filter((clip) => clip !== previous);
      for (const [index, expected] of others.entries()) {
        expect(chooseClip("resting", previous, (index + 0.5) / others.length)).toBe(expected);
      }
    }
  });
  it("can show every mood and avoids a repeated activity", () => {
    for (const mood of MOODS) expect(chooseClip(mood)?.mood).toBe(mood);
    const a = chooseClip("activities", undefined, 0);
    const b = chooseClip("activities", a, 0);
    expect(a?.src).toBeTruthy();
    expect(a?.label).not.toBe(b?.label);
  });
});
