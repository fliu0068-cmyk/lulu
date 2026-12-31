# Lulu E step 4 · continuous J1–J3 (E2, synthetic only)

L10-0101-E W13 step 4. Every test uses only the isolated temporary profile,
the locked OpenClaw 2026.12.23 host, the real Lulu plugin and local synthetic
model/transport/SQLite. No real model/API, network, WeChat, phone, personal
data or product settings are used. External WeChat delivery stays closed in
production; the J3 harness opts in only inside the temporary profile.

| File | Scenario / evidence |
|---|---|
| `j1.test.mjs` | **J1 one fixture, one continuous run**: F1 A/B/C 45-day grants + watches preset once, 10:00 "别了" ambiguity → A local hold + exactly one question + B/C free; SIGKILL after the committed observation and restart; 10:02 chat, 10:05 reminder R once, 10:30 W10 compare (A excluded, B/C compete, scripted silence, no proposal/attempt); next day natural re-raise. **Real limitation found:** after R fired, the locked host reports the next owner turn `owner-turn-incomplete`, so the follow-up inbound stays `registered` (not applied), no observation runs, and W03/W10 conservatively block optional actions for all targets (`pending_input`) while B/C keep their grants. The 30-day window therefore asserts A held, one question, B/C grants intact but pending_input, no proposal/attempt/invitation, R once. The natural-answer release path is covered by the separate `d-natural` J1 step 4 E2, not by this continuous run. |
| `j2.test.mjs` | **J2 real-host continuous parts**: real owner research delegation → real synthetic full read; same store preset to 11 used day-1 external reads; 23:59:59 first factual candidate selects + pre-read (12th external read) + one placeholder; second candidate at 23:59:59.500 compared and refused (no 13th read, no second placeholder); day 2 00:01 usage 0 and day-1 charges stay on day 1; natural `forget` control via observation; SQLite-trigger interrupted W12 cleanup on the real host DB then resumed; late evidence replay cleaned at restart; no grant/question/attempt resurrects. Backup restore with missing/complete increments lives in the E1 test below. |
| `j3.test.mjs` | **J3 real queue → fake transport continuous**: needs the isolated E-patched CLI (`work/w11/e-wechat-host-patch/openclaw/openclaw.mjs`). Earlier same-text opening sent once (queue row completed, one transcript mirror); second same-text opening accepted by the fake channel then transcript loss (new attempt 1, handoff 1, one fake call, no mirror, channel.accepted/phone/visibility unknown); third opening enqueued + host SIGKILL at the pre-transport gate, authorization revoked + binding/route changed before restart → zero calls on both routes, old pending row unchanged and routed to the OLD target, same-fact rewritten candidate rejected; restoring the original binding/route does not revive the revoked content. J3 casebook step 3 (same-binding other-end short reply vs exact quote) is **blocked**: no synthetic inbound channel plugin exists in this harness and Tencent 2.4.10 drops the trusted server id. |
| `../../../test/w13-e-journeys.test.ts` | **E1 minimal isolated SQLite**: cross-midnight read settle stays on day 1; interrupted cleanup; late replay; old backup with missing/complete increments cannot resurrect Q/h or reverse day-2 usage. Not E2. |

## Commands (from repository root)

```sh
node --test apps/lulu-openclaw/integration/e-journeys/j1.test.mjs
node --test apps/lulu-openclaw/integration/e-journeys/j2.test.mjs
LULU_E_PATCHED_CLI=<work/w11/e-wechat-host-patch>/openclaw/openclaw.mjs \
  node --test apps/lulu-openclaw/integration/e-journeys/j3.test.mjs
node --test apps/lulu-openclaw/test/w13-e-journeys.test.ts
```

J1 ~1–2 min, J2 ~1–2 min, J3 ~2 min (includes two 62 s host producer-claim
lease waits). `LULU_OPENCLAW_CLI` can point the J1/J2 host at another CLI copy.
`LULU_E_OPENCLAW_CLI` (host.mjs) selects the J3 host entry; without
`LULU_E_PATCHED_CLI` the J3 test is skipped.

## Evidence limits

- J1 natural follow-up after an explicit reminder is dropped by the locked
  host (`owner-turn-incomplete`); the safe degradation is an unprocessed
  pending inbound that blocks optional actions globally. Not a pass for the
  natural-answer path in the continuous sequence.
- J2 has no real-host seam for holding a read reply in flight, owner
  correction of a research question, or backup restore. The available parts
  are asserted in `j2.test.mjs`; backup restore is E1 only.
- J3 has no real host inbound channel plugin / trusted server id / display
  probe, so same-binding short reply vs accurate quote stays blocked and the
  phone/visibility/acceptance facts remain unknown. Host still returns only
  `{status, delivered}`.
