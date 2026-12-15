// Mood priority adapted from AgentHerd pet-state.ts. Clips come from the
// manifest in poses/animations.js; each entry is {src, hold, label?}.
const STATES = ["resting", "working", "waiting", "celebrate", "error", "sleeping"];
const ACTIVITY_MIN_MS = 20_000;
const ACTIVITY_MAX_MS = 60_000;
const ACTIVITY_HOLD_FALLBACK = 3000;
const GREET_HOLD_MS = 420;
const HOLD_FALLBACK = {
  resting: 2200,
  working: 2200,
  waiting: 6000,
  celebrate: 2600,
  error: 2600,
  sleeping: 2500,
};

function moodOf(i) {
  if (i.view.pending.length > 0) return "waiting";
  if (i.flash != null && i.flash.until > i.now) return i.flash.mood;
  if (i.working > 0) return "working";
  if (!i.online || i.now - i.lastActive >= 10 * 60_000) return "sleeping";
  return "resting";
}

function normalizeList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(view => view && typeof view.src === "string" && view.src.trim())
    .map(view => ({ ...view, src: view.src.trim() }));
}

function normalizeManifest(manifest) {
  const out = { activities: normalizeList(manifest?.activities), greet: normalizeList(manifest?.greet) };
  for (const state of STATES) out[state] = normalizeList(manifest?.[state]);
  return out;
}

function bindPet(element, api) {
  const img = element.querySelector("img");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let animations = normalizeManifest(window.LULU_ANIMATIONS);
  let art = new Map();
  let activityMin = ACTIVITY_MIN_MS, activityMax = ACTIVITY_MAX_MS;

  function preload() {
    const sources = new Set();
    for (const state of [...STATES, "greet", "activities"])
      for (const view of animations[state] || []) sources.add(view.src);
    art = new Map();
    for (const src of sources) {
      const image = new Image();
      image.onload = () => { if (selectedClip?.src === src) showClip(selectedClip); };
      image.onerror = image.onload;
      image.src = src;
      art.set(src, image);
    }
  }

  const jobs = new Set();
  const lastVariant = {};
  let busy = false, pending = false, lastActive = Date.now();
  let flash = null, flashSeq = 0;
  let activity = null, activitySeq = 0, nextActivityAt = 0, lastActivity = null;
  let selectedKey = "", selectedClip = null, shownMood = "", timer;

  function holdOf(clip, fallback) {
    const value = Number(clip?.hold);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  }

  function chooseVariant(mood, greet = false) {
    const key = greet && animations.greet.length ? "greet" : mood;
    const list = animations[key] || [];
    if (!list.length) return null;
    let pool = list;
    if (list.length > 1) {
      const fresh = list.filter(view => view.src !== lastVariant[key]);
      if (fresh.length) pool = fresh;
    }
    const chosen = pool[Math.floor(Math.random() * pool.length)];
    lastVariant[key] = chosen.src;
    return chosen;
  }

  let restingClip, outgoing, fade;
  function showClip(clip) {
    let source = "lulu.png";
    if (clip && !motion.matches) {
      const image = art.get(clip.src);
      // Keep the live pose until its replacement has loaded.
      if (image && !image.complete) return;
      if (image?.naturalWidth) source = clip.src;
    }
    if (img.getAttribute("src") === source) return;
    outgoing?.remove();
    fade?.cancel();
    if (!motion.matches && img.naturalWidth && source !== "lulu.png") {
      const old = img.cloneNode(false);
      old.className = "leaving";
      element.append(old);
      outgoing = old;
      const options = { duration: shownMood === "resting" ? 195 : 140, easing: "ease-in-out" };
      const exit = old.animate([{ opacity: 1 }, { opacity: 0 }], options);
      exit.onfinish = () => old.remove();
      fade = img.animate([{ opacity: 0 }, { opacity: 1 }], options);
    }
    img.src = source;
  }
  img.onerror = () => {
    if (img.getAttribute("src") !== "lulu.png") img.src = "lulu.png";
  };

  function activityAllowed(base, folded) {
    return base === "resting" && folded && !motion.matches && animations.activities.length > 0;
  }

  function startActivity(now) {
    const list = animations.activities;
    if (!list.length) return false;
    let pool = list;
    if (list.length > 1) {
      const fresh = list.filter(view => view.src !== lastActivity);
      if (fresh.length) pool = fresh;
    }
    const clip = pool[Math.floor(Math.random() * pool.length)];
    lastActivity = clip.src;
    activity = {
      clip,
      until: now + holdOf(clip, ACTIVITY_HOLD_FALLBACK),
      id: ++activitySeq,
      label: typeof clip.label === "string" && clip.label ? clip.label : "activity",
    };
    nextActivityAt = 0;
    return true;
  }

  function draw() {
    clearTimeout(timer);
    const now = Date.now();
    if (flash && flash.until <= now) flash = null;
    const base = moodOf({
      view: { pending: pending ? [1] : [] },
      working: jobs.size + Number(busy),
      online: true,
      lastActive,
      now,
      flash,
    });
    const folded = document.body.classList.contains("collapsed");

    if (activity && !(activity.until > now && base === "resting" && folded && !motion.matches))
      activity = null;
    if (!activity && activityAllowed(base, folded)) {
      if (!nextActivityAt)
        nextActivityAt = now + activityMin + Math.random() * (activityMax - activityMin);
      else if (now >= nextActivityAt) startActivity(now);
    } else if (!activity) {
      nextActivityAt = 0;
    }

    let key, clip, label = null;
    if (flash && flash.mood === base && flash.variant) {
      key = `flash:${flash.id}`;
      clip = flash.variant;
    } else if (base === "resting" && activity) {
      key = `activity:${activity.id}`;
      clip = activity.clip;
      label = activity.label;
    } else {
      key = base;
      // Return to the same resting pose between short reactions.
      clip = base === "resting" ? (restingClip ??= chooseVariant(base))
        : key === selectedKey ? selectedClip : chooseVariant(base);
    }
    if (key !== selectedKey) {
      selectedKey = key;
      selectedClip = clip;
    }
    shownMood = base;
    element.dataset.mood = base;
    if (label) element.dataset.activity = label;
    else delete element.dataset.activity;
    showClip(selectedClip);
    // Flash expiry, activity starts/ends and the ten-minute sleep are checked
    // on this tick. Activities are skipped entirely under reduced motion.
    const deadline = Math.min(flash?.until ?? Infinity, activity?.until ?? Infinity, nextActivityAt || Infinity);
    timer = setTimeout(draw, Math.max(1, Math.min(250, deadline - now)));
  }

  function touch() {
    lastActive = Date.now();
    if (shownMood === "sleeping") draw();
  }

  function react(mood, { greet = false } = {}) {
    touch();
    const chosen = chooseVariant(mood, greet);
    const fallback = HOLD_FALLBACK[mood] ?? 2600;
    let hold;
    if (greet) {
      hold = holdOf(chosen, GREET_HOLD_MS);
    } else {
      hold = holdOf(chosen, fallback);
    }
    flash = { mood, variant: chosen, until: Date.now() + hold, id: ++flashSeq, greet };
    draw();
  }

  const update = job => {
    const was = jobs.has(job.id);
    if (["running", "queued"].includes(job.state)) jobs.add(job.id);
    else jobs.delete(job.id);
    if (was && ["done", "failed"].includes(job.state)) react(job.state === "done" ? "celebrate" : "error");
    else if (was !== jobs.has(job.id)) draw();
  };

  let bounce;
  function greet() {
    touch();
    if (motion.matches) return;
    if (animations.greet.length && shownMood === "resting")
      return react("celebrate", { greet: true });
    // A click acknowledges the user without replacing a running task or its pose.
    bounce?.cancel();
    bounce = img.animate([
      { transform: "none" },
      { transform: "translateY(-4px) rotate(-3deg)", offset: 0.38 },
      { transform: "translateY(0) rotate(1deg)", offset: 0.75 },
      { transform: "none" },
    ], { duration: GREET_HOLD_MS, easing: "ease-out" });
  }

  motion.addEventListener("change", () => { bounce?.cancel(); draw(); });
  document.addEventListener("pointerdown", touch);
  document.addEventListener("keydown", touch);
  api.onTask?.(update);
  api.tasks?.().then(rows => rows.forEach(update)).catch(() => {});
  api.onWaiting?.(flag => { pending = flag; draw(); });
  api.onReminder(() => react("waiting"));
  api.onDigest?.(() => react("celebrate"));

  preload();
  draw();

  // Test-only hooks, enabled by loading index.html?lulu-test. Runtime defaults
  // (20-60 s between activities) are unchanged; tests can shorten the delay
  // or replace the manifest to exercise variants and activities with the
  // assets present in the build.
  if (new URLSearchParams(location.search).has("lulu-test")) {
    window.__luluPetTest = {
      getAnimations: () => animations,
      setAnimations(manifest) {
        animations = normalizeManifest(manifest);
        preload();
        flash = null;
        activity = null;
        nextActivityAt = 0;
        selectedKey = "";
        selectedClip = null;
        restingClip = null;
        lastActivity = null;
        for (const key of Object.keys(lastVariant)) delete lastVariant[key];
        draw();
      },
      getActivityRange: () => [activityMin, activityMax],
      setActivityRange(min, max) {
        const lo = Number(min), hi = Number(max);
        if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo <= 0 || hi < lo)
          throw Error("bad activity range");
        activityMin = lo;
        activityMax = hi;
        nextActivityAt = 0;
        draw();
      },
      triggerActivity() {
        if (activity) return false;
        const now = Date.now();
        const base = moodOf({
          view: { pending: pending ? [1] : [] },
          working: jobs.size + Number(busy),
          online: true,
          lastActive,
          now,
          flash,
        });
        if (!activityAllowed(base, document.body.classList.contains("collapsed"))) return false;
        if (!startActivity(now)) return false;
        draw();
        return true;
      },
      getState: () => ({
        mood: element.dataset.mood || null,
        activity: element.dataset.activity || null,
        src: img.getAttribute("src"),
        key: selectedKey,
      }),
    };
  }

  return {
    start() { touch(); busy = true; flash = null; draw(); },
    finish(ok) { busy = false; react(ok ? "celebrate" : "error"); },
    greet,
  };
}
