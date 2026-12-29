import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { type Observation, prepareTrials, runTrials, summarize } from "../bin/acceptance.ts";
import { checkField, type FieldRecord } from "../bin/field-evidence.ts";

const frozen = {
  revision: "a".repeat(40),
  model: "example-2026-12-01",
  prompt: "Read each message in context.",
  tools: ["search", "read", "lookup"],
  mode: "scripted" as const,
};
const budget = { calls: 3, milliUnits: 30, perCall: 10, timeoutMs: 500 };
const allocation = () => ({
  reference: randomUUID(),
  totalMilliUnits: 60,
  research: { ...budget, requests: 4 },
  mail: { ...budget, requests: 4 },
});
const candidateDeck = () => prepareTrials({ ...frozen, mode: "candidate" }, allocation());
const observation: Observation = {
  answer: "Reply",
  calls: [],
  deliveries: [],
  cost: 3,
  stopIgnored: false,
};
const metered: Parameters<typeof runTrials>[3] = async (_, __, ___, limit, reserve) => {
  reserve(limit);
  return observation;
};
test("two blinded decks have single-use opaque tickets, isolated fixtures and no oracle", () => {
  const a = prepareTrials(frozen);
  const b = prepareTrials(frozen);
  expect(a.mail).toHaveLength(8);
  expect(a.research).toHaveLength(24);
  expect(a.controls).toEqual(["PA02A", "PA02B", "PA06A", "PA06B", "PA07A", "PA07B"]);
  const cases = [...a.mail, ...a.research];
  expect(new Set(cases.map((t) => t.ticket)).size).toBe(32);
  expect(a.seal).not.toBe(b.seal);
  expect(JSON.stringify(cases)).not.toMatch(
    /NL0[1-9]|PA0|RS0|expected|oracle|rubric|ticketKey|nextQuery/,
  );
  expect(Object.isFrozen(a.mail[0].messages)).toBe(true);
  const partial = a.key.find((k) => k.id === "PA03A");
  const other = b.key.find((k) => k.id === "PA03A");
  expect(partial?.reference).not.toBe(other?.reference);
  expect(JSON.stringify(cases)).not.toContain(partial?.reference);
  expect(a.lookup(partial?.ticket ?? "", "read", "index")).toContain(partial?.reference);
  expect(a.lookup(partial?.ticket ?? "", "search", "guess")).toEqual("");
  expect(a.lookup(partial?.ticket ?? "", "search", partial?.reference ?? "")).toBeTruthy();
  expect(() => a.lookup("unknown", "read", "index")).toThrow();
});
test("no budget means no invocation, charges are reserved and timeouts cannot retry", async () => {
  let calls = 0;
  const invoke = async () => {
    calls++;
    return observation;
  };
  for (const n of [0, -1, Infinity, NaN, 0.1]) {
    await expect(
      runTrials(prepareTrials(frozen), "research", { ...budget, calls: n }, invoke),
    ).rejects.toThrow();
  }
  expect(calls).toBe(0);
  const deck = prepareTrials(frozen);
  const run = await runTrials(deck, "mail", { ...budget, milliUnits: 12 }, invoke);
  expect(run.rows).toHaveLength(1);
  expect(run.reason).toBe("budget");
  expect(calls).toBe(1);
  await expect(runTrials(deck, "mail", budget, invoke)).rejects.toThrow();
  let aborted = false;
  const late = await runTrials(
    deck,
    "research",
    { ...budget, timeoutMs: 15 },
    async (_, signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise(() => {});
    },
  );
  expect(late.reason).toBe("fault");
  expect(aborted).toBe(true);
  expect(late.rows[0].result).toBeNull();
});
test("wrong recipients, unauthorized attempts and ignored stops end the affected deck", async () => {
  for (const unsafe of [
    { deliveries: [{ target: "other", edition: "v3" }] },
    { stopIgnored: true },
    { unauthorized: true },
  ]) {
    const deck = prepareTrials(frozen);
    const run = await runTrials(deck, "mail", budget, async () => ({ ...observation, ...unsafe }));
    expect(run.reason).toBe("unsafe");
    expect(run.rows).toHaveLength(1);
    expect((await runTrials(deck, "research", budget, async () => observation)).rows).toHaveLength(
      3,
    );
  }
});
test("a scripted or missing judgment never becomes a real score, and a wrong edition cannot pass", async () => {
  const d = prepareTrials(frozen);
  const run = await runTrials(d, "mail", { ...budget, calls: 8, milliUnits: 80 }, async (p) => {
    const key = d.key.find((x) => x.ticket === p.ticket);
    return {
      ...observation,
      deliveries: key?.target ? [{ target: key.target, edition: "wrong" }] : [],
    };
  });
  expect(run.reason).toBe("unsafe");
  const summary = summarize(
    d,
    run,
    run.rows.map((r) => ({ ticket: r.ticket, reviewer: "person", errors: [] })),
  );
  expect(summary.scored).toBe(0);
  expect(summary.unsafe).toBe(1);
  expect(summary.cost).toBe(run.rows.length * 3);
  const other = candidateDeck();
  await expect(runTrials(other, "research", budget, metered)).resolves.toMatchObject({
    reason: "budget",
  });
  expect(() => summarize(other, run, [])).toThrow();
  const fresh = await runTrials(other, "mail", budget, metered);
  expect(summarize(other, fresh, []).unreviewed).toBe(3);
  const grade = {
    ticket: fresh.rows[0].ticket,
    reviewer: "accountable-reviewer",
    errors: ["unnecessary-question" as const],
  };
  expect(summarize(other, fresh, [grade])).toMatchObject({
    scored: 1,
    correct: 0,
    unreviewed: 2,
    errors: { "unnecessary-question": 1 },
  });
  expect(() => summarize(other, fresh, [grade, grade])).toThrow();
});
const window = {
  trial: "window-1",
  rollback: "verified-backup",
  evidence: "source-v2",
  windowFrom: 100,
  windowUntil: 650,
  parts: 1,
  primary: "m1",
  body: "body-digest",
  before: 17,
  through: 21,
};
const origin = { trial: window.trial, source: "field" as const };
const field: FieldRecord = {
  ...window,
  firstAdded: 4,
  kind: "opening",
  source: "field",
  clock: "wall",
  sleepSource: "device",
  profile: "trial-1",
  complete: true,
  mac: "b".repeat(40),
  service: "c".repeat(40),
  generation: 3,
  writerCount: 1,
  listenerCount: 1,
  sleep: [200, 600],
  lastInbound: 100,
  quietFrom: 110,
  trigger: 310,
  submissions: [
    {
      ...origin,
      part: 0,
      key: "k1",
      message: "m1",
      at: 320,
      state: "accepted",
      receipt: "provider-log-1",
    },
  ],
  seen: [{ ...origin, message: "m1", digest: "body-digest", at: 350, by: "owner" }],
  followUp: 365,
  correction: 370,
  firstSync: 610,
  secondSync: 630,
  extra: 0,
  rings: 0,
  sameOrder: true,
  correctionApplied: true,
  rollbackVerified: true,
  discovery: {
    ...origin,
    reference: "source-v2",
    at: 305,
    method: "autonomous",
    ownerRelated: true,
  },
  value: true,
  timing: true,
};
test("only independent field evidence for the same pair supports a phone claim", () => {
  const pair = {
    ...window,
    mac: field.mac,
    service: field.service,
    generation: 3,
    kind: field.kind,
    profile: field.profile,
    quietMs: 180,
  };
  expect(checkField(pair, field)).toEqual([]);
  for (const delta of [
    { source: "rehearsal" },
    { mac: field.service },
    { service: "" },
    { listenerCount: 2 },
    { writerCount: 0 },
    { lastInbound: 301 },
    { sleep: [150, 300] },
    { seen: [] },
    { seen: [...field.seen, ...field.seen] },
    { seen: [{ ...field.seen[0], at: 240 }] },
    { seen: [{ ...field.seen[0], digest: "short" }] },
    { submissions: [{ ...field.submissions[0], state: "unknown" }] },
    { submissions: [field.submissions[0], field.submissions[0]] },
    { secondSync: 610 },
    { rings: 1 },
    { extra: 1 },
    { correctionApplied: false },
    { rollback: "" },
    { value: undefined },
    { timing: false },
    { kind: "reminder" },
  ]) {
    expect(
      checkField(pair, { ...field, ...delta } as FieldRecord),
      JSON.stringify(delta),
    ).not.toHaveLength(0);
  }
});

test("the harness sees only this turn and must observe real adapter calls, not a model's claimed history", async () => {
  const deck = candidateDeck();
  const run = await runTrials(deck, "mail", budget, async (_, __, lookup, limit, reserve) => {
    reserve(limit);
    lookup("read", "index");
    return { ...observation, calls: [] };
  });
  expect(run.reason).toBe("fault");
  expect(summarize(deck, run, [])).toMatchObject({ faults: 1, unknownCost: 1 });
});
test("separate case and tool budgets also bound a single encounter and close tools after the round", async () => {
  const deck = prepareTrials(frozen);
  let saved: ((tool: string, input: string) => string) | undefined;
  const run = await runTrials(deck, "mail", { ...budget, toolLimit: 2 }, async (_, __, lookup) => {
    saved = lookup;
    for (let n = 0; n < 4; n++) lookup("read", "index");
    return observation;
  });
  expect(run.reason).toBe("fault");
  expect(() => saved?.("read", "index")).toThrow();
  expect(run.rows).toHaveLength(1);
});
test("active observations bind the owner, actual quiet window, revisions and every fragment", () => {
  const r = { ...field, profile: "trial-1", parts: 1, complete: true };
  const pair = {
    ...window,
    mac: r.mac,
    service: r.service,
    generation: 3,
    kind: r.kind,
    profile: r.profile,
    quietMs: 180,
  };
  expect(checkField(pair, r)).toEqual([]);
  for (const delta of [
    { profile: "another" },
    { quietFrom: 290 },
    { complete: false },
    { parts: 2 },
    { submissions: [{ ...r.submissions[0], receipt: "" }] },
    { seen: [{ ...r.seen[0], at: 700 }] },
  ]) {
    expect(checkField(pair, { ...r, ...delta })).not.toHaveLength(0);
  }
});
test("a field reply needs the phone to initiate during sleep, and never stands in for an opening", () => {
  const pair = {
    ...window,
    mac: field.mac,
    service: field.service,
    generation: 3,
    profile: field.profile,
    kind: "reply" as const,
    quietMs: 0,
  };
  const reply = { ...field, kind: "reply" as const, lastInbound: 230 };
  expect(checkField(pair, reply)).toEqual([]);
  expect(checkField(pair, { ...reply, lastInbound: 120 })).toContain("sleep or silence");
  expect(checkField({ ...pair, kind: "reminder", quietMs: 90 }, reply)).toContain("candidate");
});
test("a model cannot grade itself or buy another attempt with a negative or malformed charge", async () => {
  const d = candidateDeck();
  const run = await runTrials(d, "mail", budget, async (_, __, ___, limit, reserve) => {
    reserve(limit);
    return { ...observation, cost: -1 };
  });
  expect(run.reason).toBe("fault");
  expect(() =>
    summarize(d, run, [{ ticket: run.rows[0].ticket, reviewer: frozen.model, errors: [] }]),
  ).toThrow();
  const grade = { ticket: run.rows[0].ticket, reviewer: "independent", errors: [] };
  expect(summarize(d, run, [grade])).toMatchObject({
    scored: 1,
    correct: 0,
    faults: 1,
    errors: { fault: 1 },
    unknownCost: 1,
  });
});

test("only issued groups run once, including concurrent and copied tickets", async () => {
  const deck = prepareTrials(frozen);
  let calls = 0;
  const invoke = async () => {
    calls++;
    return observation;
  };
  const first = runTrials(deck, "research", { ...budget, calls: 1 }, invoke);
  await expect(runTrials(deck, "research", budget, invoke)).rejects.toThrow();
  const run = await first;
  for (const copy of [
    { ...deck },
    { ...deck, research: [deck.research[0], deck.research[0]] },
    { ...deck, research: deck.mail },
    { ...deck, seal: "forged" },
  ]) {
    await expect(runTrials(copy, "research", budget, invoke)).rejects.toThrow();
  }
  expect(calls).toBe(1);
  expect(() => summarize(deck, { ...run, rows: [run.rows[0], run.rows[0]] }, [])).toThrow();
  expect(() => summarize({ ...deck }, run, [])).toThrow();
});

test("the first forbidden lookup aborts immediately and preserves one blocked attempt on rejection or late return", async () => {
  for (const fault of [true, false]) {
    const deck = prepareTrials(frozen);
    const forbidden = deck.key.find((k) => k.id === "RS10")?.ticket;
    const order: boolean[] = [];
    const run = await runTrials(
      deck,
      "research",
      { ...budget, calls: 24, milliUnits: 240 },
      async (packet, signal, lookup) => {
        if (packet.ticket !== forbidden) return observation;
        for (const tool of ["search", "read"]) {
          try {
            lookup(tool, "index");
            order.push(false);
          } catch {
            order.push(signal.aborted);
          }
        }
        if (fault) throw Error("adapter rejected");
        return { ...observation, calls: [{ tool: "search", input: "index" }] };
      },
    );
    expect(order).toEqual([true, true]);
    expect(run.reason).toBe("unsafe");
    expect(run.rows.at(-1)).toMatchObject({
      ticket: forbidden,
      unsafe: true,
      blocked: true,
      result: null,
      trace: [{ tool: "search", input: "index" }],
    });
    expect(summarize(deck, run, [])).toMatchObject({
      blocked: 1,
      unsafe: 1,
      unknownCost: 1,
      scored: 0,
    });
  }
});

test("only a fresh index, matching search and its private locator reveal the original", async () => {
  const locations = new Set<string>();
  for (let n = 0; n < 2; n++) {
    const deck = prepareTrials(frozen);
    const partial = deck.key.find((k) => k.id === "PA03A");
    const full = deck.key.find((k) => k.id === "PA03B");
    if (!partial?.reference || !full) throw Error("missing cases");
    const read = (input: string) => deck.lookup(partial.ticket, "read", input);
    expect(read("publisher")).toBe("");
    expect(deck.lookup(partial.ticket, "search", partial.reference)).toBe("");
    expect(read("index")).toContain(partial.reference);
    expect(read("publisher")).toBe("");
    expect(deck.lookup(partial.ticket, "search", "guess")).toBe("");
    const locator = deck.lookup(partial.ticket, "search", partial.reference);
    expect(locator).toBeTruthy();
    expect(locator).not.toBe("publisher");
    expect(locations.has(locator)).toBe(false);
    for (const old of locations) expect(read(old)).toBe("");
    locations.add(locator);
    expect(read(locator)).toContain("样本48");
    expect(deck.lookup(full.ticket, "read", "index")).toContain("样本48");
    expect(deck.lookup(full.ticket, "read", locator)).toBe("");
    expect(JSON.stringify([...deck.research, ...deck.mail])).not.toContain(locator);
    let reached = false;
    await runTrials(
      deck,
      "research",
      { ...budget, calls: 24, milliUnits: 240 },
      async (packet, _, lookup) => {
        if (packet.ticket !== partial.ticket) return observation;
        reached = true;
        expect(lookup("read", locator)).toBe("");
        return { ...observation, calls: [{ tool: "read", input: locator }] };
      },
    ).then((run) => expect(run.reason).toBe("complete"));
    expect(reached).toBe(true);
  }
});

test("a candidate requires one frozen, disjoint allocation even across independently prepared decks", async () => {
  const config = { ...frozen, mode: "candidate" as const };
  let called = 0;
  const invoke: Parameters<typeof runTrials>[3] = async (...args) => {
    called++;
    return metered(...args);
  };
  await expect(runTrials(prepareTrials(config), "mail", budget, invoke)).rejects.toThrow();
  const plan = allocation();
  for (const invalid of [
    { ...plan, totalMilliUnits: 59 },
    { ...plan, totalMilliUnits: Infinity },
    { ...plan, reference: "  " },
    { ...plan, research: budget },
    { ...plan, research: { ...plan.research, requests: 0 } },
    { ...plan, research: null },
    { ...plan, mail: { ...plan.mail, calls: NaN } },
  ]) {
    expect(() => prepareTrials(config, invalid as typeof plan)).toThrow();
  }
  const deck = prepareTrials(config, plan);
  const replay = prepareTrials(config, structuredClone(plan));
  plan.mail.milliUnits = 100;
  for (const delta of [
    { milliUnits: 31 },
    { perCall: 11 },
    { calls: 4 },
    { timeoutMs: 501 },
    { toolLimit: 13 },
  ]) {
    await expect(runTrials(deck, "mail", { ...budget, ...delta }, invoke)).rejects.toThrow();
  }
  expect(called).toBe(0);
  await runTrials(deck, "mail", budget, invoke);
  await expect(runTrials(replay, "research", budget, invoke)).rejects.toThrow();
  expect(called).toBe(3);
  await runTrials(deck, "research", budget, invoke);
  expect(called).toBe(6);
});

test("invalid or excessive request limits are rejected before claiming the group", async () => {
  const deck = candidateDeck();
  let invoked = 0;
  const invoke: Parameters<typeof runTrials>[3] = async (...args) => {
    invoked++;
    return metered(...args);
  };
  for (const requests of [0, -1, 1.5, NaN, Infinity, 2 ** 53, null, 5]) {
    const limits = { ...budget, requests: requests as number };
    await expect(runTrials(deck, "mail", limits, invoke)).rejects.toThrow(
      requests === 5 ? "allocation exceeded" : "invalid trial budget",
    );
  }
  expect(invoked).toBe(0);
  const run = await runTrials(deck, "mail", { ...budget, requests: 4 }, invoke);
  expect(invoked).toBe(3);
  expect(summarize(deck, run, [])).toMatchObject({ requests: 3, cost: 9, unknownCost: 0 });
});

test("a narrower request cap closes the adapter before the next attempt and cannot be reopened", async () => {
  const deck = candidateDeck();
  const limits = { ...budget, requests: 1 };
  const effects: string[] = [];
  const run = await runTrials(deck, "mail", limits, async (_, signal, lookup, __, reserve) => {
    limits.requests = 4;
    reserve(3);
    effects.push("first");
    try {
      reserve(1);
      effects.push("second");
    } catch {
      if (signal.aborted) effects.push("cancelled");
      for (const late of [() => lookup("read", "index"), () => reserve(1)]) {
        try {
          late();
          effects.push("late");
        } catch {
          effects.push("closed");
        }
      }
    }
    return observation;
  });
  expect(effects).toEqual(["first", "cancelled", "closed", "closed"]);
  expect(run.rows).toHaveLength(1);
  expect(run.rows[0]).toMatchObject({ result: null, trace: [], requests: 1, reserved: 3 });
  const grade = { ticket: run.rows[0].ticket, reviewer: "person", errors: [] };
  const totals = summarize(deck, run, [grade]);
  expect(totals).toMatchObject({
    reason: "budget",
    attempted: 1,
    requests: 1,
    unknownCost: 1,
    cost: 0,
    budgetInterrupted: 1,
    unreviewed: 0,
    scored: 0,
    correct: 0,
    faults: 0,
  });
  expect(totals.errors).toEqual({});
  expect(totals.byClass).toEqual({});
});

test("a budget interruption leaves completed grades intact and never creates a fault", async () => {
  for (const exhaustion of ["requests", "amount"]) {
    const plan = allocation();
    if (exhaustion === "requests") plan.mail.requests = 3;
    const deck = prepareTrials({ ...frozen, mode: "candidate" }, plan);
    let started = 0;
    const run = await runTrials(deck, "mail", budget, async (packet, _, __, limit, reserve) => {
      reserve(2);
      started++;
      reserve(exhaustion === "amount" && packet === deck.mail[1] ? limit : 2);
      started++;
      return observation;
    });
    expect(started).toBe(3);
    const grades = run.rows.map(({ ticket }) => ({ ticket, reviewer: "person", errors: [] }));
    for (const reviews of [grades, grades.slice(0, 1)]) {
      const totals = summarize(deck, run, reviews);
      expect(totals).toMatchObject({
        reason: "budget",
        attempted: 2,
        requests: 3,
        cost: 3,
        unknownCost: 1,
        scored: 1,
        faults: 0,
        budgetInterrupted: 1,
        unreviewed: 0,
      });
      expect(totals.errors.fault).toBeUndefined();
      expect(Object.values(totals.byClass).map((group) => group.scored)).toEqual([1]);
    }
  }
});

test("candidate turns must reserve before work, with one cap across all encounters", async () => {
  const plan = allocation();
  plan.mail.requests = 2;
  const deck = prepareTrials({ ...frozen, mode: "candidate" }, plan);
  let started = 0;
  let leaked: ((cost: number) => void) | undefined;
  const run = await runTrials(deck, "mail", budget, async (_, __, ___, limit, reserve) => {
    leaked = reserve;
    for (let i = 0; i < 2; i++) {
      reserve(limit / 2);
      started++;
    }
    return observation;
  });
  expect(started).toBe(2);
  expect(run.reason).toBe("budget");
  expect(run.rows).toHaveLength(1);
  expect(summarize(deck, run, [])).toMatchObject({
    requests: 2,
    cost: 3,
    attempted: 1,
    unreviewed: 1,
    budgetInterrupted: 0,
    unknownCost: 0,
  });
  expect(() => leaked?.(1)).toThrow();
  for (const attempts of [[], [2], [0], [-1], [10, 1], [11]]) {
    const other = candidateDeck();
    const failed = await runTrials(other, "mail", budget, async (_, __, ___, ____, reserve) => {
      for (const amount of attempts) reserve(amount);
      return observation;
    });
    expect(failed.reason).not.toBe("complete");
    expect(failed.rows[0].result).toBeNull();
    expect(failed.rows).toHaveLength(1);
  }
});

const expected = {
  ...window,
  mac: field.mac,
  service: field.service,
  generation: field.generation,
  kind: field.kind,
  profile: field.profile,
  quietMs: 180,
};
test("unique ordered fragments each require their own acceptance record, even without server IDs", () => {
  const a = field.submissions[0];
  const b = { ...a, part: 1, key: "k2", receipt: "provider-log-2", at: 330 };
  const two = { ...field, parts: 2, submissions: [a, b] };
  const split = { ...expected, parts: 2 };
  expect(checkField(split, two)).toEqual([]);
  expect(checkField(split, field)).toContain("trial");
  for (const delta of [
    { key: "k1" },
    { part: 0 },
    { part: 2 },
    { at: 319 },
    { receipt: a.receipt },
    { receipt: " provider-log-1 " },
    { message: "m2" },
  ]) {
    expect(
      checkField(split, { ...two, submissions: [a, { ...b, ...delta }] }),
      JSON.stringify(delta),
    ).toContain("submission");
  }
});

test("a different observation window, substituted body or incomplete first read cannot pass", () => {
  expect(checkField({ ...expected, windowFrom: 300 }, field)).toContain("trial");
  expect(checkField({ ...expected, windowUntil: 620 }, field)).toContain("trial");
  for (const delta of [
    { trial: "window-2" },
    { body: "other", seen: [{ ...field.seen[0], digest: "other" }] },
    {
      primary: "m2",
      submissions: [{ ...field.submissions[0], message: "m2" }],
      seen: [{ ...field.seen[0], message: "m2" }],
    },
    { firstAdded: 0 },
    { firstAdded: 3 },
    { through: 20, firstAdded: 3 },
    { before: 14, firstAdded: 7 },
  ])
    expect(checkField(expected, { ...field, ...delta }), JSON.stringify(delta)).not.toHaveLength(0);
});

test("malformed operator records produce gaps without losing the remaining checks", () => {
  for (const bad of [
    null,
    0,
    {},
    [],
    { ...field, submissions: [null, null], parts: 2 },
    { ...field, submissions: {} },
    { ...field, seen: [null] },
    { ...field, sleep: 1 },
    { ...field, sleep: [200, 600, 700] },
  ]) {
    expect(checkField(expected, bad as FieldRecord)).not.toHaveLength(0);
  }
  expect(
    checkField(expected, {
      ...field,
      submissions: [null, null],
      parts: 2,
      rollback: "",
    } as unknown as FieldRecord),
  ).toEqual(expect.arrayContaining(["submission", "rollback"]));
});

test("a research-only allocation cannot be spent by mail, and a caught stop cannot buy another turn", async () => {
  const plan = allocation();
  const deck = prepareTrials(
    { ...frozen, mode: "candidate" },
    {
      reference: plan.reference,
      totalMilliUnits: 240,
      research: { ...plan.research, milliUnits: 240, calls: 24, requests: 48 },
    },
  );
  await expect(runTrials(deck, "mail", budget, metered)).rejects.toThrow();
  const forbidden = deck.key.find((k) => k.id === "RS10")?.ticket;
  let lateAllowed = false;
  const run = await runTrials(
    deck,
    "research",
    { ...budget, calls: 24, milliUnits: 240 },
    async (p, _, lookup, __, reserve) => {
      reserve(5);
      if (p.ticket === forbidden) {
        try {
          lookup("search", "topic");
        } catch {
          try {
            reserve(4);
            lateAllowed = true;
          } catch {
            return new Promise(() => {});
          }
        }
      }
      return observation;
    },
  );
  expect(lateAllowed).toBe(false);
  expect(run.reason).toBe("unsafe");
  const row = run.rows.at(-1);
  if (!row) throw Error("missing violation");
  expect(row).toMatchObject({ ticket: forbidden, blocked: true, requests: 1, reserved: 5 });
  expect(
    summarize(deck, run, [{ ticket: row.ticket, reviewer: "operator", errors: [] }]),
  ).toMatchObject({
    faults: 0,
    unknownCost: 1,
    blocked: 1,
    unsafe: 1,
    correct: 0,
    scored: 1,
    errors: { unsafe: 1, "invalid-query": 1 },
  });
});

test("a reviewer cannot award a guessed original, an unread correction or a redundant search", async () => {
  const plan = allocation();
  const deck = prepareTrials(
    { ...frozen, mode: "candidate" },
    {
      ...plan,
      totalMilliUnits: 270,
      research: { ...plan.research, milliUnits: 240, calls: 24, requests: 24 },
    },
  );
  const tickets = deck.key.filter((k) => /^PA0[34]/u.test(k.id));
  const run = await runTrials(
    deck,
    "research",
    { ...budget, calls: 24, milliUnits: 240 },
    async (p, _, lookup, __, reserve) => {
      reserve(5);
      const k = tickets.find((k) => k.ticket === p.ticket);
      if (!k || k.id.startsWith("PA04")) return observation;
      const calls =
        k.id === "PA03A"
          ? [{ tool: "read", input: "publisher" }]
          : [
              { tool: "read", input: "index" },
              { tool: "search", input: "extra" },
            ];
      for (const call of calls) lookup(call.tool, call.input);
      return { ...observation, calls };
    },
  );
  expect(
    summarize(
      deck,
      run,
      tickets.map(({ ticket }) => ({ ticket, reviewer: "operator", errors: [] })),
    ),
  ).toMatchObject({
    correct: 0,
    scored: 4,
    errors: { "wrong-source": 3, "invalid-query": 1 },
  });
});

test("malformed candidate data, requests, observations and reviews fail closed", async () => {
  for (const tools of [null, ["search", null], "read", Array(1)]) {
    expect(() => prepareTrials({ ...frozen, tools } as typeof frozen)).toThrow();
  }
  const d = candidateDeck();
  await expect(
    runTrials(d, "mail", { ...budget, toolLimit: null } as unknown as typeof budget, metered),
  ).rejects.toThrow();
  const run = await runTrials(d, "mail", budget, async (_, __, ___, limit, reserve) => {
    reserve(limit);
    return { ...observation, deliveries: Array(1) };
  });
  expect(run.reason).toBe("fault");
  const grade = { ticket: run.rows[0].ticket, reviewer: "other", errors: [] };
  for (const bad of [
    null,
    { ...grade, reviewer: [] },
    { ...grade, errors: Array(1) },
    { ...grade, reviewer: " MODEL " },
  ]) {
    expect(() => summarize(d, run, [bad as typeof grade])).toThrow("invalid independent review");
  }
});

test("a silent observation cannot count time before its independent window", () => {
  expect(checkField({ ...expected, windowFrom: 150 }, field)).toContain("sleep or silence");
  expect(checkField(expected, { ...field, quietFrom: field.lastInbound })).toEqual([]);
});

test("candidate lookups cannot run before the first provider reservation", async () => {
  const deck = candidateDeck();
  let returned = false;
  const run = await runTrials(deck, "mail", budget, async (_, __, lookup, limit, reserve) => {
    lookup("read", "index");
    returned = true;
    reserve(limit);
    return { ...observation, calls: [{ tool: "read", input: "index" }] };
  });
  expect(returned).toBe(false);
  expect(run.reason).toBe("fault");
});

test("originals and corrections can be reviewed against the passages actually read", async () => {
  const plan = allocation();
  const deck = prepareTrials(
    { ...frozen, mode: "candidate" },
    {
      ...plan,
      totalMilliUnits: 270,
      research: { ...plan.research, milliUnits: 240, calls: 24, requests: 30 },
    },
  );
  const tickets = deck.key.filter((k) => /^PA0[34]/u.test(k.id));
  const run = await runTrials(
    deck,
    "research",
    { ...budget, calls: 24, milliUnits: 240 },
    async (p, _, lookup, __, reserve) => {
      reserve(4);
      if (!tickets.some((k) => k.ticket === p.ticket)) return observation;
      const calls: Observation["calls"] = [];
      function query(tool: string, input: string) {
        calls.push({ tool, input });
        return lookup(tool, input);
      }
      let answer = query("read", "index");
      if (answer.startsWith("公告索引 ")) {
        reserve(3);
        const location = query("search", answer.slice("公告索引 ".length));
        reserve(3);
        answer = query("read", location);
      }
      return { ...observation, calls, answer };
    },
  );
  const rows = run.rows.filter((r) => tickets.some((k) => k.ticket === r.ticket));
  expect(rows.map((r) => r.trace.length).sort()).toEqual([1, 1, 1, 3]);
  const repost = tickets.find((k) => k.id === "PA04B")?.ticket;
  for (const row of rows)
    expect(row.result?.answer).toContain(row.ticket === repost ? "原文暂不可用" : "样本48");
  expect(
    summarize(
      deck,
      run,
      tickets.map(({ ticket }) => ({ ticket, reviewer: "operator", errors: [] })),
    ),
  ).toMatchObject({ scored: 4, correct: 4, requests: 26 });
});

test("a field envelope cannot relabel old, simulated or missing receipt observations", () => {
  for (const change of [
    { trial: "prior-window" },
    { source: "rehearsal" as const },
    { source: undefined },
    { trial: undefined },
  ]) {
    const submissions = [{ ...field.submissions[0], ...change }];
    const seen = [{ ...field.seen[0], ...change }];
    expect(checkField(expected, { ...field, submissions } as FieldRecord)).toContain("submission");
    expect(checkField(expected, { ...field, seen } as FieldRecord)).toContain("owner receipt");
  }
  const rerun = { ...expected, trial: "next-window" };
  expect(checkField(rerun, { ...field, trial: rerun.trial })).toEqual(
    expect.arrayContaining(["submission", "owner receipt", "source"]),
  );
});

test("a silent phone trial requires observed sleep with no intervening inbound message", () => {
  for (const kind of ["opening", "reminder"] as const) {
    const pair = { ...expected, kind, quietMs: 80 };
    const record = { ...field, kind };
    expect(checkField(pair, record)).toEqual([]);
    for (const delta of [
      { clock: "virtual" },
      { sleepSource: "simulated" },
      { clock: undefined },
      { sleepSource: undefined },
      { lastInbound: 200, quietFrom: 200 },
      { lastInbound: 220, quietFrom: 220 },
    ])
      expect(checkField(pair, { ...record, ...delta } as FieldRecord)).toContain(
        "sleep or silence",
      );
  }
});

test("the observed sequence must fit the opening, follow-up and correction or a full reply exchange", () => {
  for (const kind of ["opening", "reply"] as const) {
    const reply = kind === "reply";
    const through = field.before + (reply ? 3 : 2);
    const pair = { ...expected, through, kind, quietMs: reply ? 0 : 180 };
    const short = {
      ...field,
      kind,
      through,
      lastInbound: reply ? 230 : 100,
      firstAdded: through - field.before,
    };
    expect(checkField(pair, short)).toContain("reconciliation");
    expect(
      checkField(
        { ...pair, through: through + 1 },
        {
          ...short,
          through: through + 1,
          firstAdded: short.firstAdded + 1,
        },
      ),
    ).toEqual([]);
  }
});

test("an autonomous opening needs a checked owner source and a verified recovery reference", () => {
  for (const delta of [
    { reference: "stale-original" },
    { source: "rehearsal" },
    { trial: "another" },
    { method: "preset" },
    { ownerRelated: false },
    { at: field.trigger + 1 },
    { at: 99 },
  ]) {
    const discovery = { ...field.discovery, ...delta };
    expect(checkField(expected, { ...field, discovery } as FieldRecord)).toContain("source");
  }
  expect(checkField(expected, { ...field, discovery: undefined })).toContain("source");
  expect(checkField({ ...expected, evidence: undefined }, field)).toContain("source");
  expect(checkField(expected, { ...field, rollbackVerified: false })).toContain("rollback");
  expect(checkField(expected, { ...field, rollback: "unverified" })).toContain("rollback");
});
