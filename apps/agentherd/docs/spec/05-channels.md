# 05. Channels

For the separate Lulu personal entry, see [the service boundary](10-personal-service.md).
The existing Host behavior on this page still applies to coding sessions.

Applied ADRs: [0005](../adr/0005-channel-abstraction-feishu-first.md), [0019](../adr/0019-relay-verbatim-board-and-reports.md),
[0115](../adr/0115-outside-actions-are-recorded.md), [0134](../adr/0134-lulu-native-weixin.md), [0135](../adr/0135-retire-phone-runtime.md).

A **channel** is the chat app through which AgentHerd reaches the owner. The core does not
know which chat app is in use. The original AgentHerd v1 baseline names
**Feishu** (also Lark). Lulu adds a personal Weixin adapter for paired
profiles in this repository. Verify Feishu and Weixin separately. A test
of one channel says nothing about delivery on the other. Slack, Telegram,
Discord, DingTalk, WeCom and simple push services remain separate proposals.

## Personal Weixin in Lulu

The paired desktop starts a single Weixin channel inside the host. The same PetFeed
and Herd handle both surfaces. The local profile and owner identity stay on disk.
The channel accepts fresh direct messages from the bound owner. It forwards text,
voice transcripts and supported images and files up to 8 MiB each. After the first
inbound message, replies can echo new desktop questions to the phone. Do not
hold earlier desktop inputs for later forwarding. Offer still-open approvals
from before first contact once, excluding requests already attempted or closed.
The desktop registers and retires approvals without waiting for a phone receipt.
Recheck each queued approval before sending it and when its receipt arrives.
Startup skips the old backlog. No previous Weixin conversation is imported.

The Dock reports a connection only after an actual successful poll in this
launch. A client timeout triggers backoff. A stale heartbeat loses its online
status after 65 seconds. A rejected binding stops polling and remains visible
until restart. A successful poll alone cannot confirm a failed outbound write.
Distinguish local link mismatch from a server-expired login. Hide restart as a
remedy for either terminal state. Opening setup once preserves the old startup
selection until the user completes the wizard. Reusing a profile cannot renew
a revoked login. The desktop remains usable.

On ordinary app quit, retire the desktop's connected snapshot after Host
shutdown. Preserve a verified terminal reason from the same session. With
no final heartbeat, report an unconfirmed connection. An older process
must not replace a newer process's snapshot. An abrupt process exit may
skip the final event. Check the process and current heartbeat separately.

For spoken decisions see [ADR 0153](../adr/0153-lulu-spoken-decisions.md).
A current owner voice item may select or decide an acknowledged operation.
Reject old, partial, mixed and unidentifiable input. Check the original
message time against the display receipt. A complete quote takes precedence
over recency. A bare decision requires a single current display or a
confirmed selection from the unchanged list. Ask for the missing scope.
Expired entries alone must not intercept unquoted conversational replies.
A reply quoting an expired card still cannot decide it.
A clear refusal bypasses the chat budget. A changed scope retires the old
proposal and needs a new one. The following exact wording applies to text.

Each pending operation has its own message. Quote the full message and reply
`同意` or `拒绝`. Resolve its exact server ID against one live item in this run.
Reject ambiguous, stale, partial and batch answers. For clients without a
usable quote, `待审批` gives a separate one-use code for each live request. Reply
with the decision and that code within five minutes. A new code replaces the old one.
A typed refusal may end with one period or exclamation mark (`。`, `.`, `！` or `!`).
For example, quote the original message and type `拒绝。`, or send
`拒绝 A1B2C3D4！` with the current code. Keep every positive option exact.
The desktop can decide the same item. The channel does not edit or pin messages.

A scoped file card accepts only an option shown on that card (`仅允许本步`,
`按目录允许` or `拒绝`). A generic `同意` cannot select a scope. A full quote
or a fresh one-use code identifies one version of the request for at most
five minutes. A revised card retires the earlier quote and code. Only a
standalone typed message can propose, revise or revoke a file request.
Send `撤销授权` to stop the only pending or running file request, even
when the conversation budget is spent. The paired pet and Weixin accept
one final period or exclamation mark on this standalone stop.
With several requests, stop none
and ask for the eight-character reference after `撤销授权`. A wrong or
partial reference never falls back to the only request.
This reference cannot approve work. It differs from the one-use reply
code issued by `待审批`. Completed changes remain in place.

Weixin shows the complete redacted command, including repeated lines and all paths, even
when several requests share a desktop card. Omit the title if the body already starts
with that exact line. A file verb and a repeated path can share one line. A change to the
underlying fields still invalidates the old quote and code. Above 2,800 UTF-16 code units
in the summary or on a cut body, direct the owner to the desktop without offering approval.
A decision acknowledges permission. The task's report carries the outcome.

A quoted completion report identifies its task, even if another task reports
the same filename. A follow-up can restart the worker of a task still on the
board. The quote selects a task, not a historical file version, and grants no
file transfer permission. The adapter rejects unknown or expired references.

For a verified standalone HTML page, the native adapter can add an explicit
pickup offer to a completed report ([0136](../adr/0136-lulu-weixin-page-pickup.md)).
Quote the complete offer and reply `发给我`, or send `取文件` and use one
`取件 <code>` within five minutes. A file list still requires a selection. A quote
or code selects the exact approved version. Consume outstanding offers for
that version before upload. The Host checks the paired owner, scratch root,
finished Pi write, current bytes, single hard link and 1 MiB cap. Check the
specific approval and completion across restarts. Discard evidence at
24 hours and after a pairing change. Do not infer a completion from a
matching title in a transcript. Offer five eligible versions per page.
`取件下一页` continues the same snapshot for five minutes. Revalidate and
skip changed files, without substituting arrivals. See
[0155](../adr/0155-lulu-page-receipts.md).
Only upload the checked bytes to the Weixin CDN. Send the attachment only
to the bound owner. Missing receipts never trigger an automatic resend.

Tool progress uses SDK items 11 and 12 with the same run and call IDs. Send the
tool name and outcome only. A failed progress write cannot authorize or rerun a tool.
With `LULU_WEIXIN_PROGRESS_TRACE=1`, the adapter logs a random pair ID, start or end,
outcome, transport state and milliseconds since startup to stderr. The states distinguish
observed, queued, skipped, accepted and unconfirmed. Client visibility needs a phone check.

## 1. Channel interface

```ts
interface Channel {
  id: string;                                   // "feishu"
  capabilities: ChannelCapability[];            // "buttons" | "free-text" | "update-message" | "pin" | "table" | "files"
  setup(ui: SetupUI): Promise<ChannelBinding>;  // onboarding, e.g. QR scan
  start(binding: ChannelBinding, sink: InboundSink): Promise<void>;
  stop(): Promise<void>;
  send(view: View, opts?: { key?: string }): Promise<MessageRef>; // same key: sent once (ADR 0115)
  update(ref: MessageRef, view: View): Promise<void>; // in place, no new notification
  pin(ref: MessageRef): Promise<void>;
}

type View = ItemView | BoardView | ReportView | RelayView | TextView;

type Inbound =
  | { kind: "action"; target: string; action: string; text?: string; from: string }
  | {
      kind: "message";
      text: string;               // may be empty when the owner sent only images
      from: string;
      replyTo?: MessageRef;
      images?: { mimeType: string; data: Uint8Array }[];
      files?: { name: string; data: Uint8Array }[];   // documents, audio, video
    };
```

Files the owner sends are saved under `<home>/attachments/` as `<date>-<id>-<name>` (the name
made safe for every OS, logged as `owner.file`). The message text gets one line per file with
its name and path (`[主人发来一个文件「…」，已保存在 …]`), so the Herder, a relayed agent or
`/run` reads it like any text and can open the file.

Images the owner sends are saved under `<home>/attachments/` (`<date>-<uuid>.<ext>`, logged as
`owner.image`) and go where the text goes:

- To the Herder: when its model reads images (`input` includes `image`) it sees them with the
  message; it always gets a line with where each image is saved. Image data is not kept in the
  saved conversation, only the path. A task it starts or messages for that owner message gets
  the images too.
- To an agent (relay, `/run`, or through the Herder): as ACP `image` content blocks when the
  agent advertises `promptCapabilities.image`; otherwise the prompt gets a line with the saved
  path. The transcript always shows the path line. The Pi bridge advertises image support and
  passes the images to Pi's `prompt` command.

The core renders channel-neutral views: `ItemView` (title, body, risk, options, reason),
`BoardView` (task rows), `ReportView` (completion report), `RelayView` (active relay),
`TextView` (agent or Herder text with a task label). Each channel turns them into its own
message format. A channel without buttons must still work: the user replies with a short code
(`1` allow, `2` deny, or text). A channel without `pin` or `update-message` sends a new board
on `status` instead.

Only messages from the owner are accepted. Every channel binding stores the owner's id;
inbound messages from anyone else are dropped and logged.

## 2. What the owner sees

The owner talks to one bot in a direct chat. What it sends there:

| Message | When | Notifies? |
| --- | --- | --- |
| Task board | One pinned card. Rows: task, stage, project, agent, last report, updated. Open tasks, and ended ones only for 24 hours after their last change ([ADR 0071](../adr/0071-look-things-up-and-keep-the-board-short.md)); at most 20 rows. Tasks that need the owner come first. Updated in place by code when a stage changes; a select menu under the table starts a relay. | Only when first sent |
| Item card | An approval, labeled with its task, with 批准 / 拒绝 / 先不管. At most one open item per session; newer items for the same session queue behind it. Items of different sessions that are open together share one card: numbered lines with their own buttons, 「全部批准」 / 「都先不管」, and the owner can reply 「都批」 or 「批 1、3」 ([ADR 0056](../adr/0056-leaving-the-mac-asks-and-questions-close.md)). Updated in place with the final state: "Allowed by you", "Denied by you", "Left by you", "No answer in 1 hour; the step was not done". | Yes |
| Agent text | During a relay: everything the agent says, verbatim, with a task prefix | Yes |
| Completion report | Every time a task ends (done, blocked, failed): title, what was done, verification, outputs, risks, automatic decisions; long replies and decisions are folded. Feishu shows "Relay to this task" only for non-done results. Replying to any report still reaches that task. | Yes |
| Relay status | While a relay is active: "Talking to <task>", "End relay" button | When it starts and ends |
| Reminder | Once, `remindMinutes` (default 30) after an item opened; it closes as not done at `timeoutMinutes` (default 60) | Yes |
| Daily digest | On by default, can be turned off. Done today, still running, automatic decisions with reasons, decisions marked wrong | Yes |

Each kind of message has its own look ([ADR 0036](../adr/0036-message-cards-by-kind.md), spec 08 §3):
Herder talk has no header; Herder questions are purple 「主管问你」; reports carry ✅/❌/⚠️/⏹ with
the task name and a subtitle (result · project · agent · time), coloured by result; a task's
messages are blue ⏳, alarms orange ⚠️, errors red ❌; approvals are orange 「⚠️ 等你确认 · 任务名」.

A Herder question shows short answers as buttons. An answer over 15 characters, or any path, is a
whole-width clickable box (`interactive_container`) with the full text wrapped: a Feishu button is
one line, and a cut path hid which folder was meant. Both send the same `{target, action}`.

Long messages are folded, never shortened: over `foldChars` (default 400) the card shows the
first lines and puts the rest in a collapsible panel; code blocks and logs are collapsed; over
the card size limit the text is stored as a file and sent as a link.

Feishu card markdown does not render LaTeX. Math spans (`$…$` that look like TeX, `$$…$$`,
`\(…\)`, `\[…\]`) are written as plain Unicode text in the card: `$O(n \log \log n)$` shows as
O(n log log n), `$x^2 \le \alpha$` as x² ≤ α; code is left alone and money like "$5" stays
(`packages/channel-feishu/src/math.ts`). Only the display changes; the stored text is the agent's.

Tool-call activity of agents is stored, not sent. Nothing the agent says to the owner is
filtered ([ADR 0019](../adr/0019-relay-verbatim-board-and-reports.md)).

Commands (see [04-herder.md §1](04-herder.md#inbound) for routing):

| Text | Effect |
| --- | --- |
| Any text | To the Herder, or to the relayed session during a relay |
| `status` | Send the board (and pin it again if needed) |
| `/herder <text>` | To the Herder during a relay |
| `/end` | End the relay |
| `/interrupt <text>` | Cancel the relayed session's turn, then send the text |
| Reply to an item card | Answer that item |

## 3. Feishu channel

### Onboarding: one QR scan

Uses `registerApp` from `@larksuiteoapi/node-sdk` (1.61.1 or later), which implements the
Feishu "create agent app with one scan" flow (OAuth device grant). Tested in a prototype on
2026-11-04: one scan creates the app with the scopes, event and callback below, returns App
ID, App Secret and the owner's `open_id`, and no separate publish step is needed.

- App name: `<user name>'s AgentHerd`, created with `createOnly: true`.
- Scopes (tenant): `im:message`, `im:message:send_as_bot`, `im:message.p2p_msg:readonly`,
  `im:resource` (uploading pictures the Herder shows, ADR 0075).
- Event: `im.message.receive_v1`. Callback: `card.action.trigger`.
- The desktop app shows the QR code and the state of the flow (waiting for scan, waiting for
  confirm, verifying, connected). The QR code is valid for one hour.
- After the scan the app verifies the credentials (tenant access token) and sends a welcome
  card.

### Connection

The Feishu long connection (WebSocket, `WSClient` with an `EventDispatcher`) receives both
messages and card callbacks. No public IP and no webhook URL are needed. The prototype
confirmed that `card.action.trigger` arrives over the long connection.

### Inbound messages

`text` messages are passed as they are. `image` messages and `post` (rich text) messages are
supported too: a post becomes plain text (title, paragraphs; links as `label (url)`, mentions as
`@name`, code blocks as text) and its embedded images are downloaded. Images are downloaded with
`im.v1.messageResource.get` (`type: image`); the `im:message` scope covers it. A download that
fails becomes a note in the text (`[图片没能下载：…]`) instead of dropping the message. `file`,
`audio` and `media` (video) messages are downloaded the same way (`type: file`) and passed as
files; a voice message without a name is saved as `<file_key>.opus`. A failed file download
also becomes a note. Stickers and other types are ignored.

### Cards

Card JSON 2.0 with `update_multi: true`, so the card can be updated after an action. An update of
the card that was just tapped is returned in the callback response: a `patch` sent before the
callback is answered is not shown (seen in the M1 manual run). Card
callback values carry `{ target, action }`. The callback handler checks the owner, applies
the action once (duplicate callbacks are ignored), and returns a toast plus the updated card.

The board uses the card `table` component. Tested in the prototype on 2026-11-04
(`feishu-proto/board.ts`): a 6-column table with `options` (colored stage tags) and `lark_md`
columns was sent, pinned with `im.v1.pin.create` using the scopes above, and updated twice in
place with `im.v1.message.patch`. Limits from the Feishu docs and the test:

- at most 5 tables per card; a table must be at the card root; cells cannot hold buttons, so
  actions on a row use a select menu or a link under the table;
- `page_size` 1–10 rows, with paging; first column can be frozen;
- a column width of `70px` was rejected (error `200912`); `80px` worked.

Whether an in-place update makes a notification sound on the phone, and how the pin shows in a
direct chat, are open (Q13).

A reply that holds a herd-ui block ([ADR 0074](../adr/0074-the-herder-draws-with-herd-ui-blocks.md))
is drawn as elements (`packages/channel-feishu/src/herd-ui-card.ts`): `table` → a `table` element
like the board's (at most 5 a card, the rest as Markdown tables), `stats` → a `column_set`
(`flex_mode: bisect`), `link` → a bordered `interactive_container` with an `open_url` behavior,
`choices` → buttons (or wide boxes for long answers) numbered across the reply with the reply's
`ui:` target, 「你选了：x」 once chosen; the rest as Markdown. If Feishu refuses such a card
(230001, 230025, 230099) it is sent once more drawn from `herdUiPlain`, answers as ordinary
buttons, and later updates of that message stay plain.

A picture a reply shows ([ADR 0075](../adr/0075-the-herder-shows-pictures.md)) — a Markdown image
`![alt](/path.png)` on this computer, or a herd-ui `image` item — is read from disk
(`readPicture`: full path, png/jpg/gif/webp by extension and first bytes, 1 byte to 10 MB),
uploaded with `im/v1/images` (`image_type: message`, once per picture, kept by hash) and drawn as
`![alt](image_key)` in the card's Markdown (an `image` item: an `img` element, `fit_horizontal`,
with its title and description under it). A picture that cannot be read or uploaded (no
`im:resource`, too big) is named by its path and not tried again for 10 minutes; the reason
goes to the host log. A Markdown image on the web becomes a link.

## 4. Adding a channel

A new channel is a package `channel-<id>` that implements the interface, plus a setup page
in the desktop app. It must pass the shared channel contract tests (send, update, owner
check, duplicate action, reply mapping).

## Paired Weixin delivery receipts

PetFeed can accept a message while the phone is unreachable. For changes
tracked under [ADR 0137](../adr/0137-lulu-follow-up.md), the adapter claims
one attempt per current version. Check every part of a long message.
A successful response without a server message ID cannot support a quote.
Unknown results, including partial writes, never trigger automatic retries.
An accepted response does not establish that a phone displayed anything.

Only a fresh, deduplicated message from the linked owner provides a recovery
context. After handling that message, send only current, pending summaries.
A poll, a different profile or an expired quote cannot restore an old
conversation. Ordinary messages and previous approval decisions stay out of
recovery. File pickup continues to require its own valid request.

A pending completion for one approved standalone page can carry an opaque
version reference ([ADR 0151](../adr/0151-recovered-page-pickup.md)).
A recovered summary offers a new code only for that exact, still eligible
write. A full quote is usable only with a matching server reference. The
attempt must have been accepted and the task change must still be current.
Without proof, direct the owner to the current file list. Never attach a
later version to an older completion. A rejected attempt cannot lend its
code to a later successful one.


### Requesting a page in Weixin

The paired adapter handles full quotes, lists and one-use codes locally.
For example, quote an offered report and type “直接给我文件”. A filename,
partial quote or display label grants no access.

For a fresh standalone text or voice transcript such as “发我看看”, an
explicit Herder proposal and the Host's independent checks can select the
one current, accepted completion. A changed topic or competing result
requires clarification. Keep all candidates when checking for duplicate
titles. Show at most five. A clear reply to the accepted question selects
one visible option for five minutes. Recheck the source turn, binding,
report attempt and approved bytes. Never substitute a newer file or retry
an uncertain send. A new owner request after uncertainty carries a warning.

Track the attachment separately as unrequested, sending, accepted or
unknown. Only a full quote of its server reference with an explicit owner
statement can mark it received or opened. A bare success code creates no
quote. See [0156](../adr/0156-lulu-owner-page-request.md).

### One in-place test from the paired owner

The desktop and paired Weixin share a single test card. Only a typed
standalone instruction offers it. The positive action for a restricted
run is “仅运行受限测试”. For an account-wide run it is “本次整机全权”.
Typed decisions require a matching quote or a fresh pending code.
An unscoped yes in text, a file choice or an obsolete quote cannot
select either action. A spoken decision follows ADR 0153 and cannot
choose between two test scopes without an explicit selection. A replacement cache needs a new restricted card.
The owner can revoke the current choice from either surface. Keep
script output and credentials out of both surfaces.

### A fixed check after a project edit

A separate project card can name a restricted test and its modules.
The owner must explicitly select this scope and confirm the full card.
A later standalone exact edit must also ask for the saved test. Reject
quoted, delayed, foreign or replayed commands. A direct test request
still uses its own one-request card. Listing permissions shows whether
the test inputs still match. Revocation from either surface invalidates
the current revision even if a new choice follows immediately.

## Lulu visible titles

Follow [ADR 0143](../adr/0143-lulu-private-titles.md). A direct request for
visible Doubao conversation names has a surface-local answer. On the
paired channel require current owner text, an intact reply context and
a new message ID. Reject quotes, stale or compound requests and changes
of binding. Never echo results, attach a task, retry a private reply or
offer it for later pickup. The focused desktop pet clears the answer on
dismissal, loss of focus, leaving chat, another submission or 60 seconds.

### One edit and an account-wide command

The paired owner can explicitly request one literal edit and either
a project test or installation followed by a test. Show the complete
sequence on one high-risk card. “仅允许本步” permits the edit only.
“本次整机全权” permits the sequence once. “拒绝” ends the request.
Accept a current quote or one fresh code on the phone. Neither a
generic yes nor any remembered choice can select a command. Consume the
choice across both surfaces before dispatch and send one final report.

### One edit and a restricted check

Show one complete temporary card on both surfaces. The owner may choose
“仅允许本步” for the edit alone, “修改并运行受限测试” for both effects,
or “拒绝” to stop. Require the current card, a full quote or its fresh
single-use code. A stale code, generic approval, test-only choice or
account-wide answer must leave the pending decision unchanged.
If the answer is missing its quote, direct the owner to the original
card or the fresh code list. A help message cannot become an approval.

### Page edits after a private title query

A request to leave a web page's body alone may proceed to ordinary routing
when a current completion has page evidence. A quote must identify that live
update. Unquoted text must independently name a page. Preserve the original
words, including the restriction. This check neither chooses the task nor
confers write access. Incomplete quotes, unverified context and requests
to read message bodies stay private. Do not strip line breaks to qualify a
mixed request for this exception. Preserve the privacy flag on this path.

Delivery still removes the stored pickup proof. Keep at most 128 accepted
report digests in this binding's memory. For this routing check, compare
the live page to the digest for the same current report. A pending report
can use its existing proof. An uncertain send, restart after acceptance,
changed version or superseded report supplies no exception. No digest
authorizes pickup, a task choice or a write.

## One Mac window on paired Weixin

Follow [ADR 0157](../adr/0157-lulu-single-window.md). An original owner
message can propose an application. Quotes, mixed input and old or
unverified messages cannot open the private picker. At most nine
distinguishable windows can be shown. A choice is followed by a new
confirmation. The owner can decide by text or transcribed voice after
the server identifies the card. Multiple operations require a selection
or a full quote. Each confirmation covers only the current paired
recipient and one image of the window at capture time. The original
request expires after five minutes.

Only the private adapter receives the image. Use the image wire type,
at most 2048 pixels per side and 8 MiB. A binding or window change,
uncertain lock state, missing permission or malformed image stops
delivery. No general upload path, task replay, retry or receipt claim.
Neither the desktop pet nor the model receives window content.

## Weixin owner messages under load

Follow [ADR 0158](../adr/0158-lulu-weixin-priority.md). One writer finishes
the current send and any remaining parts of that view. At the boundary it
can offer a new decision or question before older background updates.
Failed, blocked and stopped reports, alerts, errors and closing notices
share this priority. A requested attachment or ordinary reply gets a turn
after eight urgent groups. Waiting tool updates get a turn after 24 other
groups. Neither an upload nor the owner's decision holds the writer.

Check the pairing, current card and expiry when writing. A late reply
that changes the topic removes focus for a bare spoken answer or window
number. A valid full quote may still identify the original card.
A send receipt cannot approve an operation or prove the phone showed it.

## Weixin progress under concurrency

Pair each visible start with one terminal event using its original run
and random wire ID. The first outcome stands until the task turn settles,
including a blocked permission followed by a late tool update. Close open
pairs as unknown on settlement. Another task can use the same call ID.

Use the limits in [ADR 0159](../adr/0159-lulu-tool-pairs.md). Reserve both
halves before showing a start. At capacity, indicate that some progress
was omitted. Keep accepting the results of previously admitted calls.
This does not cancel tools, create new decisions or promise delivery.

## Lulu discovery notices

With separate consent send a code-only notice over the active paired
Weixin context. Standalone fresh owner text and a complete quote may ask
for details, including excerpts and material comparisons. Unrelated quotes
keep their existing routing. Emit no phone message for an unavailable
context. Record acceptance, uncertainty or unavailability separately from
the desktop post. Only a real server ID permits quoted follow-up. Never
claim phone receipt. See [ADR 0163](../adr/0163-lulu-discovery-conversation.md).
