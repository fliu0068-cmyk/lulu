# ADR 0112: ZCode, the owner's own account behind the zcode-acp bridge

- Status: Accepted
- Date: 2026-11-24
- Changes: [ADR 0104](0104-antigravity-the-owners-own-agy.md) (the owner's own agents), [ADR 0069](0069-claude-code-the-owners-own-or-downloaded.md) (which agents there are)

## Context

- The owner pays for a ZCode plan and wants to say 「用 ZCode 跑这个任务」 in AgentHerd and get the
  usual approvals and report.
- ZCode's backend is driven over ACP by the community bridge `zcode-acp`
  ([source](https://github.com/william0wang/zcode-acp), npm `zcode-acp-server`, version 0.88.0 at
  the time of writing): `zcode-acp server` speaks ACP over stdio and starts
  `zcode app-server --stdio` itself. AgentHerd ships neither; both updates are the owner's.
- The bridge owns backend discovery: an explicit `ZCODE_BIN` first, then `zcode` on its own
  `PATH`, then the backend bundled with ZCode Desktop (Windows registry included), with
  `ZCODE_NODE` naming a Node binary when one is needed. A second locator in AgentHerd could
  disagree with the bridge (checked live: with `ZCODE_BIN` unset and no CLI on `PATH` the bridge
  picked the desktop backend of the owner's machine).
- A `session/new` is lazy: the bridge answers with a placeholder id and starts the real backend
  session on the first operation. Its mode defaults to `yolo` (unrestricted), taken from the
  user's `session.mode` setting before `ZCODE_ACP_MODE` — no launch environment can establish the
  effective mode.
- Checked live on Windows 10.0.26200 with the desktop backend, initially on bridge `0.88.0`,
  then in separate `0.95.1` and `0.97.0` snapshots (see the
  [qualification record](../../openspec/changes/support-zcode-acp/evidence/qualification.md)).
  `session/set_mode` materializes the session,
  and the bridge emits `current_mode_update` before answering the RPC (and returns the backend's
  `session/setMode` response). Bridge `0.95.1` (`#425`, `#432`) omits `current_mode_update` when a
  materialized session's `session/read` fails instead of falling back to `initialSessionMode()`,
  and broadcasts confirmed mode changes on backend reload. Permission requests arrive as ACP
  `session/request_permission` after a `tool_call` update, with `allow_once`/`reject_once` kinds
  and the full command in `rawInput`.
- In the recorded `build` probes, sampled outside-workspace writes, Windows deletes, other gated
  shell commands and `WebFetch` asked over ACP. The `0.95.1` pipe-to-shell probe recorded no shell
  call; `0.97.0` recorded a `Bash` permission request but no decision, execution or side-effect
  outcome. Harmless `echo` and `ls` ran without asking; built-in `Read` attempts both inside and
  outside the workspace also recorded zero permission requests. This is an upstream tool
  boundary, not a sandbox. In the earlier `guarded` and `edit` probes, sampled outside-workspace
  writes ran without asking; `guarded` also recorded no approval requests for the sampled Windows
  delete or `WebFetch`.

## Decision

1. **A built-in agent named 「ZCode」** (id `zcode`). It is the owner's own install:
   `AGENTHERD_ZCODE`, then `zcode-acp` on `PATH`. It is not shipped or downloaded. It starts as
   `zcode-acp server` — the explicit argument selects the stdio server even if a launcher could
   open a terminal UI.
2. **The bridge owns backend discovery.** An explicit `ZCODE_BIN` or `ZCODE_NODE` in the
   environment passes through to the bridge process; an unset one stays unset. AgentHerd keeps no
   backend locator and injects no model credentials: the profile has `ownModels` (ADR 0104), the
   account and its models stay inside ZCode.
3. **The session is ready before work.** ZCode requires `build` and a stable bridge version of
   at least `0.95.1`. Profile configuration cannot override either requirement. Before any
   prompt on a new, loaded or replacement session (including history replay), AgentHerd requires
   the matching session's `current_mode_update` and agreement from any RPC `settings` mode fields,
   within one timeout. If preparation fails, no work is sent. Follow-ups wait for preparation;
   every prompt checks the live mode. A drift away from `build` starts connection shutdown before
   approval cards are updated. Session lifecycle operations are serialized. MCP initialization
   and `tools/list` can run during setup, but `tools/call` is blocked until readiness.
4. **Only on the owner's authority.** Use `/run zcode <dir> <task>` or begin a fresh owner
   message with an explicit instruction such as `Use ZCode for this task: …` (with actual work),
   or `Use ZCode (model: NAME) for this task: …`. Authorization is for that work only and is
   used once. Only the immediate answer to an AgentHerd-authored ZCode folder card carries
   the grant to the selected folder. Ordinary Herder questions, unrelated messages and tool
   arguments cannot create or carry it. A follow-up through the Herder must use the full fresh
   owner message identifying a unique saved task by title, full ID or eight-character ID.
   Scheduled work, intake and PR-watch prompts cannot dispatch it. Recovery stays on ZCode and
   reapplies a previously selected model. A named model must be confirmed as effective
   before any prompt; a refusal or missing or mismatched confirmation stops the task rather than
   using the default. Ordinary tasks never fall back to ZCode.
5. **On the Agent page** as a row with what it is, where the bridge was found, and what to
   check if the bridge is missing or unsupported, or reports a missing backend or unusable sign-in, with
   credentials redacted as on every other error path. The 验证 button uses the same session
   preparation, so it reports the stage actually reached; passing it means the backend session
   started and the mode was confirmed, not that a particular plan was billed.
6. **Forwarded WebFetch fails closed.** An identifiable ZCode WebFetch request needs a fresh
   one-time owner approval, even in `assist` or `auto`, unless blocked by an enforced deny.
   Only a validated HTTP(S) destination from `rawInput.url` can appear on the card. AgentHerd
   cancels requests with missing or unsafe destinations without posting a card. It cannot
   decide calls, such as built-in `Read`, that ZCode never forwards.

## Alternatives

- **`guarded` mode.** Its approval covers only shell commands the backend's own classifier finds
  dangerous; file writes and ordinary commands run without the owner. AgentHerd's pipeline exists
  so the owner decides — `build` is the mode that asks for both (checked live).
- **Trusting `ZCODE_ACP_MODE` or the mode menu.** The bridge reads the user's `session.mode`
  setting before the environment, and the reported default of a pending session is not evidence;
  only a live confirmation counts.
- **A second backend locator in AgentHerd.** The desktop page and the worker could disagree about
  which ZCode runs; the bridge already handles the CLI on `PATH` and the desktop bundle.
- **Picking ZCode automatically for GLM models.** The owner's AgentHerd-configured GLM models run
  in Pi with the owner's key; ZCode runs on a different account and quota.

## Consequences

- ZCode works only where the owner installed the bridge and a backend, and signed in.
- The bridge and backend update independently of AgentHerd; a mode or permission shape that stops
  matching fails the task's start with the reason instead of running unverified.
- A saved ZCode task whose bridge was removed cannot restart: the owner is told and chooses what
  happens next; no other account or agent starts by itself.
- What a task costs is on the owner's ZCode account, not in AgentHerd's usage numbers.

## Tests

- `packages/acp-client/test/connection.test.ts` "prepareSession (ADR 0112)": confirmed, refused,
  wrong report, silent, self-reported mode, RPC hang timeout, shared RPC+notification timeout,
  conflicting RPC response, exit, and that open/load/setModel still work; `mapping.test.ts` "ZCode
  permission requests".
- `packages/core/test/e2e/prepare.e2e.test.ts`: no work before readiness or on failures;
  lifecycle serialization, MCP gating, mode drift, effective model confirmation, and
  same-profile recovery without automatic fallback to or from ZCode.
- `packages/core/test/pipeline.test.ts` and `packages/herder/test/tools.test.ts`: identifiable
  WebFetch fails closed; fresh owner authorization is bound to the work and matching folder
  confirmation, not a tool argument or a non-owner trigger.
- `packages/host/test/agents.test.ts` "ZCode (ADR 0112)": found on `PATH`, `server` argument,
  `ownModels` + `mode`, `ZCODE_BIN`/`ZCODE_NODE` passthrough and absence of model env;
  `profiles.test.ts` known-profile list.
- Live: the qualification runs in `openspec/changes/support-zcode-acp/evidence/` and the PR's
  verification section.
