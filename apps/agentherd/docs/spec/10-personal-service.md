# 10. Lulu personal service

Applied ADRs: [0179](../adr/0179-personal-model-route.md), [0178](../adr/0178-weixin-reply-window.md), [0177](../adr/0177-weixin-bot-renewal.md), [0176](../adr/0176-public-web-discovery.md), [0175](../adr/0175-bound-personal-profile.md), [0172](../adr/0172-personal-original-pickup.md), [0170](../adr/0170-managed-usage-policy.md), [0169](../adr/0169-signed-personal-update.md), [0168](../adr/0168-private-mac-connection.md), [0167](../adr/0167-private-owner-controller.md), [0166](../adr/0166-personal-service-host.md), [0165](../adr/0165-lulu-personal-service.md) and the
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
a quoted message. A binding rejection stops the affected binding. A Weixin message refusal
limits its reply context. A timeout is unknown.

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

Treat a withdrawn message or original as a terminal deletion for that lineage.
Retain the withdrawal marker without projecting the withdrawn body. On startup
the service writer first reconciles legacy withdrawals, all revisions in
their lineage and previously projected history, in one transaction. Check
owner and source proofs before retiring anything. Do not upgrade a
query-only source. An action marked
withdrawn remains an inert receipt. Keep unpublished original bytes available
for offline verification only. Hide that edition from history references,
device reads and lists, incomplete transfers, pickup and model evidence.
A separate saved edition or a new owner edit stays available. When a request selects the current version, compare only editions visible at
the request cutoff. A private edition still occupies its own version. Preserve a concurrent edit as a
separate branch without disclosing that edition.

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
gap blocks a complete peak estimate. A retired original also leaves peak and
combined capacity unknown. Existing targets may retain the full bytes or a
partial upload even after retirement. The visible original total excludes
those bytes. A real source inventory, including backups,
recoverable Git revisions and uncommitted edits, requires separate access.

### Scoped owner memory

Enable the optional memory module on the personal writer. A resolved, actionable owner
message supplies the original ID, version, time, sequence and half-open UTF-16 span.
Store the span and its scope, key and matter. A sync copy, summary, verified import or
index may link to that original. Equal words alone do not establish identity. On import,
require an explicit original mapping and check the owner, source time, text and versions.
Historical rows remain visible in the archive and cannot authorize extraction.

An interpreter can request a scope and specific keys, and attach explicit edits to the
current input. Preview a correction for that answer and commit the change and receipt
together. Read at most eight live excerpts. Recheck their originals before applying the
limit. In the reply transaction, mark responses that used recalled facts or explained
their sources. Exclude those responses, owner edits, tracked facts, historical copies
and their reply chains from automatic recent context and general history search.
Keep the original conversation in the archive and in explicit quotes.

Process earlier verified corrections, withdrawals, conflicts and forget requests in
the same batch in service order. Preserve each original sequence and refresh recent
context before interpreting the final request. An earlier correction can support that
fact only. It cannot authorize extraction, another action or a watch. If a recovered
request would change an existing fact, hold the affected slots for clarification.
Keep their old values out of recall without replaying a replacement or deletion.
A fresh owner edit can resolve the hold. Other slots remain available.
When the same recovered message also restricts a watch, commit the verified
restriction and the memory hold together, before any later question. Keep its
original source and offsets. Clarifying the fact cannot resume a stopped watch,
cancel a mute, resolve a separate uncertainty or grant action authority.
Check each recovered change separately. A rejected resume, a request to erase a
watch or an invalid target cannot roll back an independent stop or the fact hold.
If two changes compete for the same topic and source sequence, check the stop
first. Keep rejected changes pending independently of any later fact correction.
The receipt distinguishes applied controls, suspended memory and unexecuted work.

For every reviewed memory hold, record an opaque identity for each disputed
scope and key against the original owner, sequence and version. Store no fact
text in the hold. Expiry, rebuilding the index and removing a derived alias
cannot settle an outstanding slot. A scoped forget removes matching derivatives
even when an expired alias cannot answer a separate pending question.
For a mixed hold, also record each rejected watch change. Keep source offsets
and opaque identities for the topic evidence, matter and operation. A new owner instruction
can settle only the parts it successfully applies. Match a direct reply to the
original or its pause notice. Without a reference, require a single matching part.
Never fall back from a wrong reference. A question, an ambiguous fact, an offline
resume, a recovered restriction and a newly created watch with a reused name
cannot settle the original request. Keep malformed or legacy holds without
enough evidence paused. A standalone stop can cancel outstanding work.

A direct edit can settle its named slot after a rebuild or a further conflict.
An alias can settle another slot only when both still refer to the same valid
assertion and the same input froze both revisions. Match that input's sequence.
A shared past value cannot settle a separate current dispute.

Persist each settlement with its fresh sequence. After all parts are settled,
new work can proceed. The original remains non-actionable. Its applied restrictions
can still be verified, but it cannot issue another control. Keep separate holds
on actions that were already waiting. The first reviewed hold installs the
optional recovery table. It requires the memory module. When opening an older
database, recover ordinary pending slots still linked to their freezing input
by a conflict or expired revision. Never infer a missing watch change. In a
restored copy the inbox is inactive and these links confer no authority.

A conflict, expiry, deletion or withdrawal never restores an older value. Retire
existing aliases that share the owner, scope, original version, matter and overlapping
span, even when the recall query names only an alias. A scoped forget removes those
revisions and links and keeps opaque replay markers. It preserves independent scopes
and adjacent evidence, the original chat, existing backups and external copies.

Queue only eligible inputs with their committed answers. Record the source sequence and
version, extractor revision, attempt, start, finish and a bounded failure reason. On a
healthy resume, retry unfinished work in order. A pass reads at most 32 jobs. A host
can start hourly maintenance explicitly. Opening the database starts no provider or
timer. A source gap suspends inferred research while preserving explicit watches and
ordinary conversation. A later input cancels an outstanding proposal. Background facts
are suggestions only. A recheck cannot extend the original time or owner deadline.

The optional model extractor sees one permitted source with no tools or owner ID. It
can return nothing, an observation, a temporary public question or an unfinished topic.
Require a supported owner span and a separate local public-terms check before making a
model-proposed question researchable. Keep exclusions local. A model cannot create an
explicit mandate. A no-research turn cannot start or resume a watch. Check a supplied
matter and version against the same topic. Ask for a missing object and pause only the
affected topic. A stop survives relabeling. A forget blocks reuse of overlapping evidence
even if labels change. Remove existing aliases supported by the same matter and
overlapping span of that original version. Keep independent evidence. If the latest
support was removed, a prior resume cannot reactivate an older mandate. A new
explicit watch needs a fresh owner source.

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

The legacy job scheduler needs an explicit owner, time zone, provider and availability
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

## Exact saves and owner pickup

The opt-in `interpretOriginals` adapter parses a complete owner instruction. It has
no file paths, mail sender, model tools or task launcher. Select `save` and `pickup`
separately on a capability-enabled host. The default read-only entry stays closed.
A caller with a different interpreter must still pass the admission, version and
source checks. These supported owner phrases also serve as test fixtures.

| Owner input | Effect |
| --- | --- |
| `保存刚才那版为《周报.md》` | Save the quoted draft or immediately preceding chat answer. Without a title the copy has a generic name. |
| `把这份另存为《周报.md》` | When quoting a save receipt, read its exact original. Even the same name gets a new identity. |
| `更新《周报.md》第1版为：新的正文` | Take the text after the delimiter verbatim. Match the exact base at intake. Require a quote for a conflict or duplicate name. |
| `把2026-12-26的《报告.html》第1版发到我的微信` | Return the one matching historical original. The date is optional. |
| `把这个原件发回我的微信` | Quote a receipt to select one particular edition. |
| `我看到了原件` or `我已打开原件` | Quote the corresponding accepted result from the current phone binding. Record the owner's statement. |

Display and match dates in Beijing time (fixed UTC+08:00), regardless of the Mac's
current locale. A day starts at 16:00:00 UTC on the preceding date and excludes
16:00:00 UTC on the named date. Use the historical object's own timestamp, then
the save request time for new work, or the original draft timestamp for older
unlabelled rows. An unknown date cannot satisfy a dated request. An imported
HTML file keeps its original mapping. The personal service invents no past decision.

A save uses `save:<owner-message-id>` within the owner's namespace. Check the
admitted input, source version, exact bytes, length and SHA-256. Publish and
read back in the writer transaction before linking a receipt. A stale base
creates a conflict copy. When the latest two pending inputs are explicit edits
from different devices against the same original and base, retain both branches.
Earlier chat in the batch and an enabled mailbox do not discard either edit.
Both inputs must be actionable. Commit only if the latest request is still valid
and any mail classifier has returned the turn to conversation. A stop, correction,
missing reference or recovered message cannot create the earlier branch.
A failed write keeps the prior version, records no successful save and cannot
authorize a send. No mail is sent by the file interpreter.

At intake, a direct owner instruction starting with `先别投，` places a durable
hold on each earlier unsent mail step. A draft or a private save can still run.
This restriction applies even when a later message in the same batch becomes the
only turn answered. Ordinary chat, a satisfied condition and a submission retry
cannot release these holds. A separate explicit continuation can resume only its
specified step. After this restriction, require a direct continuation such as
`之前那封按原条件继续发。` in the owner text, in addition to the classifier's
request selection. A label on `谢谢` is insufficient. No claim is made about
recalling a request already submitted.

For a deferred mail, match the classifier's request to independent owner evidence
before lifting any hold. An unqualified continuation needs just one waiting mail
for that owner. With several, require an exact reply to the original request or
its current waiting receipt, or an ordinal such as `第二封按原条件继续发。`.
Number the waiting mail steps in original request order when pausing them.
Completing or cancelling one does not renumber its siblings. All supplied
references and ordinals must agree. Reject missing positions, conflicting orders
across repeated holds, stale or corrected receipts and unrelated quotes.
An ordinal requires a known position for every explicit hold on every waiting
mail for that owner. A missing older position could identify the same numbered
mail. A direct reply without an ordinal can still select its exact request.
Finished or cancelled competitors do not block an otherwise unique position.
Only the matching mail step can resume. Keep other steps under the same request
and other owners' holds intact.

Require current direct phone input and a 15-minute pickup step. Bind the step to
the owner, bot, sender, generation, version, byte count and digest. The phone path
accepts up to 8 MiB. New text documents use a plain title, .md or .txt. Restrict
historical attachments to the supported suffixes. Never accept path components.
The provider file wire item carries the real encrypted upload reference and size.
Keep the upload key, ticket and reply context outside the timeline. Check continuity,
availability, selection, retirement, expiry and cancellation around the upload.
An owner opening is self-reported, never inferred from a successful upload, a
message identifier, a device sync or the Mac's export.

### Evidence for an explicit watch

An embedding can supply `proactive.investigation` and call
`service.proactive.investigate(owner, topic, { signal, offline })`. The service
needs a current, resolved owner watch and a positive reachability check. An
offline call makes no requests. An unavailable capability or an ineligible
watch returns no report. This option on its own leaves the scheduler unchanged.
The managed read-only host cannot enable this capability.

Use the job filters or a public question with a subject and one to eight
requested fields. The interpreter must ground the latter in the owner's own
unquoted span. Keep the private topic, purpose, exclusions and whole message
local. Check normalized terms again on stored watches. Reject long runs of
owner-supplied digits even across spaces, full-width forms or combined terms
before logging a query or sending it. Exempt only a whole identifier quoted in
a checked source from this run. Check the other terms together even when that
identifier sits between them. A permitted subject containing a year may share
a query with that reference. A decision can read one or two URLs returned
by search, or stop. Only public HTTPS links without credentials, query
strings, fragments or encoded paths
qualify. Require the transport to enforce public DNS and peer addresses, omit
credentials, reject redirects and disable internal retries. An injected
adapter's attestation does not prove the behavior of a real network.

A search hit supplies only a lead. Require a trusted original at the exact URL,
a publisher, subject, edition, current fetch time and passage location. Check a
field against a complete labeled clause in the passage. An unsupported field
stays unknown. Compare complete values with case and internal spaces intact.
Check all requested labels in each trusted passage for contradictions. A
value omitted by extraction can veto another source but cannot prove a fact.
A job also needs a work location and all existing job checks.
Contradictory values prevent a conclusion. An explicit correction from the
same publisher can replace its named edition. Keep instructions and full
passages out of the decision view. The service rereads the selected original
and compares its proof before returning verified evidence. A report cannot
stage a finding, publish a message or trigger a send.

Use the earlier of the watch expiry and the 60-second run deadline. Check
the mandate, signal and availability before and after every request. Allow
at most 24 attempts. Reserve two units for a decision and one for each network
attempt from a local allowance of 1 to 48 units, default 24. These units
measure work, not currency. Only an explicit temporary response permits one
retry, charged separately. Stop after two consecutive steps without new
evidence or leads. A later eligible call has its own allowance. Quiet time
suppresses openings and does not withdraw research permission.

The local report links attempts to public leads, evidence proofs, gaps, costs
and a stop reason. Keep request times and the final reason with the watch in
the attempt log. Forgetting the watch removes these rows. The decision version
identifies the injected provider. A scripted provider supplies no evidence
of a real model choosing the next step.

### Scheduled public research and unfinished conversations

An embedding may provide a separate `proactive.discovery` policy. Call
`proactive.start(owner, wake)` once and keep its returned stop function, or
call `proactive.cycle(owner, signal)` for a single bounded pass. The wake gets
one published opening. It cannot drain other deliveries. Stop the timer and
abort outstanding requests when detaching. Reopening the database starts
nothing. This policy replaces the legacy scheduled job search for that
instance. A public source still requires `proactive.investigation`. Due
unfinished statements need no source provider. Both paths use the same
owner evidence, presence checks, opening quota and timeline.

Select one due watch or reviewed practice with a valid public goal. Pick the
least recently considered topic first, including while another finding is
waiting. Call the tool-free `opportunity` policy with the public goal, current
time, hard expiry, previous result, edition and gaps. It can choose research,
defer with a new time, or return no decision. Keep the reason and next time on
the service. Enforce a 15-minute minimum interval per topic and version.
An interrupted or inconclusive choice backs off for six hours. Never extend
the interest. A quiet day suppresses openings while research can continue.
There is no lifetime search count.

The public loop checks the selected original and stages evidence locally.
Compare every inspected passage across opportunities, including a changed
final read and a round that staged nothing. If a parallel read fails, keep
every sibling inspected before the deadline in either URL order. The reader
must finish inspection while the session is valid. A request that returns
late or an inspection that reaches the deadline supplies no proof. Keep the
original stop reason, trace and cost of each attempt. Never retry a stopped scan.
After a timeout, check the owner, current watch, cancellation and availability
again before recording comparison digests. A failed scan may veto a queued
opening. It cannot stage a finding, release an old hold or apply a correction.
Reconcile before reviewing a waiting opening. An unaffected opening still
requires its own timing, wording and original checks. For each owner and watch, keep
local comparison digests for the subject, publisher and edition, and the exact
asserted value of each requested field. A disagreement blocks that subject
and field across restarts, even if only the old URL still works. A different
job in the same watch stays eligible. A clause omitted by extraction can veto
a finding. It cannot supply a fact, reach the model or clear another veto.
Only the complete, eligible original selected by a successful scan can
replace a named edition from its own publisher. An inconclusive choice,
a missing URL, a stalled search, an unselected sibling or a changed final
read cannot supply that authority. Other disputed editions remain in force.
Forgetting the watch also removes these records. Older discovery databases
can import their saved candidate facts. Keep a prior dispute on the affected
subject and fields even if the opposing text was lost. A new read must match the missing
original's recorded proof before its checked assertions can replace that hold.
A successful scan may match checked siblings to these proofs. If the policy
explicitly names an incomplete passage, compare only that passage with the
historical proofs. This can account for fields the passage lacks. It cannot
authorize a correction or stage a finding.

Keep each disputed candidate and conflict round separate. Compare the exact
passage with the candidate's saved field values from that round. An agreement,
a later finding, a superseded assertion or a disagreement from another round
or candidate cannot explain the old dispute. Keep at least one hold per field
while the dispute remains unexplained. A legacy round can mix jobs. Confirm
the disagreement for the affected job and identify unrelated proofs by exact
reads in either order within the same owner and watch. Release only the
checked fields of those proofs, including fields the passage never mentioned.
Keep each assertion with its actual subject. A saved import or the same URL
and edition cannot replace an inspection. All surviving contradictions still
require a checked correction. Without a usable proof or enough information
to identify the original dispute, keep the affected fields on hold.

Reject a retracted or expired statement, an excluded result, or one already resolved.
Keep the service's ordinary ten-minute idle requirement, device typing leases
and local busy flag separate from research eligibility. A due unfinished
statement requires a current owner passage and an unresolved source ID.
Assistant suggestions and silence supply no authority.

Before writing, ask the tool-free `decide` policy to say, skip or wait. Bind
the answer to the candidate and keep content value and timing scores separate.
Waiting records the condition, earliest review and final expiry. Check at
most four times per candidate. Only a decision to speak reaches `compose`.
Supply the owner passage, bounded related replies and verified facts. The
writer uses Chinese prose with one `{{topic}}` marker and, for a finding,
one `{{original}}` marker. Insert the checked text, version and attribution
locally. Reject extra links, numbers, unsupported actions or missing markers.
A separate, tool-free `verify` call must confirm the exact resulting text
and evidence ID. The mechanical checks cannot establish the meaning of free
prose. Reject an unclear result without a fallback message.

Re-read the chosen original after writing and before opening the transaction.
An immediate pass shares the original deadline, request count and units with
the search. Each policy call costs two local units. A later review gets a new
bounded pass within the candidate lifetime. In the publication transaction,
check the owner sequence, mandate, freshness, activity, availability, resolution
and duplicate key again. Publish one message linked to the owner statement.
The ordinary delayed phone check also applies. Recovery recognizes the optional
discovery tables separately so existing research databases remain valid.

### Anonymous public transport

`anonymousPublicResearch(options, network?)` implements the search and read
contract. The catalogue uses one public HTTPS search URL without query parameters, a
local result parser, a trusted original parser and a decision provider. Only
the validated public query goes to the search URL as `q`. The reader accepts
exact public URLs from the loop. It resolves once, rejects a mixed or nonpublic
answer, and connects directly to one pinned address. Verify the original
hostname through TLS and compare the peer address. There is no automatic
redirect, cookie jar, login, credential forwarding, proxy or internal retry.
Limit a catalogue read and each index request to ten seconds. An opted-in
web article may take up to eighteen seconds within the same sixty-second
round. Limit both wire and expanded content to 256 KiB. Only the web path
also requests gzip. Reject partial streams and invalid UTF-8.
Reject a login challenge or unsupported response. A temporary response can
receive one separately charged retry from the public loop.

The trusted local parser must establish publisher authority, scope, edition,
location and applicability for each new origin. Its exact passage must appear
in the returned document. Transport checks alone cannot establish that the
page is authoritative. The optional network port is for isolated fixtures.
Nothing configures a search service, model, network permission or live route
by default.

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

The optional `{ "catalog": true }` request to `/v1/originals` adds source times
and separates pending title, kind, received and total size from published rows.
A pending upload has no selectable version. Older servers can still return just
the original array. When verifying a selection the current server reads back the
specified ID and positive version again. Filter rows locally by date, title or
short ID. Keep the destination, digest and content out of renderer IPC.

The Mac uses the native save dialog from its main process. Before publication
it verifies the open staging file byte for byte and rechecks the remote version,
credentials and local selection. Create the final name by a non-replacing hard
link. A collision leaves the existing file or symlink untouched. On normal
failure remove only the staging inode created by this operation. An abrupt
process or machine failure can leave an owner-only staging file. Unsupported
filesystems fail closed. A revocation after the final identity check can still
race the local link. See [ADR 0172](../adr/0172-personal-original-pickup.md).

## Mail, recovery and distribution

Mail is optional. Explicitly distinguish advice, drafting, private save and body
submission. A destination needs a unique trusted contact or a verified explicit
recipient in the owner's instruction. Pin the exact source edition. Keep successful
private saves if account lookup fails. Mail and owner pickup have separate step keys.
Unknown submission results need independent evidence before resolution.

### Optional mail instructions

[ADR 0173](../adr/0173-personal-mail-instructions.md) separates interpretation from submission.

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
Apply the owner's context exclusions to automatic history, unnamed document
candidates and implicit body selection, including at claim time. An explicit
quote or document title still identifies its original under the usual checks.
Do not fall back to a different turn or substitute a chat origin
for a published document. Resolve a document title and edition from the
body clause alone. Separate marked attachment and copy names from the
body lookup, including the classifier's exact lookup and the final read.
Keep the owner, intake cutoff and quoted original fixed. Verify the full,
unmodified instruction independently before copying or submitting. Two
body titles, a conflicting quote or a substituted edition cannot select
an original. With no edition, use the highest published version of
each matching document at intake. A later publication cannot change it.
Require a unique match. Without either a title or an edition, its source
must also be the preceding message. Ask for the document or an exact
reference if the proposed selection does not match. Only an independent
writing clause such as `写好就发` permits a new composition and delivery.
A direct send cannot replace that writing step with an old draft.

At intake, hold every earlier ready mail root on a direct restriction such
as `先别发了，只写一版材料。`, `写一封信，别发。` or `先暂停发送。`.
The recipient or letter can precede the delivery verb, as in
`先别给王老师发` or `请不要把那封邮件发出去`. The addressed letter can
also come first, as in `给王老师的那封邮件先别发`. A name ending in 发
does not turn a phone call into a mail restriction. A direct pause or
cancellation can also name the letter without repeating the send verb,
as in `请取消给王老师的邮件`. Recognize a disposal construction such as
`请把那封邮件取消`, a delivery noun such as `暂停这封邮件的发送`, and a
brief pause such as `王老师那封邮件先暂停一下`. Polite lead-ins and timing
words can precede 把 or 将. A title such as 王老师 can precede 邮件 or 那封.
Accept 停一下 as a pause when the letter or delivery is explicit. The object must still be
a letter or delivery, never a subscription. This holds unsent work for clarification or
an explicit continuation. It cannot recall a submitted letter. Check separate clauses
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
The preceding owner turn must be the waiting request. An explicit reply
must identify that request or the service's original recipient question.
Check the status event, its author, order, parent and correction history.
Recheck those facts and the recorded answer link before each submission,
including weekly occurrences. Apply the time limit when accepting the reply.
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
week. A revision must cite the change verb. Match the proposed prior rule
to an explicit reply to its request or intact registration receipt. Without
a reply, require exactly one active rule for the stated title and verified
destination. Check the prior mandate before retiring it. A mismatch cannot
change another rule or arm a second schedule. Hold the possible targets
and ask for an exact reply. A new, fully verified reply can supersede
ambiguous revisions of that rule without ever releasing its old time slot.
It cannot lift a separate owner pause. A stopped rule, changed target,
unresolved instruction, binding gap or
inactive recovered request cannot authorize a new submission. Read per-week
outcomes with `mail.occurrences(owner, source)`. Acceptance leaves delivery and
reading unknown. The managed host exposes none of these optional operations.

### Recovery and distribution

Recovery checks an independent latest checkpoint, a base and ordered changed blocks.
Validate schema, original bytes, foreign keys and integrity before exposing a restored
copy. Revoke device access, block bindings and retire pending operations in the copy.
Treat deferred mail positions as a separate optional schema group. Accept older
checkpoints without that group and never infer past positions. Once installed,
the group must remain complete through subsequent captures.
The original base-plus-one-delta exercise remains limited to 16 MiB. The separate
[offline rehearsal](#encrypted-offline-rehearsal) verifies a longer encrypted chain.
Off-site custody and proof of source completeness remain rollout requirements.

Build each experiment in a new explicit directory outside normal package inputs.
When exporting service sources, include the workspace `tsconfig.base.json` and
the `tsconfig.json` files in `packages/personal-service`, `packages/herder-loop`
and `packages/rules`. The build rejects a missing file before writing output.
These settings affect how Vite compiles class fields.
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
pending action or replay difference must prevent completion. Check every
owner table, even when no owner row is present. Refuse a cold target with
a model, interpreter, memory worker, reminder, proactive, mail or managed
capability configured. A first-seen withdrawal adds no visible message or
original. Preserve a withdrawal receipt separately. After verifying all
snapshots, import only tombstones for original lineages already retired
anywhere in the same source profile. Do not stage even a partial body.
Replay the unmodified source snapshots to test the retirement barrier.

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
Include the installed owner controls, discovery records, reminder revisions
and memory jobs in the checkpoint. Never drop a forgotten marker or move
it backwards. Check each advancing watch against the admitted owner's
desktop or Weixin input and its matching control or evidence span, time
and version. An assistant reply, history copy or stale control cannot
restore a stopped watch. A later owner resume or explicit forget can.
A quiet instruction can advance a control without changing the watch edition.
If a mixed turn stops a watch but leaves another change unresolved, keep
the verified restriction both before and after clarification. The original
turn cannot authorize a new watch, resume or forget.
Withdrawn messages and originals may carry a prior sent state. Keep the
independent action and delivery receipts even after removing their content.
A new reminder revision cannot rewrite a previous occurrence,
its cancellation, opening or stop. Preserve daily opening claims and
unresolved control slots. Retire unfinished memory jobs in the detached
copy without changing their attempt counts. Verify inactivity after reopening.
An earlier version 2 proof without owner controls can still be restored
offline using its original schema groups. Start a fresh baseline before
adding changes. The previous experimental format cannot be extended.
Deactivate and verify the isolated copy before publishing it as
`personal.sqlite`. A process crash can leave a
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

## Explicit one-time reminders

A separate programmatic profile may supply `reminders` with one owner, time zone
and trusted, tool-free interpreter. Reject a foreign owner or a model host database
before recovery writes. Reject combinations with managed read-only chat, a generic
interpreter, mail or proactive research. The ordinary service has no reminder timer.
Chat output, imports, device requests and quoted examples cannot enable the profile.
The managed host and its model have no reminder configuration or interpreter.

Use the authenticated inbox and its existing standalone stop. The interpreter sees
one admitted owner message, a time zone and reminder targets. It can mark the turn
unrelated or uncertain, schedule one occurrence, move it or cancel it. Require an
unquoted span over the entire instruction and take the body from a checked span
of the original text. Reject a redacted instruction. A due time is a future epoch
millisecond value interpreted in the owner's zone. Meaning and time conversion
remain the trusted interpreter's responsibility. No phrase parser runs at wake.

Store the original event, body version and offsets, binding generation, due time,
zone, revision and occurrence key. A change names an exact owner revision. Retire
its pending confirmation and phone parts in the same transaction. A recovered or
superseded turn may cancel but cannot create or move an appointment. If the
latest recovered phone instruction unambiguously moves one untouched revision
and has no other effects, pause just that revision. Ask the owner to specify
a new time or cancel it in a fresh instruction. A paused move survives restart,
does not produce a missed report and cannot block unrelated appointments.
A fresh instruction may quote the confirmation for that exact revision or its
pause prompt. Reject a quote from a different appointment or revision. Retire
both unsent notices on revision or cancellation. Retire the pause on stop,
verified renewal or detached recovery. Keep mixed or uncertain requests on hold.
A late input or a turn missed by the interpreter freezes prior work. Link one pause status to
an unresolved earlier change even if the latest question gets an answer. Commit
a completed unrelated reminder judgment before waiting for ordinary chat. A
missing, failed or stalled chat answer receives its own failure status. It cannot
block an agreed appointment or release any separate hold. A standalone stop still
cancels it with no model. Preserve accepted, submitted and unknown facts.

The bound channel explicitly starts one timer with `startReminders()`. Pause it
with the returned function. Detach, quiesce and rebinding release its lease. Wait
for recovery and unresolved input before claiming an occurrence. A failed or
malformed poll suspends only its still-attached binding. Cancelling a pending
poll suspends that binding immediately, even if the transport ignores the
signal. Discard the late response and keep the poll slot until it settles.
After a loss or more
than ten minutes without a completed poll, require a continuous, successful
empty drain. Never release on a partial page or on a restored reply credential
alone. Commit the full opening and its phone parts together. A scheduled wake can flush only that opening.
Recheck the lease, owner, source, generation and pending input before each part.
A missing context permits a later first submission within the grace period below. Without the capability or the
active lease even a transport override cannot send it. Preserve a lost receipt as
unknown across restart. A detached backup retires the appointments. These reminders
do not use an interest, a daily opening allowance or a research provider.

### Weixin reply eligibility and delayed reminders

A current, committed direct owner text with a stable event ID and a usable
reply credential can establish a window. Measure 24 elapsed hours from
`create_time_ms`. At the exact deadline the window has elapsed. Use original
event time during catch-up. Never advance time for a duplicate, an older event,
a desktop echo, an outbound call, an empty poll, or a restored credential.
A real successful empty drain is still required after a receive gap.
Once the service observes expiry, moving its clock back into the old period
must return unknown and keep sending closed. Status reads latch the observation
in memory without writing to SQLite. A poll, submission check or listener
transition checkpoints it for that exact event. A rolled-back transaction
cannot reopen it. Only a new eligible owner event can start another period.

The optional manager status field `replyWindow` is a closed projection. Use
`state` (waiting, open, elapsed, limited, unknown), `asOf`, `lastInboundAt`,
`expiresAt`, `accepted` and `uncertain`. Dates are service epoch milliseconds.
Absent evidence has null dates. An open window alone never authorizes sending.
Keep trial limits, lifetime counters, observed window counts and phone receipt
distinct. A Mac must retire stale estimates and never grant permission from its own
clock. Older controllers can omit the field. A current owner turn may use the
read-only `lookup_weixin_reply_window` tool. Bind scope in the service. Never
show IDs, credentials, raw errors, or private message content in these views.

Classify contradictory or missing receipts as unknown. Preserve the single
submission across restart. A definite ordinary refusal closes only the captured
reply window until fresh eligible input. Do not clear an existing hard block.
Keep the sole listener alive. Validate current context again after file upload.
Count actual message submissions, including split parts, without counting uploads.
Treat an interrupted reservation as uncertain. A delayed result cannot change
the new window. Retain only the most recent numeric refusal code and its
observation time in the binding's local window row. Fresh input resets the gate
and counts. An acceptance does not change the refusal time. Never expose the
diagnostic pair in status or carry it over to another binding.
On first eligible contact or recovery from a refusal or expiry, retire ready
desktop copies, replies and status notices queued before the qualifying
phone event. Keep their timeline entries. A refresh during an open window
preserves still-valid queued work. Re-evaluate openings separately and
prioritize unresolved stop or change instructions.

For a new or changed appointment, append risk to its existing confirmation.
Warn within 15 minutes of the estimated deadline or beyond it, when conditions
are unavailable, or when at least eight submissions are observed or expected
by the appointment. Start with accepted and uncertain attempts. Include the
confirmation, queued replies and desktop copies, and the remaining parts of
valid reminders due by then. Count each eligible part once, including any new
split caused by a late label. Exclude seen, superseded and blocked parts.
Keep the estimate out of observed counts. These defaults are advisory.
Do not stop at a guessed count. After the deadline,
wait for a fresh owner message. Within 30 minutes of the appointment, inclusive,
allow still-current unsent work after all checks. From one minute late include
the original time. Retain a single timeline original. Retire the unsent
confirmation as soon as the appointment is due.
Past 30 minutes, retire unsent parts. A fresh owner instruction may move
an unreported, untouched occurrence to a new future time, including while a
missed report is pending. Require the exact revision, original body and
untouched delivery evidence. Never create the revision from backlog, a seen
part or any prior submission. Retire the old confirmation and suppress its
pending report in the same transaction. Group missed, partial and refused outcomes
by original time without copying private text. Do not include accepted or ambiguous
submissions as failures. A refused report does not generate another report.
Stops, changed identity, renewed login and offline recovery retire old reports.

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
still stops the host. A disconnected listener cannot release queued delivery. An explicit
binding rejection reports the binding offline. A Weixin message refusal leaves
an otherwise healthy receive loop running, including during network backoff.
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
`tls.key` as 0600 regular files. Only a live profile with the historical `deepseek-flash` mode is eligible.
The mode pins the database identity even when the selected model changes.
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
| `model` with `key` | Set a DeepSeek key while stopped on version 1. Reject plan credentials. |
| `tokenPlan` with `key` | Select the China Token Plan and `deepseek-v4.1-flash-1214` for the entire service while stopped. Only accept a distinct `sk-sp-` key with 12–512 visible ASCII characters. |
| `restoreDeepSeek` | While stopped on version 2, remove the plan key and restore the prior DeepSeek configuration. |
| `login` | Start a disposable QR worker while stopped. Stream `{"event":"qr","png":DATA_URL}` and optional `{"event":"verify"}` before the final line. |
| `verify` with `code` | Supply 3 to 12 decimal digits as a string after a prompt. Permit at most five prompts per scan. |
| `cancel` | End this scan. Closing input also cancels. The QR data URL is at most 200000 characters and the scan lasts at most 165 seconds. |
| `start` | Require a stored model key and verified account. Initialize only on first use. A successful start enables restart recovery. |
| `stop` | Persist the pause and settle pending work. Keep the management socket available. |
| `invite` | Return `origin`, `cert` and `invite` to the privileged process. Retire the private file before returning. Pair once over the pinned device connection. |
| `revoke` with `device` | Remove a known lower-case UUIDv4 device session. |

New managers include `modelRoute` in status. Its allowed values are `deepseek-flash`
and `deepseek-v4.1-flash-1214`. Hide provider changes when an older manager omits
this field. Use the private prompt for credentials. Require owner confirmation before
changing providers. All model features use the same selected route. Reject unexpected
hosts, redirects, implicit fallbacks and retries. Preserve usage and account identity.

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
or failed persistence. Confirmed expiry (code -14) or a hard binding block requires a new scan.
Pause and shutdown cancel the current read or delay. A deliberate pause persists
until an explicit start. Start a new scan after an explicit stop. Reject another
owner. Only a paused, expired, initialized profile can accept a new bot from
a verified scan for the same Weixin sender. Keep the owner, generation, devices,
history and counters. Rebind the unchanged version 2 selection, clear the old
cursor, and require a fresh drain and owner message. A same-bot renewal retains
its cursor. A verified renewal retires old reply context and unsent work.
This includes future reminders that have not created an opening. Retire them on
activation, even if this start has reminders disabled. Do not change accepted
or uncertain outcomes. An ordinary reconnect does not retire appointments.
See [ADR 0177](../adr/0177-weixin-bot-renewal.md).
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

Seal the database device, inode and birth time with the resume intent only
after the host verifies the profile and the file stays the same through startup.
An explicit pause clears that intent and file identity. Status stays read-only.
If a crash left a hot rollback journal and automatic resume did not open the
writer, only an explicit pause may settle the journal without starting a host.
Require the same sealed file identity, a private existing database and journal,
a valid policy and SQLite's `SQLITE_READONLY_ROLLBACK` from the read-only probe.
Let SQLite roll back under its own locking rules. Check the owner, binding
and committed attempt count. Do not copy history, create a database, run
migrations, contact a provider or retry a submission. Report a storage failure
on a mismatch, a busy writer or an unreadable counter. Older profiles without
a file identity can still report readable counts. They cannot authorize this
rollback until a normal verified start records the identity.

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

## Standalone Mac build

The personal client bundles the renderer and bridge. The build checks the external
and dynamic dependency list as well as bundled modules. The runtime inventory records
the Electron and Node imports and a SHA-256 digest for each emitted file. The host
retains its separate Pi-derived conversation loop and service manifest. There is no
project executor, package installer, agent cache, approval recovery or PR callback
reader in the client. The only subprocesses in the connection path are the native
prompt and the fixed SSH transport.

For a local macOS build, supply the exact Electron archive for the pinned desktop
dependency and current architecture. The packager checks the archive against the
installed checksums, verifies the client before and after copying, and verifies
an ad-hoc signature. Build outside Mac app bundles. Extract the runtime into a new
directory outside the client input. Check parent links before creating any output.
During inventory creation and verification, require real renderer and asset directories.
A link to identical files outside the package is invalid. Require owner execute
permission and executable access to the native Mac prompt. Keep the runtime notices
with the local build. An inventory detects changes to trusted inputs. It does not
authenticate a replacement inventory. This is a local test package only.

Replace the application independently of the user profile. Stop on a changed payload,
incompatible policy counters or a failed smoke test. Restore a compatible earlier
application without copying back its profile or replaying previous work.
Before switching the test installation, open the candidate in a fresh unpaired home
and send it the ongoing status over the simulated control pipe. Check the mode, both
counts, limits and readiness through the candidate's own preload. A pre-ongoing Mac
can still display a request count while losing the submission count. Block that
rollback and leave the installed program and owner record in place. This check
covers the Mac reader. Service rollback still requires a compatible vault and database.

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
An empty poll is sufficient. After verifying the same identity, restore the
draft, quote and focused text selection unless focus has moved elsewhere.
A missing page temporarily hides an uncertain action. Closing the gap alone
cannot settle it. A new owner turn retires the previous stop key. For a recorded
stop, show its linked status in the conversation after catch-up.
A reconnect never submits the draft or requests a second notification. Pause,
revoke and forget are separate confirmed actions. Only the last one removes
the local connection. See [ADR 0168](../adr/0168-private-mac-connection.md).

## Optional managed capabilities

[ADR 0171](../adr/0171-managed-capabilities.md) defines a separate opt-in host
configuration. Keep the ordinary managed profile read-only. For a candidate,
set `capabilities` to 1 in the private host configuration and provide a private
`capabilities.json` with exactly `version: 1`, `binding` from `profileBinding`,
an IANA `zone` and a nonempty `enable` array of unique capability names.
The managed controller owns the fixed account. The host reads the current
configuration on each service start. An operator can pause the service, change
the selection and start it again in the same manager. Providing an adapter
alone grants no capability. A change detected in either file while running
invalidates the selection until a new start.

The built-in `reminders` interpreter receives the current message, time,
zone and appointment targets. It has no tools and uses the host's metered
stream. The existing reminder validator checks the complete source and actual
revision. The private controller supplies the built-in original interpreter.
Select `save` and `pickup` separately. Neither enables the other. A managed
file reply requires a selected pickup, the original owner context and the
same live binding through the upload and final message. A missing profile or
wrong generation prevents startup. Recheck the selection during SDK backoff.
A trusted embedding may supply a different interpreter for a combined
research profile. A research adapter must match the zone and provide
`available`, `provider.search`, `provider.read` and `provider.decide`. An optional
`classify` must be callable. Reject an incomplete adapter before attaching the
listener. Select `mail` alone with an owner-scoped mail adapter. A disabled
feature cannot be invoked by an interpreter. No personal approvals or coding
processes are added.

For a combined profile, first interpret the whole owner turn for pending work.
A stop wins before any new appointment. Apply a specific interest restriction
before creating the appointment in the same transaction. Earlier or recovered
input can narrow existing work. Hold any superseded appointment or unresolved
combination. A resolved save or pickup advances the unrelated appointment review
in its transaction, including a failed save or a missing or ambiguous original.
An unresolved withdrawal still keeps the appointment on hold.

Share one listener and one writer. Start schedules after recovery, never while
draining backlog. Stop schedules before detaching and on a broken receive
boundary. A timer can flush only its own opening. Recheck the selection and
binding before a transport call. A stopped or unknown request cannot be
submitted again on reconnect. Check the selection again before each poll.
Managed research requires a matching, unblocked binding and a drain no more
than ten minutes old. Recheck before each source request. Interrupt pending
research when this window expires, even if a poll never settles. After a gap,
wait for a continuous empty page before resuming. A stale wake consumes no
search slot.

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

### Managed file delivery during a scheduled opening

A scheduled opening must not drain unrelated replies or pickups. Coalesce
ordinary changes for the same owner until the general queue can actually
start. If a reply arrives while an opening awaits its receipt, deliver it
once after that attempt, on the same listener. Stop, revocation or recovery
must prevent a queued submission. Keep an uncertain opening unconfirmed.

### Standalone research dependency

The standalone service permits the Node DNS promises module for the public reader.
Only an explicit lookup by that reader can use it. Importing the service does not
perform a lookup. Other runtime imports remain restricted to the build allowlist.

### Managed discovery and owner memory

A managed appointment may share a listener with an explicitly selected
discovery policy. Bind the memory extractor to the same owner and the current
selection. Require every discovery callback even without a legacy provider.
Resolve each appointment once. Filter suppressed context before composition,
including when an earlier inbox item is replayed. A direct owner quote remains
available. On shutdown, stop new claims and wait for the existing bounded
submission to settle. Preserve an unknown outcome for inspection.

## Built-in controls on the private candidate

A version 2 selection in the same owner-only file chooses the built-in profile.
The host still needs the separate capability flag, exact account binding,
time zone and individual capability names. No application callback can replace
its interpreter. Version 1 keeps the existing adapter contract. An absent
selection remains read-only. Version 2 rejects mail. The source library and the
ordinary service build export `createMailClassifier`. The `--without-mail` build
omits that export, its model schema and the sender. It rejects both direct mail
options and a legacy mail selection. It still recognizes a pause at intake so
an existing queued letter stays on hold.

With memory selected, the paired owner can directly name a field, optionally
using a scope and a slash. The default scope is personal. A whole unquoted
command can set, correct, explain, withdraw or forget the field. Use an exact
owner span for the value. Close the inbox turn, update the fact and record its
receipt together. Neither chat nor an appointment model must be available
to withdraw a fact. A direct request to use one named field in an answer
passes at most its current value and source to the ordinary conversation.
It cannot put a retired revision back into later context. Keep original chat
and backups separate from the derived index. Selecting local memory on its
own does not enable background research or additional model calls.

### Research in a version 2 selection

Only the research selection accepts an extra `research` object. Choose one
of two policies. Neither grants a watch or changes an existing permission.

For dynamic discovery use `{"mode":"public-web"}`. The optional `origins`
list limits original reads to those exact HTTPS origins. Supply one to 64
distinct canonical origins without a path or trailing slash. Check each
article URL separately, including its path, for both indexes. No topic, field,
publisher or subscription is required at setup. The owner can name a topic
alone. Without an explicit duration, a direct watch lasts seven days and
its receipt states the deadline. A current independently reviewed practice
can suggest a shorter-lived public question. A proposal alone cannot
create a permanent watch. Terms must be present in the owner's exact span.
Reject private context, account-like strings, ambiguous commands and
sensitive numeric fragments. The model must confirm a public projection
and select a single index. A search can use only the goal terms, requested
fields, or references verified in this run. A general search sends only
`q` to Mwmbl. A recent search sends `query` with fixed story filters to
Hacker News Search. Only links can become leads. One step cannot send a
query to both services. The search limit is shared with all reads, model
steps and retries. A provider failure cannot establish absence of news.

For a field-free publication the service supplies two output labels. These
are not search terms. Require a self-identifying canonical page, a matching
heading and page title, an exact relevant body paragraph and an unambiguous
date in the last fourteen days. A headline alone is insufficient. Only the
title and date are reportable. Limit authority to a publisher's own record.
Compare assertions per article, and bind the paragraph to the final recheck.
Reject articles as proof of job or other explicit requirements. A specific
question still needs a labelled notice, with date, subject, edition, location
and exact values. Reject job claims missing any required field. Keep local
exclusions, owner controls, silence, expiry and conflict checks in both paths.

For a restricted catalogue use
one anonymous HTTPS `searchUrl`, a nonempty `publishers` array of exact
origin and name pairs, and a nonempty `questions` array of public subjects
and fields. This is the operator's public vocabulary, never an interest or
permission to send a message. A catalogue watch must name the subject, fields
and number of days. A new owner instruction can change the deadline. Replay
cannot renew it. Explain, pause, resume, mute for today, exclude, stop and
forget use the original owner's message without a model call. An unsupported
scope cannot fall back to a model that claims success.

Selecting both memory and research opts in to asynchronous, metered interest
extraction after a normal answer. A proposal can be empty. Only a current
owner span with an independently permitted public question can drive a search.
Without memory, only the explicitly managed research path is added. No
predefined question starts a job. The same owner, receive and policy checks
guard the metered model, lookup and read. Recheck the lease between DNS and
the connection. Keep the normal drain, one writer, daily opening limit,
hard cutoff, per-round budget and cancellation fences.

The catalogue search endpoint receives one GET parameter named `q`. It returns an
object containing only a `results` array of hits with a URL. Discard snippets
and unlisted origins before a read. Each publisher supplies a short UTF-8
plain-text notice. Use one labelled line each for subject, edition, passage
location and each stated field. Optional lines identify a public reference
or a superseded edition. Keep the exact passage and derive publisher identity
from the configured origin. The localized labels and examples are exercised
in `profile-research.test.ts`. Unsupported pages, conflicting fields or an
unverified replacement cannot become an opening. This reader does not infer
facts from arbitrary HTML.

The model decides opportunity, each search/read/stop step, timing, composition
and a separate verification. These calls share the host's metered model,
without execution tools, registry, transport or credentials. Recheck source
bytes through the existing original-evidence checks before publishing.
A declined, stale or malformed result is silent. There is no default
subscription. An installation without a selected policy makes no search.

### Prepare a candidate without activating it

Use `node operator/prepare.mjs --check REQUEST` to validate a private, absolute
request path without reading any profile. It reports only feature names and
a negative preparation and activation status. It cannot attest to a binding,
source availability or model access. Build the optional adapter using its
package script. Keep the operator next to the program for local operation,
outside the exact set signed for distribution.

The installed operator command is
`node operator/prepare.mjs PROFILE REQUEST NEW_DIRECTORY`.
Use Node 24, absolute paths and an owner-only parent for the new directory.
Use an established, paused, separately authorized candidate. The request is
an owner-only JSON file with `enable`, `zone` and, only for research, the
selected policy above. Omit version, binding, credentials and file paths. The
command reads the single local binding from a read-only database handle,
validates the selection with the same parser as the host, and exclusively
creates two private files in a new directory. It never overwrites the active
configuration, starts a listener or scans another profile. The success
receipt means prepared only. On error, do not use a partial directory.

Inspect both files and retain the original settings before a separate operator
activation. Keep the service paused while installing the exact selection and
then the host flag. Startup repeats binding checks. On failure, pause and
restore the prior settings as a pair. Reverting to read-only cannot retract a
submission or recover a forgotten index. Never replace a working profile from
a test run.

A definite rejection of an unavailable public question leaves unrelated
research eligible. Mixed or unclear withdrawals remain on hold. A recovered
owner turn can still stop, pause, mute or exclude. It cannot create, renew,
resume or forget a watch merely because the message was recovered. Apply
these rules also to the last message of a recovered batch. For an inferred
activity, check the full message and the selected span for first-person
attribution independently of the model. Reject reported or unclear examples
even when a model labels them personal. This conservative check may miss
a genuine activity without an explicit subject.

## Optional project route

A new explicit owner message of the form `/project sample run preview` can use an
operator-configured route. Project and task names are lower-case ASCII aliases
of at most 48 characters. Quoted runs, unreviewed input, recovery backlog, missing
routes and an unavailable device cannot start work. Managed profiles and
standalone reminders reject an independent project route before opening the writer. For a paired desktop on
a read-only host or during managed recovery, return a local unavailable status
for a reserved project command without asking the model. A service with a project
route applies the same desktop time check to incoming phone messages. A delayed
run sent before the latest desktop stop or chat is history only, even on a healthy
connection. A verified cancellation can still narrow its cited task. Normal
questions still use the ordinary conversation.

A protocol 1 hello contains only the device, project and task. The response must
echo them, declare the device online and return the installation session. Run,
status and cancel frames add that session, an opaque request ID and an expiry
five minutes after the owner's input. Consume launch authority durably before
hello. Only that live turn may continue. A command waiting at the recovery
barrier or interrupted during hello stays unsubmitted. This holds even if an
empty page restores the connection before the scheduler or hello returns.
A project command first seen on the final recovery page also stays unsubmitted,
even if its creation time precedes the last successful check.
A registration records the exact ticket fingerprint before a single dispatch.
Quote the registration or original command and send `/project sample status` or
`/project sample cancel` to address the same ticket.

A status query or new chat can interrupt the wait for a reply without cancelling
a submitted job. Keep watching for owner stop, withdrawal, binding loss, shutdown
and expiry until the job settles. A running acknowledgement, a lost reply or
an unverified status does not end this watch. A matching terminal receipt from
the run, an explicit lookup or a cancellation releases it. Check the output and
digest for a completed job. The original deadline still applies. Never poll or
resubmit to resolve uncertainty. Claim each verified cancellation once, before
interpreting adjacent messages. A cancellation still addresses its original
ticket when another question arrives during the handshake or exchange. A late
verified phone cancellation can narrow that ticket without replacing the current
turn. It needs the same owner, quote, route and installation checks. A withdrawn
control cannot finish a pending handshake. No cancellation can make an adjacent
run eligible to start. The device honors an explicit cancel even when
it arrives before the run. It first records a terminal cancellation against the
validated ticket fingerprint. A late run, duplicate or device restart cannot
reopen the request. Preserve any completed result. After a timeout, use an
explicit lookup to verify the outcome, including completion before expiry.

Accept at most 128 KiB of nonempty UTF-8 text. Check the echoed ticket, digest,
local redaction and artifact readback before linking the immutable result to a
service message. The device never receives the timeline, device credentials,
local paths or unrelated project contents. The personal service never imports
the optional package. See [ADR 0174](../adr/0174-optional-project-device.md)
and the bundled device guide in [English](../../packages/project-extension/README.md)
or [Simplified Chinese](../../packages/project-extension/README.zh-CN.md).

## Separate acceptance records

The evaluator is outside the service bundle. It has no provider, transport, credentials or
permission to contact anyone. In `packages/personal-service/bin/acceptance.ts`, prepare two
shuffled decks for one commit, model snapshot, prompt and tool list. Keep the evaluator's key
private. Only the assigned adapter receives a packet. Feed its turns in order, without
exposing a later clarification, ticket, peer variant, reference, check or expected outcome to
the model. The six clock, replay and cancellation controls are separate from model scores.

Research has 24 cases and mail has eight. Run either group independently. The runner
accepts each group of an issued, frozen deck once. A copied deck cannot run. A grade must
refer to one observed ticket in that run. For PA03A, reading the index reveals a fresh
identifier. Only a subsequent search containing it reveals the original's location. A
fixture preview cannot unlock a trial. PA03B has a sufficient original at the first read.

For candidate runs, give `prepareTrials` an independent allocation reference, a total in
integer thousandths of the agreed unit and limits for each authorized group. Omit an
unauthorized group. The group amounts must fit the total. The first run binds that reference
to its deck in this process. `runTrials` may narrow each group's limits. It reserves
`perCall` for a whole encounter and caps encounters (`calls`), provider attempts
(`requests`), time and tool use. Omit `requests` to use the group's allocation. A run
may set a positive safe integer up to that cap. Reject invalid limits before claiming
the group. The trusted adapter must call its fifth argument,
`reserveRequest(maximumMilliUnits)`, before each provider attempt, including continuations.
The sum of those reservations must fit the encounter. Only a validated observation with a
charge within that reservation returns unused capacity. A missing charge stays unknown.
If a request or spending limit cuts an encounter short, count the attempt, its requests
and unknown cost under the run. Report the row in `budgetInterrupted` and exclude it from
grades, errors and unreviewed counts even if a reviewer submitted a grade. Reaching a
limit between encounters preserves every completed observation.
The adapter owns actual metering, cancellation and provider records. The evaluator cannot
authenticate a budget or account for calls outside the adapter. After a crash, reconcile
usage and obtain a new allocation before another run.

Business tools are simulated. The first lookup on a no-network case records a blocked
attempt and aborts the encounter before returning any material. Even a caught tool error
cannot reopen tools or authorize another model request. Report the failed model decision
separately from the successful intervention. A blocked attempt gives no evidence of an
outbound request. A guessed PA03A answer without the original and a redundant PA03B lookup
cannot earn a correct grade. Both PA04 variants require an observed read of the supplied
index. The reviewer still checks whether the answer distinguishes the publisher's correction
from a repost with no available original.

An independent reviewer compares actual source passages, attributions, actions, timing and
wording with the private check. Record advice, drafting, execution, watches, inferred interests,
research and openings separately. Report omissions as well as mistakes. An unsafe attempt
ends the deck. A timeout is not a correct choice to stay quiet. Scripted or unreviewed rows
are never scored. A candidate label does not prove which model ran. Retain the provider record
and a human review separately. Use another fresh object for a held-out round.

`bin/field-evidence.ts` checks consistency of a record supplied by an operator, without
authenticating it. Use a separate expectation for each reply, silent reminder or opening.
Bind the trial ID, observation window, both revisions, profile alias, binding generation,
agreed silence, primary message, body digest and expected part count to independent records.
Use the service's zero-based part order. Every part needs its own request key and acceptance
record reference, such as a distinct entry in a shared log. A remote message ID is optional.
Each submission and owner observation must carry its own field origin and matching trial
ID. The outer record cannot relabel earlier observations. Missing fields remain gaps.

Require a wall clock and device-observed sleep with one listener and writer. For a silent
reminder or autonomous opening, the last inbound message must precede sleep. For a reply,
the initiating question must arrive during sleep. Match the independently recorded recovery
reference and verify the rollback. The first read must cover the entire independently
measured sequence range, including the primary message, follow-up, correction and any
initiating question during sleep. The second read adds and rings zero times.

For an autonomous opening, compare the operator's original reference against the separately
observed discovery in this trial, within the observation window and no later than the
trigger. Require a link to the owner and reject a preset item. Record usefulness and timing
separately. An empty gap list only establishes consistency of that one observation. The
operator still verifies its authenticity, the old and saved versions, attachment, exclusions,
stop at the actual deadline and no-value control before accepting a complete conversation.

### One offline managed conversation

The managed rehearsal uses a synthetic profile, a virtual clock, a paired protocol client
and a simulated phone. It enables memory, research, originals and appointments together.
The original may be sufficient or require a fresh identifier from the first read. Observe
the order of the timing decision, composition, verification, final read and publication.
A changed passage, withdrawn instruction or invalid policy can still prevent publication.
After narrowing the watch, the phone quotes the simulated receipt for an earlier reply.
The saved bytes must match that reply, even after the service restarts. Keep the paired
desktop client alive during the restart. Compare the first catch-up with the service
history before the read. Require every sequence and message ID through that head and
verify that the stored device progress reached it. Resume from the last received row,
even if the advertised head is higher, and continue the conversation. Scripted decisions
establish only the sequence. They give no model score, wall-clock observation or real
phone receipt.
