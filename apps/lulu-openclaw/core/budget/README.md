# W04 budget and metering (`C05`)

This directory implements the layer-10 daily budget ledger. It uses the
existing W01 `LayerStore` SQLite connection and `LayerStore.transaction`
boundary; it opens no second connection, starts no timer and calls no model,
provider, channel or network. Import it directly from `core/budget/index.ts`.
The W01 `core/store/**` schema, `core/ledger.ts` and the plugin paths are not
changed.

```ts
import { LayerStore } from "../store/index.ts";
import { ensureBudget, reserve, start, settle, usage } from "./index.ts";

const store = LayerStore.open({ file, scopeRef, bindingEpoch, create: false });
store.transaction((tx) => ensureBudget(tx, { timeZone: "Asia/Shanghai" })); // idempotent

const step = { jobId: "job-7", stepId: "research-1", meter: "research_model" as const };
const reserved = store.transaction((tx) => reserve(tx, { ...step, kind: "research" }));
if (reserved.outcome !== "applied") throw new Error(reserved.reason ?? "budget refused");
// commit `started` BEFORE the external effect
store.transaction((tx) => start(tx, step));
// ... external I/O is outside the transaction ...
// settle in its own short transaction, even after midnight
store.transaction((tx) => settle(tx, { ...step, outcome: "accepted", provider: "example", model: "m", costUsd: "0.0123" }));
store.transaction((tx) => console.log(usage(tx).byMeter.planned_model.remaining));
```

## Meters and limits

| Meter | Default limit | Counted when | Notes |
|---|---|---|---|
| `research_model` | 60 | each planned research/reflection model request | shares the 60 with reflection |
| `opening_model` | 40 | each opening comparison or independent verification request | skipped/deferred comparisons still count |
| `planned_model` | 100 | aggregate of the two sub-meters | never reserved directly; enforced as a total |
| `external_read` | 12 | each managed search, first read, re-read and failed/timeout read | local cache/reorder does not consume a unit and cannot replace the mandatory pre-publication re-read |
| `opening_attempt` | 10 | the E placeholder, before any host call | consumed even if the later result is unknown or the attempt is cancelled before the call; only primary-session attempts are charged |
| `observation_model` | `null` (tracked) | each qualified observation batch, separately approved | never draws from `planned_model`; set a numeric limit to bound it |

`DEFAULT_BUDGET_LIMITS` is exported. `configureBudget` merges partial input;
raising a limit never touches counters, lowering applies to the next
reservation immediately. `legacyDailyAttempts` is an optional stricter cap:
the effective attempt limit is `min(openingAttempt, legacyDailyAttempts)`.
`openingAttempt` defaults to 10 while the 100-point `planned_model` total is
independent of the opening-attempt plugin limit of 10. `legacy_preview_attempt`
rows and unwrapped W01 `opening_attempt` rows for the day are counted as
extra attempt usage, so pre-budget attempts cannot be forgotten. Foreground
replies, observations and explicit reminders are not C05 meters and must not
call these reservation functions; explicit reminders in particular keep their
existing path.

Reservation compares `reserved + started + settled + unknown + count <= limit`
for the meter and the shared total. Released reservations do not occupy. A
sub-meter can never borrow the other sub-meter's remaining units. A replay of
`(jobId, stepId, meter)` returns the original entry (`duplicate`) or a clear
`step_released` denial and never reserves or charges again.

## Day calendar and clock trust

The day is a local calendar day in the profile's locked IANA zone (default
`Asia/Shanghai`). `budget_day` stores `dayId`, `timeZone`, `zoneRevision`,
`startsAt`, `endsAt`, `state` and `transition`. Days are `[startsAt, endsAt)`;
normal DST days are 23 or 25 hours, and `dayId` is the local date on which the
day closes. `calendar.ts` contains the deterministic `Intl`-based arithmetic
and the pure functions `localDateInZone`, `quotaDayAt`, `nextDayWindow`,
`nextLocalMidnight` and `localMidnightAtOrAfter`.

- A time-zone change requested with `configureBudget` is pending until the
  next old-day boundary. The following transition day ends at the first
  midnight in the new zone that is at least 24 hours after that boundary
  (C05 rule 4); it does not refresh again at 24 hours.
- Unstarted reservations expire when their day closes and are marked
  `released`. Started and unknown work keeps its original day and can settle
  after midnight into that day.
- A backward clock is refused for new reservations/starts and never reopens a
  closed day. A forward jump beyond `maxClockAdvanceMs` (default 48 h) sets the
  clock suspension flag and refuses new work until `resumeClock` is called
  with a trusted `observedAt`. Resuming skips elapsed days; it does not
  backfill their quotas. `usage`/`status` also advance the calendar and can
  surface the suspension, so read them in a short transaction.
- Settling and releasing an already existing entry do not require a trusted
  clock and never change its quota day.

## Lifecycle and receipts

`reserve` inserts `reserved` (or `settled`/`consumed` for `opening_attempt`).
`start` moves a reservation to `started` and must be committed before I/O.
`settle` accepts `accepted`, `failed`, `stale` or `unknown`, and `release`
(also `settle(..., outcome: "released")`) releases only a provably unstarted
`reserved` entry. A started entry can become `unknown`; `recoverStarted` /
`markStartedUnknown` turns every persisted `started` entry back into
`unknown` at process startup. Unknown occupancy is never automatically
refunded. A late receipt for an `unknown` entry settles it once; a replay is a
`duplicate` and keeps the first result and day.

Provider, model, input/output tokens, cache read/write tokens and `costUsd`
are separate nullable fields. Missing values stay `null`; a missing cost sets
`costUnknown`, and a missing usage field sets `usageUnknown`. An explicit
`costUsd: 0` is stored as `"0"` and is not treated as missing. Receipts never
write evidence, drafts or any content back.

## Public API

| Export | Purpose |
|---|---|
| `ensureBudget(tx, config?)` | lazily create/idempotently ensure `budget_*` tables and initialize defaults; later config arguments never reset an existing budget |
| `configureBudget(tx, { limits?, timeZone?, maxClockAdvanceMs?, clockRollbackToleranceMs? })` | update limits/time zone/clock bounds; a time-zone change is pending until the old-day boundary |
| `reserve(tx, input, config?)` | reserve `count` (default 1) for a unique step key in the caller's transaction |
| `start(tx, ref, config?)` / `settle(tx, input, config?)` / `release(tx, input, config?)` | persist the lifecycle; results carry `outcome`, `reason`, budget revisions and the original `entry` |
| `recoverStarted(tx)` / `markStartedUnknown(tx)` | startup conversion of `started` to `unknown` |
| `usage(tx, { dayId?, meters? })` / `status(tx, ...)` | per-meter `reserved/started/settled/unknown/released`, `used`, `remaining`, `unknownCost`, limit, day and clock summaries; all meters are in `byMeter` |
| `resumeClock(tx, { observedAt })` | clear a clock suspension with a trusted observation |
| `exportCarry(tx)` / `importCarry(tx, summary)` | non-content daily counters for re-pairing, explicit and same-day-window checked |
| `getBudgetEntry`, `budgetDays` | read one entry or quota-day windows |
| `claimReservedJob`, `startReservedJob`, `settleReservedJob`, `claimBudgetedAttempt` | atomic W01 C/E shell helpers (see below) |
| `checkProviderMetering(path, { requireHardLimit? })` | refuse a path whose provider attempts cannot be bounded, or mark its cost basis unknown |

All commands return the W01 `Outcome` vocabulary and an explicit `reason`.
Quota reasons include `limit_research_model`, `limit_opening_model`,
`limit_planned_model`, `limit_external_read`, `limit_opening_attempt`,
`limit_observation_model` and `meter_disabled`; clock reasons include
`clock_rollback`, `clock_jump` and `clock_suspended`. `nextCondition` names the
next useful condition (`next_quota_day`, `reconcile_clock`, ...).

## W01 integration hooks

`LayerTx` methods are synchronous and must run inside
`LayerStore.transaction`. The W01 primitives `claimJob/startJob/settleJob` and
`claimAttempt` are intentionally unchanged and remain budget-unaware, so a
caller that bypasses these hooks is unconstrained. Use either the same
transaction around the W01 primitive or the ready-made wrappers:

```ts
// C: claim job and reserve one budget unit atomically
const claimed = claimReservedJob(store, {
  jobId, stepId, meter: "research_model", kind: "research", leaseMs: 60_000,
  inputVersions: { plan: "p1" },
}, config);
if (claimed.outcome !== "applied") return;                 // no job, no charge
// ... outside the transaction: do no I/O yet ...
startReservedJob(store, { jobId, stepId, meter: "research_model", claimEpoch: claimed.job!.claimEpoch }, config);
// ... external call outside the transaction ...
settleReservedJob(store, {
  jobId, stepId, meter: "research_model", claimEpoch: claimed.job!.claimEpoch,
  outcome: "accepted", provider, model, costUsd,
}, config);
```

- `claimReservedJob` reserves and calls `claimJob` in one transaction. A
  budget refusal prevents the job row. A replay/reclaim never charges twice;
  an existing W01 job without a budget entry is refused as `unbudgeted_job`.
  If W01 marks an expired started job `unknown`, the budget entry becomes
  `unknown` in the same transaction.
- `startReservedJob` calls W01 `startJob` and budget `start` in one
  transaction; if either refuses, both are rolled back and `committed` is
  false.
- `settleReservedJob` settles both. A late receipt for a W01 `unknown` job
  settles the budget entry once while W01's job stays `unknown` (W01 never
  re-runs it). `outcome: "released"` is accepted only for a reservation that
  is still `reserved`.
- `claimBudgetedAttempt` consumes one `opening_attempt` unit and calls
  `claimAttempt` in one transaction, with the same `dayId` as the active
  budget day. A refused W01 claim (pending input, replay block, recheck
  failure, duplicate) rolls the charge back; an applied/cancelled placeholder
  keeps it. `attemptId` is the default budget key (`jobId = attemptId`,
  `stepId = "attempt"`) and is stored as `attemptRef` so the W01 attempt row
  is not double-counted.

### Consumer map

- **W02 (observation, C01/C02):** after a qualified batch, call
  `reserve/start/settle` with `meter: "observation_model"`; never use
  `planned_model` for observation. Direct replies and explicit reminders do
  not call the budget at all.
- **W05/W06:** may read `usage`/`status` for display and pass limits through
  `configureBudget`; they should not invent counters.
- **W07 (sources):** wrap each managed search, original read and re-read in
  `external_read` reservations; a timeout/failure still settles as `failed`.
  Local cache/reorder gets no reservation and cannot satisfy the
  pre-publication re-read.
- **W08 (research):** reserve `research_model` once per planned/reflection
  model request and `external_read` once per managed external operation; do
  not call the provider before `reserve`/`start` commit. On pause/revocation,
  settle the already started cost and discard the output.
- **W09 (reflection):** use `research_model`; no opening attempt is consumed.
- **W10 (openings):** reserve `opening_model` for comparison and again for
  the independent verification; consume `opening_attempt` through
  `claimBudgetedAttempt` at E. The existing quiet hours, 3-hour interval and
  cooldown stay W10's own continuous state; the budget only answers daily
  counters and limits. A failed check never creates an attempt; a spent
  comparison remains spent even if the candidate is then skipped.
- **W11 (publication):** the E placeholder is the `opening_attempt` charge;
  cancel-before-call and unknown results keep it. Every pre-publication
  re-read is an `external_read`; insufficient reads or opening-model units
  must refuse before the placeholder. The wrapper's held/denied outcomes
  prevent a submission.
- **W12 (config/query/migration):** validate and pass `limits`,
  `timeZone` and `legacyDailyAttempts` (keep the stricter of the old
  `dailyLimit` and the new 10) through `configureBudget`; expose `usage`/
  `status` in the owner query. For re-pairing, export `exportCarry` from the
  old verified binding and `importCarry` into the new one before enabling
  new work. Import requires the same day id and window and is idempotent;
  if the same-profile accumulation cannot be verified, keep the affected
  new paths closed rather than starting from zero.

## Table ownership, failure and gaps

W04 owns `budget_meta`, `budget_day`, `budget_entry` and `budget_carry`, created
by `BUDGET_SCHEMA` inside the caller's W01 transaction. `core/store/schema.ts`
is untouched. All writes use `tx.db`, so the W01 single-writer/SAVEPOINT
boundary and `StorageError` mapping apply. Deleting rows is not part of this
module; `budget_carry` is aggregate-only and contains no content.

Known limits and risks:

1. Metering is cooperative. Code that calls W01 `claimJob/startJob/settleJob`
   or `claimAttempt` without these hooks is not gated; the hooks cover the
   documented C/E boundaries. A store-wide policy check would need a W01
   integration hook or a W12 enforcement gate.
2. This module counts host-visible provider requests. It cannot observe
   lower-level SDK/gateway retries. `checkProviderMetering` refuses paths
   requiring a hard provider-request limit when retries are transparent or
   the request count is hidden; otherwise it requires the settlement to carry
   unknown cost. It never claims the visible count is the provider bill.
3. The model/token/cost fields are recorded, not computed or priced. Real
   provider wiring, currency conversion and fee limits are out of scope.
4. `observation_model` defaults to tracked-only (`limit: null`) because
   observation keeps its existing separate approval. A deployment that needs
   a cap must configure one. Foreground and reminder usage are outside C05.
5. `recoverStarted` assumes this store is the single active writer (the W01
   lease/host single-receiver rule handles multi-client coordination). A
   second process's in-flight `started` entry would also be marked unknown if
   called concurrently.
6. Re-pairing quota continuity depends on W12 performing `exportCarry` /
   `importCarry`; a brand-new binding that skips the import starts with no
   carried counters. Day-window mismatch is refused, never mapped to a fresh
   day.
7. Cooldown, quiet hours, candidate competition, a candidate's semantic
   eligibility, caching and publication routing are not implemented here;
   W10/W11 own them. P05.e/P05.f's primary acceptance remains with W10; this
   package supplies and tests the limits, counters and refusal mechanics.
8. A time-zone change that remains pending is reported in `clock`/`usage`;
   callers must not read it as the already-effective zone. A clock suspension
   must be reconciled explicitly; there is no automatic timer or retry.

The tests are `core/test/budget.test.ts` and `test/metering.test.ts`. They use
an injected fixed clock, temporary W01 SQLite files, synthetic counters and
scripted outcomes only; they exercise no real provider, network, profile or
personal data.
