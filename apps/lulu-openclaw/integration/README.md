# Isolated integration harnesses (W13)

All harnesses use only the locked OpenClaw `2026.12.23` host, the installed
Tencent bridge `2.4.10` where a WeChat input fixture is needed, a synthetic
OpenAI-compatible provider on `127.0.0.1`, and temporary profile directories.
No real WeChat, phone, personal profile, paid model or external target is
used. Every harness removes its temporary directory.

| Entry | What it proves | Notes |
|---|---|---|
| `gateway.test.mjs` | Preview baseline: direct answer, tool round trip, notes, reminder tool, device offline/online, 503/overflow, one assistant opening and next-turn reference. | `npm --prefix apps/lulu-openclaw run test:gateway` with `LULU_TEST_SEARCH_PLUGIN` pointing at the installed plugin. |
| `profile.test.mjs` | Profile generator / launch checks (with `apps/lulu-weixin` tests). | `node --test apps/lulu-weixin/test/*.test.mjs apps/lulu-openclaw/integration/profile.test.mjs` |
| `weixin-replay.mjs` | 17 offline WeChat replay scenarios (duplicate id, wrong sender/account, background, mapping losses). | `networkAttempts:0`. |
| `layer10-e2.test.mjs` | W13 E2: P01.a all layer-10 switches off (direct/tool/note/reminder/device, zero observation), P01.c latency (preview / all-off / observation-on with 5 s background delay, 3 warmups + 30 interleaved samples), P12.d marker scan (host log + all Lulu-owned store files), J1 steps 1–2 (one `别了` ambiguity → A-only hold + one question, crash and restart preserved), J1 step 3 (test clock: R at 10:05 once + 10:30 W10 comparison skip with preset grants). | `node --test apps/lulu-openclaw/integration/layer10-e2.test.mjs` (about 3–4 min). |
| `fixture.mjs` | Local synthetic provider shared by the harnesses. `plan.observeDelayMs` / `plan.chatDelayMs` inject the P01.c delays; `plan.layer10Items` scripts a valid `observation.v1` reply. | Never opens a network socket off loopback. |

## W13 E2 limits recorded (not faked)

- `postSessionNotice` persistent-queue / channel-accept / transcript-append /
  receipt-loss interrupt points are **not observable** on the fixed host, and
  the host exposes no platform message id. **P11.c / P11.b / IR-06.b / IR-06.c
  stay blocked**, `weixin_delivery` stays closed, and no synthetic WeChat
  delivery is treated as evidence.
- The host `scheduler.now()` is wall clock. The layer-10 research / opening
  wakes run every 30 minutes by default (`ServiceOptions.*.intervalMinutes`),
  and no fixed clock is exposed. **J1 steps 3–4, J2 and P09.d/P10.e** could not
  run as continuous E2 sequences; owner E1 evidence is listed in
  `work/w13/W13-E2-结果.json`.
  A **test-only** switch now exists (see below): J1 step 3 and P01.a run under
  a controllable clock/scheduler. J1 step 4 and J2 still lack an owner-facing
  entry that registers research questions / grants or answers W03
  clarifications (B0004), so they stay blocked.
- Production has no owner-facing entry that registers research questions,
  grants or answers W03 clarifications (S7 F3). `research`/`reflection`/`opening`
  books are assembled in `index.ts`/`service.ts`, and an `ObservationCatalog`
  is now derived from active W03 subscriptions, but a fresh profile starts
  with no grant/question, so no authorized optional action can begin by itself.
  This remains a product/wiring decision, not a W13 test fake.

## Wiring added by W13 (see `index.ts`, `src/service.ts`, `src/observation/controller.ts`)

- `learning=false` with `observation=true` no longer ingests W06 learning in
  the W02 B transaction (`Layer10Options.learning`, `test/w13-wiring.test.ts`).
- Formal observation injects a catalog derived from active W03
  subscriptions (`targets`), the global `*` target, and eight program-issued
  new-watch slots. Test-injected catalogs are never overridden.
- `ServiceResearchOptions.create` lets the index assemble W08 `ResearchBook`
  over the shared W01 store with W03 controls, W06 interests, W09
  `ResearchReflectionAdapter`, a W07 `SourceRuntime` provider over a host
  search/read `SourceAdapter`, and the W05 pure fallback compute port.
- W10 `OpeningBook` receives W06 interests, W08 research and W09 reflection
  (experience mode follows the `reflection` switch).
- An exact, host-verified W11 reference to a recorded opening records one W01
  evidence root from that inbound event and calls W10
  `recordInvitationResponse` (attributed `replied`), so invitation/cooldown
  state can recompute. Unmapped/short replies never change attribution.

## Test-only controllable clock / scheduler (W13 independent item ①)

Production default is unchanged: without the environment variable below,
`index.ts` passes the host `scheduler.now()` and `scheduler.schedule` straight
to the Service and the reminder gate. The switch is **not** plugin config, is
not reachable from chat, and is read only from the operator process
environment before the plugin services start:

- `LULU_TEST_CONTROL_PORT=<loopback port>` enables a small HTTP control
  endpoint bound to `127.0.0.1` and replaces the Service's `now()`/7
  `schedule()` with a controllable clock and job table. Plugin services that
  use `scheduler.now()` (the reminder gate) see the same clock through a
  narrow proxy; no other host API is changed.
- `LULU_TEST_CONTROL_NOW=<epoch ms>` (optional) sets the initial test time
  before the first service starts so jobs are scheduled relative to it.

Endpoints (JSON only; job ids, due times and outcomes, never owner text):

```
GET  /state    -> { now, busy, jobs: [{id, dueAt, everyMs}], history }
POST /set      -> { now }   set test wall time
POST /advance  -> { ms }    advance test wall time
POST /run-due  -> run all due jobs in (dueAt, id) order
POST /run      -> { id }    run one registered job now
```

Host cron reminders are not in the Service job table: the test uses the host
CLI RPC `cron.run { id, mode: "force" }` after advancing the test clock. The
reminder gate's own `now()` is the test clock, so its `now >= due` check and the
30-minute owner-turn window are consistent with the Service admission time.

This switch is only for the E2 harness. It is not a product feature and is not
documented for owners.

## Second-phase wiring (lead-merged W05/W07/W01/W09/W10 follow-ups)

- **W05 managed compute**: `index.ts` calls `createComputeRuntime({ directory:
  join(stateDir, "lulu", "compute"), fallback: "unavailable", ... })` once per
  service start, shares `compute.port` with `ResearchBook` and both
  `ReflectionBook` instances, and closes it on stop/restart. The runtime logs
  only `lulu:compute-state:<state>[:<reason>]`; the E2 run observed
  `lulu:compute-state:ready` with `/opt/homebrew/bin/python3.12`. Missing
  Python degrades only availability reasons to the pure TS fallback; invalid,
  stale, timed_out, cancelled, closed and queue_full are never masked.
- **W07 host source adapter**: `index.ts` uses `createHostSourceAdapter` from
  `src/sources/host.ts` with the host web search port and the existing
  `guardedRead`. Because `guardedRead` returns only title/excerpt metadata,
  the reader result is explicit `truncated: true`: reads are
  incomplete/truncated and never claimed as `found`/`unchanged`. A full-body
  guarded reader remains a residual for W07/W14/W15.
- **W01 pending tasks / W09 reflection recompute**: `Service.#startLayer10`
  runs `runReflectionRecompute` once BEFORE the W12 startup cleanup (W12
  deletes non-current derived rows/expired evidence, which would remove the
  revoked state W09 rebuilds from), then every
  `recomputeIntervalMinutes` (default 30) via the `lulu-recompute` scheduler
  job. Cleanup and foreign `recompute` tasks are never claimed; a blocked task
  is never retried automatically. `Service.recompute()` is the idempotent
  manual/wake entry; W12's future cleanup worker can call the same
  `runReflectionRecompute(book)` API on its own schedule.
- **W10 reliable visibility evidence**: an exact trusted W11 reference now
  records a reliable `attributed_reply` evidence row
  (`opening_invitation_evidence`, evidenceRef/rootId from the W01 root) and
  then keeps the legacy `recordInvitationResponse` write (a duplicate of the
  same root/status). No `host_confirmed_visible` /
  `host_confirmed_window_ended` evidence is synthesized; unknown remains
  pending/unknown. `withdrawInvitation` is not reachable from the allowed W13
  files (residual for the W11/W12 cancellation path).
- **W12 migration**: `src/migration/tables.ts` now lists
  `opening_invitation_evidence` in the W10 owner tables, so full migration,
  rollback and increment copies handle it. `test/w12-migration.test.ts` (9/9)
  passes and its fixture covers every owned table via `OPENING_TABLES`.
