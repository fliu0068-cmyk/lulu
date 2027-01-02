# W06 interests, persona and cross-session learning

This module implements C07 and the D01/D02 rules on top of the W01
single-writer SQLite store. It owns its own tables, created lazily inside the
caller's transaction. It never alters W01's schema, the preview `Ledger`, or
the W03/W04/W05 tables.

## Tables

| Table | Purpose |
| --- | --- |
| `interest_meta` | Module revision and the latest rule version. |
| `interest_topic` | Subject (`owner` or `lulu`), stable topic id, canonical label, origin. The unique key is `(subject, label_key)`, so the same label under two subjects is always two topics. |
| `interest_relation` | Reversible `synonym`, `parent`, `child` and `sibling` relations. A split marks the row `revoked` and keeps the original mapping. |
| `interest_state` | Current `tentative`, `active`, `fading` or `archived` stage, `confirmed`, confidence, distinct-date support count, support root ids and dates, last independent time, review time, rule version and row version. |
| `interest_contribution` | One row per `(root_type, root_id, purpose, subject, fact_id)`. It points at the W01 `evidence_use` row, records `owner` or `clue` attribution, the signal, the local date, the evidence expiry and the trial-statistic expiry. |
| `interest_experience` | Reversible experience groups for structured owner associations: stable experience id, topic, basis root/date, `current`/`merged`/`invalid` state and optional merge target. Candidate reads expose only opaque ids, label, date and merge state. |
| `interest_delegation` | Explicit delegated retention: id, subject, purpose, `end_at`, state (`active`, `ended`, `revoked`). |
| `interest_feedback` | One row per root, subject, target and axis (`content`, `style`, `timing`, `frequency`, `accuracy`), with the value and separate evidence/statistic expiries. |
| `lulu_idea` | Lulu's own ideas: `origin`, `novelty`, `support`, `expires_at`, state. Never an owner fact. |

## Contributions and lifecycle

- `InterestBook.ingest(tx, input)` is the W06 entry used inside W02's B
  transaction. It accepts only proposals W02 already verified (unique literal
  owner quote, valid label/signal/axis/value).
- Each counted interest or feedback use writes its own W01 evidence under an
  `interest.*` or `feedback.*` purpose. W02's inert `observation.*` evidence
  and derived proposals stay untouched for audit.
- Contribution identity includes the root event, purpose, subject and fact.
  Unstructured legacy inputs keep one contribution per event/topic. A
  structured owner proposal may specify `experience` with `mode` `new`,
  `continue`, `merge` or `split`. `new` gets a deterministic experience id and
  its own fact id, so one message may report two different same-topic
  practices. `continue` joins only a program-supplied candidate that belongs
  to the same owner/topic and still has usable support, and inherits that
  experience's basis date. Unknown/model-invented refs are held with no
  counted contribution. `merge`/`split` are explicit corrections of two
  candidate experiences: merge re-dates the mistaken group to the target's
  basis date and preserves the merged row for a later split; split restores
  the original basis date and recalculates the topic. A quoted friend or
  assistant remains a clue and never creates/joins the owner's experience.
- A clue is kept in `interest_contribution` with `attribution='clue'` and
  `counted=0`; it is readable through `clues()` but is never owner support.
  Third-party and assistant markers in the quoted owner span produce clues.
  A clue is only returned while its own excerpt is still valid; it never
  becomes a count even before expiry.
- Experience independence is decided before dates. Support count and promotion
  use **distinct local dates of independent experiences**, not turn or message
  count. A continuation/supplement shares the original experience's basis
  date even when it arrives after midnight; a new practice or separate
  learning goal gets a new experience/date. One deep conversation, same-day
  repeated questions and two same-day practices still contribute only one
  promotion date. Inferred promotion needs
  two distinct dates inside the trial window and at least one qualifying
  re-mention, practice or explicit statement. The defaults are a 30-day trial
  window and a 30-day feedback window.
- `signal: "explicit"` with a long-term owner phrase sets `confirmed=1` and
  the stage `active`. Confirmed learning does not decay with inferred
  statistics.
- A topic with no valid counted support exits to `archived`; a previously
  active topic that falls below the promotion threshold while it still has a
  valid contribution is `fading`. Neither `fading` nor `archived` is returned
  by the default current-interest read.
- Revocation/forgetting or session reset invalidates the affected W06
  contributions and experiences; evaluation and the candidate read use what
  remains current, so old basis/merged rows are not revived by replay.

## Retention (D02)

- Inferred and explicit interest evidence, and raw feedback evidence, expire
  at `received_at + evidenceRetentionMs`. `received_at` comes from the
  authoritative `inbound_event` row (the first trusted receipt), not from the
  processing time. The configured evidence retention may be shorter, never
  longer than 7 days.
- The W06 excerpt read (`readExcerpt`, `interestDetail`) checks `now` and
  denies at `now >= expires_at` immediately, even before a sweep. The sweep
  marks W06 evidence rows `expired`; physical deletion remains W12's job.
- Trial support statistics and raw feedback statistics keep their own
  non-text window (`stat_expires_at`). A sweep expires them and recalculates;
  `recalculate(now)` also recalculates deterministically. Neither replay,
  merge, recompute, query nor reset changes an existing expiry.
  Feedback aggregates count distinct local dates for each target/axis/value,
  so repeated same-day feedback is one experience; their root ids stay
  traceable.
- A delegated use has its own W01 evidence purpose and expires at the
  delegation's `end_at` or at early revocation. Replay cannot extend a
  delegation, and adding a delegated use for the same root never changes the
  inferred use's 7-day expiry. A shared root can therefore keep one short
  inferred use and one independent delegated use.
- `sweepExpired(now)` is idempotent and returns counts. `status()` and
  `contributions()` / `feedbackContributions()` expose what W12 needs for
  physical cleanup.

## Relations (P03.c)

- `mergeSynonyms({primaryTopicId, aliasTopicId})` stores a synonym relation
  from alias to primary and adds the same reversible mapping to W03's
  `control_target_map` as an `alias`. W03 expands only restrictions across
  aliases; grants do not propagate.
- `splitSynonym` marks the W06 relation `revoked` (keeping the original row)
  and removes the W03 alias. Before removal it copies every active restriction
  that covered the merged group to each member that lacks it. A stop or pause
  issued while merged therefore still covers the former alias after split.
- `parent`, `child` and `sibling` rows are used only by `recall()`. They never
  touch W03 mappings, subscriptions, grants, stops or deletes. A parent
  research grant does not cover a child or sibling.
- Subject isolation is enforced in the application: topics of two subjects
  cannot be related or merged, and Lulu ideas never write owner rows.

## Reset and new binding (D01)

`readPersonalization({mode})` is a read-only whitelist:

- `live`: active owner interests, Lulu growth (valid own ideas) and aggregated
  feedback counts. No clues, raw quotes or authority.
- `reset`: only confirmed owner interests and valid Lulu growth. Feedback,
  tentative/fading/archived guesses, clues and delegations are excluded.
- `new_binding`: only the fixed Lulu voice from `src/expression.ts`; no
  personal material.

`resetInterestSession(store, sessionEpoch)` (and `applyInterestSessionReset(tx)`)
runs `beginSession` and the reset in one W01 transaction. It:

- archives unconfirmed owner topics and invalidates their contributions,
  clues, raw feedback and active delegations;
- invalidates the interest/feedback `evidence_use` rows through the W01
  `tx.revoke({targetType:"evidence", ...})` API in the same transaction, not
  with a direct UPDATE. Each evidence row is targeted individually rather than
  its `evidence_root`, because one root can also carry confirmed-interest
  evidence, the other purpose of a shared interest, W02 observation evidence
  or feedback with its own lifetime/whitelist semantics. W01 therefore
  invalidates derived objects that depend on those rows (for example W09
  reflection experiences) through the support graph, records the revocation
  replay mark, and enqueues cleanup/recompute `pending_task` rows for W12.
  `revokeDelegation` uses the same W01 path for the delegated evidence row and
  leaves the independent inferred use of the shared root current;
- keeps confirmed interests, Lulu growth/own ideas, and all non-personal
  W03 controls (stop/pause restrictions, holds, questions, skip/anti-repeat
  markers and replay marks);
- revokes W03 active positive grants and stops active subscriptions, because
  D01 says old positive action permissions do not transfer;
- closes pending/asked clarification questions, rejects buffered old results
  and invalidates current W03 content instances, because pending choices,
  late replies and unsent drafts do not transfer (the holds and anti-repeat
  markers themselves stay active);
- leaves W01 drafts invalidated by `beginSession` and never touches W04
  budget/counters.

The exposed read never returns action authority (`authority: null`) and never
calls a grant or control API. W03/W10/W11 remain responsible for every
positive permission check.

## Public API for W08/W09/W10/W12

`InterestBook` is constructed with a W01 `LayerStore` and optional
`{ now, rules, timeZone }`. The defaults are `c07@1.0`, 7-day evidence
retention, 30-day trial/feedback windows and two promotion dates. An invalid
configuration throws; evidence retention above 7 days is rejected.

Reads:

- `currentInterests({subject, now, includeTentative, includeFading})`
- `interestDetail({topicId, now})` (support rows with bounded excerpts)
- `recall({topicId, subject})`
- `feedbackSummary({subject, target, now})`
- `currentOwnIdeas({now})`
- `clues({subject, now})`
- `readExcerpt({evidenceId, now})`

Writes (transactional):

- `ingest(tx, input)` / `recordObservation(input)`
- `ensureTopic`, `addRelation`, `mergeSynonyms`, `splitSynonym`, `removeRelation`
- `recordOwnIdea`, `registerDelegation`, `recordDelegatedInterest`,
  `revokeDelegation`
- `recalculate`, `sweepExpired`, `resetInterestSession`

W02 integration: `src/observation/controller.ts` calls
`ingestInterestObservation(tx, {eventId, text, interests, feedback})` inside
the existing `commitObservation.apply` callback, after W02's inert evidence
and W03's controls. It runs in the same B transaction. A corrupt interest or
feedback item is already dropped by W02; W06 adds no authority and no
unverified root.

W05's optional `interest.reduce` result is advice only. W06's lifecycle is a
pure TypeScript calculation and never imports Python or the compute client.

## Expression context

`src/expression.ts` adds `safeExpressionContext` for W08/W10 prompt
construction. It accepts only already-scoped, bounded values: the fixed Lulu
voice, confirmed active owner interest labels, Lulu growth labels and
non-personal feedback counts. It ignores the preview persona's manual
`interests`, raw quotes, messages and model prose. Reset drops feedback; a new
binding drops all profile-specific values. The existing preview helpers are
unchanged.

## Known boundaries

- W06 stores no research conclusions, reflection experience, candidates or
  messages. Those remain W08/W09/W10/W11. The reset whitelist has W06
  categories only; W08/W09 must expose their own still-valid conclusions and
  stable experience.
- W06 does not physically delete rows. W12 owns cleanup and backup handling.
- W06 reset and delegation revocation write W01 cleanup/recompute pending
  tasks; W12 still owns the worker that claims/completes them and reconciles
  future W09 state.
- W03 whole-item `forget` in the `all` or `learning` scope invalidates only
  that target's current W06 feedback/interest rows and their evidence through
  W01; a shared root is not revoked while another target or independent W06
  fact still uses it. Durable `forget:feedback:<target>` and
  `forget:interest:<topicId>` replay marks stop an old queued observation
  (received before the forget) from recreating that evidence after a restart;
  a genuinely newer explicit statement remains learnable. Opening-only forget
  leaves learning feedback, and stop-only controls never erase W06 learning.
- W03 positive grants are revoked by the reset helper through its public
  table state because W03 currently has no reset API. The W03 files were not
  modified. If W03 later adds its own reset semantics, the two must stay
  aligned.
- The W06 synonym split materializes restriction rows into W03's
  `control_restriction` table because W03 has no "copy restriction" API. It
  bumps W03's control revision; W03 files were not modified.
- Feedback is stored per axis and value for analysis; response-status learning
  for openings and timing acceptance for W10 remain downstream work.
- Tests are E1: temporary SQLite, fixed clock, synthetic identities and
  scripted model. No real model, network, WeChat or personal data is used.
