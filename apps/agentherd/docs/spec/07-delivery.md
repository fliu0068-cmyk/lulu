# 07. Delivery

## 1. Milestones

| ID | Name | Result | Exit criteria |
| --- | --- | --- | --- |
| M0 | Spec freeze | Specs 00–07 and ADRs 0001–0019 accepted | Done 2026-11-04: baseline 0.2.0 Frozen |
| M1 | Headless loop | `core`, `rules` (guard list + matcher), `acp-client`, `mock-agent`, `channel-feishu`, run from a CLI | E2E-APPROVE and E2E-OWNER-ONLY pass with `mock-agent` and a fake channel; one manual run with real Feishu. Done 2026-11-04: plans 001–004, manual run recorded in plan 004 |
| M2 | DSH + Herder + desktop shell | DSH profile (`dsh acp`), the Herder (light model: start tasks from Feishu, relay, verbatim rule), board and completion reports, `herd_report`, watchdog, desktop app with onboarding (QR, two models), sessions list, read-only inbox, mode switch, keep-awake switch | A DSH task started from a Feishu message asks for approval, is approved from Feishu, and ends with a report; the board shows each stage |
| M3 | Reviewer + rule export | "Always do this", Reviewer (strongest model, project snapshot), observe metrics, decision memory, Herder compaction and restore; exporters for Claude Code and Codex, with export status per rule | Observe mode reports agreement on a replayed item set; exported Claude Code config passes `plan()` tests for every rule shape |
| M4 | More agents | Built-in profiles for Claude Code (`claude-agent-acp`), Codex (`codex-acp`), Gemini CLI, OpenCode; exporters for Gemini CLI and OpenCode | Verified on a machine where these agents can run |
| M5 | Release | Signed and notarized macOS build (an unsigned `.dmg` with Pi and Codex inside is built by `apps/desktop/scripts/package-mac.ts` since ADR 0067), auto-update, README with GIF | Fresh-machine install to first card in < 5 minutes |

Each milestone is split into plans under [`plans/`](../../plans/README.md).

## 2. Definition of done for a plan

- The code passes `pnpm check` (lint, typecheck) and the tests listed in the plan.
- Specs and ADRs changed in the same commit when behavior changed (see AGENTS.md).
- New user-visible or protocol-visible behavior has an E2E scenario below.
- The plan state in `plans/README.md` is updated.

## 3. Testing

- **E2E first.** Scenarios run the real core with `mock-agent` (a real ACP server) and `channel-fake` (an
  in-memory channel that records what it sent and lets the test click buttons).
- **Channel contract tests** run against every channel. Feishu runs them against recorded
  payloads; a manual checklist covers the real service.
- **Unit tests** only where E2E cannot reach: rule matching, guard list, redaction, command
  normalization, schema parsing.
- **Real agents.** On some development machines, endpoint-security software blocks Claude
  Code and Codex from starting (seen on 2026-11-04: the process is killed by SIGKILL at
  exec). Work for those agents is therefore developed against recorded ACP transcripts and
  config files stored under `fixtures/`, and verified on a machine where the agent can run.

## 4. E2E scenarios

| ID | Scenario | Milestone | Test |
| --- | --- | --- | --- |
| E2E-LULU-WEIXIN | Start on the phone, continue in the pet, verify a closed unmerged PR via web_read, pair tool events and deny an ACP request by quoting its exact message. Reject stale or ambiguous approvals and check the emergency code. | Lulu preview | [Native channel tests](../../../../scripts/lulu-v2/weixin/native-channel.test.mjs) |
| E2E-APPROVE | Mock agent requests approval; card is sent; owner taps Allow; the agent receives allow; card shows final state | M1 | `packages/core/test/e2e/approval.e2e.test.ts` |
| E2E-MASS-DELETE-WINDOWS | Windows shell `execute` calls carrying `rawInput.command` (including wrapped `cmd` / `powershell` / `pwsh`, PowerShell pipelines/comma lists, and glued `rd`/`del` switches) escalate mass deletes to the owner in every mode while routine scoped operations follow normal rules | M1 | `packages/core/test/e2e/approval.e2e.test.ts`, `packages/core/test/pipeline.test.ts`, `packages/rules/test/mass-delete.test.ts` |
| E2E-REMIND | An open item gets one reminder after `remindMinutes` and closes as not done (deny) after `timeoutMinutes`; 「先不管」 closes it at once (ADR 0056) | M1 | `packages/core/test/e2e/approval.e2e.test.ts` |
| E2E-BATCH | Approvals of two tasks share one card; 「allow 2」 in the chat and 「全部批准」 answer them | M2 | `packages/core/test/e2e/approval.e2e.test.ts` |
| E2E-LEAVES-MAC | git push and sending mail ask the owner; a step the owner allowed for the task runs without a card | M2 | `packages/core/test/e2e/approval.e2e.test.ts`, `packages/core/test/e2e/mcp.e2e.test.ts` |
| E2E-TASK-PUBLISH | Task-copy pushes ask even with permission to push; owner deny rules still block publication when a guard asks. The card shows the explicit destination resolved from the task copy. An implicit destination, a change to the task copy's remote before push, a push outside the copy, an overlap, or cancellation before the push stops publication. A clean publish excludes owner edits and ignored files, also for projects opened through a directory link. A repeat publish can revert the last task change. Every outcome denies the original push. | M2 | `packages/core/test/e2e/approval.e2e.test.ts`, `packages/core/test/workspace.test.ts`, `packages/core/test/pipeline.test.ts`, `packages/rules/test/outbound.test.ts` |
| E2E-ASK-LIFECYCLE | A Herder question closes when the owner writes instead (the Herder hears why) or after an hour; a pick cancels the timeout | M2 | `packages/core/test/e2e/ask-lifecycle.e2e.test.ts` |
| E2E-APPROVAL-TOLD | The Herder hears how an approval card was answered (allowed, refused, 「先不管」, timed out) ([ADR 0057](../adr/0057-decisions-the-owner-made.md)) | M2 | `packages/core/test/e2e/approval.e2e.test.ts` |
| E2E-CHANNEL-DOWN | Channel disconnected; a new item waits in the inbox and is sent after reconnect | M2 | |
| E2E-CONFIGURED-MODEL | New and continued tasks select a configured model when none was specified; an empty list or unlisted choice cannot start an agent; automatic switches stay in the list | M2 | `packages/core/test/e2e/model.e2e.test.ts`, `packages/herder/test/tools.test.ts` |
| E2E-OWNER-ONLY | A non-owner taps a button; nothing changes; event is logged | M1 | `packages/core/test/e2e/approval.e2e.test.ts` |
| E2E-DUPLICATE-ACTION | Owner taps Allow twice; the decision is applied once | M1 | `packages/core/test/e2e/approval.e2e.test.ts` |
| E2E-APP-SEARCH | In app connections, typing filters names/slugs immediately; unrelated Composio matches, late replies and connection events do not bring back nonmatching apps; clearing restores the default list before the remote refresh answers | M2 | `apps/desktop/test/apps-search.test.ts`, `packages/host/test/apps.test.ts` |
| E2E-APP-BATCHES | App lists show five rows, connected first; show-more reveals five without fetching, disappears at the end; changing or clearing search resets to five | M2 | `apps/desktop/test/apps-search.test.ts` |
| E2E-MY-CONNECTIONS-OFF | In 我的连接 every row that signs in, working or under 需要处理, has 「断开」 (a working one asks first) and leaves the list after it; 腾讯自选股, 公开资讯 and plugins turn off by their switch; a 飞书 error keeps only 重新扫码 and a Composio app still signing in has no 断开 (spec 09 §3i) | M2 | `apps/desktop/test/connections.test.ts` |
| E2E-ACTION-CHOICES | Every connection drawer shows its actions in two lists, 直接做 (不问你) and 先问你, starting from the standard, and the owner moves them between the lists; a read set to 问我 asks in every mode and the Herder leaves it to a task; a send set to 不问 runs without a card and is listed in the report, but still asks in observe mode, on a PR-woken turn, with another step leaving the Mac, under a deny rule or the guard list; unreadable choices ask | M2 | `packages/core/test/e2e/approval.e2e.test.ts`, `packages/rules/test/outbound.test.ts`, `packages/core/test/pipeline.test.ts`, `packages/core/test/action-choices.test.ts`, `packages/herder/test/catalog-tools.test.ts`, `packages/host/test/connection-actions.test.ts`, `apps/desktop/test/connections.test.ts` |
| E2E-OUTSIDE-ACTIONS | A send the agent runs and an app send through AgentHerd are recorded, a read is not; a send cut off by a restart or an app call that times out is unsure, named under its task in the restart question and once in the next report, and the continued task is told once to check before doing it again; 任务 lists them under 对外操作; a message the outbox tries again after it arrived, or after a crash between sending and deleting, is not sent twice | M2 | `packages/core/test/e2e/actions.e2e.test.ts`, `packages/core/test/actions.test.ts`, `packages/core/test/outbox.test.ts`, `packages/core/test/store.test.ts`, `packages/channel-feishu/test/herd-ui-fallback.test.ts`, `apps/desktop/test/outside-actions.test.ts` |
| E2E-EXPORT-NARROW | A rule the target cannot express exactly is exported narrower or skipped, never wider, and shows its export status | M3 | |
| E2E-EXPORT-REMOVE | `remove` restores the agent config byte-for-byte except for content the user added | M3 | |
| E2E-ALWAYS-RULE | Owner taps "Always do this"; the next equal request is allowed by rule in `assist` mode | M3 | |
| E2E-GUARD | A guarded command is never auto-allowed in any mode | M3 | |
| E2E-OBSERVE-AGREEMENT | Observe mode stores suggestions and computes agreement | M3 | |
| E2E-LOOP | Three identical stops raise a watchdog alarm; the board shows `stuck` | M2 | |
| E2E-WATCHDOG | The same tool call three times in one turn tells the owner; an agent crash ends the task as `failed` with a report | M2 | `packages/core/test/e2e/follow.e2e.test.ts` |
| E2E-STATUS | The owner sends `status`; the board is sent again and pinned; a non-owner gets nothing | M2 | `packages/core/test/e2e/follow.e2e.test.ts` |
| E2E-RUN-FROM-CHAT | A direct message starts a session; the agent receives the owner's text verbatim plus a labeled context block; a completion report is sent | M2 | `packages/herder/test/e2e/herder.e2e.test.ts` |
| E2E-RELAY | Owner starts a relay; messages reach the session without the Herder; `/end` and `relayIdleMinutes` end it | M2 | `packages/core/test/e2e/relay.e2e.test.ts` |
| E2E-BOARD | A stage change updates the pinned board in place; no new message is sent | M2 | `packages/core/test/e2e/follow.e2e.test.ts` |
| E2E-REPORT-RELAY | Feishu done reports have no relay button; blocked, failed and stopped reports keep it. Replying to a report still reaches the task. | M2 | `packages/channel-feishu/test/card-report.test.ts`, `packages/core/test/e2e/notify.e2e.test.ts` |
| E2E-REPORT-SHORT | A task ends with a reply ≤ `reportMaxWords`; the report body is the reply verbatim | M2 | `packages/core/test/e2e/follow.e2e.test.ts` |
| E2E-REPORT-LONG | A task ends with a longer reply; one summary prompt is sent to the same session; its answer is the body and the full reply is attached; no second summary prompt | M2 | `packages/core/test/e2e/follow.e2e.test.ts` |
| E2E-FOLD | A relayed agent message over `foldChars` is sent folded and complete | M2 | |
| E2E-HERDER-NO-APPROVE | The Herder has no way to allow an item; a Herder tool call that matches the guard list goes to the owner | M2 | `packages/herder/test/e2e/herder.e2e.test.ts`, `packages/herder/test/herder.test.ts` |
| E2E-HERDER-CONTEXT | The Herder folds earlier messages with `compress`; after a restart on the same `herd.db` the next request shows the summary instead of them, and the log still has them | M2 | `packages/herder/test/e2e/herder.e2e.test.ts` |
| E2E-HERDER-VOICE | A task's report is the Herder's words with the agent's reply as the full reply; `[quiet]` sends nothing; a failing or slow Herder (3 minutes) still lets the report out; a `waiting` herd_report is told in the Herder's words | M2 | `packages/core/test/e2e/voice.e2e.test.ts` |
| E2E-SCHEDULES | A schedule the owner asked for holds at once and its words reach the Herder at the time; a time missed while AgentHerd was off runs once; a paused one waits; a once one is removed after it ran; past times and more than 20 are refused | M2 | `packages/core/test/e2e/schedules.e2e.test.ts`, `packages/herder/test/tools.test.ts` |
| E2E-SOCIAL | A platform watch learns what is there on its first look, then tells new comments and @ once (likes and follows never); lists open only when something is unread; looks come every 20 ± 5 minutes and stop while the platform is off; a known Windows block on the browser helper points to Protection History, and other failures retain the server error and details | M2 | `packages/core/test/e2e/social.e2e.test.ts`, `packages/host/test/socials.test.ts` |
| E2E-FEEDS-LARK | News sources become items, a digest's items are marked told and agents' reads are not, turned-off sources are not offered; lark-cli is set up with AgentHerd's app, signed in by QR and described to new tasks; lark-cli reads and new docs pass, other writes ask; 应用连接 names the areas the login holds and the ones tasks need but it lacks, and 授权 asks for one missing area without signing out | M2 | `packages/host/test/feeds.test.ts`, `packages/rules/test/outbound.test.ts`, `packages/herder/test/tools.test.ts`, `apps/desktop/test/connections.test.ts` |
| E2E-PI-MCP | Pi sessions through `pi-acp` register `agentherd` and stdio MCP tools, run `herd_ack` / read-only app tools / `herd_report` without duplicate gate cards, ask once for outbound app calls, keep third-party MCP tools gated, and use the refreshed token across `session/load` | M2 | `packages/pi-acp/test/bridge.test.ts`, `packages/host/test/pi-mcp.e2e.test.ts` |
| E2E-NOTICE-TIERS | A pull request's comments wake its task, and what the task handled itself, bare approvals, merges and closes only update the board (one push for the result the owner asked for); a Herder-started task's `herd_ack` goes on the board; `notice_level` moves a kind to push or off; the Herder sees what was not pushed | M2 | `packages/core/test/e2e/github.e2e.test.ts`, `packages/core/test/e2e/tiers.e2e.test.ts`, `packages/core/test/notices.test.ts`, `packages/herder/test/tools.test.ts` |
| E2E-UNREAD | A message queued for a task that ends before reading it comes back: the owner's to the Herder as the owner's message, the Herder's (or any without a Herder, or when AgentHerd stops) to the owner, whose reply opens the task again | M2 | `packages/core/test/e2e/tiers.e2e.test.ts` |
| E2E-CUT-OFF | After a crash, the first prompt to a task that was working tells it to look at the files, git and pull requests before going on; its next prompt and a task that had finished do not get it; the Herder takes up the owner's messages a restart cut off, says nothing for what it already did and drops what waited a day | M2 | `packages/core/test/e2e/restart.e2e.test.ts`, `packages/herder/test/herder.test.ts` |
| E2E-PR-WAKE-CAP | A pull request wakes its task three times in a row; the fourth time the owner is asked once, more news only updates the board, and the owner's reply gives the task everything held and starts the count over | M2 | `packages/core/test/e2e/github.e2e.test.ts` |
| E2E-STEER | The owner's reply to a working task goes into the running turn (「已插话」), which reads it at its next step and answers both with one report; a Herder-started turn becomes the owner's; a message the turn ended before reading is the next prompt; an agent without the extension queues it (「已排队」); a message still waiting when the task ends goes back to the Herder; pi-acp maps it to Pi's `steer` and clears the queue at the end and before `abort` | M2 | `packages/core/test/e2e/steer.e2e.test.ts`, `packages/pi-acp/test/bridge.test.ts`, `packages/acp-client/test/connection.test.ts` |
| E2E-PR-TURN | A task allowed to push, open pull requests and comment is woken by a comment on its pull request: the push to the pull request's branch runs, the comment asks the owner with the pull request turn reason; a turn the owner asked for comments without asking; pushes to other branches, `--all`, `--tags` and deletions ask; `session_start` drops allowed steps the owner's words or decisions do not name | M2 | `packages/core/test/e2e/github.e2e.test.ts`, `packages/core/test/pipeline.test.ts`, `packages/herder/test/tools.test.ts` |
| E2E-INTAKE-TRIAL | An automatic intake watch starts on a trial run: each new item is offered with a trial line and gives the Herder a trial turn whose `session_start` starts nothing and audits what it would have started; after the owner releases the trial new items start by themselves; turning `auto` off and on starts a new trial | M2 | `packages/core/test/e2e/intake.e2e.test.ts`, `packages/herder/test/herder.test.ts`, `packages/herder/test/tools.test.ts` |
| E2E-HERDER-ACTIVITY | The host's `herderActivity` reads the Herder's saved conversation into turns (what started each, every tool call with its arguments, result and failure, the reply or 「决定不说话」), newest first, with its `herder.*` error, retry and model-switch rows since the oldest turn shown; the 主管 page shows only this trail (ADR 0065) | M2 | `packages/host/test/host.test.ts`, `packages/herder/test/activity.test.ts` |
| E2E-MODEL-SUBSCRIPTION | A service signed in with a plan counts as ready only with its saved sign-in; Pi gets a socket token that fetches only that service's short token (never the refresh token); the sign-in dialog shows the link, device code or question and saves the service when done; removing the service removes the sign-in (ADR 0068) | M2 | `packages/host/test/model-logins.test.ts`, `packages/herder/test/logins.test.ts`, `packages/pi-acp/test/login.test.ts` |
| E2E-PET-APPROVE | The desktop pet sees what goes to Feishu (Feishu still gets it): the latest line and the cards that wait for the owner; pressing 同意 in the pet answers the approval as the owner, the agent's step runs and the Feishu card closes; a press on a closed card, an empty message or a stopped channel is refused; what the owner types in the pet is not a Feishu message of its own (no ring): it is quoted (a Markdown quote and a rule, apart from the Herder's words) on top of the Herder's next answer, or posted alone after 2 minutes, when the channel stops or when the owner presses or writes something else first (ADR 0070) | M2 | `packages/host/test/pet.test.ts`, `packages/host/test/host.test.ts`, `apps/desktop/test/pet-state.test.ts` |
| E2E-PET-CARDS | A task's report card is kept in herd.db with its task and shown by the pet as Feishu shows it, herd-ui blocks in a report drawn as components; the owner stops a working task from the pet and its report says it was stopped, not failed; an unknown task is refused (ADR 0072); the pet's 任务 page lists running tasks (waiting ones first) and those ended in the last day, its 卡片 page the cards that wait and then recent ones (ADR 0078) | M2 | `packages/host/test/pet.test.ts`, `packages/core/test/store.test.ts`, `apps/desktop/test/pet-state.test.ts` |
| E2E-PET-CHAT | The pet draws the Herder's replies as Markdown, folds long ones, offers 打开 only for files the Herder puts in a herd-ui `file` item, not for paths in its words (an article in the docs folder opens on the 文档 page, other documents open in their app, anything else is only shown in Finder; a file that is gone or that no app opens says so on its item instead of doing nothing), shows task events as quiet rows; a reply never shows a context ref tag (ADR 0073, ADR 0108) | M2 | `apps/desktop/test/pet-state.test.ts`, `apps/desktop/test/open-file.test.ts`, `apps/desktop/test/herd-ui-state.test.ts`, `apps/desktop/test/docs.test.ts`, `packages/herder/test/context.test.ts`, `packages/host/test/pet.test.ts` |
| E2E-PET-NOTIFY | What is new in the pet (a card that waits, a task's report) becomes one system notification, once, with sound only for approvals, questions and failed or stalled tasks; quiet hours (also across midnight) and snoozes keep it silent and keep the panel closed; the menu bar says how many tasks run, what waits and until when it is quiet, and opens the pet on a page (ADR 0079) | M2 | `apps/desktop/test/pet-notify.test.ts`, `packages/host/test/host.test.ts` |
| E2E-LULU-SETTINGS | Skip the figure picker during setup. Open Settings, check both host approval choices and separate read-only Weixin guidance. Verify a legacy figure renders Lulu at both edges. A multi-root search in the Weixin workspace still requires review in both modes. | M5 | |
| E2E-PET-DRAG | On macOS and Windows the whole pet (figure, dot or open panel) stays within the work area of the display under the pointer while dragged and on release: it slides along an edge, moves inward at once on reversal and can cross to another display; pushing on past the left or right edge by a third of the figure and dropping tucks it there (ADR 0080). Every unfolded figure slides into an edge grip in 300 ms (Claude with its own art, the others with their idle frame tilted). Leaving and entering reveals the full figure. Leaving for 600 ms returns to the grip, and entering sooner cancels the timer. The panel shows the full figure. Restart restores the grip directly. Transparent margins pass clicks through in both poses; on macOS only while gripping an edge. Task dots and the pending badge stay visible and accept clicks while docked. Crossing displays keeps the pet on the display under the pointer. A folded pet shows its usual strip | M2 | `apps/desktop/test/pet-edge.test.ts`, `apps/desktop/test/pet-grip.test.ts`, `apps/desktop/test/pet-dock-controls.test.ts` |
| E2E-WINDOWS-ICON | The Windows installer stamps `AgentHerd.exe` with an ICO made from the app icon (16–256 px) and the name AgentHerd, so the taskbar, Task Manager and Start menu show AgentHerd rather than Electron; the Start menu shortcut carries the app's AppUserModelID and the setup program uses the same icon | M2 | `apps/desktop/test/windows-icon.test.ts`, `scripts/windows-candidate-smoke.ps1` |
| E2E-PET-TALK | The talk shortcut opens the conversation from another pet page and focuses the input; pressing again closes only the panel without taking focus, and reopening restores the draft and focus; opening the conversation from the menu or a notification does not close it | M2 | `apps/desktop/test/pet-talk.test.ts` |
| E2E-PET-KEYS | The approve shortcut marks the oldest open approval (not a question, one line of a combined card) and allows it only on a second press within 5 seconds of the same one; shortcuts are recorded only as combinations that do not type and checked by the host; a pet dropped past a screen edge tucks there and peeks out; on-top and full-screen settings are kept (ADR 0080) | M2 | `apps/desktop/test/pet-shortcuts.test.ts`, `apps/desktop/test/pet-edge.test.ts`, `packages/host/test/host.test.ts` |
| E2E-TASK-WAIT-ASK | A task whose report says it waits on the owner is asked about once after 30 minutes (还要做 / 不做了, with what it waits for); 还要做 sends it back to work, 不做了 or a day without an answer stops it and it stops waiting; after a restart a task that waited before is asked at once; 停止 on an ended waiting task stops it waiting; a one-off run beside a host asks nothing (ADR 0081) | M2 | `packages/core/test/e2e/waiting.e2e.test.ts`, `packages/core/test/e2e/restart.e2e.test.ts` |
| E2E-PET-DROP | Running tasks show as dots over the pet in the 任务 page's order with their colours and 「+N」; files dropped on the pet are kept once each up to 6 and sent with the next message: a picture as an image of the owner's message, other files and folders as lines with their full paths, missing or relative paths refused (ADR 0082) | M2 | `apps/desktop/test/pet-state.test.ts`, `packages/host/test/pet.test.ts` |
| E2E-HERDER-INPUT-LIMIT | An owner message over 8,000 characters keeps its start and the whole is saved under attachments with a line saying where; a long task reply, report, event, new-work item or answer reaches the Herder cut, saying how much was left out (ADR 0083) | M2 | `packages/core/test/e2e/relay.e2e.test.ts`, `packages/herder/test/input-limit.test.ts` |
| E2E-PET-SUGGEST | After the Herder's second reply one hidden request — the turn's last request, the reply and the suggestion instruction, no tools, 32 tokens, 8 s timeout — gives a line the pet shows in its empty input; nothing of it is kept; none after the first reply, a reply with answers, when turned off, or once the owner spoke first; a newer waiting card hides it (ADR 0084) | M2 | `packages/herder/test/suggest.test.ts`, `packages/host/test/host.test.ts`, `apps/desktop/test/pet-state.test.ts` |
| E2E-PET-MOVES | While the owner's message has no reply the pet reads with a 「…」 bubble (3 minutes at most); the reply makes it jump once; dragged sideways it walks that way; calm, it waves, jumps or reads every 8 to 18 s, never the same twice, and dozes after 10 minutes of quiet; waiting, done and failed still win over thinking; a single click opens the conversation, a double click, quick pokes and rubbing its head give a short reaction without opening it, and five quick clicks make it pout; when calm and 「自由走动」 is on it sometimes strolls 96 to 220 px and stays 16 px inside the work area, never while open, dragged, tucked or under the pointer (ADR 0087, ADR 0109) | M2 | `apps/desktop/test/pet-state.test.ts`, `apps/desktop/test/pet-edge.test.ts`, `packages/host/test/host.test.ts` |
| E2E-HERDER-CARE | From midnight to 5 a.m. the time line before the owner's message says "late at night" and asks for one line about sleep unless a reply since midnight gave it; the voice holds the care and plain-Chinese rules; no reply line ends with 「。」 (ADR 0088) | M2 | `packages/herder/test/memory.test.ts`, `packages/herder/test/herder.test.ts`, `packages/herder/test/style.test.ts` |
| E2E-HERDER-ACCOUNTS | The Herder's system prompt lists the connected 小红书 / 知乎 accounts and apps from the first turn, and is rebuilt on the next turn after one is signed in or removed; the prompt holds the rule for 小红书 / 知乎 links (ADR 0089) | M2 | `packages/herder/test/accounts.test.ts` |
| E2E-MEMORY-CATCH-UP | A memory job falls through to the next model when one fails and passes the failed one over for 10 minutes; a review reads from where the last finished one stopped, a chunk at a time (80 lines or 24,000 characters since ADR 0101), and queues the next chunk; at start a review is queued when the owner said things no review read (ADR 0090) | M2 | `packages/herder/test/memory-jobs.test.ts`, `packages/herder/test/models.test.ts` |
| E2E-OWNER-PROFILE | The Herder and reviews keep the owner's profile card one line per field without a lasting marker, a new line replaces the old, the card comes first with every turn (ADR 0101); a name typed in the first run before the herd runs is written to the card when it starts; clearing a field removes it (ADR 0091). The card has three fields, 称呼, 身份 and 回答方式; an entry for another field is refused, and opening an older database deletes the entries of the four dropped fields in any status (ADR 0118) | M2 | `packages/core/test/memory-store.test.ts`, `packages/herder/test/memory.test.ts`, `packages/herder/test/memory-jobs.test.ts`, `packages/host/test/host.test.ts`, `apps/desktop/test/profile.test.ts` |
| E2E-PLUGINS | A plugin from a GitHub link is shown before install (commands, keys, skills, unused parts), installed with its key, its tools reach tasks through the gateway (only read-only ones without asking) and its skills are read through `tool_show`; the Herder reaches its read-only tools and skills through the catalog only after 「主管也能用」; off and remove clean up (ADR 0094, 0110) | M2 | `packages/host/test/plugins.test.ts`, `packages/herder/test/catalog-tools.test.ts`, `apps/desktop/test/plugins.test.ts` |
| E2E-MCP-WECOM | Scan once to connect office tools across WeCom services without changing the channel; Herder sees the connected app while its tools are available. Cancel or disconnect without exposing credentials or permitting stale tasks to call. A write waits for the owner and a deny never reaches WeCom. | M2 | `packages/host/test/host.test.ts`, `packages/host/test/wecom-account.test.ts`, `packages/host/test/pi-mcp.e2e.test.ts`, `packages/core/test/e2e/mcp.e2e.test.ts` |
| E2E-MCP-DINGTALK | A disconnected DingTalk account shows a 「连接」 button. A simulated browser authorization connects one user and organization without copying credentials to the UI. Task reads stay within the curated tools; every write needs a fresh Feishu owner decision. Deny, account change, or disconnect blocks a waiting write. A late status read cannot undo a cancel. | M2 | `packages/host/test/dingtalk-account.test.ts`, `packages/host/test/dingtalk-tools.test.ts`, `packages/host/test/dingtalk-approval.e2e.test.ts`, `apps/desktop/test/dingtalk-connection.test.ts` |
| E2E-HERDER-CONTEXT-PANEL | Each Herder request's provider usage is kept with the parts of what was sent (system prompt, memory, tools, folds, owner, Herder, tool results); the 上下文 tab adds them up per day with the cache hit rate and lists the items (ADR 0093) | M2 | `packages/core/test/store.test.ts`, `packages/herder/test/context-panel.test.ts`, `packages/host/test/host.test.ts`, `apps/desktop/test/herder-context.test.ts` |
| E2E-HERDER-CONTEXT-DB | Upgrading a version-16 `herd.db` copies it first, moves the Herder's conversation into `herder_messages` and `herder_rounds` with kinds and rounds and fills `herder_requests` from the stored replies; folds are saved as rows with the bookkeeping and come back from them after a restart; a compress range that cuts into a fold is refused, and an old cut is straightened only when the request stays the same (ADR 0095) | M2 | `packages/core/test/store.test.ts`, `packages/herder/test/context.test.ts` |
| E2E-HERDER-CONTEXT-TAB | The 上下文 tab is built from `herd.db` alone: the next request rebuilt as the Herder would send it, the folds placed where the model reads their summaries and nested as a tree, rounds, requests, use per day with cost and cache hits, messages a round at a time and a fold's originals; it answers `unchanged` until something is written (ADR 0096) | M2 | `packages/host/test/herder-context-view.test.ts`, `packages/host/test/host.test.ts`, `apps/desktop/test/herder-context.test.ts` |
| E2E-HERDER-WINDOW | The owner picks the Herder's working window (64K, 128K, 256K or the model's whole window); it never exceeds the model's, the 90 % fold follows it from the next request, other values are refused and the 上下文 tab shows 「工作窗口 128k（模型最多 1M）」 (ADR 0097) | M2 | `packages/herder/test/context.test.ts`, `packages/host/test/herder-context-view.test.ts`, `packages/host/test/host.test.ts`, `apps/desktop/test/herder-context.test.ts` |
| E2E-MAILBOX | A source's first look only remembers; later only new letters reach the Herder in one turn, quoted as other people's words; each is filed as now, digest or noted with a reason, only `now` is told, the turn starts no task, the digest comes once a day, three failed looks are told once; sources are added by the owner's word or on the 信箱 page (ADR 0099) | M2 | `packages/core/test/e2e/mailbox.e2e.test.ts`, `packages/herder/test/mailbox.test.ts`, `packages/host/test/mailbox-sources.test.ts`, `apps/desktop/test/mailbox.test.ts` |
| E2E-MAILBOX-ALL | Timers, mail, GitHub work and 小红书 are mailbox sources: a timer gives the Herder its words at the time (missed times once, `once` removed), a work source offers each letter with 「开任务 / 忽略」 or starts it after a trial run, a signed-out platform is skipped without failing, and old watches and schedules move in schema 19 (ADR 0100); on the 信箱 page a source opens in the same form to change, sending only what changed | M2 | `packages/core/test/e2e/mailbox.e2e.test.ts`, `packages/core/test/store.test.ts`, `packages/host/test/mailbox-sources.test.ts`, `packages/host/test/host.test.ts`, `packages/herder/test/tools.test.ts`, `apps/desktop/test/mailbox.test.ts` |
| E2E-MEMORY-PER-TURN | The system prompt never holds memory. Every turn (owner, answer, timer, letters, task result) brings the profile card, up to 1,000 characters of owner rules and decisions even on an unrelated turn, and up to six distinct entries close to the turn (ADR 0117). The recall block reaches the model but never stays in saved conversation history. A review runs after about 20,000 tokens, keeps preferences without a lasting marker and the lesson of a correction, and replaces a changed entry. A task's lesson names the owner's project (ADR 0101). | M2 | `packages/herder/test/memory.test.ts`, `packages/herder/test/memory-jobs.test.ts`, `packages/herder/test/memory-vectors.test.ts`, `packages/herder/test/context-panel.test.ts`, `packages/core/test/e2e/follow.e2e.test.ts` |
| E2E-LULU-VECTORS | Reject invalid mirror content. With `LULU_VECTOR_E2E=1`, download and verify the Chinese model, index three notes and example requests, reopen the database, repair an incomplete file and recall the correct note with fetch disabled. | M2 | `packages/host/test/embedder.test.ts` |
| E2E-MEMORY-EXAMPLES | An entry comes with a turn only when the turn is close (cosine ≥ 0.65) to one of its example requests or to the entry itself; shared words alone bring nothing, and without the vector model a turn brings only the profile card and the rules. What a turn brought comes with the turns of the next 10 minutes. The review, the lesson job and the experience job write 2–3 example requests with each entry but the profile and leave out general know-how; older entries get theirs from the memory model, 10 at a time, and an entry given none is not asked again (ADR 0117). | M2 | `packages/herder/test/memory.test.ts`, `packages/herder/test/memory-jobs.test.ts`, `packages/core/test/memory-store.test.ts` |
| E2E-HERDER-FOLLOWS | A timer whose words say 「没有就不用说」 and whose reply only says nothing fits is held back by a separate SEND/QUIET check; a timer without such words is not checked; reading a GitHub issue brings its open, closed and merged pull requests (ADR 0102) | M2 | `packages/herder/test/herder.test.ts`, `packages/herder/test/lookup.test.ts` |
| E2E-HERDER-SOURCES | The Herder's prompt asks it to look facts up before answering and to end such an answer with a 「出处：」 line of the pages it read, 「出处：没查，凭我知道的」 for advice it did not look up, and no 出处 for small talk; a source whose link no tool, task or owner message showed is taken out before the reply is sent, a page passed to a tool that answered counts, and when none is left the line says the answer came from memory ([ADR 0116](../adr/0116-the-herders-answers-name-their-sources.md)) | M2 | `packages/herder/test/herder.test.ts`, `packages/herder/test/sources.test.ts` |
| E2E-HERDER-ALERT-CLOSES | A 「重试」 card is sent only for the owner's own waiting words and only once; when what it held runs it becomes 「刚才没连上模型，后来已经接着处理了。」 without a button; a one-off runner leaves host cards and queued messages untouched. On host start, and on a tap with nothing waiting, an old one becomes 「这条提醒已经过时，关掉了。」 and an unsent one is dropped (ADR 0037) | M2 | `packages/core/test/e2e/herder-alert.e2e.test.ts`, `packages/herder/test/herder.test.ts` |
| E2E-HERD-UI-CHOICES | The Herder's reply with a herd-ui block is drawn as components in the pet and in Feishu; a pressed choice reaches the Herder as the owner's answer and the card shows it; an unreadable block is rewritten once, then sent as words only (ADR 0074) | M2 | `packages/core/test/e2e/herd-ui-choices.e2e.test.ts`, `packages/host/test/pet.test.ts`, `packages/herder/test/herd-ui.test.ts`, `packages/channel-feishu/test/herd-ui-card.test.ts`, `packages/channel-feishu/test/herd-ui-fallback.test.ts` |
| E2E-HERD-UI-IMAGE | A picture the Herder shows as a Markdown image (or a herd-ui `image` item) is drawn in the text in the pet, copyable from a right-click menu (read only by main, only real pictures) and uploaded into the Feishu card, named by its path when it cannot be shown; a task result with a repaired block is said, not dropped (ADR 0075) | M2 | `packages/protocol/test/herd-ui.test.ts`, `packages/channel-feishu/test/herd-ui-image.test.ts`, `apps/desktop/test/open-file.test.ts`, `apps/desktop/test/markdown.test.ts`, `packages/herder/test/herd-ui.test.ts` |
| E2E-WESTOCK-QUOTE | Asking for market or ticker quotes is answered by `tool_call` on read-only `WESTOCK_QUOTE` when 腾讯自选股 is enabled (Smartbox lookup + GBK `qt.gtimg.cn` decode, no task started, for the Herder and a task alike), and pinned SHA-256 `westock` CLI install/removal + task `PATH` injection are verified (ADR 0076, 0110) | M2 | `packages/host/test/westock.test.ts`, `packages/herder/test/tools.test.ts` |
| E2E-DANJUAN-HOLDINGS | Connecting 雪球基金 requires risk confirmation before interactive login, detects expired `result_code: 300001` sessions as `signed-out`, reads multi-account fund holdings + `days`-day NAV returns through read-only `DANJUAN_HOLDINGS` (Herder and tasks alike, `tool_call`), and clears session on logout (ADR 0077, 0110) | M2 | `packages/host/test/danjuan.test.ts`, `packages/herder/test/tools.test.ts` |
| E2E-MODEL-PROXY | A model request goes through `HTTPS_PROXY` when the system has one and `NO_PROXY` does not name its host, and stays direct for `api.deepseek.com` by default and for loopback (including `[::1]`); invalid proxy settings produce a safe error without a direct retry ([ADR 0098](../adr/0098-model-requests-follow-the-system-proxy.md)) | M5 | `packages/herder/test/model-fetch.test.ts`, `packages/host/test/proxy.test.ts`, `packages/host/test/probe.test.ts`, `packages/herder/test/logins.test.ts` |
| E2E-MODEL-FOUND | Model services in Claude Code, CC Switch, Codex, DeepSeek Harness, Pi, OpenCode and environment variables are found without writing or running anything, merged by address and key, shown as small chips with only a key hint, and one is added with its key and listed models when the owner taps it; × puts one away across looks and restarts (a hash, never the key, in the config) and 恢复 brings them back (ADR 0107) | M5 | `packages/host/test/key-finder.test.ts`, `packages/host/test/host.test.ts`, `apps/desktop/test/found-services.test.ts` |
| E2E-TOOL-CATALOG | One catalog holds every source's tools and every task's `tools/list` is the same fixed set whatever the owner connects; `tool_search` matches names, toolkits and descriptions, names the service that is off when nothing matches, and lists the open connections for an empty query; `tool_show` gives a schema, and a skill whose file changed is refused; the Herder reaches read-only tools (`isReadOnly`) through `tool_call` and gets a tool error, not a card, for anything else; `connection_open` asks the owner on a card and does nothing until a second call without `why`, which starts the same work as 应用连接 and is refused when the owner was not asked first, answers `已经开着了` when open, does nothing on 不用, and cannot close one (ADR 0110) | M2 | `packages/core/test/tool-catalog.test.ts`, `packages/core/test/mcp-gateway.test.ts`, `packages/herder/test/catalog-tools.test.ts`, `packages/core/test/e2e/tool-catalog.e2e.test.ts` |
| E2E-DOCS | An article an agent writes in `~/.agentherd/docs` shows on the 文档 page with its title, conclusion and body; folders, pins, rename, move and delete change the files and each change is a Git commit; `DOCS_CHECK` names missing pictures and broken blocks with line numbers; main serves pictures and HTML only from inside the folder; the owner edits an article in place, it saves as the owner types and is committed once after the owner stops, and a save never overwrites what an agent wrote meanwhile; a block's handle menu turns the block into another kind (keeping its text), duplicates it, adds a line below it or deletes it; a right-click on a picture opens its menu with its address, 复制图片 (only when the picture itself shows) and its path or link; the line under the title says only when the article last changed, and tasks are not asked for `by`, `agent` or `created`; an article an agent finishes is told once in the Herder's conversation with an 打开 item; one a running task writes waits for that task's report, which shows it as an 打开 item instead, and is told on its own only when no report named it; the pet's 打开 shows an article on the 文档 page, not in the default Markdown app (ADR 0108) | M5 | `packages/host/test/docs.test.ts`, `packages/host/test/doc-hold.test.ts`, `packages/core/test/e2e/report-files.e2e.test.ts`, `packages/core/test/e2e/tell.e2e.test.ts`, `apps/desktop/test/docs.test.ts`, `apps/desktop/test/doc-blocks.test.ts` |
| E2E-AGENT-OWN-MODELS | An agent with its own sign-in and models (Antigravity, DeepSeek Harness) starts with an empty model list and no model env; a model the owner names is set in its session (matched to the agent's model ids) and shown on the task; Antigravity is found in `~/.local/bin` and runs with settings that ask first (ADR 0104); DeepSeek Harness is found from the installed app before `PATH` and runs read-only (ADR 0106) | M2 | `packages/core/test/e2e/model.e2e.test.ts`, `packages/host/test/agents.test.ts`, `packages/acp-client/test/connection.test.ts`, `packages/acp-client/test/mapping.test.ts` |
| E2E-AGENT-ZCODE-PREPARE | New, loaded and replacement sessions confirm `build` within one timeout before any work, including queued follow-ups, replay and summaries. Mode or minimum stable bridge version cannot be overridden. Disagreement, timeout or exit prevents dispatch. Drift starts shutdown before approval cards are updated. Session lifecycle operations are serialized; MCP initialization and listing remain available during setup, but calls are refused until ready. A named model must be confirmed as effective, including on recovery; an unconfirmed model prevents dispatch. (ADR 0112) | M2 | `packages/core/test/e2e/prepare.e2e.test.ts`, `packages/acp-client/test/connection.test.ts`, `packages/host/test/agents.test.ts` |
| E2E-AGENT-ZCODE-ACCOUNT | A fresh explicit owner request authorizes only the owner's complete work text and model, once. Only the matching answer to AgentHerd's dedicated ZCode folder card carries that grant to the selected directory; a generic question cannot. Herder follow-ups carry the full fresh owner message naming one saved task by title, full ID or eight-character ID. Tool arguments and non-owner triggers cannot grant authority. Ordinary tasks never fall back to ZCode, and an unavailable saved ZCode task stops without substituting another agent. (ADR 0112) | M2 | `packages/herder/test/tools.test.ts`, `packages/core/test/e2e/prepare.e2e.test.ts` |
| E2E-AGENT-ZCODE-WEBFETCH | An identifiable ZCode WebFetch request with a safe, validated `rawInput.url` shows that destination and needs the owner's one-time decision in any mode unless already denied. A missing or unsafe destination cancels without a card; title text cannot supply it. (ADR 0112) | M2 | `packages/core/test/pipeline.test.ts`, `packages/core/test/e2e/prepare.e2e.test.ts` |

### E2E-PET-DRAG platform verification

A Windows Electron check with a temporary profile and stub host restored Claude
on both edges of a 1536 by 816 DIP work area. The resting image measured 56 by
100 CSS pixels. Its hand line was within one DIP of each edge. Restoring applied
no animation. A hover event showed the full figure at the same window x. After
leaving, the full figure was still visible at 400 ms and the returning grip used
a 300 ms animation. On each side, a native mouse click in a transparent corner reached
the window behind the pet. The `pet-dock-controls` fixture also checks Miku's
tilted frame: on each side between 75 and 85 percent of sampled points inside the
figure box hit the pet and the rest pass through. macOS visual verification
remains pending.

### E2E-WEIXIN-HERDER (local preview)

Use a temporary host, socket, local binding and faux provider. Send desktop text, then two phone messages and a task request. Verify separate replies, retained phone context, original owner text and no task before confirmation. Run supervisor.test.mjs and remote.test.mjs under scripts/lulu-v2/weixin in the outer repository. Live provider and phone acceptance remain separate.

Test immediate follow-ups without an idle delay. Ask for a folder without a destination, supply the destination and verify both owner lines in the preview. Repeat after an intervening command or expiry and verify no stale merge. Exercise missing, conflicting and successful receipt codes. For a paid synthetic run with no phone transport, run node scripts/lulu-v2/weixin/supervisor-live.mjs --live from the outer repository. Check the tool names and zero tasks, including the desktop consultation and negation checks.

Exercise the optional immediate reply in remote.test.mjs and desktop-live.mjs under scripts/lulu-v2/weixin. In a disposable desktop, use synthetic delivery receipts to confirm and deny separate writes. Verify the actual files and reject duplicate decisions. Exercise stalled status reads, changed approvals, lost bindings and unrelated events offline. A compound command must keep all steps visible.

For continuation, run node desktop-live.mjs --live --continue from scripts/lulu-v2/weixin in the outer repository. Restart the disposable desktop and listener after one approved synthetic write. Read the same task, confirm a follow-up, reject replay, and verify the ID, task count, report and file. Run node supervisor-live.mjs --live --references for classification only. Both commands use paid model calls. Test ambiguous references, expiry, rebind and unavailable sessions offline.

## Lulu preview shared notes (ADR 0119)

Run node --test supervisor.test.mjs from scripts/lulu-v2/weixin. Add a synthetic fact on the pet, query and edit through owner polling, reject a stale withdrawal, restart the Host and verify the latest source. Withdraw after reading and check absence from lookup, retention in prior replies, rejection of a stale listener session and isolation after rebinding.

## Local task concurrency (ADR 0120)

Run the core local-concurrency E2E and workspace tests. Hold one approval, submit a second turn in an overlapping folder, and let a sibling task finish. Verify stale approval taps cannot decide a new card. Cancel one waiter and crash a writer after its approved append. Check file contents and that the next waiter proceeds. Synchronize two Git copies with both shared and independent edits and verify that the conflicting version is recoverable and the index is unchanged.

## Long conversation follow-up (T6)

Run packages/herder/test/context.test.ts. Force a fold with 40 synthetic tool rounds, reopen SQLite and check both the original refusal and a tool error beyond the normal block preview. Verify that a model-written fold also retains a refusal pointer and that skipped or quoted text does not create one.

The optional paid check from the repository root is `node scripts/lulu-v2/context-live.mjs --live`. It uses a synthetic transcript and a fake task host. Verify the answer names the declined operation, cause and error code, that the original was read and that no task was started or continued.

## Weixin denial and connection recovery (T7)

In scripts/lulu-v2/weixin run `node --test *.test.mjs`. Include the installed SDK with mocked HTTP and verify that an expired send stops the batch before another confirmation.

The optional paid check `node desktop-live.mjs --live --offline` uses a disposable Electron profile, Pi and a simulated Weixin transport. Drop a denial receipt, interrupt polling twice, try both actions on the old desktop card and chat locally. Replay the message and old code on reconnect. After shutdown verify one persisted denial, no pending approval and no target file.

## Daily desktop checks (T8)

After building the desktop, run `node scripts/lulu-v2/desktop-test.mjs --daily` at the repository root with Poppler installed. Drop a generated two-page PDF in the real renderer. Verify the quoted text and page, fold the pet, and capture one goal reminder at the notification boundary. The optional paid `--daily --live` run also schedules a one-time reminder and checks its delivery and removal. Use the host mailbox-sources and herder lulu-recall tests for GitHub subscription persistence with fake GitHub responses and note search after edits, deletion and restarts.

### Lulu resting pose rotation

After an idle activity finishes, avoid the two most recent resting clips when at least three are available. Keep the existing idle timer and crossfade. Cancelling the activity before its timeout preserves the previous resting choice. Reduced motion still uses the static portrait.

The upper image adds its premultiplied color to the lower image inside an isolated group. This keeps the shared silhouette opaque at the midpoint without blending with the desktop. In apps/desktop run `node_modules/.bin/electron test/lulu-fade.cjs` to verify the midpoint. After building, run `node scripts/lulu-v2/desktop-test.mjs --motion` from the outer repository root to sample two complete idle cycles with roaming disabled.

The local preview has four quiet resting clips with a longer first frame and unchanged subsequent frame timing. The wave, panda, nightcap and snack clips use the existing occasional activity timer. The static portrait and task-driven moods are unchanged. The outer legacy desktop continues to use its original clips.

Idle transitions use a fixed per-clip offset and uniform scale around the source foot line (188/192). Apply placement to the incoming layer only and clear it for static or fallback portraits. Retain bath and eat in the local library but skip them during automatic selection because of jumps at their boundaries.

### Local Lulu motion gallery

The expanded Lulu chat header opens a local gallery with the 15 recent additions first and all 38 clips available. Selecting a clip previews it in the panel and on an idle pet. Working and approval states retain priority. Reduced motion keeps the portrait still. The panel can adjust idle intervals (10–25, 20–60 or 60–120 seconds) and exclude individual gestures from automatic idle selection. Preferences persist locally. Manual previews neither send messages nor alter task state. Roll, foam, bath and eat are manual only.

Lulu card scenario (lulu-memory.test.ts): repeat a preference, correct it, forget it and verify a manual field survives.

Lulu owner memory scenario (scripts/lulu-v2/weixin/supervisor.test.mjs in the parent project):
set style and project on the phone, query and correct on desktop, verify a phone
prompt omits identity and project, restart the Host, update the phase, clear
both entries, rotate the binding and reject stale edits.

### Lulu assistant and local package (ADR 0123)

The fourth pet tab shows usage, opt-in local reminders, three agent drafts and
connection checks, fixed Mac shortcuts, reactions, local readback and input focus.
Timers defer when quiet, busy or awaiting approval. No external message is sent.
See lulu-assist.test.ts and the pet-dock Electron scenario for the assistant tab,
utility feedback and unsent draft. The parent supervisor.test.mjs checks numeric
phone usage and private history isolation.

On macOS with local Pi and Codex assets, run node scripts/package-mac.ts
--local-preview from apps/desktop with the preview app closed. Verify the ad hoc
signature, launch via the packaged listener command in scripts/lulu-v2/weixin,
check the bound observe profile, then close the preview and launch the original
command to restore development mode. No DWS or distribution image in this build.

The Lulu work-context scenario covers grounded extraction, scoped recall,
deletion, superseded focus, restart, and owner isolation in lulu-topic.test.ts
and lulu-host.test.ts. tools.test.ts and weixin-start.test.ts cover routing.
The pet-dock scenario checks a topic button fills an unsent draft. Parent
supervisor.test.mjs exercises a simulated owner across both endpoints.

Lulu preview regression covers Unicode page boundaries, changed merge
inputs, selected-page skill and workflow requests, rest days, local voice
replay, context reset and budget queries after the daily limit.

Lulu analysis scenarios cover multiline text, missing methods, quoted
requests, unbound channels and numeric workflow names with page selection.

Set a project on desktop, update the phase on mobile, repeat the category,
query both ends, switch category and forget. Reject malformed project
details and preserve manually edited profile values during review.

Check a numbered request reaches the worker with line references while
the task title stays unchanged. Reject gaps, duplicates and decimal lists.

Exercise empty and long reports, older blocked work ahead of recent
completions, and rejection of stale approval after a change of binding.

Read a local decision at the daily budget limit, check that the mode is
unchanged, forget the decision and verify that it disappears without a model call.

Test an unavailable model with one attempt remaining. A blocked fallback
must stay available for the next request. Check oversized phone replies,
whole-pair eviction, and the daily usage breakdown by source.

In a temporary binding, write a long text from desktop and choose page two
on the phone. Reject an invalid destination before analysis, check the
workflow receives only the selected text, reject desktop confirmation of
the phone draft, confirm once on mobile, then reopen the Word file. Check
invalid UTF-8, a duplicate destination and multiline Unicode conversion.

Check automatic and named joint reviews, parallel fan-out, partial
failure, ordered synthesis and suppression after a binding change.

Move the desktop clock across both delay thresholds. Verify pending owner
actions precede stuck work, busy periods defer, and unchanged stages do not repeat.

Propose a correction on desktop, confirm on the bound phone and compare
the two branches of a joint review. Test a single available attempt, stale
confirmation, retention order and deletion from the other channel.

An ACP mock reports just the first of two requested items. Verify done
status, a checklist warning and a queued lesson. Ignore unmarked requests.

A mobile joint review omits risk evidence. Check the desktop reads the
derived hint and uses it with confirmed feedback in the next matching
analysis. Test removal, changed rubrics, repeated misses and stale binding.

Verify a late checklist warning changes the brief and yields a single
non-celebratory notification after the busy period.

### One invited desktop task and a second private task

In assist mode, seed two completed tasks in a temporary Host. Verify empty
discovery, invite A and check B remains hidden. Refuse a write with a
report ticket. Confirm a text invitation and send a multiline message
through the socket to a synthetic Pi. Check the original session ID, exact
text and untouched B. Reclaim during dispatch and before report delivery.
Restart without a host connection and block ambiguous messages until exit.

Run scripts/lulu-v2/weixin-supervisor/host-4b.test.mjs and supervisor.test.mjs
from the Lulu repository together with packages/host/test/weixin-read.test.ts,
packages/core/test/e2e/weixin-text.e2e.test.ts and packages/pi-acp/test/bridge.test.ts.
These fixtures do not establish compatibility with a live provider or phone.

### Handoff while the desktop turn is running

Hold the synthetic desktop Pi on a fixture file. Invite and confirm while
it runs. Verify early text is discarded. Release the fixture, inspect,
acknowledge readiness, send a new message and verify desktop exit precedes
the isolated load. Check both IDs and the exact transcript tail. Repeat
with a desktop steer, native relay, late permission dialog, dirty exit,
changed file, missing receipt and an unrelated task notification. Use the
same five test files as the preceding scenario. See ADR 0127.

### Weixin model choice and attachment retry

With synthetic credentials and no default Pi model, list compatible pairs.
Require a preview, rotate the credential and reject stale approval. Reject
a conflicting task, excluded executor and recognized price ceiling. Verify
no provider probe or implicit switch on startup failure. Run
packages/host/test/weixin-dispatch.test.ts and packages/core/test/e2e/model.e2e.test.ts.

Use the local bridge fixtures in scripts/lulu-v2/weixin-supervisor
(supervisor.test.mjs and delivery-4b.test.mjs). Interrupt each delivery
phase. Report a missing file after acceptance and verify no second upload.
Confirm one retry and inspect its parent, evidence and owner feedback.
Repeat with a changed file, expired code, replay and generic confirmation.

Use weixin-supervisor/runtime.test.mjs and host-4b.test.mjs to check a
shared style against a stale phone preference. Delete it on desktop while a
refresh is in flight. A newer comparison must win without rewriting either
store, transferring unrelated notes or replaying offline commands.

While task A is connected, send a resume or queued note command for B,
a batch creation command, an attachment retry and a memory edit. Check
both the phone dispatcher and direct Host calls. Verify no prompt or
reservation and then pass ordinary multiline text unchanged. See
weixin-supervisor/task-access.test.mjs and packages/host/test/weixin-read.test.ts.

Drop the reply after a confirmed start. Reconcile the request twice and
verify one task, both goal links, one observation and no replay. Repeat
after reopening the journal. Exercise duplicate attachments with permissive
model decisions, identical bytes under a second name, a stale confirmation
after feedback and more than sixty intervening attempts. See supervisor.test.mjs
and delivery-4b.test.mjs in weixin-supervisor.

Reopen P2 with a queued note and legacy permission flags. Finish the
original fixture task, verify the note is visible and count zero automatic
submissions. Repeat with an investigation request after restart. Run the
restart cases in scripts/lulu-v2/weixin-supervisor/supervisor.test.mjs.

In the supervisor and delivery-4b tests, stage two pending files, misclassify
a reply as explicit consent, then cancel a retry for another file. Verify
that neither unrelated file is sent or forgotten. Replace one preview,
reopen the journal and check the previous goal ID, new version, and absence
of persisted consent. Repeat with colliding display codes and distinct
internal nonces.

Use task-access.test.mjs and supervisor.test.mjs to cancel while discovery
or grant is pending and to cancel a queued code in the same inbound batch.
Expect no accessible grant and revoke a late token. Drop the initial
text grant receipt while the desktop is idle, running or settling. Verify
one grant, no forwarded old text, and two matching progress checks before
display. Reclaim between checks and confirm no ready notice or prompt.

In packages/host/test/weixin-style.test.ts, start with no shared style,
write one and delete it. A delayed write based on the first empty state
must conflict. Change the binding during transaction verification and
check that no row or revision survives. Protect manual profile entries.
In weixin-supervisor/host-4b.test.mjs and runtime.test.mjs, use a temporary
Host socket, race a deletion, replace the session and check that the
client never falls back to an unconditional mutation or exposes revisions.

Use weixin-supervisor/style-outbox.test.mjs and host-4b.test.mjs. Verify a
bound style edit survives reopening its local database, applies once over
a temporary socket after reconnect and never reaches the model as pending
text. Exercise a missing baseline, invalid binding, pending deletion,
desktop deletion, stale input, paused synchronization and lost responses.
Count writes across restart and verify that uncertain attempts are read back
without replay.

In core/test/e2e/weixin-text.e2e.test.ts, lose an isolated reply, attempt
a new phone grant, and return through the desktop. Verify a failed commit
retains the reservation after reopening the database. Exercise a missing
desktop exit and an abnormal release. In pi-acp/test/bridge.test.ts inject
a tool start, update, end or dialog during load and verify zero prompts.
In weixin-supervisor/task-access.test.mjs and supervisor.test.mjs fail the
first revocation, verify local isolation, then explicitly retry or exit.

After a synthetic isolated reply, exit with code 7 or emit a late tool
event on stdin EOF. In both cases verify the original report, an empty
transcript, a blocked second request and exactly one prompt in
`packages/core/test/e2e/weixin-text.e2e.test.ts`.

In the same fixture change the session file between desktop exit and
isolated load. Verify that a second invitation and automatic continuation
remain blocked. Reopen the database between release and reservation.
Reject a missing release ID, a different ID and a match on another task.

In `packages/core/test/e2e/weixin-text.e2e.test.ts`, insert a second
persistent task outside the restored set with a case variant of the same
Pi session ID. Verify no phone, owner or automatic resume starts Pi. Insert
an alias between reservation and commit and check that both transcripts
stay empty, the old report survives and the reservation remains in place.

In `packages/core/test/e2e/weixin-text.e2e.test.ts`, lose a phone reply,
return as the desktop owner and fail writes of the finished report.
Expect the original session to receive only those two prompts. Verify
the next automatic prompt and phone grant stay blocked. Try stale,
closed, mismatched-session and mismatched-report recovery records.

In `weixin-supervisor/supervisor.test.mjs`, withhold a relay message
until after withdrawal and restart. Check that stale text and voice do
not reach normal planning or parallel classification. Open a fresh grant
and deliver a delayed exit command. Only a fresh exit may revoke it.

In `weixin-supervisor/delivery-4b.test.mjs`, restart after eight days
with an interrupted dispatch referencing three goal versions and a
separate confirmation. Reconcile once and check both task links without
transferring them to earlier versions. Age out the resolved chain on the
next cleanup cycle. Repeat interruption during attachment send and
verify the confirmation survives without another send or a live offer.

In `weixin-supervisor/style-outbox.test.mjs`, invalidate the binding
between applying a queued edit and receiving the response. Reopen the
database, check that no style is visible, then verify the result on
a valid read with exactly one write across the restart.

On POSIX, use disposable Node children in `packages/pi-acp/test/unit.test.ts`.
One exits zero on SIGTERM and one ignores it. Request retirement and close
concurrently. Verify neither qualifies for handoff and the latter exits by
SIGKILL after the grace period.

Inject malformed JSON before a valid isolated load response and verify
zero prompts. Truncate a desktop permission event at EOF and check no
isolated process starts. After an isolated reply, inject a truncated tool
event, invalid JSON or a missing type. Preserve the reservation and old
report in each case in `core/test/e2e/weixin-text.e2e.test.ts`.

Use a disposable child inheriting stdout after its parent exits zero.
Expect a drain timeout in `pi-acp/test/unit.test.ts`. Check partial UTF-8
characters spanning chunks and invalid byte sequences. In bridge tests,
inject queue, retry, message, compaction and unknown events outside the
isolated prompt and verify no usable grant or retirement proof.

In `pi-acp/test/bridge.test.ts`, close a desktop bridge with a disposable
Pi ignoring SIGTERM. Repeat while the initial state request is pending.
Check that the child PID is gone on return, startup fails and no prompt
reaches the pending session.

In the isolated bridge tests, use an MCP descriptor with a serialization
probe, change the folder, attempt a prompt before loading and then target
a different session. Verify that no descriptor was serialized, model and
mode changes were refused and one message to the original session succeeds.

In `core/test/e2e/weixin-text.e2e.test.ts`, leave a short-lived helper
with no inherited pipes in the desktop or isolated process group. Verify
zero phone prompts on desktop refusal and one uncommitted prompt on
isolated refusal. Exercise ordinary desktop shutdown with Pi exit codes
zero and seven. Reopen the release record and reject stale tickets and
a different session.

In `core/test/e2e/restart.e2e.test.ts`, open two handles on a temporary
database. Keep an active host task and relay, then update a closed task's
report after starting a one-off runner. Run a mock task through a local
relay, try to continue the host task and close the mock task. Verify the
host rows and relay remain unchanged and the local task was saved.

In `core/test/e2e/restart.e2e.test.ts`, interrupt a mock CLI task
between host construction and startup using two SQLite connections.
Fail the first queue write. Verify child cleanup, a merged queue and a
later notice for the CLI task. With eight interrupted tasks, verify five
are claimed first and three remain eligible on the next start.

In `core/test/e2e/weixin-text.e2e.test.ts`, fail shutdown reservation writes.
Verify that the mock Pi exits, its MCP token stops working and no end
timestamp is published. Retry as the owner during the fault and after
recovery. Check the session ID and prompt count. Restore a working Pi
with and without a previous release ticket and reject automatic resume.

In `core/test/e2e/restart.e2e.test.ts`, start with 50 newer tasks, six
old interrupted tasks, an unrelated old record and a missing queue ID.
Keep all recent tasks. Verify the first five interruptions are offered
once, the sixth appears on the next restart, unrelated history stays
outside the board and no agent starts automatically.

In `core/test/e2e/restart.e2e.test.ts`, fail the second outbox insert in
a mixed ZCode restart batch and verify the first insert rolls back with
the claim. Fail a question send and separately restart before its receipt.
Verify one plain notice, no buttons on recovery and no automatic prompt.
A late error from the original process cannot enqueue the notice twice.

### Confirmed report with a local write failure

In `core/test/e2e/notify.e2e.test.ts`, fail deletion after the fake channel accepts a report.
Restore writes and advance the retry clock. Check that the row clears without a second
channel call. In `core/test/outbox.test.ts`, also fail the reply link across restart and
check the reply target before and after repair. Fail both writes in a running process
and verify the in-memory receipt keeps replies attached to the same task.

### Withdrawal during outbox recovery

In `core/test/outbox.test.ts`, hold the first send open. Withdraw another row, deliver
a third through another sender and postpone the fourth. On release, only the postponed
message may go out at its new deadline. A late rejection after withdrawal must leave
the queue empty.

### Host restart during a one-off run

In `core/test/e2e/restart.e2e.test.ts`, use two connections to a temporary database.
Restart the host with a running CLI task already queued for interruption. Verify its
session, task and outside action remain unchanged and no prompt appears. After CLI
shutdown, a subsequent host can ask once. An unrelated runner cannot release the
reservation, and an unfinished task stays protected.

### Older Pi tasks after a hard stop

In `core/test/e2e/restart.e2e.test.ts`, place six open desktop Pi snapshots behind
50 recent records. Two starts recover five and then one without opening an agent.
Check the shutdown marker and skip unmarked, replaced and CLI sessions. Fail the
marker write during a session change and verify that the original snapshot survives.

### Concurrent changes during Pi text handoff

In `core/test/e2e/weixin-text.e2e.test.ts`, mutate the saved task in the last grant
check after isolated load. Reopening, a new end timestamp, a new version, a directory
or model change, a failure, a one-off reservation or an open approval must prevent
submission. Start retirement before reply commit and verify that neither transcript
entry is saved and the unresolved reservation prevents another attempt.

### Synchronous revocation during Pi handoff

In `core/test/e2e/weixin-text.e2e.test.ts`, abort inside a grant callback that returns
true. Before retirement desktop Pi must stay open. After load there must be no
reservation. After reservation there must be no prompt. After submission there
must be no transcript commit. Keep the reservation in the last two cases.

### Competing phone request claims

Use two temporary SQLite connections in `core/test/store.test.ts` to verify
single-writer request settlement. In `host/test/weixin-read.test.ts`, race a
second claim before enqueue and replace a claim before dispatch. Neither case
may prompt the agent. A late result after reclaim cannot overwrite a terminal
outcome, expose a report or rotate the grant when settlement fails.

### Delayed task writes after CLI shutdown

In `core/test/e2e/restart.e2e.test.ts`, flush the old CLI board after a second
connection writes a new host report. Verify that the report survives. Repeat with
a replacement Pi session and check the matching host recovery marker. While the
reservation exists, neither a host nor another CLI runner can replace the task.

### Late session exit after CLI shutdown

Use two registries in `core/test/e2e/restart.e2e.test.ts`. The host cannot register
a reserved CLI session. After release and host registration, a late CLI exit must
leave the host session working, emit no transition and leave its outside action
in progress. Check that the current owner can still mark an action uncertain.

### Failure after loading a desktop Pi session

In `core/test/e2e/weixin-text.e2e.test.ts`, fail registry admission or the reopen
transcript write. Verify exit, no prompt, revoked MCP access and an explicit retry
with a new token. Combine registration failure with a nonzero Pi exit and check
that phone writes and automatic continuation remain blocked.

### Interrupted isolated session load

In `core/test/e2e/weixin-text.e2e.test.ts`, withdraw the grant after loading a
closed task but before reserving a prompt. Compare successful and nonzero exit.
Verify no prompt, no clearance of a replacement ticket, and no second load or
reservation through a second SQLite connection after the first closes mid-load.

### Pi model fallback after an uncertain exit

In `core/test/e2e/weixin-text.e2e.test.ts`, fail a first turn before output.
Compare a clean exit with a nonzero exit and a clean exit whose shutdown
ticket was replaced. Only the first case may send a second prompt. Check
the replacement ticket survives and no switch is recorded in the other cases.

### Pi preparation failure before a prompt

In `core/test/e2e/weixin-text.e2e.test.ts`, make the initial Pi child exit
during session creation. Check that no backup prompt is sent. Repeat with
a failing backup child after a clean first retirement, verify both tokens
are revoked and block automatic continuation. Reject pre-session ticket
clearance for an ended task, an assigned session or a different ticket.

### Pi failure during ACP initialization

In `acp-client/test/connection.test.ts`, reject initialization from a test bridge
that ignores termination. Check that the Pi child is gone when startup rejects.
In `core/test/e2e/weixin-text.e2e.test.ts`, exit before initialization on first
launch, desktop reopen and isolated handoff. Verify the task remains fenced,
no backup dispatch occurs and no MCP token or phone prompt is issued.

### Isolated bridge startup window

In `core/test/e2e/weixin-text.e2e.test.ts`, pause the test bridge before
initialization. Verify another load is blocked and abort preserves the guard.
A failed ticket write or revoked grant before launch must leave no process
startup trace. A missing executable must not leave a spurious reservation.

### Desktop Pi reopen during phone access

In `core/test/e2e/weixin-text.e2e.test.ts`, pause desktop ACP initialization
and try to claim the closed task for a phone load. Verify rejection and a
retained guard after interruption. Reject an outdated desktop task before
launch and replace the guard during registration to verify no prompt runs.

### Desktop return cannot clear a newer handoff

In `core/test/e2e/weixin-text.e2e.test.ts`, start a shutdown during a desktop
turn that began with no marker. Also replace the pending submission or add
a shutdown ticket during desktop reconciliation. Check that the newer record
survives, no desktop return is recorded and phone access stays blocked.

### Competing Pi loads across hosts

Pause phone or desktop initialization in the Weixin text suite. Ask another
desktop host to reopen the task and verify rejection before spawn with the
original ticket intact. In the store suite use two database connections to
check independent tasks, mismatched tokens and a delayed release after reclaim.

### Pi host crash and unresolved submission

In `core/test/pi-transfer.test.ts`, use a temporary database and two test
processes. Kill the test host while the registered private group remains.
Verify no reclaim until the group exits. Check that a late finalizer cannot
release a new claim. Simulate denied probes, a missing group registration,
a group write failure, foreign ownership and reused PIDs. Inject an audit
failure during late recovery. Check that the claim, shutdown marker and
outside action roll back together. Retry and verify that only the recovered
task's unfinished action becomes unsure.

In the restart suite acquire a task during board selection. Confirm only the
unrelated interrupted task receives recovery treatment. In the Weixin text
suite check that an old board cannot replace a newer report, a replaced
writer cannot commit a late reply, and only an explicit desktop turn can
resolve an orphaned submission. Verify the original phone prompt never runs
again.

### Pi launch gate and late recovery

Kill the isolated test host before it records the group. The waiting
launcher exits without creating the target marker. Verify recovery of
the gated record and refusal of the legacy starting record. Exercise
registration rejection, cancellation, literal arguments and the first
ACP request in the connection suite.

Advance a fake clock with two hosts and an occupied Pi. Check open and
closed tasks. Simulate a late group exit, an action write failure, a board
write failure, a failed release and an outbox rollback. Verify one notice,
no replacement question, no replay and a retained unresolved submission.
Stopped hosts and one-off runners must not sweep the shared database.

When a late interruption notice cannot read or mark the owner's uncertain
actions, roll back the notice and keep the interrupted task queued. On the
next scan verify one complete warning, no replay and an unchanged pending
phone submission.
