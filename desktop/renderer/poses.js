// Mood priority adapted from AgentHerd pet-state.ts. Each mood plays a
// transparent WebP clip built from the sourced GIFs; see docs/lulu-animation.md.
function moodOf(i) {
  if (i.view.pending.length > 0) return "waiting";
  if (i.flash !== undefined && i.flash.until > i.now) return i.flash.mood;
  if (i.working > 0) return "working";
  if (!i.online || i.now - i.lastActive >= 10 * 60_000) return "sleeping";
  return "resting";
}

function bindPet(element, api) {
  const img = element.querySelector("img");
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const sources = {
    resting: "poses/resting.webp",
    working: "poses/working.webp",
    waiting: "poses/waiting.webp",
    celebrate: "poses/celebrate.webp",
    error: "poses/error.webp",
    sleeping: "poses/sleeping.webp",
  };
  const art = {};
  for (const [mood, src] of Object.entries(sources)) {
    const image = new Image();
    image.onload = () => { if (current === mood) show(mood); };
    image.src = src;
    art[mood] = image;
  }
  const jobs = new Set();
  let busy = false, pending = false, lastActive = Date.now(), flash, current, timer;
  function show(mood) {
    const source =
      motion.matches || !art[mood]?.complete || !art[mood].naturalWidth
        ? "lulu.png"
        : sources[mood];
    if (img.getAttribute("src") !== source) img.src = source;
  }
  img.onerror = () => {
    if (img.getAttribute("src") !== "lulu.png") img.src = "lulu.png";
  };
  function draw() {
    clearTimeout(timer);
    const next = moodOf({
      view: { pending: pending ? [1] : [] },
      working: jobs.size + Number(busy),
      online: true,
      lastActive,
      now: Date.now(),
      flash,
    });
    if (next !== current) {
      current = next;
      element.dataset.mood = current;
      show(current);
    }
    // Flash expiry and the ten-minute sleep timer are checked on this tick.
    timer = setTimeout(draw, 250);
  }
  function touch() {
    lastActive = Date.now();
    if (current === "sleeping") draw();
  }
  // The clips are 2.1-2.6s long; hold them long enough to play once in full.
  function react(mood, duration = 2600) {
    touch();
    flash = { mood, until: Date.now() + duration };
    draw();
  }
  const update = job => {
    const was = jobs.has(job.id);
    if (["running", "queued"].includes(job.state)) jobs.add(job.id);
    else jobs.delete(job.id);
    if (was && !jobs.has(job.id)) react(job.state === "done" ? "celebrate" : "error");
    else if (was !== jobs.has(job.id)) draw();
  };
  motion.addEventListener("change", () => show(current));
  document.addEventListener("pointerdown", touch);
  document.addEventListener("keydown", touch);
  api.onTask?.(update);
  api.tasks?.().then(rows => rows.forEach(update)).catch(() => {});
  api.onWaiting?.(flag => { pending = flag; draw(); });
  api.onReminder(() => react("waiting", 6000));
  api.onDigest?.(() => react("celebrate"));
  draw();
  return {
    start() { touch(); busy = true; flash = undefined; draw(); },
    finish(ok) { busy = false; react(ok ? "celebrate" : "error"); },
    greet() { react("celebrate"); },
  };
}
