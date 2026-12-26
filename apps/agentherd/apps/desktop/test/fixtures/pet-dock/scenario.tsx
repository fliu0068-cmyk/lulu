import { createRoot } from "react-dom/client";
import { Pet } from "../../../src/renderer/src/pet/Pet";
import { hitPetRegion, type PetBridge, type PetPose } from "../../../src/shared/bridge";
import "../../../src/renderer/src/pet/pet.css";

let rendererError: string | undefined;
window.addEventListener("error", (event) => {
  rendererError = event.message;
});

const noop = () => {};
/** A persisted legacy choice must also render Lulu on both edges. */
let figure = "claude";
let report: Parameters<PetBridge["resize"]> | undefined;
let pose: (value: PetPose) => void = noop;
Object.assign(window, {
  agentherd: {
    host: {
      agents: async () => [{ id: "codex", state: "ready", name: "Codex" }],
      mailbox: async () => ({ letters: [], sources: [] }),
      pet: async () => ({
        usageToday: { requests: 7, input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0 },
        connected: true,
        history: [],
        pending: [{ target: "open", title: "Review request", body: "Check it", options: [] }],
      }),
      tasks: async () => ({
        tasks: [
          {
            id: "work",
            title: "Working task",
            stage: "working",
            lastReport: "",
            startedAt: new Date().toISOString(),
          },
        ],
      }),
      status: async () => ({ pet: { figure } }),
    },
    pet: {
      utility: async (id: string) => id === "Calculator",
      onMouseLeave: () => noop,
      resize: (...args: Parameters<PetBridge["resize"]>) => {
        report = args;
      },
      interacting: noop,
      onPose: (listener: typeof pose) => {
        pose = listener;
        return noop;
      },
    },
    onEvent: () => noop,
    onConnection: () => noop,
  },
});

const until = async (check: () => unknown, step: string) => {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (rendererError) throw new Error(rendererError);
    if (Date.now() > deadline) throw new Error(`Docked pet scenario timed out: ${step}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const CONTROLS = ".pet-dot-task, .pet-badge";

/**
 * Once the grip picture has loaded, the reported regions must follow its pixels: some points of
 * the figure's box inside the window take the mouse and the clear ones let it through.
 */
async function checkPassThrough(side: "left" | "right") {
  const root = document.querySelector<HTMLElement>(".pet-root");
  const box = root?.querySelector<HTMLElement>(`[data-grip="${side}"] .pet-figure`);
  const img = box?.querySelector("img");
  if (!root || !box || !img) throw new Error(`${figure} ${side}: no grip picture`);
  if (!img.src.includes("lulu")) throw new Error("Expected Lulu portrait");
  const controls = root.querySelectorAll(CONTROLS).length;
  await until(
    () => img.complete && img.naturalWidth > 0 && (report?.[3]?.length ?? 0) > controls,
    `${figure} ${side} picture mask`,
  );
  if (!report) throw new Error("No size report");
  const [width, height, , regions] = report;
  const base = root.getBoundingClientRect();
  const r = box.getBoundingClientRect();
  const blocked = Array.from(root.querySelectorAll(CONTROLS), (c) => c.getBoundingClientRect());
  let inside = 0;
  let hit = 0;
  for (let y = Math.max(r.top, base.top) + 1; y < Math.min(r.bottom, base.bottom); y += 3) {
    for (let x = Math.max(r.left, base.left) + 1; x < Math.min(r.right, base.right); x += 3) {
      if (blocked.some((c) => x >= c.left && x < c.right && y >= c.top && y < c.bottom)) continue;
      inside += 1;
      if (hitPetRegion(x - base.left, y - base.top, { width, height }, regions ?? [])) hit += 1;
    }
  }
  if (hit === 0 || hit === inside) {
    throw new Error(`${figure} ${side}: ${hit} of ${inside} points take the mouse`);
  }
  return { side, hit, inside };
}

async function clickDocked(side: "left" | "right", selector: string, tab: string) {
  pose({ side, pose: "grip", animate: false });
  await until(
    () =>
      document.querySelector(`[data-grip="${side}"] ${selector}`) &&
      document.querySelector(`[data-grip="${side}"] .pet-figure[data-art="frame"]`) &&
      report?.[3],
    `show ${figure} ${side} ${selector}`,
  );
  const passThrough = await checkPassThrough(side);
  const stage = document.querySelector<HTMLElement>(".pet-root");
  const control = stage?.querySelector<HTMLButtonElement>(selector);
  if (!stage || !control || !report) throw new Error(`Missing ${selector}`);
  const rect = control.getBoundingClientRect();
  const bounds = stage.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const [width, height, , regions] = report;
  if (
    document.elementFromPoint(x, y) !== control ||
    !hitPetRegion(x - bounds.left, y - bounds.top, { width, height }, regions ?? [])
  ) {
    throw new Error(`${figure} ${side} ${selector} does not receive clicks in the grip pose`);
  }
  control.click();
  await until(() => document.querySelector(".pet-bubble"), `open ${tab}`);
  if (localStorage.getItem("agentherd.pet.tab") !== tab) throw new Error(`Expected ${tab} to open`);
  return passThrough;
}

Object.assign(window, {
  runDockScenario: async () => {
    const checked = [];
    for (const name of ["claude", "lulu"]) {
      figure = name;
      for (const side of ["left", "right"] as const) {
        for (const [selector, tab] of [
          [".pet-dot-task", "tasks"],
          [".pet-badge", "cards"],
        ] as const) {
          localStorage.clear();
          report = undefined;
          const container = document.getElementById("root");
          if (!container) throw new Error("Missing pet root");
          const root = createRoot(container);
          root.render(<Pet />);
          await until(() => document.querySelector(selector), `render ${selector}`);
          checked.push({ figure, ...(await clickDocked(side, selector, tab)) });
          root.unmount();
        }
      }
    }
    figure = "lulu";
    localStorage.clear();
    const node = document.getElementById("root");
    if (!node) throw Error("Missing root");
    const root = createRoot(node);
    root.render(<Pet />);
    await until(() => document.querySelector(".pet-badge"), "Lulu badge");
    document.querySelector<HTMLButtonElement>(".pet-badge")?.click();
    const button = (text: string) =>
      Array.from(document.querySelectorAll("button")).find((b) => b.textContent === text);
    await until(() => button("助手"), "assistant tab");
    button("助手")?.click();
    await until(
      () =>
        button("Codex") && document.querySelector(".lulu-assist")?.textContent?.includes("7 次"),
      "usage and agents",
    );
    button("计算器")?.click();
    await until(
      () => document.querySelector(".lulu-assist output")?.textContent === "已打开计算器",
      "utility result",
    );
    if (navigator.userAgent.includes("Mac OS X"))
      await until(
        () => window.speechSynthesis.getVoices().some((v) => v.localService && /^zh/i.test(v.lang)),
        "local Chinese voice",
      );
    if (button("新建话题")) throw Error("retired topic control");
    button("安排15分钟")?.click();
    await until(
      () =>
        document.querySelector<HTMLInputElement>(".pet-chat input")?.value ===
        "我只有15分钟，先做什么",
      "time planning draft",
    );
    button("助手")?.click();
    await until(() => button("Codex"), "back to agents");
    button("Codex")?.click();
    await until(
      () => document.querySelector<HTMLInputElement>(".pet-chat input")?.value.includes("Codex"),
      "return to draft",
    );
    root.unmount();
    return checked;
  },
});
