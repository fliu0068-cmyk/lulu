# 10. Lulu personal service

Applied ADRs: [0173](../adr/0173-personal-mail-instructions.md), [0170](../adr/0170-managed-usage-policy.md), [0169](../adr/0169-signed-personal-update.md), [0168](../adr/0168-private-mac-connection.md), [0167](../adr/0167-private-owner-controller.md), [0166](../adr/0166-personal-service-host.md), [0165](../adr/0165-lulu-personal-service.md) and the
[existing coding guard](../adr/0007-tiered-decisions-fail-open-to-human.md).

## Lifecycle and language

The service starts with an explicit local database and an injected conversation provider.
It does not scan for executors, load the old task store, restore a PR callback or launch a
shell. Only the conversation view requires an authenticated device. It can show cached messages
and a draft offline. A disconnected or missing task service cannot block legacy history.

An owner question can use read-only history and document evidence. The input, the referenced
message and the cutoff sequence are fixed for each turn. Quoted material is evidence only.
Stopping a turn does not call the model. A later correction invalidates stale output. Tool
and provider errors cannot grant a capability. Never put credentials in prompts or receipts.

## Order and recovery

One writer assigns contiguous per-owner sequence numbers. The writer commits the entire
Weixin batch and its next cursor together. Admit only direct traffic from the current owner,
bot and generation. A weak ID, unsupported content, a missing quote or an oversized input
cannot cause external work. Keep original boundaries. No truncated prefix can authorize
a step. After restart, reconcile available backlog before any external retry. Pause at a
cursor gap. Newer unclassified owner text blocks pending actions even without model budget.
Verify the direct owner envelope separately from the payload. If a verified event has
several items or an unsupported payload, record one non-executable hold before advancing
the cursor. It cannot supply new transport context. A group or another sender must not
block the owner's work.

Order verified direct input within each page by creation time, then by exact
numeric message ID. Do not assume the SDK returns an ordered array. Commit the
latest position for this binding with the cursor, independent of the reply token.
An older question on another page remains in history without replacing the newer
turn or claiming work. It may still restrict an outstanding action. Never renumber
a committed page. Hold an unresolved tie, including one against an older profile
with no stored numeric position. A direct standalone stop can only narrow work,
even when its ID is weak. A weak ID never provides a reply credential.

For managed read-only chat, compare a verified Weixin question's
`create_time_ms` with the service time when it accepted the latest desktop input
from the same owner in this binding generation. Use epoch milliseconds. Assume
the provider and service clocks agree. Clock skew can misorder close inputs.
Do not use the Mac clock, the arrival time of a backlog or its sequence number
to infer when the owner asked a question.

A strictly earlier ordinary question stays in history once. Commit its receipt,
phone position and cursor as usual. It cannot take the current turn, start a
model request or interrupt a desktop answer. Keep the desktop boundary across
a restart and a late stop. The first sync part identifies the desktop input's
generation even after cancellation. A different binding starts with its own
order. An unresolved phone tie stays held. An independent stop can still narrow
work. There is no shared ID across channels. At the same millisecond or later,
the incoming phone question can supersede the desktop turn under the usual
phone ordering and recovery rules.

A request and step identify one immutable target and version. Compare the current source,
object and mandate before claiming it. Only a committed claim can reach a provider. A stop
before that transition wins. In the same transaction cancel unclaimed phone
parts through the stop, including queued desktop text and the rest of a split
reply. Keep the stop receipt, later sync and already claimed parts separate.
A later stop preserves submitted facts. Unknown outcomes need
a lookup, never an automatic second call. A simulated provider cannot prove phone receipt.

## Clients and history

Authenticate each device request. Pair once, expire unused credentials and allow individual
revocation. Device progress records the last continuous page, separate from reading a
message. Keep a correction linked to its target. Erase a deleted body from fresh reads.
Import only verified history into the conversation. Neither an import nor a desktop catch-up
adds a pending action or notification.

Never reflect an incoming phone message to the same phone. Label desktop input. Publish
one opening with real content. Each outgoing part belongs to one message and generation.
Without current context the part stays unsubmitted. Recheck openings after a delay. Preserve
acceptance even if no server ID exists. Only a real, matching provider reference selects
a quoted message. A rejection stops the affected binding. A timeout is unknown.

## Originals and scope

Use owner, source, type, original ID and version to reconcile historical records. Equal text
or identical filenames do not establish identity. Count unresolved owners and missing
originals. Read back length and digest before declaring a version available. Preserve both
sides of concurrent edits. Never make old cards, downloads, stopped topics or ambiguous
sends active through an import. Verify [delivery scenarios](07-delivery.md) before considering
a switch. Real rollout requires a separate, authorized source inventory, capacity check,
single-listener handover, backup and delta recovery, and phone test.

## Optional attention and phone delivery

An injected interpreter may attach a watch, a question about the original evidence or
a set of changes to a resolved owner turn. Save the selected document and record the
applicable changes in that same transaction. A superseded turn can narrow existing work
but cannot create a new mandate. Recognize a standalone stop without a provider.
A recovered instruction can only narrow existing work. It must not create a watch,
resume or forget a topic, shorten a pause or start another action. Keep unresolved
restrictions pending. Later small talk must not clear a restriction.

Require the interpreter to supply a half-open UTF-16 source span on each change and
on the evidence for a watch. Check offsets against the stored owner text. Reject
overlap with a quotation, quoted line or code sample even if the provider says the
speaker is the owner. An independent instruction outside a quote can still apply.
The span guard does not establish the meaning of unmarked reported speech.

Check escaped double quotes in a JSON string and tilde-fenced code blocks before
accepting a span. A covered example must not remove a watch even when an interpreter
marks it as an owner command. Retain the original offsets so an independent instruction
after a closed example can still apply. These checks cover explicit delimiters only.

Persist only verified owner evidence. A separate cancellable, tool-free extractor may
suggest candidates, sustained practice or unfinished conversations. A failed extractor
cannot roll back a reply or grant an explicit watch. Imports, repeated commands, revoked
evidence and assistant text do not create new topics.

The optional scheduler needs an explicit owner, time zone, provider and availability
check. Starting it twice for one owner fails. Stop it on detach or shutdown. A minute
tick can revisit a deferred finding. The durable search slot permits one topic in six
hours. A candidate must be younger than 30 minutes on the same local day. The owner
gets at most one ordinary opening per day across both channels. Allow ten idle minutes
and apply the two-day same-topic cooldown for an unanswered opening. Only one due
unfinished conversation reaches the selector per tick. No external fact is needed
to ask whether to continue it.

Only public terms go to the search adapter. The reader must attest the real origin,
transport safety and source evidence. Check location, role, employment type, employer
and deadline against a trusted original. A changed edition, cancellation or lost
availability vetoes publication. Reuse a publication check only for the first immediate
flush at the same clock time. Re-read a delayed original outside the write transaction,
then recheck the binding, activity, topic, seen state and message when claiming. Never
extend the opening's lifetime by rechecking. A scheduled wake may submit only its own
opening. It cannot drain the document queue or start a mail operation.

## Optional device capabilities

POST /v1/typing accepts only one boolean named active. Lease each authenticated device
for 30 seconds using the server clock. Drop the lease on expiry or revocation. Draft
text stays in the renderer. No typing event is a chat message or a read receipt.

POST /v1/originals lists the paired owner's immutable versions. POST /v1/original
requires an original ID and positive version. Verify length and SHA-256 before saving.
The renderer can ask for a listed pair. Only the main process chooses the destination
through a native dialog. Do not take a path or file data from IPC. Revalidate the
selection and device, create exclusively and never auto-open an attachment. Offline,
revoked or replaced sessions lose their selections. Revocation and a local write cannot
form one distributed transaction.

## Mail, recovery and distribution

Mail is optional. Explicitly distinguish advice, drafting, private save and body
submission. A destination needs a unique trusted contact or a verified explicit
recipient in the owner's instruction. Pin the exact source edition. Keep successful
private saves if account lookup fails. Mail and owner pickup have separate step keys.
Unknown submission results need independent evidence before resolution.

### Optional mail instructions

Use `createMailClassifier({model, streamFn})` for a one-call Pi adapter. Supply the
complete request and quote, at most 24 recent whole turns, pending request IDs,
clarification choices and bounded file metadata. The sole proposal tool is
`interpret_mail`. No directory addresses, account keys, file bytes or provider
handles are supplied by the service. Reject extra tools, partial text, invalid
arguments, an omitted ending or an unsupported step order. The stored trace uses
zero-based, half-open UTF-16 offsets in the original owner text. An existing trusted
classifier can omit evidence and receives a full-turn range in its trace.

Choose the body from the owner's wording before saving a copy or preparing
delivery. Repeat the check against the original intake cutoff at claim. A
direct reply identifies the quoted message or the exact edition linked to
its receipt. Without a reply, a chat draft must immediately precede the
request. Require the writer's exact draft event linked to a resolved owner
instruction and its recorded composition. Check that link again before
submission. Nearby advice and ordinary chat are not implicit drafts.
Do not fall back to a different turn or substitute a chat origin
for a published document. Resolve a document title and edition from the
body clause alone. With no edition, use the highest published version of
each matching document at intake. A later publication cannot change it.
Require a unique match. Without either a title or an edition, its source
must also be the preceding message. Ask for the document or an exact
reference if the proposed selection does not match. Only an independent
writing clause such as `写好就发` permits a new composition and delivery.
A direct send cannot replace that writing step with an old draft.

At intake, hold every earlier ready mail root on a direct restriction such
as `先别发了，只写一版材料。`, `写一封信，别发。` or `先暂停发送。`.
The recipient or letter can precede the delivery verb, as in
`先别给王老师发` or `请不要把那封邮件发出去`. Check separate clauses
outside quoted examples and marked titles. Keep
private work available. A later chat in the same batch, an unrelated
classification, a satisfied condition, a manual retry, restart or clock
tick cannot remove the hold. Require a separate direct continuation.
Match a single waiting root, its exact request or waiting receipt, or a
consistent position frozen at intake. A missing position cannot support
an ordinal. Older profiles may lack the optional mail order table.
Retain existing holds and never invent their order on upgrade.

The writer checks the proposed operation against the full turn in source order.
Account for each condition, reference, private step, file, destination and
delivery directive. The directive must fall inside the cited instruction.
Unconsumed words, including a status inquiry, another file, a negation or a
late condition, block delivery. Never search ahead for a convenient command
after an unknown clause. This check only narrows a model proposal. The writer
does not infer an operation from these patterns. Keep a valid private draft
when delivery is unsupported.
The current implementation recognizes a limited set of direct wording and
conditional clauses, primarily in Chinese. Other phrasings can be held. A
one-shot request cannot stand in for a future clock time or a recurring rule.
Before creating a step, require each part of the literal prerequisite to
describe a supported workflow fact. The writer recognizes approval or review
passing, finalization and an explicit signature or agreement by a supported
role or teacher. A conjunction must account for every fact. The trusted
workflow receives the complete original condition. A positive answer cannot
authorize an unknown phrase, a date, a recurring plan or another action.
A date in a marked document title or a direct address stays literal.

Read a new copy or weekly title from the source before comparing it with the
proposal. Accept one pair of title marks, a supported short document label or
a single Latin identifier. Use title marks for free-form names. An ambiguous
copy name leaves the chat draft intact without creating the proposed copy or
a delivery step. A new private copy cannot prove its own title boundary.
An unnamed copy uses a default label. A standalone save also accepts a
two-word Latin label at the end of the request. Check both standalone and
combined saves from the start of the turn, before writing bytes. The cited
instruction must include the affirmative save. A denial, a deferred save,
a shortened label or an unexplained clause prevents storage. A verified
copy can survive a failed attachment check. A workflow condition after an
independent save gates delivery alone. A condition before the save cannot
authorize immediate storage. A quoted original remains the body when the
owner gives its new copy a marked name. For an existing
document, a separate edition can also bind a literal catalog name.

Read the destination from the next source character before comparing its
type and complete spelling with the proposal. Use the same check before a
private write, at selection, on clarification and at claim. Never let a name
set its own end or consume a denial, date, file requirement or second action.
The rest of the turn must still match, even without punctuation. A supported
salutation, such as a single Chinese family name and teacher title, can
prompt for a missing contact. Other bare names require an exact verified
directory entry and a supported short spelling. Hold an unclear boundary.
A model omission cannot bypass known directory choices. Read an author's
name separately from the destination.

For an unmarked Han name, read one to three characters up to a separator,
a writing phrase or the end of the request. Never split a save or delivery
verb off this token. A Latin name can end at a change of script. A negative
particle cannot end a bare name. Check every matching owner directory
prefix, including labels that extend across the apparent boundary. A shorter
bare contact followed by two or more extra characters also leaves the
meaning unclear. A single final character can complete a name, but only a
separate instruction can authorize delivery.

Before consuming a bare name, check whether the whole label or any part of
it also expresses a restriction, delay, time, workflow fact, operation or
file request. This check does not depend on a shorter directory match.
Apply it to a direct answer and to a choice qualifier, too. Keep complete
salutations and explicit addresses separate from bare names. If a name and
an instruction conflict, keep the chat draft. Do not store a proposed copy,
prepare a delivery or create a weekly rule. Ask for a new instruction with
the complete address and all requirements. This is a bounded wording check.
It cannot certify arbitrary natural language.

Use one local directory snapshot for the private save check, destination
evidence and target selection in the same turn. Read a fresh snapshot on a
reply, at claim and for each weekly occurrence. If a previously missing
destination now resolves to a contact or a set of choices, do not accept
a replacement through the old question. A directory failure leaves the
draft and any independently requested, verifiable private copy intact.
Report the outage without opening a recipient question. An explicit full
address needs no directory lookup.

Only an empty set of matching records means an unknown contact. Ignore
blank names and unrelated malformed labels when checking another target.
If a damaged label could overlap the destination after removing line breaks,
null characters or outer whitespace, hold delivery. Never use that cleaned
spelling to select an address. Before using any match, check every entry
for this owner with that exact name.
Require verification, a complete address, a valid identifier and qualifier,
and a unique identifier and qualifier within the set. A broken or mixed
set makes the destination unavailable. It cannot open a free address
question, erase a good choice on a later turn or undo an independent
private save. Recheck these properties before each provider claim.

Keep advice and drafting in chat. A send after writing pins the exact new chat
version. Ask only for the missing recipient. A direct reply within 15 minutes can
supply a name or complete address when the directory had no verified match.
An ambiguous directory result still needs one of the original choices. Store the
reply's own recipient range on the continuation. Use the same verified span
for the complete address at selection and claim, including a short explicit
Chinese prefix without a separating space. English `to` needs whitespace or a
colon. Preserve the complete local part of a bare address. A qualifier must directly answer the
original choice. A resume needs a separate affirmative instruction. A question
about a prior send cannot release a pending step. An intervening owner turn,
changed contact or withdrawn request prevents continuation. A resume keeps the
original body, target and condition. At selection and claim, exclude resolved
titles and conditions from recipient evidence. A title, author or signer alone
cannot provide a destination. An embedded pause also blocks a clarification.

A file request needs exactly one complete, affirmative attachment clause.
Use the title and edition in that clause for the model's candidate list, both
file checks and the failure receipt. A private copy title cannot substitute for
the filename. The trace's `attachmentRange` records the owner wording when
available. Only `attachment` carries a verified file manifest. An isolated
catalog match cannot account for a missing second file. Weekly delivery supports bodies
only. Check for a file request outside marked titles independently of the proposed
weekly title and condition. Require an explicit finalization fact in the
weekly condition. A matching final cannot certify other words, including a
request to enclose a file. Hold an incomplete set or unsupported weekly
attachment before creating any action. On an invalid attachment, retain an
independently requested draft or private copy and link the receipt to the
saved original for owner pickup. Multiple complete file clauses or a file
without an edition can follow a private save. Each missing file must have
a marked name or a simple Latin filename with an extension. Verify all
remaining text before saving. These clauses cannot identify a single
attachment for delivery. Report
the requested file and edition when known. Never retry as a body-only submission.

| Operation | Bound evidence | Result |
| --- | --- | --- |
| Body | Owner instruction, one verified contact or direct complete address, exact chat or document version, optional condition | One `mail:body` claim and a provider outcome |
| Attachment | Explicit file title and edition, intake cutoff, verified identity, original length and digest, independent account support | One `mail:attachment` claim for the body and exact bytes together. Never substitute a body-only delivery |
| Weekly | Explicit weekday and HH:mm, owner time zone, title, finalization condition and recipient | A standing `mail:weekly` rule plus one recorded outcome per observed due week. The rule itself never calls the provider |

A trusted caller invokes `mail.tick(owner)`. Reconcile unknown submissions by
account and action ID. For weekly delivery, require a trusted local snapshot of
exactly one eligible final in the Monday-based local week, finalized by the
scheduled instant. The request identifies the title and literal condition.
An ambiguous or missing final skips that occurrence. A repeated clock minute
cannot create another step. Ignore missed minutes. An abandoned unclaimed step
is cancelled. A newer rule retains prior receipts and cannot replay a processed
week. A stopped rule, changed target, unresolved instruction, binding gap or
inactive recovered request cannot authorize a new submission. Read per-week
outcomes with `mail.occurrences(owner, source)`. Acceptance leaves delivery and
reading unknown. The managed host exposes none of these optional operations.

### Recovery and distribution

Recovery checks an independent latest checkpoint, a base and ordered changed blocks.
Validate schema, original bytes, foreign keys and integrity before exposing a restored
copy. Revoke device access, block bindings and retire pending operations in the copy.
The current synthetic recovery limit is 16 MiB. Encryption, off-site custody and an
inventory proving source completeness are separate rollout requirements.

Build each experiment in a new explicit directory outside normal package inputs.
The Node 24 service exports a factory. It does not start a daemon, open ports or load
credentials on import. The desktop needs its own Electron runtime. It can open
settings before pairing or accept a private device session. Keep both builds out of normal distribution.

## Standalone host

Run `host.mjs init` once on a new private profile. `serve` requires the same identity
and mode. Only the explicit launcher binds a loopback HTTPS socket. Before changing
recovery state, check the profile under the exclusive lock. Reject mismatches. TLS needs
a current leaf for 127.0.0.1. The operator creates a private, one-use invitation with a
two-minute lifetime. Pair over TLS with the pinned leaf. Open the new session file
exclusively. Invalidate unused invitations on restart. Keep paired sessions until
revocation or a binding change. An operator command is never a device endpoint.

The rehearsal has no network model or attached phone. It labels its replies. An explicit
reference and the test instruction to save that edition can create one private original.
The optional DeepSeek Flash profile reads pipe 3 and requires finite request and output
limits. Include tool calls in the durable attempt count. Keep the key, input and reply
out of diagnostics. Hold a turn interrupted during inference instead of paying twice.
Do not infer a mandate from generated text. Initial live mode provides read-only chat
and a model-free stop. It has no mail, web research or autonomous task executor.

The separate Weixin entry requires a matching verified identity through pipe 4. Check
the bot, owner and generation before recovery. A missing or different binding must fail.
Do not retain QR data, the API key or reply context in the conversation store. While
recovering, commit pages before answering and wait for a successful empty poll before
releasing the barrier. Poll independently of model work and pending delivery. On a
transport failure close the barrier. The standalone listener stops. Only the managed
listener retries temporary receive failures. An unavailable context cannot
submit. Shutdown cancels inbound and model work, settles the last receipt and releases
the database. Require separate evidence for a remote handover, visibility after silence
and continuity while the desktop is asleep.

### Device access during a Weixin outage

The host's `ready` event means the authenticated device API is available. Report the
listener independently as `recovering`, `polling` after a successful drain, or `offline`
after loss. A failed first poll must leave history, original downloads, pairing and stop
available. An invalid profile, a failed bind or a failure to close the recovery barrier
still stops the host. A disconnected listener cannot release queued delivery. A rejected
send reports the binding offline as soon as the receipt commits, even during a long poll.
If a poll gap interrupts a submitted phone answer, record one visible hold. An empty
page in the same process cannot restart that request or authorize its late result.

Only the managed read-only profile accepts a new authenticated desktop question during
recovery. Track the submitted sequence in memory. A duplicate, stored row or catch-up
cannot claim it. The answer can read history and originals. It cannot classify earlier
phone requests, authorize a step or run an interpreter, mail provider or scheduler.
A newer request can interrupt it. Record a visible hold if an answer was interrupted.
A stop still takes effect locally without a model. Restart never replays paid work.

After a fresh verified login, the manager may request one renewal on startup. Require
the same profile, sender, bot and generation. Discard the old reply context outside the
timeline. Keep device sessions and the cursor. Cancel old unsubmitted actions and
delivery, preserve submitted and unknown outcomes, and require recovery again.
An ordinary restart cannot unblock a rejected binding. Never infer a change of account.

## Private owner management

The optional Node 24 entry is `weixin/personal/manager.mjs`. Its two fixed invocations
are `node manager.mjs daemon PROFILE` and `node manager.mjs control PROFILE` from that
directory. Use an absolute, private 0700 profile with `host.json`, `tls.crt` and
`tls.key` as 0600 regular files. Only a live DeepSeek Flash profile is eligible.
The daemon accepts local connections on `manager.sock` while chat is stopped.
The OS account and an authenticated private link protect the controller. The
loopback device API remains a separate pinned TLS connection.

Each link carries one UTF-8 JSON line request. A scan accepts further verification
or cancellation lines on the same open input. Limit combined input to 4096 bytes.
Reject unrecognized operations, fields and malformed frames. The final line is
`{"ok":true}` with any documented result fields or `{"ok":false,"error":CODE}`.
Codes are `invalid`, `busy`, `unconfigured`, `expired`, `identity`, `cancelled`,
`login`, `storage`, `startup`, `stopped`, `device` or `unavailable`. A lost link
is inconclusive. Read status before acting again. Do not echo private frames.

| Request | Result or effect |
| --- | --- |
| `{"op":"status"}` | Return `service`, `model`, `weixin`, `canSend`, `attempts`, `limit`, `remainingSends`, `usagePolicy`, `submissions` and `ongoingCanSend`. No provider probe. |
| `model` with `key` | Store 12 to 512 visible ASCII characters while stopped. Never return the credential. |
| `login` | Start a disposable QR worker while stopped. Stream `{"event":"qr","png":DATA_URL}` and optional `{"event":"verify"}` before the final line. |
| `verify` with `code` | Supply 3 to 12 decimal digits as a string after a prompt. Permit at most five prompts per scan. |
| `cancel` | End this scan. Closing input also cancels. The QR data URL is at most 200000 characters and the scan lasts at most 165 seconds. |
| `start` | Require a stored model key and verified account. Initialize only on first use. A successful start enables restart recovery. |
| `stop` | Persist the pause and settle pending work. Keep the management socket available. |
| `invite` | Return `origin`, `cert` and `invite` to the privileged process. Retire the private file before returning. Pair once over the pinned device connection. |
| `revoke` with `device` | Remove a known lower-case UUIDv4 device session. |

Use the `op` field in every request. Keep login images and codes in the dedicated
native UI. Device invitations, account data and credentials never reach the renderer.
Other than scanning, the caller may half-close input after its request. Distinguish
a stopped, starting, running or failed service. Model state is `missing`, `configured`,
`exhausted` or `unavailable`. Configuration alone gives no evidence of a provider
reply. A failed model HTTP request reports unavailability. Counts are numbers or
null when unknown. Use the active host's request limit and attempts while running.
Only a confirmed absent device returns `device` on revoke. A failed write or commit
returns `storage` and the Mac retains the session so the owner can retry.

Weixin may be `unbound`, `scanning`, `recovering`, `polling`, `offline` or `expired`.
Keep one cancellable receive loop. Retry timeouts, temporary DNS, socket and
connection errors, and HTTP 408, 429 or 5xx responses after 0.5, 2, 8 and then
30 seconds between attempts. Keep the 30-second delay until a successful page.
Reset the delay after each committed page, even during catch-up. Preserve the
cursor and keep device access available. Report `offline` while waiting and
`recovering` during a retry or catch-up. Only a successful empty page releases
delivery and restores `polling`. Never retry an uncertain submission.

Stop the loop on a malformed page, a missing established cursor, a non-advancing
cursor with messages, other HTTP errors, an account rejection, a binding change
or failed persistence. Expiry (code -14) or blocked delivery requires a new scan.
Pause and shutdown cancel the current read or delay. A deliberate pause persists
until an explicit start. Start a new scan after an explicit stop. Reject another
owner or bot. A verified renewal retires old reply context and unsent work.
A scan that expires needs a manual retry. If the manager restarts after verifying
a renewal but before activating it, report `expired` and require a fresh scan.

Report `canSend` only when polling, current context and remaining capacity agree.
Before admitting a replacement page, invalidate prior context. Choose the newest
eligible direct receipt by time and then numeric message ID. A replay cannot supply
new context. Match the binding and received sequence checkpoint on restart. Empty
drains and desktop turns leave this checkpoint intact.

### Managed usage policy

The trusted local operator supplies a single-link, owner-only 0600 regular file
`pilot.json` in the 0700 profile. Accept exactly these two objects, allowing key
order and JSON whitespace. Reject missing, unsafe, malformed, oversized or duplicate
fields. No management frame, chat, login or program update can select a mode.

| File content | `usagePolicy` | Request limit | Weixin submissions |
| --- | --- | --- | --- |
| `{"maxSends":6}` | `pilot` | Positive `host.json` limit | Six across the profile lifetime |
| `{"maxSends":"ongoing","maxRequests":"ongoing"}` | `ongoing` | No fixed pilot limit | No fixed pilot limit |

Check the policy at start and before each model attempt and each Weixin part.
A mismatch or invalid file reports `unavailable` and blocks both. Keep this
decision through the current run. Persist the selected mode with resume intent.
After a crash, a missing historical mode permits only a pilot resume. A changed
mode requires an explicit stop before a new start. If automatic resume fails
because the login expired, report `failed` with Weixin `expired`. Reject a scan
until a successful stop clears resume intent. Reading status first must not
change the outcome. The Mac offers pause, then renewal. When paused, read the current
configuration and stored counts without contacting a provider. While running,
use the active host limit. The standalone host retains its positive request cap.

Charge the original sealed `spent` and SQLite `personal_model_usage.attempts`
before their respective provider calls. No stop, rescan, restart, policy change
or lost response restores a reservation. Reject the next increment at the safe
integer boundary. Keep every configured output ceiling and reject redirects.
An interrupted Weixin submission remains unknown without a retry.

Report cumulative `submissions` and `attempts`, or null if unknown. A submission
counts a reserved part even if the phone never received it. Pilot
`remainingSends` is the greater of zero and six minus `submissions`. A paused
profile never advertises readiness. In ongoing mode both `limit` and
`remainingSends` are null and legacy `canSend` is false. Only `ongoingCanSend`
can indicate readiness there. Require a running service, polling, a current reply
context and safe counters. In other modes that flag is false. Unknown policy or
conflicting signals cannot authorize a send. The new Mac also accepts the original
pilot frame without the three new fields. A null limit alone never selects ongoing use.
See [ADR 0170](../adr/0170-managed-usage-policy.md) and the
[operator procedure](../../../../scripts/lulu-v2/personal-update/README.md#switch-the-managed-usage-policy).

## Private Mac connection

The independent `Lulu Personal` entry opens settings with no session. Use a native
folder picker or one JSON frame on a private pipe at first launch. The frame has
one field, `connectionDirectory`, with the absolute path to an owner-confirmed
0700 directory. Close input after the frame. Limit it to 4096 bytes and wait up
to 1.5 seconds in parallel with window creation. The older private HTTPS origin
and token frame opens only an ephemeral device connection. Disconnecting that
session clears its draft and leaves any saved managed connection for the next launch.

Read only `target` (one IPv4 address) and `known_hosts` (its independently verified
host key). Pass the `identity` path to system SSH. Require regular private 0600
files. Disable SSH configuration, prompts, agents, forwarding and multiplexing.
Use the pilot account and only `lulu-control` and `lulu-tunnel`. Persist the
folder reference and destination fingerprint in the separate 0700 owner
directory under user data. Require a 0600 regular record. On startup, refuse a
changed destination. A new pipe cannot overwrite saved settings.

While stopped, set the model or log in through the native helper. A login uses
one duplex control exchange until completion, cancellation or timeout. Never
return the model key, QR data, credential, remote identifier, pin or path to
the renderer. Show separate device sync, service, model and Weixin receive and
send states with available counts. Remove stale status after a failed check.
Configuration does not guarantee a successful answer or phone delivery.

On a paired Mac with the service running, `offline` can mean either a retry delay
or a stopped listener. Offer refresh first. Explain that temporary network faults
trigger retries and a lasting outage needs investigation. Keep a separate option
to pause with confirmation. For `expired`, ask the owner to pause explicitly,
then scan again with the original account.

One explicit connection can start a configured service and pair the Mac. Redeem
the invitation and poll using the same exact, current TLS leaf for 127.0.0.1.
Reject a wrong origin or leaf, redirect or oversized reply. Close the old pool
when replacing a pin. Poll every 3.5 seconds. Retain the revocable device session
with its pin for restart. On revocation, clear chat state and require a new
owner action. Settings and a temporary outage preserve the current draft.
After a failed send, stop, identity or history read, a healthy poll prompts an
offline window to verify the device and read from its last continuous sequence.
An empty poll is sufficient. A lost send or stop acknowledgment stays uncertain.
A reconnect never submits the draft or requests a second notification. Pause,
revoke and forget are separate confirmed actions. Only the last one removes
the local connection. See [ADR 0168](../adr/0168-private-mac-connection.md).

## Signed program changes

Provision the private profile, independently verified SSH host, restricted command,
runtime, supervisor and trusted update signer separately. The forced command accepts
only `lulu-control`, `lulu-tunnel`, `lulu-check` and `lulu-update` without arguments.
The first two reach the private controller and configured IPv4 loopback service.
The compatibility report includes state and digests. It cannot prove delivery.

Verify a format-1 OpenSSH signature with principal and namespace `lulu-update`.
Bind the payload to the runtime digest, eight retained base digests and installed
revision. Under an exclusive lock verify the predecessor, exact program file set
and five unchanged dependency inputs. Reuse the installed service and SDK trees.
Import the staged program before switching the current link once. Never replace the
profile, a secret, a dependency or the running daemon in this operation. Reject a
stale, malformed or incompatible package. Sign a compatible earlier program again
against the current revision to roll back. Independently restart and verify the
single listener. See [ADR 0169](../adr/0169-signed-personal-update.md).
