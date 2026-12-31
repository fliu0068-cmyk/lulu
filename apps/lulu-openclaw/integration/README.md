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
| `layer10-e2.test.mjs` | W13 E2: P01.c latency (preview / all-off / observation-on with 5 s background delay, 3 warmups + 30 interleaved samples), P12.d marker scan (host log + all Lulu-owned store files), J1 steps 1–2 (one `别了` ambiguity → A-only hold + one question, crash and restart preserved). | `node --test apps/lulu-openclaw/integration/layer10-e2.test.mjs` (about 2–3 min). |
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
