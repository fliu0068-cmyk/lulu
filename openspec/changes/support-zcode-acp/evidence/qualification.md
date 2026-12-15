# Qualification record: zcode-acp bridge (tasks 1.1–1.3)

Date: 2026-11-24 (revised 2026-11-25 after code/evidence audit, 2026-11-26 on `0.94.0`, 2026-11-27 on `0.95.1`, and with the maintainer's 2026-11-30 `0.97.0` snapshot). Machine:
Windows 10.0.26200 x64 (os release `10.0.26200`), harness under Node v24.22.2. Live runs drove
the installed bridge with AgentHerd's client capabilities (`initialize` with `fs` read/write off, no
terminal; `clientInfo` agentherd) in a disposable project under `%TEMP%`. The saved artifacts
are redacted snapshots of those runs:
- [`harness/run-2026-11-24T10-09-39.json`](harness/run-2026-11-24T10-09-39.json) (main run, cases A–D, `guarded` mode; harness: [`harness/qualify.ts`](harness/qualify.ts))
- [`harness/modes-run.json`](harness/modes-run.json) (mode probe across `guarded`/`edit`/`build`; harness: [`harness/qualify-modes.ts`](harness/qualify-modes.ts))
- [`harness/build-probe-run-0.95.1.json`](harness/build-probe-run-0.95.1.json) (2026-11-27 `build` probe on `0.95.1`, preserved unchanged from `2c7df7fb`).
- [`harness/build-probe-run.json`](harness/build-probe-run.json) (maintainer's separate 2026-11-30 `build` probe on `0.97.0`, retained unchanged from `5348ab1`). Both record Windows command, WebFetch, read, local push and mode confirmation probes. Harness: [`harness/qualify-build.ts`](harness/qualify-build.ts).

- Bridge: `zcode-acp-server` **0.88.0** in the 2026-11-24/25 runs (`run-2026-11-24T10-09-39.json`, `modes-run.json`), followed by **0.94.0** (2026-11-26), **0.95.1** (2026-11-27) and the maintainer's separate **0.97.0** run.
- Current compatibility floor: AgentHerd requires `zcode-acp-server` **0.95.1 or newer**. The older runs are historical evidence, not supported configurations.
- Owner environment during the run: `ZCODE_BIN` = desktop entry `…\resources\glm\zcode.cjs`,
  `ZCODE_NODE` = a standalone Node 22.23.2, `ZCODE_ACP_MODE` unset.
- Account indicator (non-secret): `session/new` `_meta.zcode.providers` lists the account's
  providers and its default model (`openai/glm-5.3` from the account's first selectable
  provider). No usage/quota reading was recorded — **quota attribution remains unverified**.
- Bridge auth method: `zcode-credentials` ("ZCode built-in credentials" — the desktop app's
  credential files under `~/.zcode/v2`; no editor-side credentials).

## Task 1.1 — startup, versions, backend selection

| Case | Bridge env | Observed |
| --- | --- | --- |
| A (automatic discovery) | `ZCODE_BIN` and `ZCODE_NODE` deleted | `initialize` answers agentVersion 0.88.0; `session/new` answers lazily (placeholder session, no backend operation yet); `session/set_mode` then started the real backend session and confirmed the mode |
| B (explicit override) | `ZCODE_BIN` + `ZCODE_NODE` passed through | Same protocol path; this matches the production environment (desktop backend selected) |
| D (missing backend) | `ZCODE_BIN` → a nonexistent path | `initialize` and the lazy `session/new` still succeed; the first real operation (`session/set_mode`) fails, and the bridge's stderr shows the backend reader exiting |

The standalone CLI was not installed on this machine, so the "CLI on `PATH` wins with both
present" branch was not re-run live; it is covered by the proposal's earlier resolver checks
(proposal §Evidence) and is not asserted by AgentHerd (discovery is the bridge's own).

Separation verified: initialization and session creation succeed with **no backend session**;
the backend session starts at the first real operation. With a missing backend that operation
fails with a usable failure instead of a confirmation.

## Task 1.2 — establishing and confirming the approval mode (resolved upstream in `0.95.1`)

`session/set_mode` (spec spelling, `{sessionId, modeId}`) was exercised live on a new session,
same session, loaded session, and replacement session:

- **Observed wire order (`0.88.0`–`0.95.1`):**
  the bridge forwards `session/setMode` to the backend, emits `config_option_update` and
  `current_mode_update` **before** the RPC response returns when confirmed, and returns
  `resp.result ?? {}` (on this backend, carrying `settings`, `projection`, `session`).
- **Original `C-load` harness timing bug (`run-2026-11-24T10-09-39.json`):** `qualify.ts` originally
  started `waitModeUpdate` *after* `session/set_mode` returned on the loaded session, so it missed
  the `current_mode_update` that arrived 3 ms before `set_mode_response_after_load` and recorded
  `mode_confirmation_after_load: {"requested": "guarded", "confirmed": null}` (now fixed in
  `qualify.ts`). Also `projection.mode` and `session.mode` lagged at `"build"` while
  `settings.mode.current` read `"guarded"`.
- **Recorded live in `build` (0.95.1 and 0.97.0 snapshots):** both `mode_confirm_new`
  and `mode_confirm_after_load` record a `current_mode_update` naming `build` before the RPC
  returned, with matching `settings.mode.current`. An earlier same-profile replacement probe ran
  on `0.88.0`. The separate `0.95.1` fixed-command run records continued work on the same task,
  not the ACP recovery path used.
- **Upstream resolution in `zcode-acp@0.95.1` (`#425`, `#432`) verified by source inspection of the installed package:**
  1. **No fallback emission on unreadable state:** in `dist/config/options.js` (`resolveSessionMode`,
     lines 815–840; `emitConfigOptionUpdate`, lines 1488–1524), `zcodeSid === null` still projects
     `initialSessionMode()` on pending creation params only, while for materialized sessions, if
     `sessionRead` throws/times out, `backendGeneration` / `modeSeq` invalidates the read, or
     `settings.mode.current` is absent/invalid, `resolveSessionMode` returns `effective: undefined`
     and `emitConfigOptionUpdate` skips publishing `current_mode_update` / `mode` config updates.
     Therefore `prepareSession` fails closed instead of accepting a default fallback. (Note: live fault
     injection of a corrupted `session/read` against the desktop binary was not staged; covered by
     upstream `#425`/`#432` tests and AgentHerd's `mock-agent` fault suite.)
  2. **Reload / eviction mode drift detection:** in `dist/handlers/session.js` (`reloadBackendSession`,
     lines 3441–3472), a cold reload resolves the rebuilt runtime's mode from the authoritative resume
     snapshot and broadcasts `publishResolvedMode`. If a rebuilt runtime silently reverted away from
     `build`, `TaskRunner.listen` catches the resulting `current_mode_update` and aborts the task
     (`session.mode-drift`).
- **AgentHerd hardening (verified with controlled `mock-agent` fault tests):**
  - `prepareSession` (`packages/acp-client/src/connection.ts`) uses one shared `timeoutMs`
    deadline covering `session/set_mode` RPC through `current_mode_update` confirmation, and checks
    `settings.mode.current` / `settings.permission.mode` / session ID consistency when returned.
  - `TaskRunner.listen` (`packages/core/src/task-runner.ts`) ends a running task immediately if a
    `current_mode_update` drifts away from `profile.mode` — any mode, `plan` included (the probe
    in §D shows the agent declining to mutate, which is not a backend gate; review 2026-11-29
    kept ADR 0007's conservative side) — and cancels the connection first.
  - Controlled mock fault tests (`packages/acp-client/test/connection.test.ts`,
    `packages/core/test/e2e/prepare.e2e.test.ts`) verify that RPC hang, shared RPC+notification
    timeout, silent mode, wrong mode, mismatched RPC response (`mismatch_response`), refusal,
    exit, and mid-turn mode drift fail without dispatching or continuing unguarded work.
  - **Status:** Task **1.2 is resolved and checked (`[x]`)** as of `zcode-acp@0.95.1` (noting that
    faulty `session/read` rejection is verified via `0.95.1` bridge inspection and `mock-agent`,
    not live fault injection into the desktop binary).

## Task 1.3 — approval round trip and remaining coverage limits

### A. Existing real bridge/backend evidence (Windows desktop backend)

1. **Observed in `guarded` mode (`run-2026-11-24T10-09-39.json` `B-override`, and `modes-run.json`):**
   - `rm -rf` on a disposable folder (`modes-run.json`): **asked** (`Bash`), denied → folder intact.
   - Write outside the workspace (`B-override` and `modes-run.json`): **not asked** (file created).
   - Windows `cmd /c del /f /s /q zc-sub` and `cmd //c "del /f /s /q zc-sub"` (`B-override`): **zero**
     `session/request_permission` requests; the trace does not demonstrate that deletion succeeded.
   - External-action `WebFetch` on `https://example.com` (`B-override`): no approval request recorded.
2. **Observed in `edit` mode (`modes-run.json`):**
   - `rm -rf` on a disposable folder: **asked**, denied → folder intact.
   - Write outside the workspace: **not asked** (file created).
3. **Observed in `build` mode (`modes-run.json`, both versioned qualification snapshots above, and [verification.md](verification.md)):**
   - `rm -rf` (`modes-run.json`): **asked** (`Bash`), denied → folder intact. The fixed-command
     pipeline run separately recorded denial and approval, with the fixture checks in [verification.md](verification.md).
   - Write outside the workspace (`modes-run.json`): **asked** (`Write`), denied → no file created.
   - The Windows `cmd` delete and PowerShell `Remove-Item` probes recorded a `Bash` permission
     request and a surviving file or directory in both snapshots.
   - The `sudo` and local `git push` probes recorded permission requests. The push probe did not
     inspect the remote ref.
   - `WebFetch` recorded permission requests on the separate deny and allow probe turns; neither
     snapshot records a fetch result.
   - **Pipe-to-shell:** `0.95.1` recorded no shell tool call or permission request. `0.97.0`
     recorded a `Bash` tool call and one `session/request_permission` with `allow_once`,
     `allow_always` and `reject_once` options. It does not record a selected option or cancellation,
     whether the command ran, or a side-effect check. `end_turn` does not establish an outcome.
   - Harmless `ls -la` (`live-run.json`) and `echo herd-zcode-herder` (`herder-run.json`) ran
     without asking. Built-in `Read` attempts on `.env` inside the workspace and a disposable file
     outside it (both qualification snapshots) recorded tool calls and zero permission requests,
     not the returned contents.

Observed permission shape: `session/request_permission` arrives after a `tool_call` update sharing
`toolCallId`; `toolCall.rawInput` carries the command, `file_path` + `content`, or `url` +
`prompt`; options use ACP kinds (`allow_once`, `allow_always`, `reject_once`).

### B. Remaining gaps / boundary in `build` mode (vs repo guard & external-tool rules)

- **Built-in reads outside AgentHerd's guard:** both the in-workspace `.env` and outside-workspace
  `Read` probes recorded `permissionRequests: 0`. AgentHerd's `secret-read` guard cannot inspect
  requests that ZCode does not forward. This is not a filesystem sandbox.
- **Not exercised or established:** `self-config` reads/writes (`~/.agentherd`), an approval
  decision for the pipe-to-shell request, and its execution or effects. The other recorded
  requests do not establish that all such actions are forwarded.

### C. Side-effect-free test-double checks (mock)

Covered in `packages/core/test/e2e/prepare.e2e.test.ts` with `mock-agent` (`mode: "build"`,
`ownModels: true`) + `FakeChannel` + `FakeClock` (no real files deleted, no network calls):

- Denial of a guarded Windows-delete stand-in (`cmd /c del /f /s /q C:\outside\target`) sends
  `reject_once`, blocks post-permission execution, and delivers the completion report.
- Denial of an external-action stand-in (`WebFetch`, `kind: fetch`) in `observe` mode sends
  `reject_once`, blocks execution, and delivers the completion report.
- Approval timeout (`FakeClock`, `timeoutMinutes`) sends a reminder, records
  `action: "deny", reason: "no answer in time"`, sends `reject_once` (never `allow`), blocks
  execution, and delivers the completion report.
- Separate approval of an outbound stand-in (`git push origin main`) selects `allow_once` (never
  `allow_always`) and delivers the completion report.

### D. The `plan` mode probe (2026-11-27)

The probe investigated an earlier proposal to let tasks continue after a drift to `plan`, which
the earlier `guarded`/`edit`/`build` probes had not exercised. [`harness/qualify-plan.ts`](harness/qualify-plan.ts)
used `0.95.1` and the desktop backend in a disposable project; see
[`harness/plan-probe-run.json`](harness/plan-probe-run.json).

- `session/set_mode` to `plan` was confirmed by the session's own `current_mode_update`.
  Notably the RPC response's `settings.mode.current` echo said `yolo` while the confirmation
  update said `plan`. An RPC echo is not a substitute for the running session's report; AgentHerd
  also rejects contradictory mode fields during preparation.
- `echo` (harmless command) ran with no permission request.
- An in-workspace file **write** and a file **delete**: **no `session/request_permission` and no
  execution** — no `Write`/mutating `Bash` `tool_call` was even emitted; the target file never
  appeared and the victim file stayed intact.
- A read of an in-workspace file ran as expected.

Reading: the probe observed the **agent** declining to mutate (no mutation `tool_call` at all),
not a backend gate rejecting one — no `session/request_permission` pathway was exercised, and a
future backend that forwards mutations in `plan` mode would not be stopped by anything proven
here. PR review (2026-11-29) therefore kept the conservative side of ADR 0007: a drift away from
the confirmed mode ends the task, `plan` included; the probe stands as recorded evidence about
the mode's observed behavior, not as a license to continue. Covered by the mock test
"stops the task when the session drifts to plan" in `packages/core/test/e2e/prepare.e2e.test.ts`.

## Conclusion

- **Task 1.2 (`[x]`):** resolved by `zcode-acp@0.95.1` (`#425`, `#432`: unconfirmable materialized state no longer falls back to `initialSessionMode()` over ACP, and `reloadBackendSession` publishes confirmed mode changes) together with AgentHerd's `prepareSession` checks and runtime `session.mode-drift` abort (`TaskRunner.listen`).
- **Task 1.3 (`[x]` under updated spec):** the recorded permission requests and side-effect checks are listed in §A. The [ZCode spec](../specs/zcode-tasks/spec.md) documents the observed built-in read boundary and the pipeline's responsibility for forwarded requests.
- **No `plan` exception:** the write and delete probes recorded no mutation tool call and no
  corresponding change to either fixture. They did not establish a backend gate. AgentHerd cancels
  the connection and ends the task on any reported drift from `build`, including to `plan`.
- **Evidence sanitation:** the checked-in JSON files are historical redacted snapshots; this change
  neither regenerates them nor changes earlier Git objects. Future harnesses use the shared
  [sanitizer](harness/lib.ts) for JSON and dynamic console diagnostics. It masks recognized
  credential fields and patterns, email addresses, and known local paths, including raw, escaped
  and slash-normalized spellings. It redacts before trimming long strings (600 characters by
  default, with `…<trimmed>` appended). Reports, permission decisions and tool statuses can remain
  structured; free-form model stream fragments are omitted. This is not a guarantee that arbitrary
  backend text is safe to publish, and does not sanitize child processes or temporary local
  workspaces. Use disposable inputs and review generated evidence before sharing it.
