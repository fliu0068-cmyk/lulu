import { afterEach, describe, expect, it, vi } from "vitest";

const history = [{ id: "prior", kind: "say", text: "A prior answer" }];
function legacyHost() {
  return {
    status: async () => ({ channel: { bound: true } }),
    pet: vi.fn(async () => ({ history, pending: [], cards: [], connected: true })),
    models: async () => ({ roles: { herder: {} } }),
    providers: async () => [],
    setupState: async () => ({ phase: "connected" }),
  };
}

async function renderer(host: object) {
  vi.stubGlobal("window", {
    location: { hash: "" },
    agentherd: { host, onEvent: vi.fn(), onConnection: vi.fn() },
  });
  return import("../src/renderer/src/store.ts");
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("Lulu startup with optional coding services", () => {
  it("reads conversation history with no task or agent methods, including the next poll", async () => {
    vi.useFakeTimers();
    const h = legacyHost();
    const { startStore, useApp } = await renderer(h);
    startStore();
    await vi.advanceTimersByTimeAsync(5100);
    expect(useApp.getState()).toMatchObject({
      loaded: true,
      connected: true,
      pet: { history },
      coding: "absent",
      taskService: "absent",
    });
    expect(h.pet).toHaveBeenCalledOnce();
  });

  it("does not turn an extension error into a chat outage", async () => {
    const { loadAll, useApp } = await renderer({
      ...legacyHost(),
      tasks: async () => {
        throw new Error("task service offline");
      },
      agents: () => {
        throw new Error("extension offline");
      },
    });
    expect(await loadAll()).toBe(true);
    await vi.waitFor(() =>
      expect(useApp.getState()).toMatchObject({
        connected: true,
        coding: "unavailable",
        taskService: "unavailable",
        pet: { history },
        toasts: [],
      }),
    );
  });

  it("loads even when an installed extension never answers", async () => {
    const { loadAll, useApp } = await renderer({
      ...legacyHost(),
      tasks: () => new Promise(() => {}),
      agents: () => new Promise(() => {}),
    });
    void loadAll();
    await vi.waitFor(() => expect(useApp.getState().pet?.history).toEqual(history), {
      timeout: 200,
    });
    expect(useApp.getState().loaded).toBe(true);
  });

  it("keeps working task and agent results in the full installation", async () => {
    const { loadAll, useApp } = await renderer({
      ...legacyHost(),
      tasks: async () => ({ tasks: [{ id: "previous" }], items: [] }),
      agents: async () => [{ id: "existing" }],
    });
    expect(await loadAll()).toBe(true);
    await vi.waitFor(() =>
      expect(useApp.getState()).toMatchObject({
        agents: [{ id: "existing" }],
        tasks: { tasks: [{ id: "previous" }] },
        taskService: "available",
        coding: "available",
        pet: { history },
      }),
    );
  });
});
