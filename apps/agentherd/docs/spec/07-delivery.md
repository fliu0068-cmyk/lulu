# 07. Delivery

### E2E-LULU-HERDER-STOP

In `packages/herder/test/owner-stop.test.ts`, script one model batch that
hands work to a task and then tries to end a different task. Close the
first request synchronously and during the wait. Check actual callbacks,
renames, model calls, alerts, replies and restart state. Repeat during
backoff, key lookup and pairing loss. Preserve a fresh owner turn, a
separate pending message and two concurrent public reads. Lose the model
response after a connection question and count the questions.
In `page-journey.test.mjs`, interrupt a review read by losing the pairing
or making its check throw. Expect no follow-up model call or stale message.
The paired and dismissed controls still reach the model, with feedback
only for the current review.

### E2E-LULU-OWNER-PAGE-REQUEST

In `current-page.test.mjs`, request the sole current page in text and a
voice transcript. Vary the model proposal independently. Verify refusal,
topic change, two reports, duplicate names beyond the display window,
choice expiry, context and pairing changes, repeated envelopes, missing
receipts, explicit repeat requests, restart and owner feedback. Inspect
the decrypted bytes. In `page-journey.test.mjs`, run Pi through creation,
a separately approved edit and recovery after first contact. Use simulated
transport and a scripted model. Check actual phone delivery separately.

### E2E-LULU-PAGE-RECEIPT

In the native adapter's `page-receipts.test.mjs`, approve two attempts
with the same bytes and call ID on separate requests. Fail the second and
deliver a late completion. Neither the old offer nor the failed attempt
can be read. Test restart, binding loss, a different owner, equal times,
a running task, 1 MiB and 24 hours. Keep an approved version visible after
10,000 unrelated decisions and 2,000 transcript entries. List twelve
versions five at a time while new versions arrive and ordering changes.

### E2E-LULU-HEADING-REVISION

Create a page containing a plain heading, CRLF, non-ASCII prose and an
entity. Ask for a larger or blue heading after picking up the original.
Compare the version and both headings on the second card. Approve once.
Compare all bytes in the file and the second attachment. Repeat with an
implicit request, a refusal, two headings, a changed file, a whole-page
write, an extra paragraph and an event handler. Require no unverified
update. Preserve the paired desktop to voice flow for a page made of a
single main. Reject changed text there or a main next to other prose.
Exercise late answers, link and directory replacement, disk and
readback failures separately. See `page-journey.test.mjs`,
`checked-heading.test.mjs` and `checked-page.test.mjs` in the Lulu Weixin
adapter. They use a scripted model or callbacks and a simulated transport.

### E2E-LULU-MEMORY-PROGRESS

Run `packages/herder/test/memory-progress.test.ts` with the real Herder
loop, in-memory SQLite and a scripted provider. Remove one entry. Reject
a save without owner evidence, search, then repeat the missing removal
fifteen times before the scripted final reply. The original script has
nineteen provider requests. Stop after five, with one owner-facing account
of the completed removal and failed save. Do not expose a raw identifier.

Verify a changed target, replacement, restored entry, new evidence, blank
identifier, a new owner turn and unrelated reads. A failed operation in
an atomic batch writes nothing. Once stopped, no further memory tool call
in the same batch can write.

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
| E2E-LULU-PROJECT | Start a new page with 0, 1 or 2 dirty namesakes. With scripted replies and installed Pi, allow one write by quote and check the read-back and unchanged original files and indexes. Pick an existing folder with spaces from the other surface in both directions. Reject a wrong folder and a replay. | Lulu | [Native channel tests](../../../../scripts/lulu-v2/weixin/native-channel.test.mjs), `packages/herder/test/tools.test.ts`, `packages/herder/test/herder.test.ts` |
| E2E-LULU-EXCLUSIVE-PAGE | Run the production gate with a temporary task folder. Save another file during approval on Weixin or the paired pet. Include both different and identical bytes. Preserve it, stop the task and offer no pickup. Verify one approved create and readback, cancellation, links, a replaced folder, changed input, late decisions and reuse. | Lulu | [Native channel tests](../../../../scripts/lulu-v2/weixin/native-channel.test.mjs), [negative tests](../../../../scripts/lulu-v2/weixin/checked-page.test.mjs) |
| E2E-LULU-PAGE-PICKUP | Switch between Weixin and pet, keep the current surface separate from owner text, restrict the first Pi turn, and verify the file bytes via a fake CDN. Reject ambiguous identity, links, changes, replay, expired requests and partial quotes. | Lulu | [Native tests](../../../../scripts/lulu-v2/weixin/native-channel.test.mjs), [gate](../../../../scripts/lulu-v2/weixin/checked-page.test.mjs), `packages/herder/test/herder.test.ts`, `packages/herder/test/tools.test.ts` |
| E2E-LULU-REPORT-REPLY | Start two tasks reporting the same filename. A quote of the first report continues the first task, even after its worker exits. An unknown quote reaches neither task. No file is transferred by this test. | Lulu | [Native channel tests](../../../../scripts/lulu-v2/weixin/native-channel.test.mjs) |
| E2E-LULU-REVIEW | Keep a multiline command intact through Pi and grouped approvals. Verify duplicate removal, stale quotes, desktop fallback and the distinction between permission and completion. Pair concurrent progress, simulate a stalled send and distinguish acceptance from unknown delivery. | Lulu | [Native channel tests](../../../../scripts/lulu-v2/weixin/native-channel.test.mjs), `packages/pi-acp/test/unit.test.ts` |
| E2E-LULU-WEIXIN | Start on the phone, continue in the pet, verify a closed unmerged PR via web_read, pair tool events and deny an ACP request by quoting its exact message. Reject stale or ambiguous approvals and check the emergency code. | Lulu | [Native channel tests](../../../../scripts/lulu-v2/weixin/native-channel.test.mjs) |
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
| E2E-LULU-SETTINGS | A paired profile shows Weixin guidance, how to find the Dock status and how to handle one approval. Rendering the settings must not imply an active connection. Check that setup skips the figure picker and a legacy figure renders Lulu at both edges. The private Weixin workspace check retired with [ADR 0135](../adr/0135-retire-phone-runtime.md). | M5 | [Paired UI](../../apps/desktop/test/native-weixin.test.ts) |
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

## Local task concurrency (ADR 0120)

Run the core local-concurrency E2E and workspace tests. Hold one approval, submit a second turn in an overlapping folder, and let a sibling task finish. Verify stale approval taps cannot decide a new card. Cancel one waiter and crash a writer after its approved append. Check file contents and that the next waiter proceeds. Synchronize two Git copies with both shared and independent edits and verify that the conflicting version is recoverable and the index is unchanged.

## Long conversation follow-up (T6)

Run packages/herder/test/context.test.ts. Force a fold with 40 synthetic tool rounds, reopen SQLite and check both the original refusal and a tool error beyond the normal block preview. Verify that a model-written fold also retains a refusal pointer and that skipped or quoted text does not create one.

The optional paid check from the repository root is `node scripts/lulu-v2/context-live.mjs --live`. It uses a synthetic transcript and a fake task host. Verify the answer names the declined operation, cause and error code, that the original was read and that no task was started or continued.

## Weixin denial and connection recovery (T7)

In scripts/lulu-v2/weixin run `node --test *.test.mjs`. Include the installed SDK with mocked HTTP and verify that an expired send stops the batch before another confirmation.

## Daily desktop checks (T8)

After building the desktop, run `node scripts/lulu-v2/desktop-test.mjs --daily` at the repository root with Poppler installed. Drop a generated two-page PDF in the real renderer. Verify the quoted text and page, fold the pet, and capture one goal reminder at the notification boundary. The optional paid `--daily --live` run also schedules a one-time reminder and checks its delivery and removal. Use the host mailbox-sources and herder lulu-recall tests for GitHub subscription persistence with fake GitHub responses and note search after edits, deletion and restarts.

### Lulu resting pose rotation

After an idle activity finishes, avoid the two most recent resting clips when at least three are available. Keep the existing idle timer and crossfade. Cancelling the activity before its timeout preserves the previous resting choice. Reduced motion still uses the static portrait.

The upper image adds its premultiplied color to the lower image inside an isolated group. This keeps the shared silhouette opaque at the midpoint without blending with the desktop. In apps/desktop run `node_modules/.bin/electron test/lulu-fade.cjs` to verify the midpoint. After building, run `node scripts/lulu-v2/desktop-test.mjs --motion` from the outer repository root to sample two complete idle cycles with roaming disabled.

The default build has four quiet resting clips with a longer first frame and unchanged subsequent frame timing. The wave, panda, nightcap and snack clips use the existing occasional activity timer. The static portrait and task-driven moods are unchanged. The outer legacy desktop continues to use its original clips.

Idle transitions use a fixed per-clip offset and uniform scale around the source foot line (188/192). Apply placement to the incoming layer only and clear it for static or fallback portraits. Retain bath and eat in the local library but skip them during automatic selection because of jumps at their boundaries.

### Local Lulu motion gallery

The default build opens a local gallery from the expanded chat header with the 15 recent additions first and all 38 clips available. Selecting a clip previews it in the panel and on an idle pet. Working and approval states retain priority. Reduced motion keeps the portrait still. The panel can adjust idle intervals (10–25, 20–60 or 60–120 seconds) and exclude individual gestures from automatic idle selection. Preferences persist locally. Manual previews neither send messages nor alter task state. Roll, foam, bath and eat are manual only.

An explicit [local resting preview](../../apps/desktop/src/renderer/src/pet/figures/NOTICE.md#optional-resting-poses) accepts one or both owner-supplied files. The default build must ignore the preview directory even if its environment variable is set. With one or two files the gallery has 39 or 40 items, of which 5 or 6 are resting poses. Only the added items are marked new. Preserve the original 38 name-to-file pairs, grouping, relative order and saved preferences. Reject empty, malformed or mistimed inputs. If image loading fails, reset the incoming layer to the static portrait without its placement transform.

In `apps/desktop`, run `node_modules/.bin/electron test/lulu-gallery.cjs --expect=0` after a standard build. For an opt-in build, replace 0 with the number of supplied files. The test uses the real renderer and a synthetic host. It selects each added pose at startup with controlled randomness, then checks both preview surfaces, working and approval priority, old names, preferences and a failed image request. Also run with `--force-prefers-reduced-motion` before the script name. The independent `--motion` test above still samples the real idle clock. Do not infer per-pose coverage from that random sample.

Lulu card scenario (lulu-memory.test.ts): repeat a preference, correct it, forget it and verify a manual field survives.

Historical owner memory scenario for the [retired phone supervisor](https://github.com/fliu0068-cmyk/lulu/blob/f1d15db42d04a6c7767c9d297b31cc7ae8cfa346/scripts/lulu-v2/weixin/supervisor.test.mjs).
For the native channel use [E2E-LULU-SINGLE-HOST](#e2e-lulu-single-host).
The earlier check was to set style and project on the phone, query and correct on desktop, verify a phone
prompt omits identity and project, restart the Host, update the phase, clear
both entries, rotate the binding and reject stale edits.

### Lulu assistant and local package (ADR 0123)

The fourth pet tab shows usage, opt-in local reminders, three agent drafts and
connection checks, fixed Mac shortcuts, reactions, local readback and input focus.
Timers defer when quiet, busy or awaiting approval. No external message is sent.
See lulu-assist.test.ts and the pet-dock Electron scenario for the assistant tab,
utility feedback and an unsent draft.

### E2E-LULU-SINGLE-HOST

Run the setup and native channel tests in scripts/lulu-v2. Open a prior
binding in an isolated directory and check its cursor and exclusive lock.
A local or paired desktop cannot invite an isolated phone turn. Verify the
mounted installer contains exactly the four channel modules and no separate
supervisor or helper application. Check the packaged Host with a simulated
owner message and validate the SDK response. A real device is a separate test.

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

### E2E-LULU-FOLLOW-UP

Use temporary homes, scripted model responses and local Weixin and GitHub
fixtures. Run the native channel suite with the bundled Pi executable,
plus the Core notification, follow-up, GitHub, Herder and Host suites.

1. Start a page on the desktop. Reply by voice on Weixin without quoting.
   Approve the edit separately. Check the original task ID, file bytes,
   unchanged neighboring project and exactly one continuation.
2. Give two pages the same filename. Answer one question with the page
   name. Race a second answer against it. Check one dispatch and the
   original constraints. Reject stale quotes and changed candidates.
3. Offer and confirm a read-only PR watch. Poll one review three times.
   Expect one alert, no worker and a chat draft only. Verify that a
   delegated watch still wakes its worker and emits no duplicate merge.
4. Restart with failed checks pending. Simulate a different binding and
   an unavailable PR. On recovery after merge, show only the merge.
   Check that unknown writes, ordinary chat and closed approvals stay quiet.
5. Fail Host startup and reconnect. Only the active instance may claim
   delivery. Pause and remove the watch, restart and check it stays removed.
6. Name one of two pages and narrow the edit in the same answer. Have
   the model submit only the first request. Expect both owner messages
   once and no generated button text. With a quoted page, ask only what
   to edit and continue the same page. Cancel or change its version and
   expect no dispatch.
7. In `page-journey.test.mjs`, quote a review and request a chat draft.
   Dismiss the reminder or invalidate the pairing during the read, then
   make the pairing check throw. Only the stable control may supply the
   review body to the model. Expect no worker, post or pending approval.

8. In the paired Herder tests, mark a vague review reply as a new
   topic. Repeat with an explicit request for a review draft. Check no
   worker starts. Use the review tool and verify one read.
   Select a page before specifying the edit. Interleave a PR alert and
   check one dispatch to the selected page with the owner's limits.
   Reject a shortened instruction. Verify that explicit independent
   work and an unrelated request can still start once.

Separately verify real model decisions and physical phone receipt during
active use, after silence, before first contact after restart and following
reconnection. The local tests provide no evidence of phone visibility.


## E2E-LULU-EXIT-STATUS

Run `scripts/lulu-v2/setup/exit-status.test.mjs` from the outer repository.
Exercise the startup listeners with a fake Electron app and a temporary
paired profile. Simulate repeated quit requests, a stopped Host, missing
final heartbeat, expired login, changed binding and another process taking
over the status file. No exited session can still claim a live connection.
Verify the saved startup choice is unchanged.

## E2E-LULU-REQUEST-STOP

Run `packages/core/test/e2e/request-stop.e2e.test.ts` with an isolated
owner and a scripted ACP worker. On denial, expiry, a failed decision
card or a changed binding, close the request before waking the worker.
Late answers and retries cannot reopen it. A fresh instruction gets a
new request. Test both desktop and phone replies.

In the outer `native-channel.test.mjs` and `scoped-files.test.mjs`, add a
period or exclamation mark to a quoted refusal, coded refusal and standalone
revocation. Deliver a late approval and verify the document is unchanged.
Check a single request at the daily limit, multiple requests, an incomplete
reference, a partial quote and a voice reply. Revoke saved access on either
surface and verify that a fresh edit requires a new owner decision.

At the Host boundary, run `packages/host/test/grant-lifecycle.test.ts`.
Spend the daily budget after a paired pet opens one request. Revoke it
without a code using each supported final mark. A late press must fail
without running a step. Extra text, repeated marks and an unpaired pet
must not bypass the conversation limit.

Use `scripts/lulu-v2/weixin/page-journey.test.mjs` in the outer repository
to exercise a new page and a separate edit on the same task. Check that
two existing namesake projects stay unchanged. Request the file by
quoting the report. Decrypt and compare the simulated upload. Replay
the quote and try a stale approval. Check that both have no effect.
Without quote support, present two verified pages with identical names,
titles and byte counts. Let the codes expire, reverse the list and
request new codes. Match each version label to its original report.
A label alone cannot select a file. Redeem the new codes and verify the
exact bytes once each. A separately approved edit gets a different label.
Complete another page from the desktop before the first Weixin message.
Approve the write in the pet. On first contact, expect one short summary,
no earlier approvals and no automatic upload. Quote the summary, compare
the uploaded bytes and repeat the request. Exactly one copy should arrive
at the simulated endpoint. Cover a missing server ID, an expired code, a
new turn, a changed write, an interrupted delivery and a new pairing.
Run against the signed application with its own Node before making the
disk image. A scripted transport cannot establish phone receipt.

## E2E-LULU-FILE-SCOPE

Run `scripts/lulu-v2/weixin/scoped-files.test.mjs` from the outer repository.
Use an isolated profile and the simulated Weixin transport. Verify that the
card offers only its explicit choices. Try a generic approval, an unquoted
choice, a voice reply and a wider permission. None may decide the card.
Change the scope and try the original quote and code. Only the new quote
can select the revised scope, and a replay cannot submit a second decision.

Use the paired Host and temporary files for the following cases. Decline
an archive, revoke a second request and approve a third with a fresh code.
Send a standalone revocation with two pending requests. Both must remain.
Revoke one by reference, then revoke the other without a reference. Replay
the same packet after a new offer and check that it stays pending.
Change the source list from both surfaces. Only files from the final list
may move. A one-step choice can create its exact month directory without
moving any file. For an edit, reject an earlier request, approve a new one
and verify the unchanged surrounding bytes. Replace the target between
offer and decision. The newer content must survive.

Run `packages/core/test/request-grants.test.ts` and
`packages/host/test/scoped-files.test.ts` for expiry, binding changes,
revocation during close and execution, conflicting names, links, concurrent
edits and limits. Exercise a second inbound message while an operation is
still running. Verify no subsequent move starts after cancellation.
Run the paired scenario again with the signed app's Node, Host, Weixin
adapter and bundled helper. The transport is still simulated.

In `apps/desktop/test/pet-notify.test.ts`, verify that long folder scopes
and text edits have no sensitive preview or direct notification buttons.
Ordinary approvals keep their actions. In
`packages/host/test/grant-lifecycle.test.ts`, exhaust the conversation
budget and revoke a running request from the pet. Hold a socket or worker
open during shutdown and reconnect. Neither a later operation nor a pending
choice may then start.

## E2E-LULU-PROJECT-EDITS

Run `packages/core/test/e2e/project-grants.e2e.test.ts` and
`packages/core/test/store.test.ts`. Check upgrade from schema 22, an empty
initial ledger, restarts, two same-named projects, wrong owners and pairing
generations, profile copies, corrupted or restored rows, stale inputs,
changed rules and timeout. Pause metadata checks, revoke from the other
surface and explicitly re-grant. The paused request must stay stopped in
both directions. An already-started operation can report its result.

Run `packages/host/test/scoped-files.test.ts` on macOS. Move a verified
parent and unchanged file into a replacement project root and confirm the
helper refuses the swap. Check a direct child, links and sensitive names.
In `scripts/lulu-v2/weixin/scoped-files.test.mjs` in the outer repository,
request a project from the pet, choose the explicit option in simulated
Weixin, modify a real file without a second card and revoke. The next
request must again need confirmation. Repeat with the signed app's own
Node, Host, adapter and helper. A simulated transport does not prove phone
receipt.

After building the desktop app, run
`pnpm exec electron test/lulu-project-settings.cjs` from `apps/desktop`.
Use its synthetic picker and Host with the real preload and renderer.
Check cancellation, a separate full confirmation, removal of stale status
when disconnected, updates from Weixin, a long path and revocation.
The signed scenario in `scoped-files.test.mjs` also exercises the actual
Host socket and a simulated Weixin transport in both directions. Verify
the change event reveals no directory or decision code.

## E2E-LULU-LOCAL-DISCOVERY

1. In a test profile with a relevant owner turn, open Settings → 主动发现.
   Confirm the switch is off. Enable only local discovery. Click 检查一次 without typing a query.
   Review the original excerpt, question, reason, uncertainty, time and basis.
2. Repeat, restart and check again. One unchanged record has no message ID.
   Change the question or cited clue without editing the release. Verify the
   new assessment replaces the old one. Withdraw the supporting passage and
   check that a failed assessment leaves only dated history, even on timeout.
   Resolve the item and try a stale resolution.
3. Leave a lookup pending. Send an ordinary pet message, pause one project
   or disable discovery. The message reaches the Herder and late results
   cannot create a finding. Verify isolation across profiles.
4. Poll an existing GitHub subscription twice. The baseline stays silent.
   A fresh record can trigger one check. Revisit an issue or pull request
   closed without a description. Narrow the subscription's keywords or
   pause it and verify an excluded letter cannot create a finding. Match
   an encoded LangChain release from both a letter and the public catalog.
   A malicious title or a page without evidence cannot cause a task,
   approval, subscription or notification.
5. Record the real desktop, public source and model observations separately.

[Host and mailbox test](../../packages/host/test/discovery-host.test.ts) ·
[Decision, lookup and lifecycle tests](../../packages/host/test/discovery.test.ts) ·
[ADR 0160](../adr/0160-lulu-local-discovery.md)

## E2E-LULU-UPGRADE-COPY

Run the core upgrade-copy and store tests. Repeat a migration at one fixed
instant after changing restored data. Verify both prior states independently.
Fail creation, flushing, validation, publication and migration. The previous
reader must retain the original data. A current or new store creates no copy.

Run the outer stage-rollback suite and grants-install scenario. For the latter,
set LULU_TEST_PREVIOUS to the released 1.0.4 app, LULU_TEST_CANDIDATE to
a distinct signed candidate and run its bundled Node. Use disposable data,
a simulated paired channel and both real stores. Exercise failure, retry,
restart, an expired pending decision, a verified write and revocation.
Restore a later database without its receipt and require a fresh decision.
Stage a verified 22 backup, open it with the previous reader and repeat the
upgrade. Verify the project file independently. A profile rehearsal does
not establish a production upgrade or delivery to a phone.

## E2E-LULU-PROJECT-TESTS

Run the outer repository's `scripts/lulu-v2/weixin/project-tests.test.mjs`
on a Mac with the test runtime. Repeat it with the signed app's own Node,
Host, channel and native helper. Use disposable projects and a synthetic
paired transport. No production chat or user workspace is needed.

- Confirm only the matching owner action works once. Reject general
  approvals, old references, injected messages and a decision after restart.
- With a saved edit, ask what to change. Issue a standalone project
  instruction from each surface. Check that its single result retires
  the earlier question and timer. Try a late button, a new question
  during verification, an invalid edit and two ambiguous questions.
  Preserve separate targets, watch offers and approvals.
- In the original directory, load the selected module and use the cache.
  Check file and network denials in the test and a Node child, including
  pre-existing links. Verify a changed cache retires the original decision.
- Replace both modules and scratch storage. Import a sibling module
  from a directory with spaces and another module relative to that one.
  Confirm the parent and child can share the new scratch descriptor.
  Check denials for direct access, unselected siblings and removed
  inputs. Reject old codes, quotes and buttons, duplicate delivery,
  invalid replacements, cancellation and changes to retained inputs or
  their parent directories. Clear all optional modules in a separate run.
- Serve a small dependency on loopback. Check its request count, installed
  content and the test's independent marker. Run a restricted test at the
  same time as a download. The network choice must stay with the install.
- Check offline installation, failed assertions, revoked download, changed
  policy, expired execution, normal shutdown and a killed disposable Host.
  Preserve an unrelated process. Confirm no follow-up step runs on failure.
- Run `packages/host/test/task-exec.test.ts` and
  `packages/core/test/request-grants.test.ts` for dispatch and decision races.
- Let a restricted script catch a denied out-of-scope write, print a
  synthetic success claim and exit zero. Check the target is absent.
  The reply must report the exit, omit project output and make no
  assertion of success. Distinguish installation failure, a skipped test,
  a nonzero test exit and loss of the final result.

### E2E-LULU-PROJECT-CHECK

Run the core project-grants E2E and project-check tests. Cover a corrupt
action, a changed receipt, the five-minute deadline, a policy change,
loss of binding and shutdown. A success string alone cannot start a test.

On a Mac, run the outer project-tests and scoped-files suites in source
and against the signed app. Choose an entry and a module on the desktop.
Confirm from simulated Weixin. Restart the profile and request one edit
with that fixed check. Require zero new prompts and one combined result.
Check the file and exit status separately. Change the script before
confirmation, before the edit and after the write. Revoke from each
surface between steps and while a real restricted child runs. Verify a
fresh decision cannot restart the old work. Test the packaged Host socket
with a real temporary project. Keep actual phone receipt separate.

Run the desktop project settings scenario with a simulated picker.
Set `LULU_TEST_CANDIDATE` to the signed app to load its preload and renderer.
Check the default-off option, required entry, optional modules, stale
inputs and revocation. [Example with fixture names](../images/lulu-project-check.png).

## Paired page refusal with cancellation withheld

Run the page journey with real Pi, a loopback model and a synthetic paired
transport. Withhold the independent session cancellation. Refuse the
write, replay the previous approval and ask for the file. Expect one
worker model request, one closed card, a failed task, an empty task
folder and no upload. Repeat with normal cancellation and a signed app.
The Pi bridge tests cover a later independent prompt, a nonterminal tool
rejection and a queued message when both stop signals arrive together.

## E2E-LULU-FOLDER-CHECKS

Run the outer repository's `scripts/lulu-v2/setup/access.test.mjs` with
both source and signed candidates. Use temporary folders only. Confirm
listing on a read-only folder and failure of exclusive creation there.
Allow creation, retest, revoke write access and retest again. The original
file must remain intact. Check symlinks, missing directories, unexpected
helper responses and uncertain cleanup. Close during a pending probe
and reopen immediately. The next panel can start its own check, and late
completion of the old probe cannot clear the new busy state.

Run `scripts/lulu-v2/setup/fixtures/access-panel.cjs` with Electron on a Mac.
Exercise both the setup sheet and independent window. Check that opening,
closing and the combined read-only action make no writes. Check each status
and accessibility label. Mock the settings link. A return from settings
must show no successful capabilities until checked again.
## Lulu private title request

Use synthetic fields exclusively. Run the Host visible-title and desktop
pet-talk suites and both outer visible-title suites. Submit a direct
query twice with one paired packet ID and expect a single private answer.
Check a lock, missing trust, changed context, foreign sender, voice,
quoted input, unsupported layout, mixed preview, empty list and lost
receipt. Check the next view, channel, logs and store for private text.
Blur the pet while a reply is pending, return to chat and verify no
answer resurfaces. Exercise the separate status check in the Mac panel.
The signed app must reject fixture commands. Do not perform a live title
read in automated acceptance. Record live compatibility separately.

### E2E-LULU-EDIT-AND-TEST

Use the core edit-and-test suite and the outer project-tests suite.
Start with an existing restricted permission and an explicit owner
instruction to edit a file and install a loopback dependency. Require
one new high-risk choice. Try a generic yes, stale quote, unpaired input,
two competing surfaces, a replaced directory and an edited manifest.
The single-step choice must make no network request.

Select the full sequence in a real temporary project. Verify the literal
write, one download, one test marker and one final outcome. Compare a
failed download, exit 27, a lost response, denial, shutdown and revocation
during download and after the write. Verify no account-wide authority
survives. For the signed app, also exercise the actual Host socket from
the outer scoped-files suite. Run a local test that observes the edit.
Record handset receipt separately from simulated delivery.

## E2E-LULU-PROJECT-REFERENCE

Run the Core decision and project suites, the native scoped file suite,
and the Weixin scoped file and project test journeys. Use the same
journeys with the signed Mac application and its own helper.

- Combine a project offer with a reference in a folder containing spaces.
  Verify the full card, no read before approval, and no permission on
  refusal or a single step. Deliver a duplicate answer from the other
  surface. Expect one comparison and no edit or test.
- Change the project root, the draft, its parent, or its type. Try
  hidden inputs, links, invalid UTF-8 and a denial. Hold a read across
  cancellation, expiry, a replacement offer, and loss of pairing.
  No failed comparison may save a new project action.
- Inspect the project table after confirmation and restart. Edit in the
  project and run the named restricted check. Verify that the test is
  denied access to the draft. Ask to compare again and require a new
  one-use decision. Revoke and regrant before answering the old card.
  Confirm both files and the recorded project permissions directly.

### E2E-LULU-ONE-TIME-CHECK

Run the edit-and-test core tests and the project-tests WeChat suite.
Use a temporary project with a literal edit, a named check and a module.
Require a single decision, a confirmed edit and one observed exit.
Compare refusal, an edit-only choice, a stale or mismatched code, changed
inputs before and after the edit, missing enforcement and revocation.
Verify that the check cannot read the document. Preserve the completed
edit when the test exits 23. Require a fresh choice on the next request.

With the signed candidate run the scoped-files Host socket case. Request
the pair through the desktop API, reject an attempted machine choice
and accept the paired WeChat answer. Expect exit 46, one result, an
unchanged npm marker and no stored permission. Use synthetic transport.
Verify phone receipt separately.

### E2E-LULU-ADMISSION

In `packages/core/test/e2e/request-stop.e2e.test.ts`, start a scripted ACP
worker on a fake paired channel. Leave its permission open and queue a
second request. Observe the receipt before answering the card, then end
the task. The unused request is cancelled. Exercise shutdown, desktop-only
recovery, repeated requests, failed and late reopen, and a changed binding.
None of those cases may place the rejected prompt on the worker queue.

In `packages/herder/test/herder.test.ts`, use a scripted model that claims
success after no dispatch, an invalid target, or only partial admission.
Check the phone and pet replies, the saved conversation and a subsequent
status question. An ordinary how-to question must still get a useful reply.
In `packages/herder/test/tools.test.ts`, reject a wrong receipt and ensure a
failed rename cannot cause a successful hand-off to be retried.

### E2E-LULU-PAGE-SELECTION

Use the paired Herder with two tasks named hello.html. Ask for a blue
heading on desktop. Before the owner selects the registration page on
Weixin, insert a review alert. Expect one question, no earlier action,
one admission for the chosen task with both owner messages verbatim,
and zero new workers or review reads. Repeat after a question on another
topic with a named page. No target question is needed. Test stale menu
references, changed versions, duplicate prefixes, conflicting quotes,
cancellation, mixed folder restrictions and capture requests in the
Herder tool tests. This checks hand-off, not the resulting file bytes.

### E2E-LULU-PRIVATE-PAGE

After a synthetic title query, cite a current page report and request a
larger heading with no body edits. Verify verbatim routing and the original
quote. Repeat without a quote and with a named page. Reject mixed requests
for message content (including an implicit “read the previous one”), stale
updates, partial references, compound lines and lost page proof.
Only one title read is allowed. No returned title reaches the shared feed.
See the Host and Weixin `visible-titles` tests. Task selection and write
approval are separate checks. Repeat with a real follow-up journal and an
accepted recovery message. Verify that replacing the page or reopening the
store cannot reuse the in-memory evidence.

### E2E-LULU-SPOKEN-DECISION

Use the real paired inbox, a scripted Pi worker and simulated voice
transcripts. A decision after a single acknowledged create card writes
one page. Replay the message and try a late approval. A refusal leaves
the directory empty. Verify a scoped project grant and its revocation
in an isolated home. Test a replaced card, a quote of the scope question,
a desktop refusal, a budget stop, an uncertain receipt, a changed topic,
and a second envelope for the same audio. Let the last card expire without
a closing update. Unquoted “好” and “可以” reach chat. Quoting the expired
card rejects the reply. Check that a selection alone does nothing. A local test for an outside action records the chosen
action only. It must not call a real recipient. Device recognition and
delivery require separate evidence.

### E2E-LULU-PRIVATE-WINDOW

Use [the owner journey](../../../../scripts/lulu-v2/weixin/window-request.test.mjs)
with a scripted provider, synthetic PNGs and an in-memory receiver. Verify
the later decision, a second outstanding operation, a changed request,
delayed delivery, cancellation, no transcript or image leakage from the
private response, exact uploaded bytes and zero retries after uncertainty.
Preserve the visible-title boundary and check ordinary chat afterwards.

On an already authorized Mac, opt into [the local AppKit fixture](../../../../scripts/lulu-v2/setup/window-capture.test.mjs)
with `LULU_TEST_WINDOW_PAIR=1`. Only two newly created same-title
windows are targets. Check four markers at the fake recipient, no capture
before consent and no capture after a same-position replacement. Never
use an actual chat window as a fixture. Test installed permissions and
human receipt separately.

## E2E-LULU-OUTGOING-PRIORITY

Use the real Weixin adapter with a fake paired owner and transport in
`scripts/lulu-v2/weixin/outgoing-priority.test.mjs`. Start the first write,
queue the remaining updates for 600 sequential tools and offer a card.
The card starts second. Verify all 1,200 progress items in order and pair
each result with its start. Keep a split report together. Check the final
millisecond of a grant, expiry, revision, cancellation and a changed link.
Answer during a blocked write, then replay the answer. Only the current
operation can take effect once.

Hold a page upload separately from sending its file. Replenish urgent
messages during writes and check replies, progress, receipts and final
drain. A delayed reply after a choice requires a full quote. Keep failed
transports separate from decisions. This test makes no phone latency claim.

## E2E-LULU-PROGRESS-PAIRS

Run `scripts/lulu-v2/weixin/progress-pairs.test.mjs` on a fake pairing.
For 511, 512, 513 and 600 calls, finish them serially and then repeat
with all starts first. Replay the first blocked call after other tasks'
updates. Check one outcome per start, ID reuse in the next turn, missing
server IDs, unknown results and malformed hints. Hold the writer through
several turns. Assert bounded progress, one pending notice, a prompt
question, and successful recovery after the backlog drains.

## Lulu opportunity check

With a disposable profile, give the owner a concrete job goal, then try
a research question in another profile. Run Settings → 主动发现 → 检查一次.
Verify an original link, a personal basis, a direct quote, uncertainty and
a time. An opening also has a location and a separate qualification. Reopen,
check again, resolve and pause. Check that another role at the same company
stays paused. A different company remains available. With a new correction,
reconsider the same opening even if the planner cites older context.

Rename a role under the same ID and verify the new title is assessed. Fail the next detail read. Only that record loses its recommendation. Retry and verify recovery.

A malformed ID, an unrelated page, a failed lookup and a fabricated quote
cannot produce a verified item. An empty list, an expired deadline and a
personally irrelevant paper are distinct from transport failures. A private
search string cannot leave for a board. No automatic application or message.
Record real model, public source and desktop results separately.

[Tests](../../packages/host/test/discovery-opportunities.test.ts) ·
[ADR 0161](../adr/0161-lulu-opportunities.md)

## Lulu academic check

1. Enable discovery in a disposable local profile. Share a course original
   and describe the owner's responsibility. Check the source time and quote.
   Add the current inventory. Compare the two excerpts without assuming
   that an unlisted attachment has not been submitted.
2. Confirm the current successful submission. Check again, then restart.
   The receipt suppresses the recommendation. Add a genuinely newer
   requirement. It can reopen the same record. An older receipt cannot.
3. Compare two advisor notices. Show what changed and distinguish a new
   assignee or a forwarded notice from a confirmed owner responsibility.
   Check that reversing the time direction cannot override explicit dates.
4. Queue distinct originals and revise one while the first check runs. Each
   record gets one turn with the latest version. Pause, withdraw while ranking,
   try a stale edit and switch profiles.
   A late response cannot restore a withdrawn item or expose it elsewhere.
5. With explicit admission intent check the [official index](https://yzb.seu.edu.cn/6677/list.htm)
   and a matching article. An old registration window, a wrong title, an
   off-site link and a student profile alone cannot justify an alert.
   Reopen a finding after its deadline. The old recommendation must be gone.

[Academic tests](../../packages/host/test/discovery-academic.test.ts) ·
[ADR 0162](../adr/0162-lulu-academic-originals.md)

## Lulu discovery conversation

1. Enable discovery only. Verify a current course notice without a chat
   line. Enable conversation. Add a time-sensitive requirement, check the
   main conversation and follow up about missing materials. Cite the notice
   and mark it complete. No owner turn, approval, task or memory is created.
2. Queue a digest. Withdraw one study, review the rest and check again.
   Do not repeat the post. Reorder a job board, release feed or admissions
   list and verify the saved original. A newer revision of the same paper
   must suppress the old one. Reject a mismatched ID or off-site link before
   any request. Check quiet hours, a changed original or a late read.
   A note alone must not speak.
3. Keep two findings open. Ask a short question and expect clarification.
   Use a specific reference to correct one and pause only the other source.
   A stale or conflicting quote must not fall through to an active task.
4. Opt in to the paired phone. Simulate a receipt and a restart. Check one
   quote in each direction, lost binding, owner-only input, no server ID
   and an uncertain response. Do not treat a successful service call as
   evidence of the owner reading a message. Test a real device separately.

5. Exercise the [Host and native adapter together](../../../../scripts/lulu-v2/weixin/discovery-journey.test.mjs)
   with a disposable profile, scripted model and simulated transport. Check
   the task list before and after the discovery. A late quote cannot resolve
   a revised notice or disclose a withdrawn one. A changed owner constraint
   stops a pending digest on both surfaces. On reconnect, do not replay a
   notice withheld for lack of live contact. A response without a server ID cannot
   bind a quote. The owner can still use the explicit discovery code.

[Desktop and paired tests](../../packages/host/test/discovery-conversation.test.ts) ·
[Adapter tests](../../../../scripts/lulu-v2/weixin/native-channel.test.mjs) ·
[ADR 0163](../adr/0163-lulu-discovery-conversation.md)

## Lulu internship demo

In an ordinary local profile, enable discovery and conversation. Advance
the scheduler six hours with a synthetic internship, exact duty and
qualification quotes, and current search intent. A verified digest item
stays in Settings without a message ID. Request a digest and expect one
post after the saved original has been checked again.

[Scheduled control](../../packages/host/test/discovery.test.ts) ·
[Offline job fixture](../../packages/host/test/job-replay.ts)

In the [offline desktop replay](../../../../scripts/lulu-v2/job-demo.mjs),
start with an empty history in each of three disposable profiles. Use the
real input and send button for three exchanges with a scripted Herder.
Verify six alternating main turns. Advance the test clock through the
scheduled check at 14:00. Never click Check or Digest.

1. Permit Wuhan. Verify the job without posting. Type at 14:07 and keep the
   draft past the initial idle threshold. Clear it at 14:09 and close chat.
   Expect no post at 14:18:59. At 14:19 the pet opens once. Ask “哪个岗位？”
   in the renderer. Match the title, original, conditions and code to the
   journal. In the Host test, reconnect and verify both lines.
2. Change only the city to Nanjing. Observe the identical selection, response, version
   and validated quotes at the city comparison. Require a conflict, no
   recommendation and no pet event. A timeout or failed lookup must fail.
3. Permit Wuhan again. Send the new résumé question instead of clearing it.
   Observe its reply and zero invitations even after another idle interval.
4. Reject invented evidence, full-time conflicts and closed positions.
   Test an unanswered turn, a draft held beyond ten minutes and the
   thirty-minute cutoff. Interrupt with a pet command, pause, profile change,
   restart, quiet time or pending decision. Do not catch up on idle.
5. Fail once before journal commit and once after commit during display.
   A failed delayed write must leave the next scheduled check running.
   Only the former remains in the digest. Keep an unrelated course in
   both digest paths. Preserve references across restart and a version
   reversal. A changed topic, expired item or quoted command cannot borrow
   the invitation.

[Evidence tests](../../packages/host/test/discovery-opportunities.test.ts) ·
[Conversation tests](../../packages/host/test/discovery-conversation.test.ts) ·
[Decision](../adr/0164-lulu-offline-job-invitation.md)

## E2E-LULU-PERSONAL

Use an empty, isolated database and a scripted stream. Complete one grounded read and
cancel another turn. Omit task and executor endpoints. Admit simultaneous phone and
desktop input once. Stop in the same batch and across restart. Reject an old binding,
device and quote. Reconnect twice without another reminder. Simulate no context, timeout,
acceptance without an ID, partial delivery and lookup. Import two owners with equal
document names, edit one version, recover a partial file and compare exact bytes.
The tests live in [personal-service](../../packages/personal-service/test). A passing
simulation is not a claim about a sleeping Mac or a real Weixin account.

### Standalone personal client

In [the destination tests](../../apps/desktop/test/personal-build-destination.test.ts),
choose a fresh output inside an installed Mac app or inside the client being packaged.
Repeat through a directory alias. Require rejection before extraction and accept a
separate sibling directory.

Reject any new runtime import outside the inventory, linked or changed client files,
and an unpinned Mac archive. Move the renderer or assets outside the package and
link it back. Remove only the native prompt's execute permission. Require rejection
both when creating the inventory and when checking it. Verify the final signature. In
[the isolated client check](../../apps/desktop/test/check-personal-client.mjs),
open the new client cold, pair the previous payload, switch to the new one and stop
once. Supply a pre-ongoing build as the fourth argument. In separate unpaired homes,
probe that build and the compatible previous build with 12 submissions and 9 model
requests. Require the old reader to report 9 requests without submissions or send
readiness. Reject it before moving the installed directory. Compare the build ID,
directory identity, owner record, counters, invitations and stops. Require no sends.
Roll back to the compatible candidate on the same profile, check both ongoing
counters, remove the payload and reinstall it. Send one question and read the reply. Only the simulated SSH
transport may spawn. Legacy approvals and callbacks must remain untouched. Check
[the package inventory](../../apps/desktop/test/personal-runtime.test.ts) separately.

### E2E-LULU-PERSONAL-INVENTORY

From `apps/agentherd`, run `node packages/personal-service/bin/check-inventory.ts`.
It reads two in-memory synthetic profiles and prints only aggregate counts.
Expect 46 rows, two duplicates, 42 ready versions and two deletion markers
across eight groups. The originals occupy 72 bytes across all versions
and 31 bytes when counted once per distinct digest. Capacity allowances
and the full peak remain unknown.

In `packages/personal-service/test/inventory.test.ts`, check unchanged source
records and SQLite change counts with writes disabled. Observe zero actions,
intake, notifications or model calls. Separately import the same fixtures twice
into an isolated writer and compare the audit proofs. Check exact links, changed
text, conflicting identities, disputed ownership, equal-length corruption,
partial uploads, terminal deletions, gaps across profiles and unsafe totals.
Delete a message and an original at their existing revisions in another
snapshot and replay the first snapshot. Require a match and no revival.
Change only one stored lookup column at a time and verify that the previous
reference fails and the audit rejects it. A changed opaque ID alone must
also stop the audit even when the record still resolves.
Withdraw a live message and its original at their existing revisions. Replay
the earlier input and keep the action receipt without restoring either body.
Check that an unpublished original, including a partial transfer, appears
only in the offline audit. List, read and look up a saved sibling edition
on the simulated device and through the evidence and pickup selectors.
Ask for the current edition when the next slot is private. Expect the last
visible edition. Edit that same edition. Verify a
separate conflict copy and the unchanged private audit proof.
Reopen an old writer's two-edition withdrawal without replay. Check device
pages, context, search, unrelated receipts, a reply link and a second restart.
Measure the retained bytes of a complete and partial retired original. Neither
can produce a known physical peak from the visible inventory alone.
These checks never open an existing profile or measure real archive sizes.

### E2E-LULU-SCOPED-MEMORY

Use the synthetic owners, isolated SQLite databases and scripted Pi stream in
`packages/personal-service/test/memory.test.ts`. Link four copies to one original and
reject a cross-owner link. Change a desktop condition on the simulated phone. Check the
same turn, folded context, restart, source rebuild and a history search for the old
value. Vary the speaker, quotation, deletion, scope and expiry independently. Re-import
after a forget and check a neighboring span remains usable.

Ask why a city was remembered and get a separate ordinary answer using the city.
Correct it, forget it and reopen the writer. Check recent prompts and actual
`lookup_history` results against the archived replies at each step. Queue a forget
or two successive corrections before a final question. Check the final answer,
source sequence and lack of action authority. Recover an interrupted edit and
verify that only the disputed slot is held until a fresh owner correction.
Freeze home and office from one assertion without a watch. Expire office, then
rebuild before or after correcting or forgetting home. Reopen the writer. Require
zero simulated submissions until the owner edits office, then one for fresh work.
Repeat with a live alias, a new conflict and an older expired revision. In
`recovery-checkpoints.test.ts`, restore an older base plus the partially settled
hold. Compare the two opaque slots and their settlement sequences. The forgotten
derivatives stay absent and the restored inbox stays inactive.
Recover one message that stops a Rust watch and asks to forget the city. Test
it both before a new question and as the final request. Check that the first
visible hold already includes the stop. Restate only the city and reopen the
writer. The watch stays stopped. Repeat with a mute and retain its original day.
Recover a request to resume a stopped watch and forget a city. Check both batch
positions, the next prompt and a city-only correction. Mix a valid stop with a
stale version, a bad span or target, an invalid parameter and a competing mute.
The stop and memory hold survive. Rejected changes stay pending after restart.
Restate the watch and city in either order, reopening the writer between them.
Check that one new simulated submission succeeds and old requests stay blocked.
Give home and office the same original, then correct them separately. Recover a
watch resume and an office dispute. Restate the watch and home in either order,
reopening the writer between them. Require zero simulated submissions until an
office edit arrives. Repeat with expired, replaced and deleted evidence. Contrast
overlapping aliases still frozen together, a separate scope and a second hold.
Vary the source reference, matter, duplicate topic, reused name and number of
disputed slots. Keep an independent mute verifiable. Drop a filtered resume from
a compound change and roll back a later failed change. Use
`recovery-checkpoints.test.ts` to restore an older memory base with the new
hold records. Verify their inactive state and reject a missing installed table.
Create overlapping aliases before forgetting a fact or interest. Retain an
adjacent span, a separate scope and a newer independent source. A prior resume
cannot revive an older source when the latest support was forgotten.

Hold extraction past the completed answer. Interrupt a second job, reopen the writer
and compare its watermark and attempts. Return a stale result after an owner edit.
Script a tool-free public question, a private one, an empty response and a tool call.
Check that labels cannot revive a stopped question and that an offline turn or
ambiguous target cannot expand authority. These fixtures do not measure language
understanding, production migration, remote delivery or actual provider access.

### Extended personal scenarios

- In the outer `personal-channel.test.mjs`, queue a body submission, then deliver a
  direct owner event with text and an image or an unsupported payload. Expect no mail
  submission in the same batch or after a restart. A group or different sender cannot
  put the owner's valid instruction on hold.
- In `proactive-service.test.ts`, recover an exclusion followed by small talk after
  restart or a long polling gap. Keep the exclusion. Reject a recovered resume, a
  shorter pause and a new watch. Hold an unresolved change even if the scheduler
  and interpreter are temporarily absent on reopen. In `interests.test.ts`
  and the service test, deliberately mislabel quoted words as the owner's own. Check
  quoted watches, changes and an independent unquoted clause in the same message.
  With a fresh in-memory store for each case, create one active watch through the
  device interface. Script the interpreter to select a forget command inside a JSON
  string with escaped double quotes and inside a tilde fence. Keep both watches.
  An ordinary paired quotation must also keep the watch. An independent instruction
  outside the quotation must remove it. These four checks passed on the corrected
  local module. They do not measure a real model's interpretation.

- Hold a verified finding through restart, recovery and two simultaneous typing leases.
  Let the leases expire. A missing phone context produces no submission. Restore it,
  re-read the edition and accept once only if it is unchanged. Stop during that read.
  The database must still accept the stop. The scheduled wake in the outer
  `personal-channel.test.mjs` must not submit another pending message or original.
- In the desktop `personal-originals.test.ts` and `personal-presence.test.ts`, list two
  versions, save the earlier one via a fake dialog and reject an injected destination,
  altered bytes, an existing file and a revoked selection. Report only typing state.
  The main process and renderer must both drop a selection on connection loss.
- In `mail-service.test.ts` and `pickup.test.ts`, separate an owner pickup from a
  third-party submission. Stop a pending step without losing a private draft. A stale
  title or a quoted address cannot substitute a different body or recipient.
- In `recovery-checkpoints.test.ts`, restore a consistent synthetic base plus changes.
  Reject incomplete histories, altered original bytes and missing installed module
  tables. Never send from the restored copy. In `personal-build-destination.test.ts`,
  reject defaults, existing paths and aliases into the regular desktop package.

### E2E-LULU-OFFLINE-RECOVERY

Run `node packages/personal-service/bin/check-recovery.ts` from `apps/agentherd`.
Check both synthetic source profiles, the eight history groups, exact mappings
and a zero-addition replay. Interrupt the encrypted transfer after two verified
chunks and resume it. Use a synthetic attachment larger than 16 MiB. Check old
references, deleted history, accepted and unknown submissions, stopped work
and revoked device credentials in a fresh isolated copy. Inject a stop in the
backlog. Edit the old draft and withdraw new unsent work after takeover. Restore
the reverse delta into a third fresh directory and check both versions, the
stop, the receipts and the final sequence again. Count actual provider callbacks
during replay. The expected count is zero.

In `packages/personal-service/test/offline-recovery.test.ts`, reject an incorrect
key, missing or reordered blocks, a changed same-size packet, an old checkpoint,
a changed receipt, an incomplete upload, a missing module, a different account,
an obsolete term, a discontinuous cursor and an incompatible counter range.
Change the case of an earlier message or rewrite an edition and its checksum
together. Remove an independent edition including its request. Reject each
change. Accept an explicit deletion, retirement and a new edition. Interleave
a delivery rejection and a cursor gap separately with the pause. Neither
case can grant a new writer. Reject a cold import with configured providers
or a prior forget marker but no owner row. Import a first-seen withdrawal
twice. Require zero new messages, originals, deliveries and actions. Carry
a scheduled reminder through a real stop, then try to retime, remove or
reactivate it. Check pending and interrupted memory jobs in a detached copy,
advance and rewind a forget marker, change a stopped watch at the same
sequence, and try to advance it using an assistant reply or a stale source.
Reject mismatched watch evidence. Accept a genuine later resume, forget,
new watch and quiet control. Restore a stop from a mixed turn before and
after a separate rejected change is settled. Reject attempts to reuse that
turn to start or resume a watch. Retire sent content while keeping its sent
action receipt. Refuse a delta that loses the receipt. Check cold imports
of complete and partial retired originals against the actual upload,
part and version tables. Capture and restore a legacy profile with a
previously projected withdrawal. Verify that no partial image
is published and that the old writer cannot act. The directories simulate
machines. Do not use these results as evidence of
physical failover, real phone delivery, full migration or live listener exclusion.

### E2E-LULU-PERSONAL-ORIGINALS

In `packages/personal-service/test/original-commands.test.ts`, save a quoted
phone answer, replay the same device event and compare the old version, two
successive edits and a concurrent copy. Deliver two same-base edits before a
worker runs, with and without an earlier chat or an enabled mailbox. Read both
bodies, check each source and the conflict link, and check zero outside actions.
Stop, replace the binding or withdraw the earlier edit during final mail
classification. Never publish a withdrawn edit. Reject a corrected draft,
an invalid title and a corrupt readback. Import two same-name HTML files.
Use the source dates, test both sides of midnight in Beijing and check the
provider state separately from the owner's quoted statements about seeing and
opening the file. Unknown receipts must never acquire a positive confirmation.

In `packages/personal-service/test/mail-service.test.ts`, start with pending mail.
Mark the condition satisfied, then receive `先别投，只写一版简历` or
`先别投，只保存刚才那版为《简历.md》`, alone and before `谢谢` in one batch.
Require zero submissions through the next chat, a mistaken continuation label
and a direct retry. Check that an explicit continuation releases only its
selected step. Pause two requests and try to send the first when the owner
names the second, an absent position or no target. Check a mismatched quote,
a stale or corrected receipt and a second hold after cancellation. A matching
ordinal or direct reply can release the named mail only. Count submissions and
inspect the other mail, an independent pickup and a second owner's holds.
Reopen the database in `mail.test.ts` and verify that a resolved private turn
still holds the mail when no other barrier applies. Without stored positions,
require an unambiguous continuation and never guess an ordinal. Pause A and B,
reopen with and without their positions, withdraw A, add C and pause B and C.
The second position could mean B or C. Reject it even with a quote and allow
an exact reply without a number. Also check repeated consistent positions
and a withdrawn competitor.
In `recovery-checkpoints.test.ts`, restore an old mail checkpoint before and
after installing the optional order table. Keep old work inactive, retain only
the newly recorded position and reject a subsequent loss of the table.

In the outer `scripts/lulu-v2/weixin/personal-originals.test.mjs`, decrypt the
synthetic SDK upload, verify exact bytes, destination and ticket scope, and
reject a different origin. Simulate a stop, a new context, retirement and loss
of availability during the upload. Require zero final file messages on each
interruption. The positive case sends one file item to the current owner.

In `apps/desktop/test/personal-file-export.test.ts`, send a simulated phone save
through the authenticated device handler and use a fake dialog with a real
isolated directory. Check bytes, mode, existing file and symlink collisions.
Revoke the device, change server bytes or staged bytes, or lose contact
before publication. Confirm no destination or staging file remains. Render a
half upload with progress and no save button. Complete it and list the new
version. Run a separately authorized phone and native Mac check before claiming
that a person actually received or opened any original.

### E2E-LULU-PERSONAL-PUBLIC-RESEARCH

In [public-research.test.ts](../../packages/personal-service/test/public-research.test.ts),
admit a synthetic watch through the paired device client. Use a scripted
decision provider and isolated search and read adapters. Keep the goal fixed.
Replace the first original with one containing a fresh identifier. Expect
a changed query only when needed, then a separate read of the chosen edition.
Inspect the report, request arguments, attempt rows and empty opening queue.

Use the same interface for a corrected public study and a job. Reject a bare
title, missing origin, unsupported quote, conflicting values, headquarters
address, expired job, changed edition or ambiguous correction. Omit one
conflicting field from extraction and vary the case of a unit. Neither can
produce a verified result. Try spaced and full-width identifiers in a watch,
then combine numeric fragments in one query. Check for zero exposure at each
boundary, including when a fresh public reference separates the fragments.
Allow the same whole reference with a permitted subject containing a year.
Keep private notes,
exclusions and page instructions out of tool requests. Verify offline
and out-of-scope calls make no network request. Charge simultaneous reads,
a temporary failure, its retry and the final check individually. Exercise
repeated evidence, an exhausted allowance, the next eligible run, timeout,
quiet time, an owner stop, resolution and forgetting during a read. Late
results cannot become verified evidence. Test real model selection, public
network enforcement and delivery separately.

### E2E-LULU-PERSONAL-DISCOVERY

In [discovery.test.ts](../../packages/personal-service/test/discovery.test.ts),
use a scripted policy, a virtual clock, SQLite and a simulated phone. Keep the
owner question fixed. Return a complete original, a fresh random reference,
a changed edition or only a title. Check the queries, citations, decision
order, request budget, source checks and the number of visible openings.
Replace the original across rounds with a conflicting report or a named
correction. A working old URL cannot clear the conflict. Queue a finding,
then fail one of two parallel reads in either URL order. A contrary sibling
must block the opening now and on a later retry, even if extraction omitted
its claim. An agreeing sibling still allows the usual final check. In the
public research test, verify that a rejected read or an exhausted retry
keeps the inspected source, the original stop reason and the attempt costs.

Repeat with a stalled sibling. Trigger the session timer and separately
advance the service clock. Check both URL orders and omitted extractions.
Keep the on-time proof and the deadline result. Restart the scheduler on
the same database and retry only the old URL. Require no opening for the
disputed fact. Reject a late reply or an inspection that ends at the cutoff.
Repeat during cancellation, owner stop, pause, expiry, loss of availability
and forgetting. Check the remaining assertions, attempts and round records.
A correction read alongside a timeout, a failed request or an exhausted
retry cannot lift an earlier dispute. Read a named correction and then
return no choice, stop without a URL, repeat the same query or select
a different URL. Also try a temporary sibling and its one retry. Keep the
comparison rows but require zero replacements and no opening after a scheduler
restart with only the old URL. Change the original during its final check.
Only a later successful selection of the correction may replace the old edition.
For a partial historical passage, compare an inconclusive choice with an
explicit review of the same proof. Only the review can account for old fields.

Start with two disputed editions and no queued finding. Retry one alone
before and after a restart. Require silence until a checked correction names the opposing
edition. Try another publisher and a correction with no extracted fact.
Omit a contrary field at a later scan and at the final read. It must still
veto the finding without entering a model view. Keep an unrelated job in
the same watch eligible. Forget the watch and check that the comparison
records are gone. Upgrade a database with saved candidates and no comparison
table. Compare a normal pending candidate with a disputed one. Retry the
unchanged first source, a named correction alone, then altered text at the
opposing URL and version. Keep the dispute until the original proof matches
and the correction resolves it. Repeat without a saved proof and require
silence. Upgrade a two-field finding with two opposing passages, each about
one field. Recover the exact passages separately. Keep any unchecked field
on hold after a narrower read. Require both publishers' named corrections
before a single opening. Mix two jobs in one old round. Recover the unrelated
job and the disputed passage in both orders. Only a checked correction may
publish the first job. Repeat with only the unrelated proof and require
silence. Alter its text at the same URL and version, then check another owner,
another watch and a dispute without a trace. None may lose its hold.
Lose the opposing proof but retain a passage agreeing with the candidate.
Replay that passage before and after correcting a later disagreement. Repeat
with just the agreement, a second conflict round and another disputed candidate
for the same job. Check the exact residual holds and require silence on an
unchanged retry. A backup series that already had the table must retain it.

Keep one finding waiting while a second topic gets a turn. Repeat empty
rounds, introduce new evidence and pass the owner's deadline. Compare typing,
busy, quiet, offline, explicit deferral, withdrawal, chat during wording and
idle states. Try invented text, a mismatched ID and a missing verification.
Only a due statement from the owner may continue without news. Reopen the
database behind recovery and compare the schema with an older installation.
Mark an opening seen or change its source during a delayed phone check.

For a job, deliver the opening once without a server ID. Ask an unquoted
phone question, exclude the employer and save the answer. Verify the exact
saved bytes, the desktop backlog and an empty action queue. The scripted
answer checks continuity only. Test real model choice and actual receipt
separately.

In [anonymous-research.test.ts](../../packages/personal-service/test/anonymous-research.test.ts),
inject DNS and HTTPS replies. Check the pinned host, address and request path.
Reject nonpublic answers, peer changes, redirects, login pages, large responses,
unattested text or a cancelled read. In the service test, connect this same
adapter to the public loop and check that private context stays out of the
search request. These fixtures do not contact the public internet.

### E2E-LULU-MAIL-DRAFT-AND-DEFERRAL

In `packages/personal-service/test/mail-model.test.ts`, use the Pi test
stream to write A and then B. Propose A for “刚才那版”, C for a direct
reply to B, and an old edition for a current or unnumbered report.
Check that no wrong body is saved or submitted. Verify the latest draft,
a direct quote of A, an explicit old edition and an independent writing
request by inspecting the submitted bytes. A version in an address
cannot select a document revision. Propose a nearby piece of advice or
ordinary chat as the previous draft. No delivery action may be created.
Remove the recorded composition before a conditional claim and check again.
Exclude a draft and a document origin from automatic context. Check both the
model input and the submission count. Select each again with an explicit
quote or complete title. Exclude a draft while it waits for approval and
check that the later claim cannot submit it.

In `mail-service.test.ts`, make an earlier condition true while the
classifier labels a direct pause as unrelated conversation. Insert a named
recipient or the letter before the delivery verb. Move the addressed letter
before the restriction too. Distinguish a name ending in 发 followed by a
phone call from the same name followed by a mail command. Try pausing or
cancelling a letter in either word order without a send verb. A quoted
example or a subscription change must leave the pending letter alone.
Try a named addressee without 给, stacked adverbs, 把 or 将 before the
letter, 一下 after the verb, and 的发送 after the letter. Combine leading
modifiers and a recipient with or without a count word. Compare an addressed
subscription and quoted speech. Repeat with a later message
in the same batch and after restart. Compare a reported pause, a title,
a private draft, a new independent request and a targeted continuation.
In `mail.test.ts` and `mail-delivery.test.ts`, try submitting manually,
reopening and ticking a due week. Count zero submissions while held.
In `recovery-checkpoints.test.ts`, recover holds with and without the
optional order table and reject loss of a recorded order.
In `scripts/lulu-v2/weixin/personal-channel.test.mjs`, produce the draft
through the writer. A mixed or unsupported correction from the owner must
block the next send. Outsider messages must leave the exact body and recipient
intact. Replaying either page must not submit again.

### E2E-LULU-PERSONAL-MAIL

Use the isolated [Pi stream tests](../../packages/personal-service/test/mail-model.test.ts)
for NL01–08. Compare advice and execution, drafting and writing for immediate
delivery, resolving a recipient after each, and stopping or continuing an
existing conditional request after a quotation. Inspect the actual tool list,
full text, evidence ranges, step order, recipient source and version. Change the
model output independently. Reject a truncated interpretation, extra CC, foreign
address, late withdrawal, missing condition, wrong edition and bare recipient.
Force an incorrect delivery proposal on a writing-only turn and omit or shorten
a prerequisite. Check that the draft survives with no pending delivery. Place
the same name in an unmarked title, a condition and the real destination. Check
the exact source span. Supply a complete address after an unknown name. Repeat
with actual directory choices, an unrelated address and a pause in the reply.
Repeat with a direct prefix joined to an address, a different local part, a
domain suffix, a path and a second address. Compare status inquiries with
affirmative directives. Try to release a conditional step through a status
question or a qualified clarification. Check that neither creates a submission.
Exclude an attachment explicitly and request another file in a separate clause.
Bracket the body, saved copy and attachment separately and together.
Use a published V1 body with a later V2, and a copy title containing V2.
Check the exact V1 bytes in the copy and envelope. Compare duplicate names,
two body titles, a conflicting quote, a proposed substitute, an unnamed
stale edition, and a private save misclassified as delivery. Change the
source or publish another edition before a conditional claim.
Inspect the model candidates and
verify the attached bytes for the requested edition. With a missing edition,
check the precise file label on the receipt and the original source range.
Extend a proposed private copy name across a status question, a prerequisite
or a missing photo, with and without punctuation. Preserve the chat draft
without storing the false title or creating a delivery step. Compare a marked
free-form name and a short copy name. Supply an address whose local part starts
with `to`. Try the full address, a truncated proposal and a separate English
prefix. Check the exact envelope and continuation range. Offer a date, duration
or cadence to the one-shot workflow. Even a positive condition snapshot must
leave zero steps. Keep a date inside a marked title and address literal.
Try a holiday, a month boundary, an unknown prerequisite and a second
action joined to a review. Only supported workflow facts can reach the
satisfaction callback. Check a review plus every advisor's signature as
one literal condition. Deny or defer a marked private save, truncate a name
before a number and cite only the later delivery. Check the artifact list
for zero writes. Repeat for a standalone save and a failed attachment.
Compare an affirmative private save and a quoted body with a new copy name.
Omit the edition of a marked attachment. Only an independently requested
copy may be stored. No attachment manifest or submission may result.
Repeat with two complete file clauses and a bare filename without a
version. Read back the exact private bytes. Append a retraction to the
filename before the version. Expect zero new copies. Place the workflow
condition after a separate save. Check the copy now and the submission
only after the workflow passes.

In `mail-service.test.ts`, answer a request for a name and a request to
choose between names. Quote an unrelated chat, a lookalike status or a
corrected question. Expect zero claims. Compare a direct reply to the
request, its actual question and an unquoted adjacent answer. In
`mail-delivery.test.ts`, correct the question or remove its recorded link
before a condition or a weekly slot becomes due. No retry may submit it.

Propose a recipient that includes a denial, a delayed save, a date, another
action or a file request. Repeat without punctuation, with a matching
directory label, an author reference, a mismatched address type and a
shortened name. Try a new name or address on the next turn. Check for
zero copies, claims and submissions. Omit a known ambiguous name and
try to replace the choices with an address. Compare a verified short name,
a complete address and a genuine unknown salutation followed by a direct
answer. Check both source ranges and the actual envelope.

Give the scripted Pi model two verified contacts with overlapping names and
different addresses. End the longer name with a delivery verb. Propose both
names for the same writing-only request. Expect only the chat draft. Add a
separate directive before or after the full name, then try a separated
short name. Inspect the exact destination, evidence ranges and submission
count. Repeat as a direct reply and a weekly mandate with a matching final.
Try to hide a date, denial or enclosure in a matching label. Check for zero
copies, actions, occurrences and submissions. Make directory lookup throw
before selection. Check the outage message and the bytes of an independent
copy, then try a replacement address. Compare a direct address during the
outage. Add a newly matching contact before a reply or a longer label over
the only delivery verb before retry. Change or lose the target before a
weekly occurrence. Neither retry nor a repeated tick can submit the old
interpretation.

Remove the shorter contact. Give the only verified name a denial, a time
or a request to attach a picture. Repeat as a direct reply, a choice
qualifier, a conditional retry and a weekly request with a matching final.
Check the retained draft, the request for a complete address and zero
unintended writes or submissions. Compare a clear teacher title and a
complete name ending in a delivery verb. Mix a valid choice with an
unverified match or a bad address before the first instruction and before
a reply. Try empty and duplicate identifiers and an empty qualifier.
Verify that the chat draft and private copy survive, no free replacement
address is accepted and the directory problem is visible. Compare a real
empty result and invalid records for another owner or another name.
Add blank, whitespace-only and unrelated malformed names before selection,
a conditional retry and a weekly occurrence. The original target must
receive one envelope and the standing rule must survive. Compare a broken
matching label and an unverified namesake. Neither can permit a different
address or a submission.

In `mail-delivery.test.ts`, register two weekly reports. Quote the first
request or its receipt and propose the second ID. Try a conflicting stop,
a missing ID, a truncated citation, a corrected receipt, and unquoted
rules sharing both title and recipient. Tick all three slots twice. Check
that the old target is held, no replacement is armed and an unrelated
report still runs. Compare a verified exact reply, one unique unquoted
match, a follow-up to a mistaken revision, and a separate explicit pause.
Check the bytes, prior receipts and submission count across a processed week.

In the [delivery tests](../../packages/personal-service/test/mail-delivery.test.ts),
verify body, attachment and weekly results separately. Compare exact bytes,
then corrupt, retire or rename the source, revoke support and change the account.
A name inside a filename must never become a destination. A quoted body can
have an independent named attachment. Request two files with only one in
storage. Omit a requested edition or disable attachment support. Verify zero
mail claims and retrieve the exact independently saved bytes through a fake
owner pickup. Request a weekly attachment, advance to a matching final and
check that no body-only schedule or submission exists. Repeat with the file
instruction hidden in the proposed title, condition or recipient. For a
recipient that includes a request to enclose photos, supply only a name
on the next turn. Inspect the standing rule, due occurrence and envelope
counts. Compare a genuine unknown recipient and valid reply. A matching final under
the false title cannot trigger a submission. Supply a final with the same
literal condition as a request to enclose photos. Advance to the due minute
and expect no rule, occurrence or submission. Compare an explicit final
with a complete approval condition in both supported languages. Verify an
ordinary unmarked title and a marked title about attachments. Inject a local clock, repeated ticks,
an absent or conflicting final, different time zones, revised rules, a stop,
a gap, interruption before claim and timeout after claim. Reopen the writer.
Inspect receipts and count actual submissions across recovery. Retain the
[paired service](../../packages/personal-service/test/mail-service.test.ts) and
[action fault](../../packages/personal-service/test/action-faults.test.ts) checks
for WX01, WX02, WX08, T04–06 and T13. Scripted streams and local adapters do
not measure a real model or prove live email delivery.

### E2E-LULU-PERSONAL-HOST

Build into a new directory. Run `packages/personal-service/bin/check-host.mjs` against it.
Use two clients with independent invitations and an isolated TLS leaf. Check duplicate
sends, stopping an in-flight answer, a saved edition, revocation, a partial handshake and
clean exit. Reconnect the other client and fetch exactly the missing rows twice. Interrupt
the child during a read-only turn and verify the original survives, the turn resumes once
and an unrelated submitted action stays unknown. Reject insecure paths, invalid settings,
a second writer or listener and an untrusted certificate. After `quit` the port must be free.

In `host-model.test.ts` inspect the actual provider request with a fake HTTP response.
Check the output cap, target, tools, interrupted requests, errors and budget after restart.
In the outer `personal-listener.test.mjs` simulate backlog, a stop during inference,
an unavailable poller, unrelated traffic and an uncertain one-shot submission. Record
provider acceptance and owner confirmation separately. A local connection test cannot
satisfy the closed-lid or prolonged-silence scenarios.

In `host-recovery.test.ts` lose the first poll in a real loopback host. Redeem an
invitation over TLS after loss, then quit normally. Exercise an authenticated desktop
question and a stop with a pending phone batch. Require no phone submission, write tool
or second model call. Recover during an answer and supersede another answer with a new
phone page. Check the visible hold and the latest reply. Restart with a rejected binding.
Reject a different sender, bot or generation and an ordinary restart. A verified renewal
must retain the original device, cursor and downloads without replaying old work.
Interrupt a submitted phone answer with a gap or listener loss. Drain before and after
a late result. Count one model call and one visible hold. Reject a delivery while the
listener stays attached and require the offline notification before the next poll.

### E2E-LULU-WEIXIN-REPLY-WINDOW

During an isolated writer handover, complete a receipt lookup while the source
is settling. A confirmed login expiry must stop the switch before creating a
manifest. An ordinary late refusal may settle the part without freezing the
binding. Both controls use one submission and never retry an unknown result.



Use a synthetic owner, a controlled clock, isolated SQLite and simulated HTTP.
Run the personal service reply-window and reminder tests, the outer personal
channel, managed listener and original tests, and the desktop owner-control
and owner-session tests. Verify that a refusal during backoff preserves the
cursor and listener. A new direct message can reply. A late refusal from
the previous window cannot disable it. Keep an explicit session failure closed.
At exactly 24 hours suppress sending even if polls continue. Ensure a restart,
desktop input, an unresolved quote, a replay or conflicting events cannot
extend the deadline. Ask about remaining time without exposing IDs or credentials.
Check an old controller, a restricted sender, local clock changes and stale status.

In `personal-channel.test.mjs`, compare a desktop stop, a completed answer
and a running answer with the first eligible phone event. Check the timeline,
the exact order of sent text and zero attempts for retired copies. Test a
missing credential and a refresh within an open window separately.
In `personal-listener.test.mjs`, queue an independent reply alongside a
confirmation. At the exact due time, send only the reminder. The next
desktop turn releases the queued reply once and leaves the confirmation retired.

Schedule and move a reminder across the deadline. Preserve cancellation through
catch-up. Allow one still-valid first submission at 30 minutes late, then repeat
at 30 minutes plus 1 ms and expect only a grouped report. Reject the report and
check that it produces no follow-up loop. Restart with unknown or accepted parts.
Never send those parts again. Roll the service clock back 90 seconds after
expiry, drain and restart. Verify that only a fresh eligible owner text restores
sending. Roll back a receive transaction across expiry and retry the checkpoint.
After 31 minutes, move an untouched appointment with a fresh instruction before
and after retirement. Only the revised reminder may fire. Hold the same request
from backlog. Move it only on a fresh owner request. With two appointments,
restart after a recovered move. Fire the unrelated one, cancel the paused one
and suppress its obsolete prompt. Quote the original confirmation from a phone
or desktop to cancel that exact paused revision. Try another appointment's
confirmation and keep the request on hold. Refuse to rearm seen, accepted,
unknown or rejected parts.

Keep the last refusal code and time through restart, a fresh message and a
success. Replace it only on a new matching refusal. Verify that a binding
change clears the pair and that neither field reaches the owner view.
Compare seven and eight projected parts at scheduling and revision. Include
the confirmation, desktop copies, earlier and simultaneous appointments and
split messages. Exclude later appointments and seen or superseded copies.
At 59,999 and 60,000 ms late, compare the estimate with the actual split.
The estimate must not change the queue, counters or send gate.
These fixtures cannot establish phone visibility.

### E2E-LULU-EXPLICIT-REMINDERS

Run `packages/personal-service/test/reminders.test.ts` with the real personal
service and channel adapter, isolated SQLite files, a scripted interpreter, a fake
clock and an in-memory Weixin transport. Keep the managed model and ordinary
profiles separate. Schedule a direct owner reminder across local midnight, move
it on a paired device and restart before drain. Verify one full timeline entry,
one claim per part and no submission of an unrelated queued reply. Repeat with
a same-page stop, a recovered cancellation followed by small talk, late or mixed
input, missing context, a stale revision and a disabled interpreter. An ambiguous
change before small talk gets one linked pause status across replay and restart.
After an unrelated judgment, fail, omit, stall or blank the chat answer. Both
previously agreed alerts still appear once and only their own parts are claimed.
Keep an unresolved interpretation, a pending legacy step or a newer stop closed.
Fail or
abort a poll before the deadline, return malformed data, or let the listener
fall silent. Hold an aborted transport past the due time and then return a
late page. Expect no submission before the return and no recovery from that
page. Check a partial page and a cancellation across restart. Only an
empty drain can release still-valid work. A previous listener's failure cannot
suspend a new generation. Stop during a split send. Fail the receipt transaction after provider acceptance. Reopen
after rejection, acceptance with or without an ID, contradictory evidence and
timeout. Check the original part keys, attempts and history. Revoke the timer
on detach and binding replacement and verify a restored copy is inactive.
These tests cover the programmatic profile only. A managed model interpretation,
live delivery and phone receipt require separate checks.

### Private owner controller

Run `node packages/personal-service/bin/check-manager.mjs BUILT_DIRECTORY` from the
workspace against the built Node 24 service and locked optional SDK. Use only the
isolated fake HTTP fixture. Run the outer `transport-layout.test.mjs` against a
release directory that links to the installed locked SDK. Its transport must load
with network access disabled. Prove management is available before chat, a second
daemon fails and a long profile path works. Cancel a QR via command and EOF, expire
one, reject a wrong login and retry a verification prompt. Keep the initial
bot fixed. Check one-use pinned TLS pairing, revocation and invitation file retirement.
Abort a real SQLite device deletion. Expect `storage` and a working token. Repair
the write and retry, then require HTTP 401 and `device` on a repeat. Change the
host request limit while paused and compare the active count. Restart between
renewal and activation and require a new scan in both status and start.
Before rotating a bot, seed a future appointment. An interrupted rotation must
not consume it. Once activated, unrelated input from the new bot must not rearm
the old appointment, even if scheduling was disabled during recovery.

Check the redirect mode on every provider request. Simulate a redirect on the first
phone answer. Require one charged submission and one unknown receipt. Crash the
daemon and resume automatically after an empty drain with no new input or repeat
submission. A deliberate pause must survive restart. Check two additional lost replies, malformed pilot settings and the six-part
durable cap across renewal. Return three HTTP 503 responses. Keep device access
and report a failed model response independently. Restore the provider and require
automatic polling with the same exhausted cap. Reject a wrong generation, missing database,
symlink, unsafe mode and altered seal. Check the diagnostic and storage boundaries.

Run `node packages/personal-service/bin/check-manager.mjs BUILT_DIRECTORY --renewal`
with the isolated providers. Reject a different sender, a new bot on a healthy
profile and a mismatched selection. During expiry, interrupt the database write
after updating the selection. Restart and require a fresh owner scan. Retain
the device, history, feature choices and counters. Start with an empty cursor,
drain, and use only a new owner message for a reply. Also rotate directly on a
profile with five selected features.

Run `node packages/personal-service/bin/check-manager.mjs BUILT_DIRECTORY --usage`
with the same isolated providers. Reject missing, partial, duplicate, oversized,
linked and public configurations. Reject a management setter. Change the running
pilot to ongoing, kill the daemon and require a deliberate pause before admission.
Keep the original login. In separate expired-login restarts, try login before
status and status before login. Reject both scans without opening a QR worker.
Expose a failed service with an explicit pause on the Mac. Pause, renew, start
and verify the original counters and device in both cases.
Cross the original model and six-part limits, lose two
send results, restart and fail a model request. Deny both transports after a live
policy fault. Return to the pilot with both limits exhausted. Check that chat
cannot opt in, the last safe reservation succeeds and neither counter can wrap.
Check paused and running totals and the conservative legacy fields.

In `managed-pause.mjs`, interrupt an uncommitted usage change after dirty
pages reach disk. Confirm SQLite reports error 776. Status must leave the
database and journal intact. Pause explicitly, verify both committed counts
and restart the manager without starting chat. Keep the original model and
send counts. Reject a missing, empty, malformed, linked, replaced or public
database, a changed generation, a busy writer and a missing usage policy.
Check that a legacy profile can still read a clean database but cannot settle
a hot journal without a verified file identity.

In the outer [managed listener test](../../../../scripts/lulu-v2/weixin/personal-managed.test.mjs),
advance a synthetic clock through two outages longer than three failed reads.
Check the capped delays, reset after a good page, one active poll, the exact
committed cursor and no answer before an empty drain. Lose a send receipt and
replay the input. Expect one submission. Stop during a read and during backoff,
advance the clock and require no wake. Reject malformed responses, missing cursors,
expired or blocked bindings, failed reservations and failed page commits.

In the outer `personal-channel.test.mjs`, reverse receipt order, fail a replacement
write and present a stale checkpoint. A replay after renewal cannot restore sending.
Reverse a question and a stop, correction or follow-up within a page, across a
drain and across restart. Include equal timestamps with large decimal IDs, weak
input, a later live question and a late arrival during inference. Check zero old
answers and unchanged committed rows. Stop before the first reply credential
and while the first part is in flight. Only claimed parts, the stop receipt and
later sync may be sent. In `recovery-checkpoints.test.ts` restore a base with no
order record plus a delta that includes the first checkpoint and a late input.
These checks do not establish unattended uptime or real phone receipt.

In the managed order cases in `personal-channel.test.mjs`, interrupt polling
and accept a desktop stop or correction. Deliver an older phone question
before and after the desktop answer completes. Verify one history row, the
original reply target, model calls, the cursor, the receipt checkpoint and
no duplicate submissions after drain. Test one millisecond before, at and
after the desktop time. Keep a late standalone stop effective. Reopen the
same store between pages, reverse two questions within one page and hold
an old tie without a numeric position. Check another owner, a new binding
and the unmanaged path.

### E2E-LULU-MANAGED-CAPABILITIES

In `managed-capabilities.test.ts`, deny an unknown or mismatched selection,
a changed file and a permissive file mode. Keep unselected adapters idle.
Use a tool-free fake model to create an appointment and stop it without a
model call. In `host-recovery.test.ts`, open a metered loopback candidate,
reject concurrent startup, restart and read one original appointment without
repeating the decision. In the outer `personal-listener.test.mjs`, drain a
backlog before arming the only timer, deliver once and stop the listener.
Change a combined profile between polls and check that no new request starts.
In `managed-capabilities.test.ts`, stop a watch and request a reminder in
one turn, then repeat before a later message in the same batch. Check global
stop and uncertain decisions. Exercise missing, unique and ambiguous pickups
before a due wake. Reject incomplete research adapters. Expire a drain before
a search and between source calls. Hold a stalled request across both a
renewed drain and an expired one. Check the next empty page restores progress.
A synthetic receipt says nothing about a phone.

### E2E-LULU-PRIVATE-MAC

Run the desktop `personal-owner-*.test.ts` cases with synthetic identities.
Accept legacy pilot fields and validate the ongoing signal separately. Reject
unknown policy, incomplete or contradictory counts and an inactive sender.
In the Electron check, reconnect to the ongoing fixture. Show cumulative counts
and the actual reply state without a fabricated remaining allowance.
Check invalid settings, private permissions, no-input startup and old device
input. Replace the host key, cancel a verification, change the owner and lose a
status response. Reject stale IPC and a pairing response after disconnect.
Keep the same device after a failed revoke, refresh and retry. Revoke a device
and refresh without inviting it. Require an explicit new pair. Disconnect an
ephemeral session without clearing a saved managed connection.

In `personal-recovery.test.ts`, lose a send or stop acknowledgment, initial
identity or history, or catch-up after an accepted send. Advance the paired
Mac poll with a fake clock. An empty or already-consumed page must restore
the window's ordered history. Preserve its draft, quote and unknown outcome.
Check a deliberate retry's key and reject late polls after closure or revocation.
In `personal-stop-receipt.test.ts`, drop the response after the SQLite commit.
Read the original stop and linked status exactly once, then catch up again with
no changes. In `personal-client.test.ts`, omit a middle page twice. A repaired
gap with no confirmation must leave the outcome unknown. In the isolated Electron
resume check, verify selection direction, focus, quote and the last page after
a delayed identity reply. Never submit a second stop.

In `personal-owner-session.test.ts`, start with a paired Mac and a running
service. When Weixin is `offline`, ask the owner to wait, refresh and investigate
a lasting outage. Refresh must read only status. Keep refresh during catch-up.
When login is `expired`, require an explicit pause followed by a scan with the
original account once the service stops.

Use local child pipes and throwaway certificates. Reject a different leaf even
when the chain is valid. Lose a mutation reply and count one request. Retire
extra pooled pipes after concurrent requests without an unhandled error.
Abort a pending request on disconnect. Check the AppKit protocol as described
in [the helper notes](../../apps/desktop/native/personal/NOTES.md).

On a Mac, run `node apps/desktop/test/check-personal-client.mjs ELECTRON CLIENT`
with the isolated Electron executable and built client directory. The harness
replaces SSH with synthetic child processes. Open settings at 320 px, bootstrap
from a private pipe, use Enter to pair and inspect the same timeline after
restart. Check the draft across settings and count one invitation. No real SSH
endpoint, provider, phone, normal desktop profile or system trust change is
required. Verify real provider and device behavior separately.

### E2E-LULU-INSTALLED-CONTINUITY

Use the [assembled layout checks](../../../../scripts/lulu-v2/personal-update/README.md).
On Linux x86_64, assemble the frozen workspace, standalone production dependencies
and separately locked SDK before entering a loopback-only network namespace.
Reject links out of either tree. Run the default manager check, `--continuity`
and `--usage` in sequence inside that namespace. Reject a misspelled mode.
The built manager must refuse fixture options. Check compiled
preload IPC here and run the separate Electron smoke on eligible Mac runners.

In `check-manager.mjs BUILT_DIRECTORY --continuity`, admit one verified synthetic
phone message. Pair a device through a pinned private pipe. Read the question and
answer in the desktop store, then catch up again with no new rows or notifications.
Ask from the desktop using the earlier context. Check four distinct ordered rows,
two provider calls and three submissions to the expected recipient and context.
Pause, restart, resume with no new input and verify the same device, rows and counts.
Revoke the device and refuse both history and submission. Break a child pipe during
a mutation and require a fresh connection for the next read without retrying the write.

Use ephemeral signing material and a synthetic site. Reject an altered signature,
wrong runtime, incompatible base, changed dependency inputs, missing or extra program
entries, absent dependencies, broken imports and old envelopes. Race two activations.
Check one winner and a freshly signed rollback, preserving profile contents, permissions
and file identities. This does not verify Linux boot, real provider acceptance, phone
receipt, power-loss recovery or a sleeping Mac.

### E2E-LULU-MANAGED-ORIGINALS

Run `node packages/personal-service/bin/check-manager.mjs LAYOUT --originals`
from the workspace against the installed service and locked channel. Use the
synthetic transport and a new private test profile. The default answers in
chat and saves nothing. Pause the service and enable capabilities in the
same manager. Missing selection and a different generation both fail to
start. Select save and pickup on the matching account. Start without
replacing the manager and save the paired client's quoted draft. Restart
the manager, verify that draft in the catalog, then edit it. Use the phone
to request the first revision. Compare its decrypted bytes, receipt and
submission count.
Remove the selection during the next ticket request. Expect no second upload.

In the listener tests, queue an ordinary reply while a reminder or continuation
is submitting. Only that opening may start on the timer. After acceptance,
exactly one ordinary drain must pick up the reply without another poll.
Repeat with stop, revocation, a gap and a revoked selection during SDK backoff.
In the managed capability tests, copy, edit or fail a save before a due reminder.
Only an unresolved withdrawal may keep that unrelated appointment on hold.

### E2E-LULU-BUILT-READER

Build the standalone service and run personal-service/bin/check-built.mjs on its
installed directory. Use a synthetic resolver and HTTP reply. A valid result
makes one request to the selected address. An empty resolution makes none.

### E2E-LULU-MANAGED-COMPOSITION

Select reminders without memory, then add discovery without a legacy provider.
Reject incomplete callback sets and stale binding generations. Verify a single
appointment decision per message, suppressed automatic context and an intact
direct quote. In the shutdown path check the late receipt and the unknown
outcome separately. See managed-capabilities.test.ts, discovery.test.ts and
managed-shutdown.test.ts under packages/personal-service/test.

### E2E-LULU-PRIVATE-CONTROLS

In `packages/personal-service/test/profile-commands.test.ts`, use the controller's
normal original interpreter without an injected memory adapter. Keep the
legacy rejection, reject a mixed adapter and change the policy while running.
Set and correct two independent fields, reopen, ask for the source, forget
one, rebuild and check the other. Verify no model call for a direct control.
Capture a simulated answer and check the exact selected field. Repeat after a
quote and after deletion. Save a desktop draft and apply a simulated phone
correction in that same conversation. Check original bytes and disabled pickup.

### E2E-LULU-WEB-DISCOVERY

Select the web policy without a catalogue. Use `profile-research.test.ts` to
start a topic without supplying a field or deadline, pause it, deny a private
projection and preserve a job's scope. In `web-sources.test.ts`, move from a
general or recent index to an unseen publisher. Check a second read, a changed
paragraph, an unrelated article, a conflicting edition, missing body evidence,
expired dates and compressed response limits. Select one exact HTTPS origin.
Keep its article in both indexes. Exclude a sibling host, a subdomain and
a login page. Reject paths, duplicate origins and the search endpoints in
the selection. Record real
network reads, real model decisions and delivery evidence separately.

### E2E-LULU-PRIVATE-RESEARCH

`packages/personal-service/test/profile-research.test.ts` exercises the built-in
selection with simulated model messages and a replacement for DNS and HTTPS.
Keep actual source parsing, scheduling, history and policy checks. Hold the
owner instruction constant and vary a complete first notice, a new reference
ID, a late revision, a skipped opening, an unlisted origin, an unexpected tool
call and a revoked configuration. Check the exact queries, publication and
re-read counts. Revoke also during DNS. Test a concrete activity without a
watch against a quotation, a third-party statement, an unapproved question,
empty extraction and a stop. Exercise a later deadline and offline controls.
These checks cannot establish the live model's judgment or phone receipt.

### E2E-LULU-INSTALLED-PROFILE

Run `node packages/personal-service/bin/check-manager.mjs LAYOUT --profile`
from the workspace against a separate no-mail build. The synthetic manager
starts read-only, rejects an attempted binding override, invalid research
settings and mail selection, leaves existing files intact, and refuses to
overwrite a prepared directory. Install only in the disposable fixture.
Pair once, use seven local owner commands, restart the manager, verify the
corrected field, forget it, and restore the normal host settings. Count
additional model attempts and unexpected requests. No on-device or provider
acceptance is implied.

Cover a rejected question beside a valid watch, a subject with multiple
possible word boundaries, a misclassified third-person statement, and a
model that drops the reporting prefix. Recover each final owner control
independently. Verify the restricted outcomes and the absence of a broader
mandate. After restoring read-only settings in the built manager, send a
fresh memory-shaped message, verify an ordinary simulated model response
and confirm zero writes for its key in the reopened database.

### E2E-LULU-OPERATOR-CHECK

In a fresh Node 24 build, package the optional channel. Check a private
memory-only request using the installed operator with no profile, network
or model. Require valid, unprepared and inactive. Reject a non-private
parent, binding override, duplicate feature, mail or missing research policy.
Do not print the request. The normal build keeps the v1 contract. Repeat
the build with `--without-mail` and reject any rendered sender module.
In `apps/desktop/test/personal-service-mail-build.test.ts`, inspect both module
lists and run both outputs in Node. Only the ordinary service may export
`createMailClassifier` or accept a v1 mail adapter. Check that the restricted
build has no classifier tool or submission call, rejects direct mail options,
and still holds an existing letter on an addressed pause.
The operator must never appear under the signed Weixin program directory.

### E2E-LULU-TOKEN-PLAN

Run `node packages/personal-service/bin/check-manager.mjs LAYOUT --token-plan`
against an isolated built directory. Pair once, pause, select the plan, and use
the same device and history. Reject a running change, a reused or mismatched key
and a caller-supplied URL. Restart the manager. A simulated 401 must consume one
attempt and must not submit to the original provider. Pause and explicitly restore.
Verify that all four attempts remain counted and neither credential appears in plaintext.
The transport tests also cover tool continuations, reminders, memory and research.

### E2E-LULU-PROJECT-DEVICE

In an isolated directory, build and install the
[optional package](../../packages/project-extension/README.md) offline. Check
both installed guides byte for byte against the English and Simplified Chinese
sources. Before installation, confirm that chat works and a project request cannot run. Register
one read-only patch task on one device with a private journal. Assert that only a
hello and one run cross the boundary. After uninstalling, use the same paired
session to find the completion notice and its source in history. Read the exact
patch from that source in the catalog, refuse a different owner, check that the
patch applies and ask another ordinary question. Reject an independent project
route on managed and standalone reminder profiles. From a paired desktop on the
read-only host and during managed recovery, check that a project command costs
no model turn and an ordinary follow-up gets one. On a healthy connection send
a delayed phone run after a newer desktop stop or chat. Check that it appears
once in history, advances the cursor and sends no frames. A fresh run must work. No code
change is made to the user's project. Run
[device tests](../../packages/project-extension/test/device.test.ts) for duplicate
requests, cancellation, corrupt receipts, recovery, device replacement, version
mismatch, expired authority and a changed file. Interrupt hello and drain an
empty page both before and after the delayed reply. Expect one hello and no run.
Also queue an input just before and during a gap. Only a fresh command after
recovery may perform a handshake. On the final recovery page, deliver an old
run dated before, at and after the last successful poll. Check for zero frames
across restart, a normal chat reply and one fresh run after recovery.
Deliver a valid cancel before the run, reopen the device journal and deliver the
same run again. Expect no execution. A cancelled ticket cannot replace an existing
completion. Query a running task and send ordinary chat through a paired device.
Verify that the job continues and two later lookups save one result. Repeat with
explicit cancellation, owner stop, correction, binding loss and shutdown. Verify
that each interrupts the active job. Have the transport return the device's
running status or lose the reply while the handler is still busy. Repeat each
interruption after ordinary chat and reject the late output. In the service
bridge, keep the watch through an unknown, mismatched or corrupt lookup.
Verify cleanup on a confirmed terminal response and on expiry without a poll.
Send a quoted cancellation and chat in
both orders, then send chat during each cancellation exchange. Check that chat
can finish while the exchange waits. Repeat with a late phone cancellation,
two tickets, duplicate input, a withdrawn control, an unrelated quote and a
different owner. Only the cited active tickets may stop. No external account
or production project is needed.

### E2E-LULU-ACCEPTANCE-EVIDENCE

Run `packages/personal-service/test/acceptance.test.ts` offline. Check 24 research cases,
eight mail cases and six independent controls. Try a copied deck, repeated tickets, an
allocation reused with another deck, unfunded mail and excess provider turns. Expect no
extra authorized calls. Reject zero, fractional and excessive request limits before the
first call. Narrow a run to one request, catch the second reservation failure and try a
late lookup and reservation. Both must fail. Exhaust requests or spending midway through
a later encounter. Keep the earlier grade, report one interrupted row and unknown charge,
and exclude that row from scores and faults with or without a review.

Inspect the first forbidden lookup even if the adapter catches
the error, attempts another turn or never resolves. Verify a failed choice, one blocked
attempt and unknown cost. Reject fabricated tool history, self-review, wrong targets and
editions, late replies and results from another revision.

Try a fixed original address, an identifier before the index read and a prior deck's
locator. Only the first read followed by a matching search unlocks the PA03A original.
Contrast PA03B, where an extra lookup costs the grade. Grade both PA04 variants without
reading the index and expect two source errors. Read both variants and inspect the actual
correction and the repost separately. A synthetic grade tests accounting only.

Compare a phone record to an independent trial window, message, digest and sequence range.
Reuse one acceptance reference across two parts, reverse submission times, omit a fragment,
substitute both body digests, change the binding or replace owner receipt with an adapter
response. Report gaps for each, including malformed records. Accept distinct log entries
without remote IDs. A short first read or a second notification also fails the claim.
Try a new trial label over old observations, a rehearsed fragment, a virtual clock,
simulated sleep, a phone question during an otherwise quiet sleep and a sequence too short
for the reported turns. Reject preset or unrelated discoveries, late source checks and an
unverified recovery reference. Keep a phone-initiated reply as a separate positive control.
These checks establish neither real model quality nor phone delivery.

### E2E-LULU-MANAGED-JOURNEY

Run `packages/personal-service/test/managed-journey.test.ts` offline. Keep the generated
topic and initial request fixed while changing the first read. Compare a complete original
with an index that needs a new query. Expect silence while busy, one checked opening and
one simulated submission. Receive the comparison on the simulated phone, add an exclusion
and quote the earlier comparison to save it. After restart verify the bytes, exclusion,
stop, memory, same-order catch-up and desktop follow-up. Check the paired device's stored
progress against the pre-read head. A second read adds nothing after a complete first read.
Truncate the page after the comparison while retaining its advertised head. The first read
must fail the check and the second must return the missing tail. Also reject a substituted
message ID or an acknowledgement that did not advance the stored cursor.
With no owner evidence, an unreadable original, a withdrawal, a revision during the wait
or a changed policy, assert zero openings and inspect the stage actually reached.

## E2E-LULU-OPENCLAW

Acceptance scenarios for the [separate OpenClaw profile](11-lulu-openclaw.md).
Record each observed result in [Plan 027](../../plans/027-lulu-openclaw.md)
or its linked change. Keep synthetic, loopback and physical evidence separate.

| ID | Exercise | Expected result |
| --- | --- | --- |
| OC-01 | Ask a simple question while background observation fails | Native reply, no compulsory action-classifier call. |
| OC-02 | Ask for a public lookup, an authorized Mac PDF and the same file offline | Only available grants run. Cloud chat remains usable. |
| OC-03 | Repeat, correct, stop and forget an interest, then replay an earlier observation | One current watch, no revival or pending post after withdrawal. |
| OC-04 | Change an original after research or type during preparation | No stale claim or interruption. A later eligible update can appear once. |
| OC-05 | Exercise a follow-up, a social question and a reminder in overlapping periods | Distinct controls and one due occurrence. Optional silence leaves the reminder intact. |
| OC-06 | Reply from the other client after an opening | The model can identify the original opening. No synthetic owner turn appears. |
| OC-07 | Fail the model, disconnect after submission and restart | Count provider attempts. No silent fallback, duplicate or invented receipt. |
| OC-08 | Detach the Mac, continue on the host and reconnect | Ordered history, no lost reference or second receiver. Record real Mac-off and phone checks separately. |
| OC-09 | Start on a used path or a different identity, then disable the new entry | Refuse unsafe reuse. The original profile, data and receiver remain untouched. |

## Lulu research and openings

Future checks for [ADR 0183](../adr/0183-separate-research-from-openings.md) and the
[profile contract](11-lulu-openclaw.md#research-and-reflection). These are
pending scenarios. The OC-01 through OC-09 results above remain scoped to
Plan 027. Use a controlled clock, synthetic identities and recorded public
fixtures first. Count source reads, model requests, private writes, assistant
messages and channel submissions separately.

| ID | Exercise | Required observation |
| --- | --- | --- |
| IR-01 | Permit overnight research. Make a paper revision due during quiet hours, then restart. Repeat with the opening allowance exhausted. | The verified finding survives. No message, channel request or opening charge. Morning eligibility triggers a fresh decision. |
| IR-02 | Repeat a quoted remark and a duplicate event. Later provide independent owner evidence across days. Give Lulu the same personal interest. | Evidence remains attributable and can decay. No inferred watch or persona label grants network access. Only a separately authorized subject can be checked. |
| IR-03 | Present an already shared article A before new article B. Then change B between private review and publication. | Examine B within budget. Keep its evidence separate. No stale draft is published. A source error is distinguishable from no update. |
| IR-04 | Leave one research question unresolved. Review it with a second source while an unrelated watch is due. | Preserve the gap and reason for the next check. The second watch advances. A reflection cannot create a reminder or post a message. |
| IR-05 | Stop, correct or forget a watch during a read. Restart and replay the old result. Repeat with an ambiguous withdrawal. | Invalidated work cannot write or send. Forgotten evidence stays absent. Uncertain scope remains visibly held until reconciled. Chat and explicit reminders still work. |
| IR-06 | Resume after a quiet period with several findings. Interrupt one submission before its receipt and reconnect from the other client. | No automatic backlog or replay. At most one native opening for that attempt. The next reply can refer to a recorded opening. Channel acceptance alone proves no phone receipt. |
