# 10. Lulu personal service

Applied ADRs: [0170](../adr/0170-managed-usage-policy.md), [0169](../adr/0169-signed-personal-update.md), [0168](../adr/0168-private-mac-connection.md), [0167](../adr/0167-private-owner-controller.md), [0166](../adr/0166-personal-service-host.md), [0165](../adr/0165-lulu-personal-service.md) and the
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

### Read-only archive inventory

Call `inventoryHistory(owner, snapshots, capacityInputs)` with explicit offline
`ImportSnapshot` values. The function has no writer, scanner, account lookup or
provider. A trusted source must supply each verified owner. Keep an unbound
snapshot, a different owner and competing owner claims for one profile separate
from the requested owner's mappings. No held record can supply a missing link.

Report the eight import groups and one entry per source identity and version.
Use opaque profile and object IDs, one-based batch and row positions, exact
reference IDs and verified digests. Keep these proofs private. Never print
names, bodies, account details or paths. Count identical rows and matching
upload prefixes as duplicates. A conflicting revision has no proposed target.
Count each additional incompatible variant as a conflicting row. A deletion
retires every version in that lineage, even if it reuses the original version
in a later snapshot. Keep each source position. Count rows superseded by that
deletion separately from duplicates and conflicting rows. An old snapshot
cannot revive the item. Keep incompatible live variants and contradictory
rows in one snapshot as conflicts. A missing, partial or invalid original
remains unresolved. A path alone supplies no bytes.

`complete` covers only a nonempty set of supplied records with no unresolved
gaps. Compare it with the combined `HistoryImport.audit` proofs for the same
profiles using `reconcileHistory`. Before returning a proof, verify that the
stored lookup type, source ID and version agree with the record and recompute
its opaque ID for this owner and profile. Fail with a generic integrity error
on disagreement. Check the normalized record digest, exact links, mapping,
outcome, version and original length and SHA-256. A missing,
extra, repeated or changed mapping prevents a match. Neither result authorizes
migration or establishes that a source adapter found every historical version.

Count one original per verified, undeleted version. Report the distinct digest
total separately. The current store retains a copy per version. Local peak
bytes equal original bytes plus metadata, indexes, peak upload staging, growth
allowance and the cutover copy. Add off-site backup bytes separately for the
combined total. Supply each allowance in nonnegative whole bytes. An omitted
size stays unknown (`null`), including in sums that depend on it. Any unresolved
gap blocks a complete peak estimate. A real source inventory, including backups,
recoverable Git revisions and uncommitted edits, requires separate access.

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

Recovery checks an independent latest checkpoint, a base and ordered changed blocks.
Validate schema, original bytes, foreign keys and integrity before exposing a restored
copy. Revoke device access, block bindings and retire pending operations in the copy.
The original base-plus-one-delta exercise remains limited to 16 MiB. The separate
[offline rehearsal](#encrypted-offline-rehearsal) verifies a longer encrypted chain.

Build each experiment in a new explicit directory outside normal package inputs.
The Node 24 service exports a factory. It does not start a daemon, open ports or load
credentials on import. The desktop needs its own Electron runtime. It can open
settings before pairing or accept a private device session. Keep both builds out of normal distribution.

### Encrypted offline rehearsal

Run `node packages/personal-service/bin/check-recovery.ts` from `apps/agentherd`
on Node 24. It takes no arguments. It creates two synthetic SQLite sources and
private temporary directories on the same machine. The command prints aggregate
counts, byte totals, recovery times and writer transitions. It opens no user
profile, real device, provider, scheduled job, host or listener.

`offline-import.ts` reads only explicit query-only connections. Read the visible
`herder_turns` rows under one transaction. Do not treat model logs as owner
messages. A trusted caller supplies the separate ownership decision. A second
adapter reads one personal import profile and its verified originals across all
eight groups. Keep the original profile, version and source position. Inspect
the combined inventory before writing an empty, unbound target. Import and
replay in one transaction, compare each mapping and link, then rebuild indexes.
A held row, undisclosed owner, changed source proof, extra mapping, notification,
pending action or replay difference must prevent completion.

`captureArchive` takes a paused writer for one owner, a fresh private destination,
an independently generated 32-byte key and an optional prior archive point.
SQLite makes a consistent copy. The staging image is plaintext in a separate
private working directory and is removed on normal return or exception.
Do not transport it. The rehearsal limits an image to 96 MiB and the encrypted
manifest to 4 MiB. It reads the image in 256 KiB chunks. Each changed chunk
and the manifest use AES-256-GCM with a fresh random nonce. Bind each chunk to
its ordinal, predecessor, index and SHA-256. Verify each stored packet before
publishing the manifest. Keep the key and the latest detached checkpoint away
from the archive. An older archive and a matching old checkpoint cannot prove
freshness. This exercise has no external key vault or freshness service.

`transferArchive` can stop after a chunk budget. It checks the same manifest
and authenticates each reused block before continuing. `restoreArchive` needs
the base and every ordered delta through the detached checkpoint. Rebuild and
check every intermediate image, then check the exact schema, installed modules,
single owner, continuous timeline, links, original bytes, receipts, stops,
deletions and usage counters. Unresolved uploads and unsupported tables block
the rehearsal. The version 2 manifest pins earlier message content, archive
records, source positions, deduplication keys, published editions and receipts.
Require a new deletion event for a withdrawn message and a retirement record
for a removed original. New editions append to the prior version history.
The previous experimental format lacks these proofs and cannot be extended. Deactivate and verify the isolated
copy before publishing it as `personal.sqlite`. A process crash can leave a
private partial file. Never open that file as a service or reuse a failed
restore directory.

`OfflineHandover` models a single polling slot. Fence the old writer before
capturing the last delta. After waiting for current jobs, check the binding
again before suspending it. A concurrent rejection, changed account, cursor
advance or recovery gap closes the rehearsal without enabling a replacement.
Close the old writer before any takeover. A new writer term
keeps the same verified account, binding generation and cursor. Require a
compatible cumulative-counter range and continuous backlog ending with an
empty drain. Use the actual inbox transaction to apply stops and deduplicate
input before enabling new edits. Read exact versions through both the paired
device and account APIs. Returning to the primary side requires a reverse
delta and a new verified database, including the later edits and withdrawals.

This coordinator runs in one process. It cannot fence another machine or stop
an OS supervisor. A complete source inventory including Git history, backups
and uncommitted files, a real capacity study, independent custody, a second
physical machine, a compatible deployed reader and an authorized cutover are
separate requirements. A successful rehearsal never enables a live switch.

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
