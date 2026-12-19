if (process.env.LULU_TRIAL_CHILD === "desktop" && process.env.AGENTHERD_HOME) {
  delete process.env.LULU_TRIAL_CHILD;
  await import("../out/main/index.js");
} else {
  await import("./main.cjs");
}
