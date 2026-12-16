# Design

## Context

The [proposal](proposal.md) records the owner-facing behavior and local resolver checks. AgentHerd already has two relevant precedents. Claude Code and Codex use external ACP bridges. Antigravity owns its login and models and runs when requested. ZCode combines those two properties. Its bridge version and its backend version can change independently.

## Goals / Non-Goals

Use one ZCode profile with the existing task workspace, approval pipeline and report flow. The owner can start the worker directly or name it to a configured Herder. The Herder's inference provider, installation of third-party software and other contribution ideas in the proposal are outside this change.

## Decisions

### Let the bridge own backend discovery

Register the owner-installed `zcode-acp` command with the explicit `server` argument in the [host catalog](../../../packages/host/src/catalog.ts). The argument selects stdio even if the launcher could open a terminal UI. Use the host's existing command discovery, Windows launcher handling and Agent page. Give the profile `ownModels`. Keep the worker account inside ZCode and pass through an explicit `ZCODE_BIN` or `ZCODE_NODE` in the bridge environment. The bridge already handles the CLI on its own PATH and desktop bundle discovery, including the Windows registry. A second backend locator in AgentHerd would give the desktop page and the worker two potentially different answers.

Separate “bridge found” from “worker can run.” The [host verification action](../../../packages/host/src/verify.ts) opens a session in a temporary folder without sending a model prompt. ZCode can defer materializing the backend session. Report the stage actually reached, and distinguish an explicit sign-in error from a missing executable or protocol failure. An advertised sign-in method is a capability, not evidence that the account has expired or that a particular plan was billed. Use existing redaction on errors returned to the page and host log.

### Establish the permission mode on the session that will run the task

Qualify the bridge/backend pair in a disposable workspace with the capabilities AgentHerd advertises. Separate mode confirmation and recorded permission requests from decisions and observed side effects. AgentHerd can gate only operations forwarded as ACP permission requests. Samples included writes, gated shell commands and `WebFetch`. Harmless `ls` and `echo` ran without asking, and attempts to use ZCode's built-in `Read` in or outside the workspace recorded no permission requests. See the [qualification record](evidence/qualification.md) for the versions and exact observations.

The initial bridge (0.88.0) could report a default mode on a failed state read. Require a stable `zcode-acp-server` version of at least 0.95.1: 0.95.1 withholds the mode update when a materialized session cannot confirm it and publishes confirmed changes on backend reload. Require the running session's confirmation of `build`, not the menu or launch environment. Neither the floor nor the mode can be overridden in the profile. Do not change the owner's ZCode settings. Stop if the live session drifts to any other mode, including `plan`.

Bind confirmation to the connection and session ID after creation, load or replacement. The RPC and matching mode notification share one deadline; returned mode fields cannot contradict the notification. Serialize preparation, dispatch and shutdown so work (including replay) cannot escape the checks. On failure close the attempted connection and report the reason. Until the task session is ready, the MCP gateway permits initialization and `tools/list`, not `tools/call`. The Agent page checks mode using the same preparation path without sending a task prompt.

Use the existing tool-call tracker and one-time decision mapping. For ZCode, `kind: fetch` or a recognized WebFetch title identifies the tool even if other fields are absent or contradictory. The destination must come from a validated HTTP(S) `rawInput.url`, never a URL guessed from a title. If the destination cannot safely be shown, cancel without an approval card. Otherwise, keep guard precedence and enforced denials; no automated path can allow the request. Only the owner can allow the individual call.

### Keep account selection explicit on start and recovery

The fixed [owner command](../../../packages/core/src/owner-commands.ts) selects the profile directly. For natural language, the [Herder tools](../../../packages/herder/src/tools.ts) derive a one-use authorization from a fresh owner message that begins with an explicit ZCode selection and includes task text. Dispatch only that owner's full message or complete task text. AgentHerd's dedicated ZCode folder question offers real directory choices. Its matching immediate answer carries the grant only to the selected directory. An ordinary Herder question, arbitrary answer, untrusted event, unrelated turn or model-written argument cannot mint or carry authority. Use the account default unless the owner explicitly named a model. Set that model and require confirmation that it is effective before sending work on a new, loaded or replacement session.

For ordinary tasks, exclude ZCode from automatic selection and fallback even if it is the only available profile. Continuing a saved ZCode task through the Herder requires the full fresh typed owner message naming that task uniquely by title, full ID or eight-character ID. Keep load or replacement on ZCode. Schedules, intake and PR watches cannot dispatch ZCode follow-ups. If ZCode is unavailable, use the saved profile ID to tell the owner what failed, and do not switch agents without the owner's choice.

## Risks / Trade-offs

| Risk | Response |
| --- | --- |
| Backend updates change a mode or its permission behavior | Record exact versions in live evidence. Treat unsupported or unverifiable behavior as a compatibility failure and surface it to the owner. |
| Retrying a failed resume could send work before session preparation | Test load success, same-profile replacement, and preparation failure. Assert the order of ACP calls and the absence of a task prompt on failure. |
| A successful login or task is mistaken for a billing measurement | Use a non-secret account or usage indicator if available. Otherwise record the successful task and leave quota attribution unverified. |

## Migration Plan

The change adds an owner-installed profile and uses existing task and session storage. Existing installations require no data migration. Removing the bridge makes ZCode unavailable. A saved ZCode task should remain identifiable so recovery can explain which agent the owner needs.
