// Time is injected so reminders and the watchdog can be tested without waiting.

export interface Timer {
  cancel(): void;
}

export interface Clock {
  now(): Date;
  /** Calls `fn` after `ms`. The timer must not keep the process alive. */
  after(ms: number, fn: () => void): Timer;
}

export const systemClock: Clock = {
  now: () => new Date(),
  after(ms, fn) {
    const handle = setTimeout(fn, ms);
    handle.unref();
    return { cancel: () => clearTimeout(handle) };
  },
};

/** A clock for tests. `advance` runs due timers in time order. */
export class FakeClock implements Clock {
  private time: number;
  private readonly timers = new Set<{ at: number; fn: () => void }>();

  constructor(start = "2026-11-04T00:00:00.000Z") {
    this.time = Date.parse(start);
  }

  now(): Date {
    return new Date(this.time);
  }

  after(ms: number, fn: () => void): Timer {
    const timer = { at: this.time + ms, fn };
    this.timers.add(timer);
    return {
      cancel: () => {
        this.timers.delete(timer);
      },
    };
  }

  /** Moves time forward and runs every timer that becomes due, including ones they add. */
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (;;) {
      // Set iteration keeps equal deadlines in insertion order. Retire
      // each timer before its callback, even across long simulated runs.
      let due: { at: number; fn: () => void } | undefined;
      for (const timer of this.timers) {
        if (timer.at <= end && (!due || timer.at < due.at)) due = timer;
      }
      if (!due) break;
      this.timers.delete(due);
      this.time = due.at;
      due.fn();
      // Let async work started by the timer run before the next one.
      await new Promise((r) => setImmediate(r));
    }
    this.time = end;
  }

  pending(): number {
    return this.timers.size;
  }
}
