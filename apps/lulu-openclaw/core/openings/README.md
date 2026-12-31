# Layer-10 W10 qualified candidate competition and timing (C10)

This module implements the layer-10 unified opening competition, silence /
deferral / `say` proposals, timing learning, feedback correction and the
disposable expiring handoff to W11. It is **opt-in**: the preview
`Initiative`/`Ledger` selector, `Service.review()` and the plugin defaults are
unchanged when no `OpeningBook` is injected.

All writes use the W01 single-writer SQLite connection inside
`LayerStore.transaction`. The package creates only its own `opening_*` tables
lazily and never changes the W01 schema, W03/W04/W06/W08/W09 records, the
preview ledger, configuration, plugin JSON or lockfiles. It opens no second
connection, no socket, no timer and no real model provider. A model comparison
goes through an injected port and W04 `opening_model` metering. **W10 never
publishes, never claims a W01 attempt/placeholder and never writes a draft.**
W11 remains the sole publisher.

Import from `core/openings/index.ts` (also re-exported by `core/index.ts`).

## Files

| File | Purpose |
|---|---|
| `schema.ts` | Lazy `opening_*` DDL, rule/schema versions; W01 schema untouched |
| `types.ts` | C10 vocabulary: candidate, timing, proposal, attempt/invitation, feedback, rules |
| `book.ts` | `OpeningBook`: registration/import, eligibility, dedup, ranking, compare, handoff, timing learning, feedback |
| `index.ts` | Public exports |

## Tables (all created lazily)

| Table | Contents |
|---|---|
| `opening_meta` | Rule version (`c10@1.0`), schema version, module revision |
| `opening_candidate` | Host-supplied candidate rows: `candidate_id`, `version`, `content_event_id`, `content_key` (stable fact identity), `origin`, `purpose`, `target`, `class_id`, social/factual flags, `valid_until`, `source_versions`, `support_groups`, `required_grants`, `required_reads`, route/recipient, bounded title/body, ranking value, binding/session epoch, state and processed time |
| `opening_decision` | One comparison result per instant: skip/defer/say/blocked/silent outcome, reason, chosen candidate, `until`, text, proposal id, pool digest, ranking and result snapshot |
| `opening_proposal` | Disposable expiring proposal for W11: snapshot of candidate, timing, route, experience mode, comparison budget step and verification plan; `proposed`/`consumed`/`expired`/`withdrawn` |
| `opening_attempt_link` | W11's E-claim linkage (`attempt_id` → proposal/candidate/content), attempt time, budget day, `budget_ref`, route, state; W10 does not create the W01 attempt itself |
| `opening_invitation` | One current response result per attempt: proven visibility and window facts (`visible`/`windowStart`/`windowEnd`/`windowEnded`), derived state (`pending`/`visible`/`unanswered`/`replied`/`refused`/`unknown`/`busy`/`invisible`/`withdrawn`/`expired`/`skipped`), response root, missed-at and ineligibility reason |
| `opening_invitation_evidence` | Append-only evidence reports: opaque `evidence_id`, `attempt_id`/`invitation_id`/`proposal_id`, trusted source kind, explicit trust, `observed_at`, optional window, evidence reference, root/attribution, disposition (`applied`/`duplicate`/`ignored`/`rejected`), reason and `state_changed` |
| `opening_feedback` | One row per `(invitation_id, axis)` for content/timing/acceptance; a later valid root replaces the value once instead of adding a second score |
| `opening_activity` | Injected owner activity/busy observations (`at`, local day, hour); unique event dedupe; 30-day statistics only |
| `opening_cooldown` | `global`/`class` unanswered cooldowns and per-content `defer` points |

No table stores a full conversation log, personal excerpts beyond the
host-supplied bounded title/body, or a message to send.

## Public API

```ts
const openings = new OpeningBook({
  store, now, controls, interests, research, reflection, // optional W03/W06/W08/W09 ports
  rules, socialEnabled, experienceMode: "enabled" | "disabled",
  host: { timing, route, model },                       // injected host/scheduler ports
});
```

Reads and ingestion:

- `registerCandidate(input)` accepts the C10 shape
  (`candidateId?`, `contentEventId`, `version`, `origin`, `purpose`, `target`,
  `contentKey?`, `classId?`, `social?`, `factual?`, `validUntil`,
  `sourceVersions`, `supportGroups`, `requiredGrants`, `requiredReads`,
  `routeRef?`, `recipientRef?`, bounded `title`/`body`, `value`).
  Same `(candidateId, version)` with identical data is `duplicate`; a changed
  payload for the same version is `invalid/version_conflict`.
- `importResearchFindings()` reads W08 `findings(undefined, { currentOnly:
  true })`, question subject kind and claim/evidence outputs. Findings with
  support groups and readable source versions become `owner_update` (watch /
  owner interest) or `lulu_finding` (own question) candidates; a followup
  subscription makes it `unfinished_topic`.
- `importOwnIdeas()` reads W06 `currentOwnIdeas()` into `lulu_finding`
  candidates. `importSubscriptions()` reads active W03 `followup`
  subscriptions into `unfinished_topic` candidates. `importAll()` runs all
  three. Neither import invents a grant: W03 `evaluate` is still required.
- `candidates()`, `proposals()`, `proposal(id)`, `attempts()`, `invitations()`,
  `feedback()`, `cooldowns()`, `status()`, `timing(now)`, `invitation(idOrAttemptId)`,
  `invitationEvidence(attemptId?)`, `invitationDiagnostics(attemptId, at?)`,
  `acceptance(now)`, `cooldownReport(now)`.

Competition:

- `compare({ now?, timing?, route?, model?, signal? })` is the one wake. With
  the injected `host` ports, `cycle(signal?)` is the scheduler entry and
  `abort()`/`sessionReset()` are the scheduler lifecycle.
- `timing` is host-injected: `{ attention: "idle" | "busy" | "unknown",
  lastOwnerActivityAt? }`. Missing/unknown attention, busy attention, missing
  activity, quiet hours, pending/unverified input, global cooldown, exhausted
  daily attempts or the 3-hour interval produce a blocked result with **zero**
  model calls. Explicit reminders have no path here and are never counted or
  blocked.
- `compare` returns at most one disposable `OpeningProposal` (say), one
  `defer` point, or `skip`/`silent`/`blocked`. The model receives only the
  ranked finite candidate list and must return `skip`, `defer + candidate_id +
  until`, or `say + candidate_id + text`. Unknown candidate ids, invalid
  text/until or a new target are discarded; no proposal or attempt is made.
- Ranking: weighted deferral loss, concrete value, novelty, comprehensibility,
  duplication and interruption cost, plus recent same-class feedback and
  bounded W09 experience influence (`candidate_ranking` only, via
  `currentExperiences`/`applyExperience`; `experienceMode: "disabled"` or a
  disabled `ReflectionBook` returns no experience). Equal scores break by
  nearest `valid_until`, then stable `content_event_id` (then stable ids), never
  by source category or insertion order. No category quota or priority exists.
- Eligibility runs before content merging and ranking: state, binding/session
  epoch, expiry, purpose, active proposal, deferral, already-attempted content
  facts, social flag, class cooldown, every `requiredGrants` through W03
  `evaluate` (grant missing/expired/revoked, stop/pause, hold, unverified/
  pending input, skip-once/content invalidated), factual evidence support
  groups against current unexpired W01 `evidence_use`/`derived_object`, read
  version consistency, W04 `external_read` availability for the mandatory
  re-reads, and route/recipient equality. A factual claim without required
  re-reads or support groups is rejected (`original_required` /
  `support_required`) and cannot be downgraded to pure chat.
- Same `content_key` candidates merge to the latest registered valid version;
  an attempted fact is not resent even if a later candidate renames it.
- Pure social is `origin === "social"`, `classId === "social"` or the explicit
  `social` flag, so relabeling an update cannot bypass the switch. It is off by
  default (`socialEnabled: false`); when enabled it has its own same-local-day
  limit and rolling 24-hour cooldown and competes equally in the same pool.

Budget and timing:

- Each comparison reserves and starts one W04 `opening_model` unit before the
  injected model call and settles it once afterwards, even for skip/defer or
  an invalid reply. Preflight requires today's comparison unit plus the
  independent verification units (`verifyModelUnits`, default 1) and enough
  `external_read` units for the candidate's required re-reads; otherwise no
  comparison is made. A spend on comparison is retained even if the later
  step is refused.
- Daily opening attempts are the stricter of `rules.dailyAttempts` (default 10)
  and W04's effective `opening_attempt` limit (which already keeps a stricter
  `legacyDailyAttempts`); 0 disables. W04's day calendar supplies the day id
  and counters. The 3-hour interval is measured from the last W10 attempt link
  or W01 `opening_attempt.claimed_at`; there is no cross-day cooldown reset.
  Default quiet hours are 22:00–08:00 Asia/Shanghai, idle is 10 minutes and the
  theoretical first-day opportunities are 08/11/14/17/20 (five).
- `proposal(id, at?)` returns only an unexpired proposed handoff. Proposal
  expiry is the earlier of the candidate `valid_until` and
  `now + proposalTtlMs` (default 5 minutes). `withdrawProposal` and
  `sweepExpired` maintain disposable state.
- `checkVerification(proposalId, at?, timing?, options?)` is the W11
  pre-placeholder check: it re-reads the proposal state/expiry,
  binding/session epoch, current W03 grants, W04 remaining units and (when a
  host timing snapshot is supplied) quiet/busy/idle/interval/cooldown/
  class/social limits; it refuses `limit_opening_model`, `limit_external_read`
  or `limit_opening_attempt` without skipping verification. It never reserves
  or claims anything; W11 reserves/consumes its own verification and E
  placeholder. The optional `OpeningVerificationOptions.consumed` snapshot
  (`openingModelUnits`, `externalReadUnits`) is only for rechecking the same
  attempt after W11 spent those plan units: it deducts at most the plan's own
  requirement so already-spent units are not demanded twice, while the
  `opening_attempt` demand and every other check stay strict. Callers that
  have not spent must omit it; invalid or negative declarations count as zero.
- `checkPreCallTiming(proposalId, at?, timing?)` is the W11 final timing gate
  after the E claim: it re-evaluates attention, owner activity/idle, quiet
  hours, avoid windows, busy pattern, global/class cooldowns, pending/
  unverified input and the session epoch against a fresh host snapshot. It
  deliberately does not re-check proposal state, grants, budget or the
  self-counting daily/interval/social allowances (those were already enforced
  atomically with the claim). Missing timing denies `attention_unknown`.
- W11 handoff: `proposal.snapshot` carries the frozen candidate (content,
  versions, support groups, required grants/reads), timing snapshot, route,
  experience mode/applied experiences, comparison budget step
  (`snapshot.comparison`) and `snapshot.verification`
  (`openingModelUnits`, `externalReadUnits`, `openingAttemptUnits`,
  `requiredReads`). W11 re-verifies wording and re-reads the originals, then
  records its placeholder and calls
  `recordAttempt({ attemptId, proposalId, at?, state?, budgetRef? })` in the
  same E flow. W10 links the attempt, marks the content processed and creates
  the invitation; W10 itself still never creates the W01 placeholder.

Timing learning and feedback:

- `recordActivity({ at?, eventId?, kind?, busy?, ownerInitiated? })` records
  injected owner activity (and optional busy evidence) with event dedupe.
  Active hours feed only `timing().activeHours`/`nextReviewAt`; busy hours
  avoid interruption when the same local hour reaches the threshold (default
  two observations in 30 days). Owner activity while busy raises active
  evidence but cannot open while busy; acceptance is never inferred from a
  question or clarification.
- `recordAttempt(input)` records W11's E claim. A `cancelled_before_call`
  attempt still counts as an attempt and blocks resending that content, but
  creates no invitation; unknown states start as `unknown`.
- `recordInvitationEvidence(input)` is the explicit, typed host evidence API:
  `{ evidenceId, attemptId, proposalId, invitationId?, source, trust,
  observedAt, windowStart?, windowEnd?, evidenceRef, rootId?, attributed?,
  detail?, at? }`. `source` is one of `host_confirmed_visible`,
  `host_confirmed_window_ended`, `attributed_reply`, `explicit_refusal`,
  `busy`, `unknown`, `invisible`; `trust` is `reliable`, `unverified` or
  `unknown`. Missing ids/refs/windows, mismatched attempt/proposal/invitation
  ids, future/before-invitation observations, non-current or mismatched
  windows and equal-time conflicting kinds are rejected/ignored, and the
  invitation state does not move. A replayed `evidenceId` with the same
  payload is `duplicate`; the same id with a different payload is
  `evidence_conflict`.
  - Only a reliable `host_confirmed_visible` sets visibility and only a
    reliable `host_confirmed_window_ended` sets the ended window; both for the
    same complete `[windowStart, windowEnd]` are required before an invitation
    becomes `unanswered` (via the intermediate `visible` state). Window-ended
    evidence never synthesizes visibility. `busy` and `invisible` are sticky
    negative facts and never become a miss; `unknown` blocks a miss only while
    newer than the newest visible/window-ended evidence. Unverified or
    unknown-trust reports are recorded as ignored and never change state.
  - Evidence is ordered by `observedAt` (event time), not report time, so
    out-of-order reports still resolve safely; older same-kind evidence is
    stale and a late corrective `busy`/`unknown`/`invisible` report demotes an
    unanswered invitation and recomputes its cooldown once. A valid attributed
    reply/refusal replaces the current response (also a late reply after
    `unanswered`), and a later valid root/status corrects it once; replay and
    older corrections are idempotent/stale. The reply alone never raises
    acceptance; only explicit attributed acceptance feedback does.
  - The miss time is the proven `windowEnd` (event time), so the 6h global and
    24h same-class cooldown boundaries are exact and independent of when the
    evidence was reported. Cooldowns are rebuilt from the current invitation
    rows: two valid unanswered attempts (threshold configurable) create the
    temporary global and same-class cooldowns, a late reply/refusal or a
    corrective non-miss removes stale rows, and no past opportunity is
    flushed. Recompute is skipped when nothing changed, so duplicate reports
    do not bump cooldown revisions. W10 never writes W06 interest scores.
- `withdrawInvitation({ attemptId, invitationId?, reason?: "withdrawn" |
  "expired" | "skip_once", at? })` makes an invitation permanently ineligible
  for unanswered counting (state `withdrawn`/`expired`/`skipped`); a previously
  counted miss is recomputed away and later window evidence is rejected. W03
  `skip_once`/content invalidation is also detected automatically from the
  invitation's candidate target/content key: such an invitation is marked
  `skipped` and never counts. `markInvitationEvidenceUnverified({ evidenceId,
  trust?, at? })` is diagnostic only and never regresses the invitation state.
- `observeInvitation({ attemptId, at?, observation, windowEnded? })` and
  `recordInvitationResponse({ attemptId, status, rootId, attributed, at? })`
  are legacy explicit host-assertion adapters over the same evidence state
  machine: `observeInvitation` synthesizes a reliable window
  `[invitedAt, at]` and maps `not_visible` to `invisible`; a response becomes
  an attributed reply/refusal evidence item. They never guess visibility from
  text or absence and remain compatible with existing W11 callers.
- Diagnostics: `invitation(id)` returns the current row; `invitationEvidence`
  returns the evidence trail; `invitationDiagnostics` reports `eligible`,
  `ineligibleReason`, `countableUnanswered` and the trail; `cooldownReport`
  returns active/inactive cooldown rows with source attempt and revision plus
  unanswered counts and acceptance; `acceptance(now)` returns explicit
  acceptance statistics. `timing(now).cooldowns/unanswered/acceptance` are
  derived from the same current state.
- `recordFeedback({ attemptId|invitationId, rootId, attributed, taskId?,
  content?, timing?, acceptance?, at? })` requires an attributed, current W01
  root and (when supplied with a W09 port) a non-empty
  `reflection.attribution(taskId)`. Content value, timing window preference
  (`morning`/`afternoon`/`evening`/`night`) and acceptance are separate rows,
  one per invitation and axis. The same root replays as duplicate; a later
  root replaces that axis once rather than adding a second contradictory
  score. A `timing` `avoid` window blocks that window only; a `content` value
  influences same-class ranking; only `acceptance` feedback on an attributed
  invitation changes acceptance statistics. Replying to a prompt never does.

## Integration with W03/W04/W06/W08/W09

- **W03:** every candidate's `requiredGrants` are checked with
  `ControlBook.evaluate({ target, purpose, contentKey, now })`; purpose/hold,
  stop/pause, pending/unverified input, skip-once/content invalidation and
  missing/expired grants are authoritative. Candidate scopes are recorded with
  the W01 binding and session epoch; a reset or wrong binding excludes old
  candidates. W10 never changes permissions.
- **W04:** `ensureBudget(tx, { timeZone })`, `usage(tx)`, and
  `reserve`/`start`/`settle` for `opening_model` comparison. Daily limit and
  day id come from W04; `opening_attempt` is consumed by W11 through
  `claimBudgetedAttempt`, not here. `checkVerification` re-reads remaining
  units before W11's placeholder; its optional `consumed` snapshot only
  offsets the model/re-read units W11 already started for that proposal.
- **W06:** `currentOwnIdeas` supplies `lulu_finding` candidates and
  `feedbackSummary` supplies bounded recent same-target feedback advice for
  ranking. W10 never writes interests/persona; an unanswered streak lowers
  opening frequency, never interest score.
- **W08:** `findings(currentOnly)`, `question`, `claims` and `evidence`
  outputs are read into candidates; claim derived objects and evidence links
  become support groups/read versions. Findings remain readable after a silent
  opening and silence is not a research failure.
- **W09:** reads only current experiences with
  `goal: "opening.competition"`, `domain: "openings"` and
  `influence: "candidate_ranking"`. Recognized chosen actions are
  `prefer_origin:<origin>`, `prefer_class:<classId>` and
  `penalize_interruption`; the bonus is bounded (`experienceBonus`, default
  0.05). `experienceMode: "disabled"` (on the book or the reflection book)
  returns no experience; both paths are tested. Experience can never grant a
  permission, bypass W03/W04 or change attempt counting.
- **Host/scheduler:** `Initiative` accepts `openings` and exposes
  `openingsCycle(signal?)` (undefined when not injected). `ServiceOptions.
  openings = { scheduler, intervalMinutes? }` schedules an independent
  `lulu-openings` job; it calls only `cycle` and never publishes. Preview
  `Initiative.cycle`, `Service.review()` and plugin defaults are untouched.

## Acceptance fixtures (E1)

`core/test/initiative.test.ts` (fixed clock, temporary W01 SQLite, synthetic
F4 candidates and scripted model/timing/activity; no real model, network,
channel or personal data):

- **IR-01.c:** overnight quiet does not publish; next morning the preserved
  finding is re-compared exactly once (fixed skip), read/withdrawn copies never
  compare old items, zero attempts and no batch catch-up.
- **IR-06.a:** quiet end with several eligible candidates produces at most one
  proposal; say/defer/skip variants, in-range defer at the deferred point,
  no placeholder on skip, repeated same-instant scans keep one proposal and
  the deferral/backlog; 22:00 and idle 10-minute boundaries.
- **P05.e:** opening-model remainder 1 refuses before comparison; two re-reads
  with one network unit excludes before comparison; after comparison a
  temporary lowering of reads or model denies verification without skipping a
  re-read; no W01 placeholder, spent comparison retained.
- **P05.f:** default 10/quiet 22–8/3h yields exactly 08/11/14/17/20; next day
  08:00 is allowed; stricter 2 and disabled 0 hold; a 60-minute interval
  spends 08:00–17:00 and blocks the 11th at 18:00; a quiet boundary at 22:00
  and an explicit reminder are unaffected.
- **P08.a:** owner activity while busy raises active/busy evidence but busy
  blocks; unknown attention blocks; content `useful` and morning `avoid` are
  recorded separately once; acceptance is never raised by a question,
  content or timing feedback; learned busy-hour avoidance.
- **P08.b:** two valid visible unanswered attempts trigger global 6h and
  same-class 24h cooldowns at exact boundaries; W06 interest state unchanged;
  unknown/busy/invisible/refused do not count; late attributed reply replaces
  the original status, clears the stale cooldown, recomputes once and creates
  no past catch-up.
- **P08.c:** all three origins can win under rotated input order and value
  profiles; equal scores break by expiry then stable content id, never input
  order/category; the model may choose any supplied id but an invented id is
  discarded; all-unsuitable/all-ineligible stays silent; social relabeled as
  update cannot bypass the switch.
- **P08.d:** social off by default excludes only social while normal
  candidates still compete; enabled social wins equally, is limited to one
  same-day attempt and a rolling 24h; expired/invalid defer is dropped and an
  expired deferral is swept; old/new versions merge to the latest valid one,
  renamed facts are not resent and unrelated facts still compete.
- **Experience:** enabled vs disabled produce identical ranking/behavior when
  no applicable experience exists; a trial `candidate_ranking` experience
  prefers Lulu findings only when enabled, grants no authority and leaves
  budgets/attempts unchanged.
- **Integration:** W06 own ideas, W03 followup subscriptions and a real W08
  research finding are read into candidates; W03 stop grants still gate.
- **Visibility follow-up (`core/test/openings-visibility.test.ts`):** reliable
  visible + window-ended only; unknown/busy/invisible/refusal/unverified never
  count and busy/invisible do not regress; exact 6h global / 24h same-class
  boundaries with unchanged W06 interest; late valid reply replaces once,
  clears stale cooldown and is not double counted; acceptance updated once per
  invitation; duplicate/out-of-order/conflicting/incomplete/mismatched
  evidence is safe; skip_once/expired/withdrawn invitations no longer count;
  explicit-reminder and W09 experience-disabled paths stay independent; legacy
  adapters map to evidence and `cancelled_before_call` creates no invitation;
  an existing v1 openings table lazily gains the new columns/table.

## Known boundaries

- Only E1 synthetic evidence is implemented here. Real model quality, host
  scheduling, gateway queues, concurrent SQLite, real channel/phone receipts
  and personal data remain W12/W13/W14/W15 work.
- W11 is not present in this package. `OpeningProposal`/`checkVerification`/
  `recordAttempt` are the documented typed handoff; W11 must perform wording
  verification, the mandatory original re-reads, E placeholder
  (`claimBudgetedAttempt`) and independent verification reservation itself.
- The model is an injected port. No real model call, prompt assembly or
  provider transport exists here; the host must reserve/verify and keep the
  finite-candidate contract outside the model.
- Reminders are outside this module by design; no reminder API is added or
  changed. The preview `Ledger`/`Initiative.cycle` selector remains the old
  path when no `openings` scheduler is injected.
- The evidence API is transport-agnostic. W10 implements no host probe, no
  message-id mapping and no WeChat/phone receipt assumption; W11/W13 must
  supply reliable evidence from real host observations (see the 6.7 gaps in
  W11's report). Until such a probe exists, non-skipped invitations stay
  `pending`/`unknown` and never count as unanswered.
- `opening_invitation_evidence` and the added `opening_invitation` columns are
  created lazily by the openings schema; W12's static `OWNER_TABLES.w10` list
  in `src/migration/tables.ts` is outside this package and must add
  `opening_invitation_evidence` for full backup/migration coverage.
- Ranking weights, cooldown lengths, thresholds and social limits are
  replaceable trial defaults in `DEFAULT_OPENING_RULES`; they are not claimed
  to be long-term calibrated values.
- No independent review has been performed for W10; this is a self-check.

## C10@2.0 external sync (decisions 08 / 09)

`OpeningBook` adds a pure and persisted external-sync state machine. It never
opens a channel, claims a placeholder or counts an opening; W11 remains the
sole publisher and production external delivery stays closed by default.

- **Injected policy port.** `new OpeningBook({ externalPolicy, externalPolicyMaxAgeMs?, petFreshnessMs? })`
  or the per-call `evaluateExternalSync` / `recordExternalSync` /
  `refreshExternalSync` APIs take an `OpeningExternalPolicySnapshot`.
  The snapshot carries independent WeChat `permission`, at-time `eligibility`,
  channel `capability`, unique `listener`, separate `inbound` / `outbound`
  health, explicit `availability`, `binding` (`bindingEpoch`, `routeRef`,
  `routeRevision`, optional `channelBindingRef`), `pet` (`state` + `observedAt`)
  and `muted`. Missing/stale facts are unknown, never success. There is no live
  product switch in W10.
- **Decisions.** `sync` = all conditions qualify (main and WeChat for the same
  selected opening). `not_requested` = no independent permission, capability
  not ready or at-time ineligible; main may publish and external is
  `not_requested` (never queued/backfilled). `main_only_fallback` = WeChat
  confirmed unavailable and a fresh online pet: main only, never backfilled.
  `deferred_pending_recheck` = confirmed unavailable with offline/unknown pet,
  unknown availability/listener/health, stale policy, pending/unverified input
  or mute-unknown: keep the selection re-evaluable, no placeholder/count.
  `blocked` = withdrawn, rebound, route-changed, expired, muted or invalid
  route version.
- **Main-session-first ordering.** Withdrawal, pending/unverified input,
  expiry, mute and policy freshness are checked first. Independent permission
  (`not_requested`/`revoked`/`unverified`), capability not ready and at-time
  ineligible return `not_requested` **before** any WeChat binding, route,
  listener, health or pet check, so a conservative policy snapshot with no
  WeChat binding/route never blocks the main session. Confirmed unavailable
  with a fresh online pet returns `main_only_fallback` without requiring a
  WeChat binding/route; confirmed unavailable with offline/unknown/stale pet
  defers. Only the final `sync` branch requires valid binding,
  route/routeRevision, channel binding, unique listener, healthy inbound/
  outbound and fresh policy; unknown capability/eligibility/availability/
  listener/health or stale policy still defers (never guessed). When WeChat is
  available the pet state is irrelevant to sync.
- **Recovery order.** Every evaluation checks, in order, withdrawal, pending/
  unverified input, rebind, route/version, expiry, mute, then permission,
  capability, eligibility, unique listener, inbound/outbound health,
  availability and pet freshness. A stale route or binding never redirects old
  content to a new account.
- **Observability.** The latest decision is persisted on `opening_proposal`
  and, once claimed, `opening_attempt_link` (additive nullable columns, lazy
  ALTER; no new table and no W01 schema change). Read it with
  `externalSyncState({ proposalId?, attemptId? })` and
  `externalSyncStates(limit?)`. `status().revision` is not bumped by an
  external evaluation: selection, placeholder and count stay exactly once.
- **Reminders/default chat stay independent.** The evaluator is not wired into
  the explicit-reminder or ordinary reply paths.

`core/test/openings-d.test.ts` and `core/test/initiative-d.test.ts` cover the
permission/capability/eligibility/listener/health/pet matrix, freshness,
binding/route versions, mute, the recovery order, observability and the
re-evaluable offline deferral.
