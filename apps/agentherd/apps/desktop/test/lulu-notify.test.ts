import type { PetSettings } from "@agentherd/host/api";
import { expect, it, vi } from "vitest";
import { Notifier } from "../src/main/notifier.ts";

const shown = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({
  Notification: class {
    static isSupported() {
      return true;
    }
    options: unknown;
    constructor(options: unknown) {
      this.options = options;
    }
    on() {}
    show() {
      shown(this.options);
    }
  },
}));
it("only posts silent goal nudges outside quiet hours and when away", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(2026, 11, 16, 23, 30));
    let looking = false;
    const notifier = new Notifier({
      press: vi.fn(),
      open: vi.fn(),
      log: vi.fn(),
      looking: () => looking,
    });
    const settings = {
      on: true,
      notify: true,
      quietUntil: "",
      quietHours: "22:00-08:00",
    } as PetSettings;
    notifier.setSettings(settings);
    notifier.goal("quiet");
    vi.setSystemTime(new Date(2026, 11, 17, 10, 30));
    looking = true;
    notifier.goal("focused");
    looking = false;
    notifier.setSettings({ ...settings, notify: false });
    notifier.goal("disabled");
    notifier.setSettings({ ...settings, quietUntil: new Date(2026, 11, 17, 11).toISOString() });
    notifier.goal("snoozed");
    notifier.setSettings(settings);
    notifier.goal("ready");
    expect(shown).toHaveBeenCalledTimes(1);
    expect(shown).toHaveBeenCalledWith(expect.objectContaining({ body: "ready", silent: true }));
  } finally {
    vi.useRealTimers();
  }
});
