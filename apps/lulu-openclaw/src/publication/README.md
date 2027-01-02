# Layer-10 W11 unique publication, receipts and cross-end references (C11)

This module turns one disposable W10 `OpeningProposal` into at most one native
assistant opening and records what is actually known about each layer of the
result. It is **opt-in**: without an injected publisher the preview
`Initiative` path, `Service.review()` and the plugin defaults are unchanged.

All writes go through the W01 single-writer SQLite connection inside
`LayerStore.transaction`. W11 creates only its own `publication_*` tables
lazily and never changes the W01 schema, W03/W04/W06/W08/W09 records, the
preview ledger, configuration, plugin JSON or lockfiles. It opens no second
connection, no socket, no timer and no phone/WeChat API. A host model call and
a W07 re-read are explicit injected ports.

Import from `src/publication/index.ts`.

## Files

| File | Purpose |
| --- | --- |
| `types.ts` | C11 vocabulary: host port, result/layers, receipt evidence, references, corrections |
| `schema.ts` | Lazy `publication_*` DDL; W01 schema untouched |
| `book.ts` | `PublicationBook`: re-read, review, E claim, host call, layered receipts, reconcile |
| `reference.ts` | `ReferenceBook`: trusted mappings, explicit pointers, once-only late corrections |
| `host.ts` | `SyntheticHost`: E1 fixed-host queue/order/fault/restart harness |
| `openclaw.ts` | OpenClaw 2026.12.23 host/timing/route adapter (no message id) |
| `source.ts` | W07 re-read factory using SSRF-guarded HTML and W03 research grants |
| `index.ts` | Public exports |

## Tables (created lazily)

| Table | Contents |
| --- | --- |
| `publication_meta` | Rule version `c11@1.0`, schema version |
| `publication_attempt_meta` | Proposal id, whether external delivery was requested, verify budget ref |
| `publication_receipt` | Append-only evidence log per attempt/layer/source |
| `publication_reference` | Host-verified platform message id → attempt mapping (7-day default TTL, revocable) |
| `publication_correction` | Once-only `(attempt, root, kind)` late correction marker |

The W01 `opening_attempt` row remains the authoritative attempt and the W01
`host_call / transcript / channel / phone / attribution` columns are updated
only through `recordAttemptReceipt`/`cancelAttemptBeforeCall`.

## Publication flow

`new PublicationBook({ store, now, openings, controls, host, model, recheck,
resolveSource, requiredQuotes, timing, externalDelivery, owner, budget }).publish(proposalId, { signal, timing, external })`

1. **Local checks.** Sweep W10 expiry; require a `proposed`, unexpired proposal
   for this binding, a still-`current` candidate version, host attention/timing,
   and `OpeningBook.checkVerification` (W03 grants/holds/pending input, W10
   timing/expiry, W04 remaining opening_model/external_read/opening_attempt).
   Timing/attention refusals keep the draft; authority, expiry, budget and
   source refusals withdraw it.
2. **Re-read every necessary original.** Each unique `(sourceId, version)` in
   `candidate.requiredReads` (matching W10's `externalReadUnits` count) is
   resolved to the exact known W07 `SourceRecord` (same source id and version;
   an inconsistent/missing record discards the draft). `recheck` is called with
   the configured required quotes and consumes a fresh W04 `external_read`. A
   changed tail, removed quote, incomparable parser, timeout or insufficient
   budget discards the draft and returns to research/selection.
3. **One independent wording/evidence review.** W04 reserves and starts one
   `opening_model` step (`publication:<proposal>:verify`) before
   `verifyPublication(model, view, signal)` through the existing host model
   port. The verdict must be `{"grounded":true}` with no other fields.
   Insufficient budget, malformed output or a negative verdict withdraws the
   draft. A valid call is settled once under the same step.
4. **Post-review recheck.** Fresh host timing is read again after the review
   (missing/failing/aborted timing fails closed with `attention_unknown` and
   keeps the draft, no claim). `checkVerification` runs with the explicit
   `consumed` snapshot for the `opening_model` and `external_read` units this
   attempt already started, so the remaining-quota check does not demand them
   a second time; state, grants, `opening_attempt` and daily limits stay
   strict. A caller-supplied `publish({ timing })` snapshot covers only the
   initial pre-check and is never reused here.
5. **E boundary.** In one short outer W01 transaction
   `claimBudgetedAttempt` reserves/consumes one `opening_attempt` and
   `claimAttempt` inserts the unique attempt/idempotency key, then rechecks
   inside the transaction: binding, proposal session epoch, pinned input
   high-water (`inputSeq`/`processedSeq` unchanged and no inbound event after
   the proposal), zero pending/unverified inputs, applicable active holds,
   every W03 grant, still-proposed/current object, and the day attempt
   allowance. W10 `recordAttempt` consumes the proposal and links the same
   attempt in the same outer transaction; a link failure rolls back the claim
   and the charge. A duplicate claim (same content/version, same substance, or
   same idempotency key) never charges and discards the edited draft.
6. **Final pre-call check.** After the claim, host session/generation/route and
   fresh host timing are read again immediately before the handoff
   transaction. `OpeningBook.checkPreCallTiming` re-evaluates attention,
   owner activity/idle, quiet hours, avoid windows, busy pattern, global/class
   cooldowns and pending input against that fresh snapshot; missing fresh
   timing cancels closed with `attention_unknown`. A new input, pending input,
   stop signal, hold, grant change, session/route change, timing refusal or
   rolled quota day calls
   `cancelAttemptBeforeCall`; the placeholder and the consumed attempt count
   stay (conservative counting). Only a clean check marks the attempt
   `handed_off`.
7. **At most one host call.** `host.post` is called once with the deterministic
   idempotency key. It is never called again for that attempt, including under
   a new proposal id, new version, edited text or restart.
8. **Layered receipts.** The host receipt advances only the layers it actually
   proves; unknown stays unknown.

Attempt identity: `attemptId` and `idempotencyKey` are hashes of scope,
binding, `contentEventId`, effective version and the substance key. The
substance key is a hash of binding, stable `contentKey` and target; edited
text or a fresh version under the same substance is refused by the W01 unique
constraint even if a scheduler emits a new proposal.

## Receipt layers

Initial values come from W01 `claimAttempt`: `host_call=pending`,
`transcript=pending`, `channel=pending` when delivery was requested or
`not_requested` otherwise, `phone=unknown`, `attribution=none`.

| Host result | host_call | transcript | channel | phone |
| --- | --- | --- | --- | --- |
| `skipped / session-changed` | `skipped` | `skipped` | `not_requested` | `unknown` |
| `posted, delivered=false`, delivery not requested | `posted` | `written` | `not_requested` | `unknown` |
| `posted, delivered=false`, delivery requested | `posted` | `written` | `unknown` | `unknown` |
| `posted, delivered=true` | `posted` | `written` | `submitted` | `unknown` |
| `failed / transcript` | `failed` | `failed` | `unknown` if delivery requested, else `not_requested` | `unknown` |
| `failed / delivery` | `failed` | `unknown` | `unknown` if delivery requested, else `not_requested` | `unknown` |
| timeout / connection cut / no receipt | `unknown` | `unknown` | `unknown` if delivery requested, else `not_requested` | `unknown` |

Rules:

- `delivered=true` or channel acceptance never proves phone delivery. Only
  explicit trusted phone evidence may advance `phone`.
- A late or probe receipt may advance `unknown`/`pending` to a proven value, but
  never regresses a terminal value and never changes another attempt.
- A session/transcript failure does not imply the channel was not called; with
  delivery enabled the channel stays `unknown`.
- `skipped` marks the W10 invitation invisible (not unanswered). Failed/unknown
  attempts keep the invitation pending; no retry is scheduled.

## Reconciliation and unknown state

`reconcile(attemptId?, signal?)` calls the optional injected trusted
`host.inspect(attempt)` probe for attempts with pending/unknown layers. It
advances only proven layers of the original attempt and **never** calls
`host.post`. Without a probe (the fixed host currently has none for notices)
outcomes stay unknown. `recordEvidence({ trusted: true, ... })` applies late
trusted evidence to the original attempt under the same monotonic rules.
`recordEvidence` refuses `cancelled_before_call`, refuses `phone` unless the
source is explicit `phone_evidence`, and ignores `delivered` for the phone
layer.

## Cross-end references and attribution

- Platform ids are opaque strings. Numbers, objects and other types are refused
  as `untrusted_metadata`; no numeric conversion or arithmetic is performed.
- `recordReference({ trusted: true, provenance: host_notice | host_transcript |
  verified_channel, platformMessageId, attemptId, channel?, accountId?,
  senderRef? })` stores a mapping only for an attempt whose `host_call` is
  `posted`. A conflicting mapping for the same platform id is denied, not
  reassigned. The default retention is 7 days; `revokeReference` stops it
  earlier.
- `resolveReference({ quotedMessageId, quotedSenderId, explicitAttemptId,
  explicitMessageId, source, senderId, channel, accountId })` returns:
  - `tier:"exact"` only from a trusted non-revoked/non-expired mapping whose
    quoted sender matches (when the host supplies one), or from an explicit
    independent pointer to a proven posted attempt;
  - `tier:"unmapped"` for an unknown id, numeric/malformed metadata, expired or
    revoked mapping, sender mismatch or unproven original;
  - `tier:"none"` when there is no reference metadata.
  `naturalReply` is always true: ordinary chat proceeds. Only `exact` sets the
  attempt's `attribution` to `exact` and may drive `recordCorrection`.
- `recordCorrection({ rootId, kind, value, timingWindow?, taskId?, reference?,
  attemptId?, explicitPointer?, at? })` requires a trusted reference or
  `explicitPointer: true` with a proven attempt. It calls the W10
  `recordFeedback` hook (the available W03/W06/W09 integration point) at most
  once per `(attempt, root, kind)`; a repeat is a duplicate even if the value
  changes. An optional `onCorrection` hook lets W13 fan the once-only record to
  W03/W06/W09. It never registers or forges an owner turn.
- Same opening text for several objects/events remains distinct because both
  the attempt and any mapping are keyed by id, never by text.

## Fixed OpenClaw 2026.12.23 behavior

`openClawPublication` reuses `captureSessionGeneration`, `getSessionEntryAsync`
and `postSessionNotice` with the same `approvedRoute` check as the preview
path. Documented fixed-host facts modeled by `SyntheticHost`:

- Its notice call may invoke the channel **before** appending the assistant
  transcript when delivery is enabled.
- It returns no WeChat message id.
- It owns a persistent delivery queue and can have replay branches; a lost
  receipt does not mean the channel did not run.
- A connection timeout after submit leaves the outcome unknown.

External delivery therefore stays **closed** (`externalDelivery: "closed"` in
the plugin wiring and by default). The plugin only wires main-session openings
(`deliver` omitted). A caller may pass `external: true` only with a book created
with `externalDelivery: "enabled"` and a host that proves an approved route;
even then W11 cannot prove the fixed host queue will not redeliver later.

## Wiring

- **W04:** `opening_model` reserved/started/settled for the review;
  `opening_attempt` consumed by `claimBudgetedAttempt`; W07 re-reads use
  `external_read` through `budgetSourceMeter`/the injected recheck.
- **W07:** `PublicationRecheck` takes the known `SourceRecord`; production
  helper `publicationRecheck` builds a per-call `SourceRuntime` from configured
  public source origins and checks the W03 research grant for the candidate
  target.
- **W10:** `proposal`, `proposals`, `candidates`, `checkVerification`,
  `checkPreCallTiming`,
  `recordAttempt`, `withdrawProposal`, `sweepExpired`, `observeInvitation`,
  `recordFeedback`, `feedback`, `timing` are the only methods used.
- **W01:** `claimBudgetedAttempt`/`claimAttempt`, `cancelAttemptBeforeCall`,
  `recordAttemptReceipt`; own tables stay in the same connection.
- **W02 observer:** exposes the shared store (`storeHandle`), forwards
  host-verified reply metadata to the W11 reference hook and shows publication
  counts in its snapshot. No owner text is stored there by W11.
- **Service/index:** `ServiceOptions.publication` (factory over the shared
  store) schedules `lulu-openings` and `lulu-publication`, hands a W10 `say`
  proposal to W11, and exposes `Service.publication()` for reconciliation.
  `index.ts` enables the factory only when `LULU_LAYER10=1`/`STORE_DIR` and
  `LULU_LAYER10_PUBLICATION=1` with configured public sources. The W10
  comparison prompt is host-owned and not part of W11, so the index-built
  `OpeningBook` has no host model/attention ports yet and cannot produce a
  proposal; W12/W13 must inject the authenticated host prompt and timing.

## Tests (E1) and known gaps

`test/publication.test.ts` uses a fixed clock, a temporary W01 SQLite, a
synthetic W07 adapter/`LocalSourceAdapter`, a scripted model, and
`SyntheticHost`. It covers IR-03.b, IR-06.b, IR-06.c, P04.c, P11.a and P11.b
(`skipped`, posted delivered true/false, failed delivery/transcript, connection
timeout, route change, revoked grant, busy attention).

`test/publication-budget.test.ts` adds S7 F1/F5 regressions: exact-fit
`externalRead=1`, `openingModel=2` (and combined `openingAttempt=1` with a
duplicate read reference) publish once; insufficient quota still denies before
any read/review/host call; the W10 `consumed` option stays strict when omitted
and cannot hide the unspent `opening_attempt`; attention/quiet/owner-active
changes after the review block before claim, changes between claim and the
final check cancel before the host call, and missing/failing fresh timing
fails closed. All still synthetic E1.

Not verified here (E2/E4, owned by W13/W15):

- Real locked OpenClaw/plugin/gateway queue ordering, persistence, redelivery
  branches and `/reset`/route changes. `SyntheticHost` is a model, not proof.
- Real WeChat message ids, receipt recovery, phone visibility or delivery
  counts. No real WeChat, phone, network, provider or personal data is used.
- The fixed Tencent bridge's reply/quote metadata fields. W02 accepts
  `quotedMessageId`, `quotedSenderId`, `explicitAttemptId` and
  `explicitMessageId` via the host event/context (or `replyToId`,
  `replyToMessageId`, `replyToSenderId` aliases in the preview service), but
  the current bridge exposes no verified quote-id contract. Until W13 proves
  those fields (or the bridge adds them), cross-end attribution remains
  `none`/`unmapped`; natural chat still works. `lulu-weixin` was not edited.
- W10 invitation state after a pre-call cancellation: W10 `recordAttempt`
  creates an invitation at claim and has no public cancel/withdraw API, so a
  cancelled-before-call attempt can leave a pending invitation. W11's own W01
  attempt is `cancelled_before_call` (no publication, no channel request) and
  the proposal/candidate are consumed/processed. W13/W12 should reconcile that
  W10 row; W11 did not modify W10.
- W10 comparison host prompt (above) and real model quality/expense (W14).
- Fresh timing: the `timing` port is required for publication. A caller-supplied
  `publish({ timing })` snapshot is only the initial pre-check; without the
  port the post-review and final gates fail closed. Real host timing freshness
  and the residual TOCTOU window between the last timing read and the host
  call need E2/W13 verification.
- Phone confirmation and real-device acceptance (W15).

## C11@2.0 (L10-1231-C)

`PublicationBook` defaults to `ruleVersion: "c11@2.0"`; `c11@1.0` is an explicit
legacy adapter for the old `delivered=true -> channel=submitted` table.
`PUBLICATION_RULE_VERSION = "c11@2.0"` and `PUBLICATION_SCHEMA_VERSION = 2`.

Additive tables (old `publication_*` rows keep working; missing fields are
unknown, never guessed):

| Table | Contents |
| --- | --- |
| `publication_attempt_context` | attempt provenance: scope/binding/route/policy/session/input/day/content/target/grants, route signal, visibility, and the atomic pre-delivery claim |
| `publication_provenance` | opaque `host_queue_id / account_ref / peer_ref / route_ref / client_id / server_message_id / segment` links, idempotent per key |
| `publication_provenance_quarantine` | conflicting/one-id-many-meaning mappings, kept for diagnosis and never overwritten |
| `publication_segment` | per-segment `accepted/rejected/submitted/unknown` channel evidence |

- `posted, delivered=true/false` now records only the session write and the
  host route signal (`layers.routeSignal`). The channel layer stays `unknown`
  when external delivery was requested unless the host supplies direct
  channel/segment evidence (`HostPostReceipt.channel|segments`). A suppressed
  receipt may still report `delivered=true`; it is never promoted to channel
  acceptance or a phone receipt.
- `layers.visibility` is separate from `phone`, `attribution` and `channel`.
  `recordEvidence({source:"phone_evidence", phone})` and
  `recordEvidence({source:"visibility_evidence", visibility})` are the only
  layer-advancing entries; `delivered`/channel/online never prove either.
- `recordProvenance(...)`, `provenance(...)`, `provenanceView(...)`,
  `quarantinedMappings(...)`, `recordSegmentEvidence(...)`. Values are opaque
  strings; numbers/objects are refused. One value has one meaning, one attempt
  has at most one non-segment value per kind. Accepted/rejected segments are
  terminal; conflicts are quarantined and unknown segments remain unknown.
- `withdraw({attemptId?, contentEventId?, reason?})`: pre-call attempts are
  cancelled with the placeholder/charge kept; handed-off attempts are never
  retracted and stay for reconciliation. Both withdraw the W10 invitation via
  `withdrawInvitation`; reference mappings of the attempt are revoked.
- Pre-delivery recovery (host queue must call this immediately before the
  channel): `reviewBeforeDelivery(attemptId)` (read-only) and
  `claimPreDelivery(attemptId)` (atomic claim). Both re-check state, binding,
  session/generation, route, pinned input, pending/unverified input, holds,
  grants, W10 invitation withdrawal/answer, content version/expiry/revocation
  and quiet/busy timing. `releaseDeliveryClaim` records an abandoned pre-call
  claim; `finishDeliveryClaim` marks it used. A second claim, unknown outcome,
  withdrawn invitation or changed condition is denied; there is **no**
  automatic retry. The fixed OpenClaw host still needs wiring to call these
  from its persistent queue before the channel invocation (W13/E2).

## C10@2.0 external sync and safe delivery records (L10-1231-D)

- **Injected policy port (no live switch).**
  `new PublicationBook({ externalPolicy })` accepts
  `(input: { proposalId, attemptId, signal? }) => OpeningExternalPolicySnapshot`.
  When present, `publish` evaluates W10 decisions 08/09 before any read,
  review, placeholder or count and again immediately before the irreversible
  handoff; `reviewBeforeDelivery` / `claimPreDelivery` evaluate the same
  original attempt against the latest snapshot at recovery. Without the port
  the legacy `external: true` path is unchanged. `externalDelivery` still
  defaults to `"closed"`: a sync decision from the port is downgraded to
  `main_only_fallback` (`external_delivery_closed` / `host_delivery_unproven`)
  rather than queued for later. Only a policy decision of `sync` can request
  `deliver: true`; the W11 result exposes `externalDecision`, `externalReason`
  and the full `external` evidence.
- **Fresh last look.** Decisions are recorded on `publication_attempt_context`
  (`external_decision/reason/snapshot/checked_at/recovery`) and on the W10
  proposal/attempt. A fresh `main_only_fallback` while a sync handoff is still
  unclaimed keeps the same attempt and flips it to main-only; a newly
  unavailable/offline, revoked, withdrawn, rebound, expired or muted state
  cancels before the host call. Recovery `claimPreDelivery` denies anything
  except `sync` when the attempt requested external delivery, so old content
  is never redirected to a new account.
- **Recipient/route identity.** Attempt context stores the candidate
  `recipientRef` plus frozen binding/session/generation/route/route-revision/
  policy/input/day fields; `publicationChannelBindingRef(channel, accountId)`
  provides the opaque channel binding used for recovery binding checks.
- **Suppression and missing values.** `recordSuppression({attemptId, trusted,
  reason?, evidenceRef?, at?})` and `HostPostReceipt.suppressed` /
  `HostInspection.suppressed` record an explicit suppression fact. Suppression
  is never inferred from `delivered`, client ids, server ids, equal text/time
  or a bare success; absence stays `null` (unknown). A conflicting provenance/
  segment mapping remains quarantined and is never overwritten.
- **Lulu-visible record.** `deliveryRecord(attemptId)` and
  `deliveryRecords()` return attempt/idempotency identity, recipient/route,
  independent layers (`hostCall/transcript/channel/phone/visibility/
  attribution`), route signal, external decision/reason, suppression,
  provenance with explicit `unknown` kinds, quarantined conflicts, receipts,
  delivery claim state and the provable `normalPath` (`first_send`,
  `revalidated_recovery`, `reconcile_only` or `none`). Unknown/handed-off
  attempts are reconcile-only; `reconcile()` never calls `host.post` or the
  channel and never backfills a transcript via a second notification.
- **Tests.** `test/publication-d.test.ts` covers the decision matrix, single
  selection/attempt/count, all-or-nothing sync, main-only no-backfill, defer/
  re-evaluate, last-look recovery (permission, pet, binding, route/revision,
  input, withdrawal, expiry, mute, unknown), suppression, provider/callback
  limits and unknown reconciliation.
- **Main-session preservation (D fix).** With an injected policy port,
  `not_requested` and `main_only_fallback` publish the main session without
  requiring `externalDelivery`, a WeChat binding or a host route; `sync` still
  requires all of them (closed policy or unproven route degrades to
  `main_only_fallback`; a proven different route is `route_changed`), while
  `deferred_pending_recheck`/`blocked` keep blocking. `publication_attempt_meta.external_requested`
  now means an external channel send was actually requested (`deliver`), not
  merely that the policy considered WeChat; recovery denies such non-external
  attempts with `not_external_request` instead of treating them as queued
  channel sends. The final WeChat route/revision look is enforced only for an
  actual external sync (legacy no-policy behavior is unchanged).
