import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PET, PET_FIGURES } from "@agentherd/host/api";
import { describe, expect, it } from "vitest";

import { chooseClip, clips, nextRest } from "../src/renderer/src/pet/lulu-clips";
import { MOODS } from "../src/renderer/src/pet/pet-state";

const SHEETS = PET_FIGURES.filter((f) => f !== "lulu");
const DIR = join(import.meta.dirname, "../src/renderer/src/pet/figures");
const NOTICE = readFileSync(join(DIR, "NOTICE.md"), "utf8");
const SOURCES = readFileSync(join(DIR, "../figures.ts"), "utf8");

describe("the pet's figures (ADR 0070, ADR 0092)", () => {
  it("has exactly one atlas for each sprite-sheet figure", () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith(".webp"));
    expect(files.sort()).toEqual(SHEETS.map((f) => `${f}.webp`).sort());
    for (const f of files) expect(statSync(join(DIR, f)).size).toBeGreaterThan(20_000);
  });

  it("writes down where every figure comes from", () => {
    for (const figure of SHEETS) {
      expect(existsSync(join(DIR, `${figure}.webp`))).toBe(true);
      // NOTICE.md has a row for the file with a link to its source folder or page.
      const row = NOTICE.split("\n").find((line) => line.includes(`\`${figure}.webp\``));
      expect(row, figure).toMatch(/https:\/\/(github\.com\/[^)]+|petdex\.dev)\/pets\//);
      // figures.ts gives it a maker, terms and a link.
      expect(SOURCES, figure).toMatch(new RegExp(`\\n  ${figure}: (awesome|llmPet|petdex)\\(`));
    }
  });
});

describe("Lulu uses standalone animations", () => {
  it("selects the working default from the host and a static fallback from the same set", () => {
    expect(DEFAULT_PET).toMatchObject({ on: true, figure: "lulu" });
    expect(NOTICE).toContain("lulu.png");
    expect(existsSync(join(import.meta.dirname, "../../../../../desktop/renderer/lulu.png"))).toBe(
      true,
    );
    expect(clips.length).toBe(23);
    expect(new Set(clips.map((c) => c.src)).size).toBe(clips.length);
    for (const clip of clips) {
      expect(clip.src).toBeTruthy();
      expect(clip.hold).toBeGreaterThan(0);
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
