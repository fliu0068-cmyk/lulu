# Layer-10 controls, holds and clarification (W03)

`core/controls` owns the C03 purpose matrix, ordered application of verified
owner controls, scoped local holds, one-time clarification, withdrawal /
correction / forgetting and unverified repair. It is a consumer of the W01
`LayerStore`: every write runs inside the caller's W01 transaction on the same
SQLite connection, and W03's tables are created lazily (`CREATE TABLE IF NOT
EXISTS`) the first time W03 writes. W01's schema and source files are not
changed. W02's observation controller calls W03 inside
`commitObservation.apply`, so the observation, holds, controls, versions and
revocation records commit or roll back together.

## Purpose matrix (C03)

Optional actions are evaluated by `ControlBook.evaluate({ target, purpose,
contentKey?, now? })`. `purpose` is one of `opening`, `research`, `learning`,
`reflection` or `all`. **Explicit reminders are not managed here**: the
`reminder` purpose is neither granted nor cancelled by any W03 path; its
schedule, cancellation and delivery stay with the host/reminder layer.

An optional action is allowed only when all of the following hold:

1. identity matches the opened scope/binding (when an assertion is supplied);
2. the target/purpose has no active scoped hold (W01 `hold`, including
   `unresolved:*`, `clarification_pending`, `skip_once_content_unknown` and
   global `*` holds);
3. no pending inbound input exists: `registered`, `ready`, `reviewed` or
   `unverified`. An `unverified` input is reported as
   `unverified_input_pending`; any other pending input as `pending_input`;
4. no active `stop`/`pause` restriction matches the target (including explicit
   aliases and old targets of a `replace` correction), the purpose or `*`, and
   `now < expires_at` when a deadline exists;
5. the content instance was not marked by `skip_once` and was not invalidated
   by an earlier control;
6. a current grant exists for exactly that target and purpose (a grant with
   purpose `all` covers all optional purposes; grants never propagate through
   aliases, parent/child or sibling relations), is `active`, and has not
   expired (`now >= expires_at` is expired).

`evaluate` returns `allowed`, an `outcome`, a machine-readable `reason`
(`grant_missing`, `grant_expired`, `grant_revoked`, `identity_mismatch`,
`pending_input`, `unverified_input_pending`, `hold:<reason>`,
`restricted:stop`, `restricted:pause`, `skipped_once`, `content_invalidated`,
`purpose_not_managed`), a `nextCondition` and the matching holds/restrictions.
It is safe on a read-only connection and never changes permissions.

### Positive and restrictive controls

| Control | Effect | Does not do |
|---|---|---|
| `grant` (API, not a model control) | Current grant for one target/purpose with owner evidence and a required retention/expiry deadline. Releasing an exact older restriction for the same target/purpose is permitted; wildcard or `all`-purpose restrictions remain. | Never grants a whole scope or reminders; a `*` target or missing retention is rejected. |
| `watch` / `followup` | Owner-literal subscription for the named target and purpose. A new slot requires `new_label` and gets a stable mapped target. | Creates no C03 grant and never enables research or opening. Only a still-active, unexpired restriction stops a new/refreshed subscription; a timed pause/stop that has passed its `expires_at` does not. |
| `stop` | Active restriction (timed if `until` is present, otherwise indefinite) and, unless timed/global-to-a-purpose-only, revokes the matching grant. Scoped draft/content invalidation and a recompute task. | One purpose never revokes another; independent research grants survive stopping a push. A `*` request stays wildcard and is never narrowed to the latest item. |
| `pause` | Timed or indefinite restriction; grant is preserved. Matching content and drafts are invalidated so a missed item/draft is never replayed; a purpose `all` or wildcard target invalidates the correspondingly broad matching content. | After expiry a new content instance is evaluated fresh; expiry never creates a research or opening grant. A narrower purpose does not invalidate unrelated content. |
| `resume` | Releases active restrictions for exactly the named target/purpose (including inherited alias/replace restrictions when a current grant still exists). | Cannot lift a restriction without a still-valid original grant; never creates or extends a grant; a later input-order decision wins. |
| `skip_once` | Suppresses only the given `contentKey` (or the registered current content instance) for that target/purpose. | Not a long-term stop; unknown content instance becomes a scoped hold. |
| `forget` | For an explicitly named target, deletes W03 grants/restrictions/subscriptions/skips/questions/content/aliases for the target, revokes exclusively linked W01 evidence roots (W01 `revoke` creates the replay marks and invalidates dependent derived objects), scrubs target-bearing log rows and keeps non-content replay keys. In the learning/all scope it also invalidates only that target's W06 feedback/interest rows and their evidence through W01, leaving shared independent uses current and writing target forget replay marks. | Does not revoke roots shared with another task or a current W06 use (it enqueues a recompute instead), does not erase W06 learning on opening-only forget or stop-only, and never touches reminders, host notes or unrelated roots. An unbounded/global wildcard forget is not a bulk erase: it records a `*` hold (`forget_global_requires_explicit_targets`) and preserves the existing restrictions, grants and data until the owner names targets. |
| `correct` | Adds a reversible `replace` mapping `previous -> target`; copies only still-valid grants/subscriptions for the corrected purpose (an old `all` grant/subscription is narrowed to that purpose), revokes old authority, invalidates old content/drafts and old derived results through W01 roots, and enqueues recompute work. | Other purposes are not copied or extended; an expired old grant/subscription is not revived; existing independent target grants/subscriptions keep their own evidence, version and expiry. Old restrictions follow the corrected target; a late old result cannot overwrite the replacement. |
| `unresolved` | Creates a scoped hold on the verified risk targets/purpose (or `*` for the stated purpose when the scope is unbounded) and a pending clarification question. | Does not grant anything or create a global wait when a scope is known. |

Aliases are explicit and reversible (`addAlias` / `removeAlias`): synonym
mappings propagate *restrictions and holds* in both directions, but never
grants. Parent/child/sibling propagation is intentionally absent; W06 owns
that relation logic and must not widen permission through it.

## Ordered application

`applyObservationControls(tx, input)` is the W02 integration entry point and
must be called inside W01 `commitObservation.apply`. Controls are applied in
their verified array order; a conflict (two kinds for the same target and
purpose in one event) becomes `conflicting_control_proposals` and applies
none of that group. Every event gets one `control_applied_event` row; a
replayed event is a duplicate and an event whose `input_seq` is older than an
already-applied event is rejected as stale, so a late older observation cannot
overturn a newer decision.

Catalog global aliases (for example `global_all`) and the literal wildcard are
one scope for protective holds. Conflicts, unverified-quote holds, unresolved
targets and amendment holds normalize that scope to `*`; the raw catalog id is
kept only as the source target in the log. A conflict or ambiguity therefore
protects all targets for the affected purpose without blocking an unrelated
purpose. A scoped `*` hold remains in force until explicitly resolved.

`ControlBook.submitResult` is the buffer for results that complete out of
order: a later result waits in `control_pending_result` until every earlier
input has committed, then W01's ordered `commitObservation` applies the
contiguous prefix. `drainPending()` resumes after restart. A late duplicate for
an applied event returns `duplicate` and writes nothing. `ControlBook.observe`
is a small synthetic helper (used by core tests) that registers one event,
marks it `ready`, and commits its verified controls.

`control_log` records `incident_id`, `event_id`, `input_seq`, ordinal,
`action`, `target_id`/`source_target`, `purpose`, `effective_version` (the W03
control revision; W01 `control_revision` is bumped with real state changes),
`result`, `reason`, time and a `forgotten` flag.

## Holds, clarification and questions

- A verified but ambiguous observation (`unresolved`) writes a scoped W01
  `hold` on each verified target/purpose and completes the original
  observation in the same W01 transaction. Unrelated targets and purposes
  stay evaluable; an explicit reminder is independent.
- One clarification per stable ambiguity: the W01 hold's
  `clarification_claimed` flag plus a `control_question` row keyed by the
  original incident/target/purpose. A duplicate request, a reworded message,
  a new question version or a restart cannot reset the claim. A request while
  the owner is closing the conversation is denied (`owner_closing`); asking
  for an immaterial ambiguity is denied (`not_material`).
- If an earlier question for the stable ambiguity already expired or closed, a
  re-mention reuses that stored row instead of inserting the same primary key.
  The stale question is returned as `question_closed` and is never reopened;
  the hold and original permission state remain unchanged.
- A question has an `action` (`close`, `skip` or `clarify`) and `yes`/`no`
  meanings (`apply`, `keep` or `clarify`). `ControlBook.openQuestion` records a
  question Lulu is about to ask (placing its scoped hold and claiming the W01
  clarification). `ControlBook.answerQuestion` validates that the question is
  currently `asked`, not expired, has a literal owner response, and maps only
  the single meaning; "别了" with an unresolved direction (`ambiguous`) keeps
  the local hold and applies nothing. Missing context, an unknown question, an
  invalid/expired choice or a non-literal quote apply nothing. Question expiry
  closes only the reply entry: the hold and all permission state remain.
- A `skip` ambiguity is held on the content key being shown (from the question
  or observation), while the question still records the target/purpose. The
  claim, evaluation and answer therefore share the same hold identity.
- The displayed question, not the reply, binds the answered content. A skip
  `apply` uses `question.contentKey`; a different `contentKey` supplied on the
  answer is ignored (and a missing displayed key stays held). A successful
  `keep`/`apply` releases only active holds for that question's own
  `incidentId`, at its original target and exact hold target, whose reason is
  `clarification_pending` or the question's own reason. This releases both
  W02's target placeholder and W03's skip content hold for an observation
  question, while preserving another incident's hold on the same target, a
  global/unverified hold, or any later protection. Ambiguous, expired,
  invalid, denied or unknown-question answers release nothing.
- No fixed-wait timeout releases a hold. `expires_at` on a pause/stop is
  re-evaluated when that restriction is checked; it does not act on holds.

## Unverified repair

`repairTrustedOriginal` accepts only a trusted original whose text/fingerprint
matches the event's stored `content_fingerprint`; it returns the event to
`ready` for ordered re-observation without clearing any hold. A mismatch
leaves the event `unverified`.

`resolveLostOriginal` requires `scopeShown` and a new explicit owner decision
with literal evidence. It first invalidates old W03 authority across the
provable-loss scope (all active grants and subscriptions), closes the
unverified event without inferring any old instruction, and only then applies
the new decision (if supplied). It is the only W03 path that can release a
global `*`/`all` risk hold for a lost original. Unrelated replies, ordinary
`releaseHold` without `scopeShown`, question expiry and ordinary observation
cannot clear an unverified/global-risk hold. `ControlBook.status()` exposes
unverified events, active holds and pending input counts.
Before any mutation, `resolveLostOriginal` checks that the event is the oldest
unapplied input. Repairing a later event while an earlier input is unresolved
returns `stale`/`earlier_unprocessed`; the later event stays `unverified` and
retryable, and active grants, subscriptions and holds are untouched.

## Integration with W02

`src/observation/controller.ts` continues to write its inert `observation.*`
evidence, derived proposal payload and protective `verified_control:*` /
`unresolved:*` holds for audit and compatibility. In the same
`commitObservation.apply` callback, after those writes, it calls W03 with the
validated controls, unresolved items, amends, verified owner text, program
catalog and optional `contentInstance` / `ambiguity` options. W03's tables are
authoritative for purpose checks. A W02 `verified_control:<kind>` placeholder
is ignored by `evaluate` once a matching W03 control was applied for that
incident; the placeholder remains as audit. The observer still does not open,
research, publish or touch reminders.

## Known boundaries

- W03 does not implement budgets (W04), interests/persona (W06), source
  adapters/research scheduling (W07/W08), reflection (W09), candidate
  selection/opening copy (W10) or channel receipts (W11). It exposes
  `evaluate`, grant/restriction/alias/content APIs and the control log for
  those packages.
- W01's hold/draft tables have no public release or scoped-invalidation API.
  W03 transitions the existing `hold.state` to `released` and invalidates
  linked `draft` rows inside the same transaction using the documented schema
  states; this is the workaround for those two missing W01 helpers, not a W01
  schema change. W12 should decide whether to promote them to W01 methods.
- A `correct`/`forget` that shares an owner event root with another task does
  not revoke that root; it enqueues a recompute for the target instead, so a
  later W09/W12 pass can rebuild the shared root without deleting an unrelated
  task.
- Physical cleanup, backup handling and host notes remain W12; W03 removes
  logical dependent rows and relies on W01 replay marks for non-content replay
  protection.
- No independent review has been performed for this package.

## Delegation, terms and research registration (2.1 / C02–C04)

`ControlBook.delegate` / `applyDelegation` accept only a verified owner
delegation (`purpose` exactly `research` or `opening`): a catalog target or an
event-local slot plus `new_label`, a unique literal owner quote, and a term.
`fixed`/`explicit` requires a literal `time_quote` computed by
`resolveDelegationTime` from the W01 inbox `received_at` and the locked
`scope_state.time_zone`; missing/unparseable/oversize phrases become a local
`held` decision, never `until_cancelled`. `short` with no specified time is
7×24h from that first trusted receipt and is never extended by replay, late
processing or restart. `until_cancelled` requires an owner-literal ongoing
phrase, stores `expires_at = null`, an independent `next_review_at`
(default 30 days) and `basis`. `reviewDelegation` only moves that review date
(continue/downgrade); it never changes expiry, grant version or creates a
right. Unknown term kinds, no direct-request intent, reported speech,
identity mismatch, missing public-research permission and `watch` alone never
create a grant. A fresh delegation never releases a restriction, global stop
or later stop.

The decision key is derived from scope, binding epoch, event id, normalized
target id, purpose and `delegate`; wording, retry and the raw slot are never
part of it. Same key + same meaning returns the original decision without
touching the grant term/version or registration; same key + different meaning
places a local `delegation_conflict` hold and requires a new verified owner
event. Same-event `slot:1`/`slot:2` resolve to event-local `evt.*` targets in
`control_event_slot` (stable on replay, isolated across events, local on
label conflict). Term metadata is stored in `control_grant_term`, leaving the
existing `control_grant` column shape untouched.

`control_decision` has one row per applied/held decision. `control_registration`
is W03's research-only todo (`registration_id, decision_id, target_id,
grant_revision, policy_revision, plan_revision, question_id, state,
claim_epoch, next_due, attempts, reason` plus lease fields; no conversation
text). W08 consumes it atomically:

```ts
book.processRegistration({
  registrationId, holder, claimTtlMs,
  register: (tx, registration) => ({ ok: true, questionId, planRevision }),
});
```

`processRegistration` claims (bounded lease), rechecks scope/binding, decision,
grant revision, expiry, stop/hold/pending-input state, runs `register` and
settles in one W01 transaction; a throw rolls the claim back. Exported
`*InTransaction` helpers allow the same inside an existing transaction.
`claimRegistration` takes over an expired claim with `claim_epoch + 1`;
`settleRegistration` refuses an expired or old epoch;
`requeueRegistration` returns a claimed/blocked/failed row to pending;
`registrations`, `registration`, `registrationForTarget`,
`delegationDecisions` and the read-only `traceTarget` provide owner-query
traceability. Stop withdraws affected registrations (`purpose = all` covers
all purposes; stopping `opening` leaves `research` untouched); forget deletes
them; expiry moves them to `expired`.

`answerQuestion` now also checks optional `expectedVersion`, scope/binding and
`inputSeq`: an answer older than a newer decision for that target/purpose is
`stale`/`answer_overtaken`, an old button is `duplicate`, and only a valid
current answer releases that question's own `unresolved:*`/
`clarification_pending` hold. Question version mismatch no longer re-claims a
pending question.

For lost originals, `previewLostOriginalScope` shows the actual affected
grants/subscriptions/registrations and counts plus a `scopeVersion`.
`resolveLostOriginalScoped` accepts only that exact snapshot, requires an
explicit owner disposition with literal evidence, revokes/stops only the shown
scope, keeps the global-risk hold unless the whole store was shown, and
returns `stale`/`scope_changed` on any change. A bare "继续"/"continue" is
refused for a whole-store scope. The legacy `resolveLostOriginal` still
performs the broad disposition but now also requires an explicit whole-store
phrase and returns `affected` counts. `repairTrustedOriginal` is unchanged.
