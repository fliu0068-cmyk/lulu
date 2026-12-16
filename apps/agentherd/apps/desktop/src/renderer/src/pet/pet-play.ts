// Playful interactions and autonomous strolling for the desktop pet. Pure functions, so the
// timing, click disambiguation, head-pat gesture and roam planner are easy to test.

export type PlayKind = "happy" | "pat" | "pout" | "poke";

export interface PlayReaction {
  id: number;
  kind: PlayKind;
  clip: "celebrate" | "error" | "jump";
  text: string;
  durationMs: number;
  gesture?: string;
}

/** Max gap between two clicks to treat them as a double-click rather than toggling the chat. */
export const DOUBLE_CLICK_MS = 260;
/** Rolling window for counting rapid pokes on the figure. */
export const POKE_WINDOW_MS = 2_800;
/** Rapid clicks within POKE_WINDOW_MS that make the pet pout and crouch. */
export const POKE_LIMIT = 5;
/** Max gap after a double-click to keep treating follow-up clicks as playful pokes. */
export const POKE_CHAIN_MS = 650;

export const HAPPY_MS = 2_200;
export const PAT_MS = 2_400;
export const POKE_MS = 1_100;
/** Plays the 8-frame error crouch (~1.2s) and lingers briefly before standing back up. */
export const POUT_MS = 3_200;

export const PAT_COOLDOWN_MS = 4_000;
export const PAT_WINDOW_MS = 1_500;
const PAT_STEP_PX = 8;
const PAT_MIN_FLIPS = 3;
const PAT_MIN_TRAVEL = 44;

export const ROAM_STEP_MS = 32;
export const ROAM_STEP_PX = 2;
export const ROAM_CHANCE = 0.45;
export const ROAM_DISTANCE = { min: 96, max: 220 } as const;

const HAPPY_LINES = ["嘿嘿～", "好开心♪", "贴贴～", "心情真好✨"] as const;
const PAT_LINES = ["摸摸头 ♥", "好舒服～", "嘿嘿 ♥", "喜欢摸头♪"] as const;
const POKE_LINES = ["诶？", "别戳啦～", "痒痒的！"] as const;
const POUT_LINES = ["别戳啦… >_<", "晕乎乎的…", "呜…蹲一下", "够啦够啦…"] as const;

function pickLine(lines: readonly string[], r: number): string {
  return (
    lines[Math.min(lines.length - 1, Math.floor(Math.max(0, r) * lines.length))] ?? lines[0] ?? ""
  );
}

/** Builds a timed reaction for double-click, head-pat, playful poke, or multi-poke pout. */
export function reactionFor(kind: PlayKind, id: number, r: number): PlayReaction {
  if (kind === "pat") {
    return { id, kind, clip: "celebrate", text: pickLine(PAT_LINES, r), durationMs: PAT_MS };
  }
  if (kind === "happy") {
    return { id, kind, clip: "celebrate", text: pickLine(HAPPY_LINES, r), durationMs: HAPPY_MS };
  }
  if (kind === "poke") {
    return { id, kind, clip: "jump", text: pickLine(POKE_LINES, r), durationMs: POKE_MS };
  }
  return { id, kind, clip: "error", text: pickLine(POUT_LINES, r), durationMs: POUT_MS };
}

export interface PokeTracker {
  clicks: readonly number[];
}

export type ClickOutcome =
  | { kind: "single"; tracker: PokeTracker }
  | { kind: "double"; tracker: PokeTracker }
  | { kind: "poke"; count: number; tracker: PokeTracker }
  | { kind: "pout"; tracker: PokeTracker };

export const EMPTY_POKE: PokeTracker = { clicks: [] };

/**
 * Classifies a non-drag click on the figure:
 * - isolated click → toggles chat after DOUBLE_CLICK_MS
 * - 2nd click within DOUBLE_CLICK_MS → happy celebrate without flashing the chat
 * - 3rd–4th rapid click → playful poke reaction
 * - 5th click inside POKE_WINDOW_MS → pout crouch and reset
 */
export function recordClick(tracker: PokeTracker, now: number): ClickOutcome {
  const recent = tracker.clicks.filter((t) => now - t <= POKE_WINDOW_MS);
  const prev = recent.at(-1);
  const clicks = [...recent, now];
  if (clicks.length >= POKE_LIMIT) {
    return { kind: "pout", tracker: EMPTY_POKE };
  }
  if (clicks.length === 2 && prev !== undefined && now - prev <= DOUBLE_CLICK_MS) {
    return { kind: "double", tracker: { clicks } };
  }
  if (clicks.length >= 3 && prev !== undefined && now - prev <= POKE_CHAIN_MS) {
    return { kind: "poke", count: clicks.length, tracker: { clicks } };
  }
  return { kind: "single", tracker: { clicks } };
}

export interface HeadPatState {
  anchorX?: number;
  lastX?: number;
  dir?: -1 | 1;
  flips: number;
  total: number;
  startedAt: number;
  cooldownUntil: number;
}

export const EMPTY_PAT: HeadPatState = { flips: 0, total: 0, startedAt: 0, cooldownUntil: 0 };

/** Vertical band [minY, maxY] on the scaled figure where horizontal rubbing counts as head-patting. */
export function headPatBand(
  figureHeight: number,
  cellHeight: number,
  head?: { centerY: number; zoom: number },
): { minY: number; maxY: number } {
  if (head === undefined) return { minY: 0, maxY: Math.round(figureHeight * 0.56) };
  const center = (head.centerY / cellHeight) * figureHeight;
  return {
    minY: Math.max(0, Math.round(center - figureHeight * 0.3)),
    maxY: Math.min(figureHeight, Math.round(center + figureHeight * 0.2)),
  };
}

/**
 * Advances the head-pat gesture detector with one pointer sample in figure-local pixels.
 * Triggers once the pointer rubs back and forth over the head zone at least PAT_MIN_FLIPS times.
 */
export function stepHeadPat(
  state: HeadPatState,
  x: number,
  y: number,
  now: number,
  band: { minY: number; maxY: number },
): { triggered: boolean; state: HeadPatState } {
  if (now < state.cooldownUntil) return { triggered: false, state };
  if (y < band.minY || y > band.maxY) {
    return { triggered: false, state: { ...EMPTY_PAT, cooldownUntil: state.cooldownUntil } };
  }
  if (
    state.anchorX === undefined ||
    state.lastX === undefined ||
    now - state.startedAt > PAT_WINDOW_MS
  ) {
    return {
      triggered: false,
      state: {
        anchorX: x,
        lastX: x,
        flips: 0,
        total: 0,
        startedAt: now,
        cooldownUntil: state.cooldownUntil,
      },
    };
  }
  const dx = x - state.lastX;
  if (Math.abs(dx) < 1) return { triggered: false, state };
  const total = state.total + Math.abs(dx);
  let { anchorX, dir, flips } = state;
  if (dir === undefined) {
    if (Math.abs(x - anchorX) >= PAT_STEP_PX) {
      dir = x > anchorX ? 1 : -1;
      anchorX = x;
    }
  } else if (dir === 1) {
    if (x > anchorX) anchorX = x;
    else if (anchorX - x >= PAT_STEP_PX) {
      flips += 1;
      dir = -1;
      anchorX = x;
    }
  } else if (x < anchorX) {
    anchorX = x;
  } else if (x - anchorX >= PAT_STEP_PX) {
    flips += 1;
    dir = 1;
    anchorX = x;
  }
  if (flips >= PAT_MIN_FLIPS && total >= PAT_MIN_TRAVEL) {
    return {
      triggered: true,
      state: { ...EMPTY_PAT, cooldownUntil: now + PAT_COOLDOWN_MS },
    };
  }
  return {
    triggered: false,
    state: {
      anchorX,
      lastX: x,
      ...(dir === undefined ? {} : { dir }),
      flips,
      total,
      startedAt: state.startedAt,
      cooldownUntil: state.cooldownUntil,
    },
  };
}

export interface RoamPlan {
  direction: "walkLeft" | "walkRight";
  distance: number;
  waveAfter: boolean;
}

/** Plans one short autonomous stroll along the pet's current horizontal band. */
export function planRoam(
  rDir: number,
  rDist: number,
  rWave: number,
  prefer?: "walkLeft" | "walkRight",
): RoamPlan {
  const direction = prefer ?? (rDir < 0.5 ? "walkLeft" : "walkRight");
  const distance =
    ROAM_DISTANCE.min +
    Math.floor(Math.max(0, Math.min(0.999, rDist)) * (ROAM_DISTANCE.max - ROAM_DISTANCE.min));
  return { direction, distance, waveAfter: rWave < 0.55 };
}
