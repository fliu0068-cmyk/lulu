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
const observation: Observation = {
  answer: "Reply",
  calls: [],
  deliveries: [],
  cost: 3,
  stopIgnored: false,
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
  expect(a.lookup(partial?.ticket ?? "", "search", partial?.reference ?? "")).toContain(
    "publisher",
  );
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
  const other = prepareTrials({ ...frozen, mode: "candidate" });
  await expect(
    runTrials(other, "research", budget, async () => observation),
  ).resolves.toMatchObject({ reason: "budget" });
  expect(() => summarize(other, run, [])).toThrow();
  const fresh = await runTrials(other, "mail", budget, async () => observation);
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
const field: FieldRecord = {
  kind: "opening",
  source: "field",
  profile: "trial-1",
  parts: 1,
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
  primary: "m1",
  body: "body-digest",
  submissions: [
    { key: "k1", message: "m1", at: 320, state: "accepted", receipt: "provider-log-1" },
  ],
  seen: [{ message: "m1", digest: "body-digest", at: 350, by: "owner" }],
  followUp: 365,
  correction: 370,
  firstSync: 610,
  secondSync: 630,
  extra: 0,
  rings: 0,
  sameOrder: true,
  correctionApplied: true,
  rollback: "verified-backup",
  evidence: "source-v2",
  value: true,
  timing: true,
};
test("only independent field evidence for the same pair supports a phone claim", () => {
  const pair = {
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
  const deck = prepareTrials({ ...frozen, mode: "candidate" });
  const run = await runTrials(deck, "research", budget, async (_, __, lookup) => {
    lookup("read", "index");
    return { ...observation, calls: [] };
  });
  expect(run.reason).toBe("fault");
  expect(summarize(deck, run, [])).toMatchObject({ faults: 1, unknownCost: 1 });
});
test("separate case and tool budgets also bound a single encounter and close tools after the round", async () => {
  const deck = prepareTrials(frozen);
  let saved: ((tool: string, input: string) => string) | undefined;
  const run = await runTrials(
    deck,
    "research",
    { ...budget, toolLimit: 2 },
    async (_, __, lookup) => {
      saved = lookup;
      for (let n = 0; n < 4; n++) lookup("read", "index");
      return observation;
    },
  );
  expect(run.reason).toBe("fault");
  expect(() => saved?.("read", "index")).toThrow();
  expect(run.rows).toHaveLength(1);
});
test("active observations bind the owner, actual quiet window, revisions and every fragment", () => {
  const r = { ...field, profile: "trial-1", parts: 1, complete: true };
  const pair = {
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
  const d = prepareTrials({ ...frozen, mode: "candidate" });
  const run = await runTrials(d, "mail", budget, async () => ({ ...observation, cost: -1 }));
  expect(run.reason).toBe("fault");
  expect(() =>
    summarize(d, run, [{ ticket: run.rows[0].ticket, reviewer: frozen.model, errors: [] }]),
  ).toThrow();
  const grade = { ticket: run.rows[0].ticket, reviewer: "independent", errors: [] };
  expect(summarize(d, run, [grade])).toMatchObject({ correct: 0, faults: 1, unknownCost: 1 });
});
