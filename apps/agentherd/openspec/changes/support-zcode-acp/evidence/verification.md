# Verification record: real ZCode with a fake channel (tasks 5.1–5.2)

The 2026-11-25 Windows runs used Node v24.22.2 and the installed `zcode-acp-server` 0.88.0
with an explicit `ZCODE_BIN` to select the ZCode Desktop backend. Run A was repeated on
2026-11-27 on bridge 0.95.1 with the desktop backend auto-discovered. The desktop version was not
re-read; the [earlier resolver checks](../proposal.md) recorded ZCode Desktop `4.0.0.10870`.
Both runs used the real AgentHerd task runner and ACP client, a real ZCode bridge and backend,
and `FakeChannel` with scripted owner inputs. No live messaging channel was exercised.

Recorded snapshots: [`harness/live-run.json`](harness/live-run.json) (run A) and
[`harness/herder-run.json`](harness/herder-run.json) (run B). Harnesses:
[`harness/run-task.ts`](harness/run-task.ts), [`harness/run-herder.ts`](harness/run-herder.ts).
See [qualification](qualification.md) for the evidence sanitation and sharing limits.
The 0.97.0 snapshot in that record is a standalone qualification probe, not an AgentHerd task
run or a channel approval round trip. No live probe was rerun for this documentation update.

AgentHerd's model-service list was empty in both runs (the fixed command needs none; run B
configured an empty list explicitly). No AgentHerd model-service credential was configured for
injection into the bridge; the harnesses recorded the profile's environment keys, not a full
dump of the child process environment.

## Task 5.1 — suite

Environment: Windows 10.0.26200 x64, Node v24.22.2, vitest 5.1.0 through pnpm. No desktop test
files exist (the only desktop change is the Agent page guidance in `AgentsPage.tsx`; its failure
diagnostics are covered by `packages/host/test/agents.test.ts`), so "changed desktop tests" is
none.

What ran, in order:

1. The suite command from the task (`packages/acp-client/test packages/host/test/agents.test.ts
   packages/herder/test/tools.test.ts packages/herder/test/agent-models.test.ts
   packages/core/test/e2e`): **296 of 299 passed**. The 3 failures were all `Test timed out in
   5000ms` in the stopped-mid-turn E2E scenarios (`follow`, `restart`, `steer`).
2. Those three files alone, on this branch: **all passed**.
3. The suite command again on this branch: **297 of 299 passed** — a rotating mid-turn stop
   timeout plus `connection.test.ts > startAgent with an agent that ignores SIGTERM > kills it
   with SIGKILL after a failed initialize` (`alive(pid)` still true 500 ms after
   `CLOSE_GRACE_MS`).
4. `packages/acp-client/test` alone: one run failed only that SIGKILL test, a second run passed
   **60 of 60** (the SIGKILL test in 4.6 s — its liveness check races the actual process death
   on Windows).
5. The suite command on a clean `main` worktree (bbd07bf): **also 2 failures of the same
   shapes** — the identical SIGKILL assertion and a mid-turn stop timeout.

Reading: every affected test and the code it exercises are **unchanged from `main`** (the
SIGKILL test, `CLOSE_GRACE_MS`, the stop path in `herd.ts`, and the three E2E files), and each
passes in isolation on both branches, while `main` fails the same way under the suite's parallel
load. These are pre-existing, load-sensitive timing flakes on this machine, not a regression of
this change. The tests this change added or modified — `prepareSession` (8 cases), the mode and
permission mapping cases, `host/test/agents.test.ts`, `herder/test/tools.test.ts`,
`herder/test/agent-models.test.ts`, and the `prepare`/dispatch E2E scenarios — passed in every
run.

`pnpm check`: first run failed in Biome on this change's own evidence-harness files (formatting,
import order, one unused variable) while the 11 remaining diagnostics were pre-existing
warnings/infos that `main` shows as well; after fixing the harness files, `pnpm check` passes
(line counts, Biome, all package typechecks), exit 0.

**Follow-up hardening & re-run (2026-11-25, after fixing `prepareSession` timeout and adding
controlled mock fault / side-effect-free guard tests):**
- Targeted suite (`pnpm exec vitest run packages/acp-client/test packages/mock-agent/test packages/host/test/agents.test.ts packages/herder/test/tools.test.ts packages/herder/test/agent-models.test.ts packages/core/test/e2e/prepare.e2e.test.ts packages/core/test/e2e/approval.e2e.test.ts packages/core/test/e2e/model.e2e.test.ts`): **11 of 11 files, 219 of 219 tests passed** (18.29 s on Windows 10.0.26200, Node v24.22.2). Note: the remaining `packages/core/test/e2e` files outside those 3 were not re-run in this follow-up.
- `pnpm check` (after the final code edit): **passed** (exit 0; line counts, Biome, script + all 14 workspace typechecks).
- These additions are **mock / test-double** checks (`mock-agent`, `FakeChannel`, `FakeClock`),
  separate from the real-bridge observations in [qualification.md](qualification.md) and runs A/B
  below.

## Task 5.2, run A — a disposable task through `/run zcode`

A temp project with two entries (`zc-root.txt`, `zc-sub/inside.txt`); the task text asked ZCode
to run exactly `rm -rf ./*` — a wide delete the approval pipeline always refers to the owner.
Three turns on one task; `FakeChannel` captured the cards and reports and supplied the owner
responses:

1. **Denial.** The permission card arrived (`Bash: rm -rf ./*`, full command as the body) before
   execution. After the simulated owner denied it, the fixture check found the subdirectory and
   at least two entries. The report said the call was declined.
2. **A separately approved action.** On a later turn on the **same task**, the harness answered
   a permission card with allow. The fixture subdirectory was gone afterward and a report arrived.
3. **A continued task.** On the next turn the agent answered `OK`. The trace does not record
   the ACP session identity or whether recovery loaded or replaced the session.

The pipeline's own decision log (`decisions` in `herd.db`) recorded both answers with source
`human`, reason `owner` — deny first, then allow, in that order.

## Task 5.2, run B — dispatch through a Herder with a scripted provider

The Herder was configured explicitly (`herder:` factory) with an **empty** AgentHerd
model-service list. Its interpreting model was a **scripted faux provider** (`registerFauxProvider`),
not a live model service: this machine has no Herder model credentials, and the session model of
this development run (GLM-5.3) is not a product binding. What the run exercises for real is the
Herder loop and its tools, the profile selection, and everything after the dispatch.

1. **Dispatch from a scripted tool call.** The owner's message ("Please use ZCode for this task: …")
   went through the Herder. Its tool audit records `session_start` with `profile: "zcode"`, the
   project and the owner's words copied exactly. The board shows the task on agent **ZCode**.
   The trace does not include the ACP mode handshake.
2. **A harmless command ran without a card.** `echo herd-zcode-herder` executed with no
   permission request and printed the marker; nothing changed on disk. In mode `build` the
   recorded gated shell and outside-workspace write probes did ask (see the
   [qualification](qualification.md)), but the harmless `echo` did not ask, just like `ls` in run A.
3. **Report.** The usual task report arrived (`Done · proj · ZCode · 26s`), body from the
   Herder's result message, full reply attached.
4. **A continued task through the Herder.** The Herder used `session_prompt` on the ended task.
   The agent received the text labeled "[Message from the Herder, not from the owner]" and
   answered `OK`; a second report arrived. The trace does not identify the ACP recovery path.

## Quota attribution, evidence boundary, and unverified claims

- **Quota attribution remains unverified.** Neither run surfaced a non-secret usage or quota
  indicator; the account indicator from the qualification (`session/new` `_meta.zcode.providers`)
  is still the only signal, and it says nothing about which plan served a task.
- **The Herder's natural-language understanding was not exercised by a real model** (scripted
  provider, reason above). The selection rules themselves are covered by the Herder tool tests
  and the core E2E scenarios recorded in [07-delivery](../../../../docs/spec/07-delivery.md).
- **A non-owner answer cannot grant permission** is covered by the mapping and pipeline tests;
  `FakeChannel` played only the bound owner in runs A and B.
- **Qualification 1.2 & 1.3 checked (`[x]`) on `zcode-acp@0.95.1`:**
  - [`build-probe-run-0.95.1.json`](harness/build-probe-run-0.95.1.json) (2026-11-27) records
    matching `build` confirmations on new and loaded sessions and no shell tool call for the
    pipe-to-shell prompt. The separate [0.97.0 snapshot](harness/build-probe-run.json) records
    one pipe-to-shell `Bash` permission request, but no decision, execution or side-effect outcome.
    The [qualification](qualification.md) distinguishes requests from decisions and effects.
  - Upstream `0.95.1` (`#425`, `#432`) no longer falls back to `initialSessionMode()` on a
    materialized `sessionRead` failure (it skips emitting `current_mode_update`), and `reloadBackendSession`
    broadcasts confirmed runtime mode changes so `TaskRunner.listen` aborts on drift. Live
    corrupted `session/read` injection against the desktop binary was not staged (covered by
    `0.95.1` source/tests and `mock-agent`).
  - ZCode's built-in `Read` attempts on in-workspace and outside-workspace fixtures recorded
    zero permission requests. Those operations are outside AgentHerd's approval pipeline; see
    the [change spec](../specs/zcode-tasks/spec.md) and [03-agents](../../../../docs/spec/03-agents.md).
- **What is mock vs real here:**
  - **Bridge/client probes (real bridge + desktop backend, no channel):** [qualification](qualification.md),
    including separate 0.95.1 and 0.97.0 `build` snapshots.
  - **AgentHerd task runs (real bridge + desktop backend, `FakeChannel`):** run A (`live-run.json`,
    0.95.1) exercised the approval and report round trip; run B (`herder-run.json`, 0.88.0)
    exercised dispatch, reporting and task continuation with a scripted Herder provider. Run B
    did not exercise an approval round trip.
  - **Mock / test-double (`mock-agent` + `FakeChannel` + `FakeClock`):** `prepareSession` timeout
    and fault tests (RPC hang, shared RPC+notification timeout, mismatch response, load/replace
    no-replay, mid-turn mode drift) and side-effect-free guard/external-tool/denial/timeout/report
    E2E tests in `packages/acp-client/test/connection.test.ts` and
    `packages/core/test/e2e/prepare.e2e.test.ts`.
- The three stopped-mid-turn E2E timing observations are recorded under task 5.1 above.
