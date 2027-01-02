# W08 independent research and multi-question scheduling (C08)

This directory implements the layer-10 research layer: durable questions,
fair cross-day round scheduling, per-claim verification and evidence links,
source reputation metadata, strategy review and strict rejection of late or
revoked results. It is **opt-in**. The preview `Initiative`/`Ledger` path is
unchanged when no research scheduler is injected and `Service` behaves as
before when `ServiceOptions.research` is omitted.

The module owns its tables on the W01 connection and writes only inside
`LayerStore.transaction`. It opens no second connection, no socket, no timer
and no model/provider. Every external read and model call is an injected port;
the host's W07 adapter, W05 compute client and W04 budget remain the authority
for the actual I/O. Import from `core/research/index.ts` (also re-exported by
`core/index.ts`).

## Files

| File | Purpose |
|---|---|
| `schema.ts` | Lazy `research_*` DDL, module version and rule version; W01 schema untouched |
| `types.ts` | C08 vocabulary: subject/plan/question/round/gap/cursor/grant/claim/evidence/reputation/strategy request and result types |
| `support.ts` | Pure helpers: origin-family independence, literal E1 claim matcher, verified later-result filter/weights, priority ordering |
| `book.ts` | `ResearchBook`: registration, authorization, fair cycle, bounded round, claim/evidence writes, reputation, strategy review, close/reopen, invalidation |
| `scopes.ts` | Pure public research catalog: per-question registration plans derived from the verified W03 target and the host's public scope/sources (`buildPublicResearchCatalog`, `createCatalogRegistrationPlan`, `resolveCatalogRegistrationPlan`) |
| `index.ts` | Public exports |

## Tables (all created lazily)

| Table | Contents |
|---|---|
| `research_meta` | Rule version (`c08@2.0`) and module revision |
| `research_subject` | Subject `(kind, ref)` where kind is `owner_watch`, `owner_interest` or `lulu_own`; unique per subject |
| `research_question` | Hypothesis, claims, importance, status, round counter, open round/cursor, excluded hypotheses, gap summary, last progress/reason, next trigger/due, stall/substantive counters, opportunity count, search attempts/last search, priority/saved priority, closed/reopen reason, grant revision/state; C08@2.0 adds `root_question_id`, `parent_id`, `gap_ref`, `change_reason`, `revision`, `merged_into`, `registration_id`, `delegation_decision_id`, `plan_revision`, `plan_digest`, `delegated_grant_version` |
| `research_source_plan` | Public terms, source types, origins, source ids, host-known targets, read/applicable windows, claim domain |
| `research_claim` | Per-claim text/status and the W01 derived-object id/revision |
| `research_gap` | Open/closed gaps with scope, target, claim, reason and round |
| `research_round` | Round number, status/outcome, subject, grant revision, claim ids, source plan, stored plan, cursor before/after, gap, next reason/due, budget refs, progress, item summaries, candidate summaries |
| `research_cursor` | Opaque W07 cursor and its round (resume uses the same round id) |
| `research_document` | Last exact `SourceRecord` per question/article for version comparison (`found` vs `unchanged`); state/version for invalidation |
| `research_evidence_link` | Per question/claim/article link to the W01 evidence revision, origin family, lineage, role applicability, independence, quote, verdict and state |
| `research_finding` | Current/invalid finding summary, claim statuses and version |
| `research_grant` | Grant snapshot: target, revision string, state, reason, expiry, check time |
| `research_strategy_review` | Trigger, stall count, decision, reason, finding, remaining gap, next reason/due |
| `research_source_reputation` / `research_reputation_event` | Trust metadata and one row per verified later result; unique `(source_id, result_id)` |
| `research_invalidation` | Audit of a revocation/forget invalidation (evidence and claim counts) |
| `research_evolution` | C08@2.0 split/merge/pause/resume/finish/revise audit (`root_question_id`, `parent_id`, `gap_ref`, `related_ids_json`, `change_reason`, `revision`) |

`research_document` intentionally keeps the exact normalized record while a
question is open because W07 `compareSourceVersions` needs it for `unchanged`
detection and exact quote checks. It is marked invalid and cleared
(`record_json = '{}'`) on revocation; W12 should physically expire closed
documents and evidence after the design's suggested 30-day post-closure window.

## Public API

```ts
const book = new ResearchBook(store, {
  now, controls,                     // W03 ControlBook
  interests,                         // W06 InterestBook
  sources: (context) => w07Runtime,  // builds SourcePolicy/ SourceRuntime per bounded step
  compute,                           // optional W05 advice port
  model,                             // optional strategy-review advice port
  budget: { timeZone: "Asia/Shanghai" },
  rules: { maxReadsPerRound: 1, supportThreshold: 2 },
});
book.registerQuestion({
  questionId: "Q", subjectKind: "owner_watch", subjectRef: "Q", hypothesis: "…",
  claims: [{ claimRef: "c1", text: "…" }],
  sourcePlan: { terms: ["public term"], origins: ["https://alpha.example.org"], sourceIds: ["source-alpha"],
                targets: [{ canonicalUrl: "https://alpha.example.org/a" }], readWindow: { from, to } },
});
const result = await book.cycle(signal); // one wake: fair, authorized, budgeted steps
book.claims("Q"); book.findings("Q"); book.rounds("Q"); book.gaps("Q", { openOnly: true });
book.strategyReviews("Q"); book.reputation("source-alpha");
book.reopenQuestion("Q", { trigger: "retraction" });
book.recordLaterResults([verifiedRecord]); // reputation only; preferences/no reply never count
book.invalidateQuestion("Q", "owner_forget");
book.processRegistrations({ plan: registrationPlan }); // W03 claim/lease/epoch + atomic W08 insert
book.splitQuestion("Q", { reason: "two claim gaps", children: [...] });
book.mergeQuestions("Q", { questionIds: ["Q2"], reason: "same subject/grant/scope" });
book.pauseQuestion("Q", "owner_paused");
book.resumeQuestion("Q");                  // only after current permission re-check
book.finishQuestion("Q", { reason: "owner_done" });
book.reviseQuestion("Q", { reason: "review_new_evidence", hypothesis: "…" });
book.evolution("Q");

book.revalidateSource(freshRecord); // recheck hook: recompute from fresh identity/qualification
revalidateResearchSource(store, freshRecord); // store-level no-op when no research schema
book.abort(); book.sessionReset();
```

`Initiative` accepts an optional `research` scheduler
(`new Initiative({ ...options, research: book })`) and exposes
`researchCycle(signal)`; `ServiceOptions.research = { scheduler, intervalMinutes }`
schedules a `lulu-research` job independently of preview openings. Without
those explicit options the preview behavior and schedules are untouched.

## W03 registration consumption (C08@2.0 / C04)

W03 owns `control_registration` (lease, `claim_epoch`, attempts, decision,
policy/grant/plan revisions, withdrawal/expiry). W08 never writes that table
directly. `ResearchBook.processRegistrations({ holder?, registrationId?,
target?, now?, claimTtlMs?, plan })` iterates due research todos and calls
W03's `ControlBook.processRegistration` for each one. W03 claims the todo with
a lease, re-checks identity/decision/grant/policy/pending input and terminal
states, then invokes the callback **inside the same W01 SQLite transaction**;
the callback calls `registerQuestion` (a nested savepoint) and W03 settles the
todo as `registered` in that same transaction. A crash anywhere in the
callback rolls back the claim, question and settlement together.

`plan(registration, decision)` is the host hook that maps the verified todo
to a **public** research plan (`hypothesis`, `claims`, `sourcePlan`, optional
`planRevision`). The host builds terms/targets from the public research
catalog, never from private conversation text. W08 rejects a plan whose
public question/claims copy the verified owner quote (`private_owner_text`),
requires at least one public origin and term/target, and keeps the question
`owner_watch` with `subjectRef = grantTarget = registration.targetId`. The
stable question id is `delegationQuestionId(target)` (`q-<digest(scope,
binding,target,"research")>`), so one stable target has one core question
even if a proposal is surfaced twice.

Existing question ids are never treated as equivalent merely because the id
matches. W08 verifies subject/kind/ref, claims, plan digest and
`planRevision`, and the delegated grant snapshot (`delegatedGrantVersion`,
grant target). Mismatch returns `plan_conflict`/`claims_mismatch`/
`subject_mismatch`/`grant_conflict` and W03 records a failed todo without
overwriting the question. If a question was inserted by an earlier
transaction and the todo is still pending, restart finds it and reuses it
only when equivalent (no second question, no new read). A stale claim epoch,
expired lease or old holder cannot settle: that is enforced by W03, and the
W08 callback re-checks identity/scope, decision target/purpose/grant
revision, policy revision, W03 grant/current permission, question activity
and the public plan. Paused questions block a new handoff by rolling the
claim/transaction back (`blocked question_paused`); excluded/expired/
withdrawn/revoked/deleted work never creates a question or calls a source
adapter.

`ResearchBookOptions.registrationPlan` (and optional
`registrationHolder`) wires the same consumption into `cycle()`: after
interrupted-round recovery and before normal scheduling, a wake consumes due
registrations and then schedules any newly authorized questions. Host service
wiring is therefore either:

- call `await book.processRegistrations({ plan, holder: "lulu-host" })` once
  after startup recovery (and periodically), then `await book.cycle(signal)`;
  or
- construct `ResearchBook` with `registrationPlan` and let every
  `book.cycle(signal)` (normally the `lulu-research` job) consume due todos
  first.

`ResearchCycleResult.registrations` reports each handoff outcome
(`registered`/`blocked`/`failed`/`denied`/...). W08 does not extend W03 grant
expiry, review dates or registration state. A new delegation for a target
whose registration is already registered does not create a new question.

## Per-question public plans from the verified catalog (E step 2)

`scopes.ts` is a pure, I/O-free helper for the host's `registrationPlan` hook.
It replaces one global term/origin list with a **public research catalog**:
each W03 catalog target maps to one or more public dimensions (for example the
release-notes and security-advisory dimensions of one project), and each
dimension carries program-authored hypothesis/claims, public terms, curated
origins/source ids/source types, optional host-known article targets, bounded
time windows and a domain.

```ts
import {
  buildPublicResearchCatalog, createCatalogRegistrationPlan, resolveCatalogRegistrationPlan,
} from "./core/research/index.ts";

// Host config -> public catalog. No owner message, profile or private text is
// an input to the catalog.
const catalog = buildPublicResearchCatalog({
  targets: [
    { targetId: "project-alpha-release", label: "Project Alpha release notes", project: "project-alpha" },
    { targetId: "project-alpha-security", label: "Project Alpha security advisories", project: "project-alpha" },
  ],
  publicScope: effective.query.publicScope,       // configured public terms
  sources: c.publicSources ?? [],                 // curated public origins/topics
});
const registrationPlan = createCatalogRegistrationPlan(catalog);
```

* **Bounded by the existing permission catalog.** Every dimension term must be
  in `catalog.allowedTerms` (the configured public scope), every origin/source
  id/type must be in the curated public-source registry, host-known targets
  must stay on those origins and windows must fit the host's outer window.
  Anything else resolves to `ok:false` (for example
  `term_not_in_public_scope`, `origin_not_in_public_scope`,
  `target_origin_not_in_scope`, `read_window_out_of_scope` or
  `empty_public_scope`). The hook returns `null` for those, so
  `processRegistrations` leaves the todo `blocked`/`plan_unavailable`: no
  question, no grant change and no source I/O.
* **Ambiguity is not guessed.** A target absent from the catalog is
  `target_not_in_catalog`. With several dimensions on one target the resolver
  needs a pinned `registration.planRevision` matching one public dimension id,
  or a verified `source_quote` that names exactly one public `selectors` alias;
  otherwise it returns `dimension_ambiguous`/`dimension_unknown`. The owner
  quote is used only to choose; it is never emitted.
* **No private text becomes a query.** A term, label, hypothesis or claim that
  repeats (or is contained in) a verified owner delegation snippet
  (`quoteSpan`, `timeQuote`, `sourceQuote`, `basis`) resolves to
  `private_owner_text` even if it was listed in the catalog. The W08
  `#prepareRegistrationPlan` check and W07 `SourcePolicy` remain as
  defense-in-depth.
* **Plan != fact.** The catalog only produces `ResearchRegistrationPlan`
  (hypothesis, public claims, source plan). Search hits, documents, quotes and
  evidence are discovered later and stored separately; `book.evidence()` /
  `book.findings()` are empty until a verified source step runs.
* **Derivation from existing config.** `buildPublicResearchCatalog` assigns a
  public term/source to the target whose public token (target id, label or
  project, with hyphen/space equivalence) is the unique most specific match.
  A term/source matching two targets equally (for example a bare shared
  project name) is dropped, never sent to both; targets can alternatively
  supply explicit `dimensions` with their own selectors.
* Stable `planRevision` is the pinned registration revision, or
  `public-<digest(target, dimension, claims, terms, origins, targets)>`.
  Two dimensions of one project therefore yield distinct stable plan
  revisions/digests and question ids `delegationQuestionId(target)`.

Host wiring (E-host): in `index.ts`, build the catalog from
`effective.query.publicScope`, `c.publicSources` and the curated W03 target
ids, then pass `createCatalogRegistrationPlan(catalog)` where
`hostRegistrationPlan(...)` is used today. `src/service.ts` already consumes
`scheduler.registrationPlan` at startup; no W08 table/schema change is
required.

## Question evolution (C08@2.0, decision 05)

Every question has `rootQuestionId`, optional `parentId`, `gapRef`,
`changeReason` and `revision`. Normal questions are their own root at
revision 1. Evolution is opt-in and never changes the W03 grant.

- **Split** (`splitQuestion`): triggered by evidence gaps / next cost. The
  caller supplies one child per `gapRef`; `(root_question_id, gap_ref)` is
  unique (a duplicate returns `duplicate_split`, a repeated gap in one call
  returns `duplicate_split_gap`). Children must use the parent's subject and
  grant target, have a strict subset of the parent's claims, a source plan
  that only narrows terms/origins/source ids/source types/targets/windows
  and domain, and cannot turn on `singleSourceOk`. `parentId` links are
  checked against ancestors (`cycle` denied); existing ids cannot be
  re-parented. The parent becomes `superseded` (not scheduled) and its
  findings are invalidated; current source documents/evidence are copied to
  each child and claim support is recomputed under the child's W01 subject.
  All children retain the same `rootQuestionId`, so one root gets at most one
  external scheduler step per wake: their budget and fairness opportunity is
  shared, never multiplied by creating questions. The global W04
  `external_read` cap is unchanged.
- **Merge** (`mergeQuestions`): only questions with the same subject kind/ref
  and grant target and a non-empty evidence-scope intersection can merge.
  Plans are intersected (terms/source types/origins/source ids/targets, both
  windows), never unioned; disjoint origins or no common term/target is
  `evidence_scope_incompatible`. Identical claim refs must have identical
  text (`claim_conflict`). The primary keeps the union of claims, takes a new
  revision, copies current source records from every member, recomputes
  support/findings and records the merge in `research_evolution` with the old
  ids. Absorbed questions become `superseded`, `mergedInto = primary`, their
  open rounds/cursors are cancelled and stale findings invalidated. Old rows
  and ids remain traceable; the merged plan can never be broader than any
  member. Similar titles alone never satisfy the subject/grant/scope checks.
- **Pause** (`pauseQuestion`, or strategy review's pause decision): status
  `paused`, no further scheduling. A paused stable question causes
  `processRegistrations` to skip/rollback a new handoff (`question_paused`).
  In-flight rounds are rejected at finalize. `resumeQuestion` re-runs the
  current W03/W06 authorization and denies (stays paused) on a revoked or
  expired grant; it never revives a cancelled task, never calls
  `reviewDelegation` and never renews a right.
- **Finish** (`finishQuestion`, or an automatic all-resolved finish): status
  `closed`, open gaps closed, cursor cleared, any open round revoked, any
  still-pending/claimed W03 todo for the same target withdrawn (pending
  handoff cannot proceed), and late finalize results are rejected with no
  evidence/finding content. A closed or superseded question cannot be
  resumed or revised.
- **Revise** (`reviseQuestion`): a new version of the same core question at a
  normal review (`revision + 1`, `changeReason`). The current grant/subject
  permission is re-checked; claims and the public plan may only narrow. It
  never changes `expiresAt`, grant version, `nextReviewAt` or W03 review
  dates, so an ongoing delegation can evolve at a review while an expired or
  cancelled one is denied. W03 `reviewDelegation` remains the only place a
  review date moves.

W09 `ResearchReflectionPort` advice remains a proposal: it can suggest a
strategy decision only among existing allowed decisions and never calls
split/merge/revise, creates a registration/todo, or grants permission. The
same is true of W05 model/compute advice.

## Authorization (W03 + W06, never opening conditions)

Every step, model call and re-check asks the host's current state:

- `controls.evaluate({ target: grantTarget, purpose: "research", now })` must
  allow. A missing/expired/revoked grant, a stop/pause restriction, a scoped
  hold, a skipped/invalidated content instance or a pending/unverified input
  all deny; reasons are preserved (`grant_missing`, `grant_expired`,
  `restricted:stop`, `pending_input`, …). No grant means zero adapter/model
  calls.
- `owner_watch` also needs an active W03 `watch`/`followup` subscription for
  the target (any managed purpose, unexpired). The subscription marks the
  subject as still explicitly watched; research permission itself still comes
  from the purpose matrix above. Stopping an opening watch does not by itself
  revoke an independent research grant; stopping research does.
- `owner_interest` must still be a current W06 owner interest (including
  tentative); `lulu_own` must still be a current `lulu_idea`. Lulu's own topic
  never borrows an owner grant even when labels match.
- The question's own `readWindow` must contain `now`; the source plan must
  have a public term or a host-known target. An out-of-window/empty plan is a
  wait/refusal, not a grant denial. **Preview quiet hours, busy/idle state and
  opening quota are never consulted by research.**
- The grant revision string (`grant:<grant version>:<target>:c<control revision>`)
  is snapshotted on the question/round and persisted in `research_grant`. A
  changed revision discards an old W07 cursor rather than resuming it.

## Rounds, states, gaps and fairness

- `cycle` first recovers interrupted `started` rounds as `interrupted` (no
  replay), sweeps questions whose previously valid permission is now denied
  (invalidating old evidence, including closed/paused questions while
  preserving their status), then considers due questions. It never starts a
  round for an unauthorized or not-due question.
- A question gets **one bounded step per wake** (`maxQuestionsPerWake`
  default 8). Local planning prefers a feasible public search, then pending
  host-known targets (never-read or open-gap targets). When a search has
  already run, the same public query is refreshed only after
  `searchRefreshMs` (default one day); otherwise the question waits/pauses
  through strategy review. W05 `research.plan` advice can choose among
  feasible search/read actions, but cannot authorize, bypass a grant, invent a
  target or force a stop; when the worker is unavailable/invalid the
  deterministic TS planner is the fallback.
- The W07 plan carries the stored cursor with the **same round id** for
  resumption and a fresh `invocationId` job id per step so W04 step keys
  never replay. A completed round is not repeated merely because the process
  restarted: its `nextDue` is in the future and the finding is durable.
- Per-article outcomes are taken from W07: `found`, `unchanged`, `no_match`,
  `incomplete`, `source_error`, `revoked`. A partial result accepts any
  `found` article it already returned, saves the remaining cursor and gaps,
  and does not count as a completed no-progress round. `source_error` does not
  erase another question's or another article's success; `unchanged` does not
  hide a later new article; `no_match` is not a failure and is not treated as
  a global absence of change. `revoked` (any item, gap or search) discards all
  content from the step and invalidates old evidence.
- Scheduling order: never-opportuned due questions first, then
  `importance × gaps × progress − estimated next cost` (`priority_value`),
  then next due and id. Every due authorized question gets a step in the same
  wake while external budget remains, so a repeatedly failing/unchanged A
  cannot starve B. When the external allowance is exhausted, every remaining
  due question gets `saved_priority`/`saved_reason` and a next due at the W04
  quota-day end; tomorrow re-authorizes and re-verifies the grant/version
  before any access. No tomorrow budget is borrowed.
- C08@2.0 derived children share their root's fairness slot: within one wake
  at most one member of a `rootQuestionId` group takes an external step (the
  sibling stays due for a later wake), while independent roots keep their
  own steps. W04's daily external-read limit is global and unaffected by
  splitting or merging.
- Every source operation is wrapped by the host's W07 `budgetSourceMeter` /
  W04 `external_read` reservation before adapter I/O; every actual strategy
  model call reserves and starts `research_model` before the call and settles
  exactly once afterwards. An empty queue, an unauthorized question, a pure
  local reorder or a deterministic step issues no model call. Research never
  consumes `opening_model` or `opening_attempt` and never calls the opening
  `decide`/`publish` path; findings can exist with zero openings.

## Per-claim verification, evidence and reputation

- Only `found` records whose origin family is known and lineage is not
  `unknown`, and whose role applies (an `official` role only inside its
  declared `roleScope`/question domain), create W01 evidence
  (`rootType: research_source`, purpose `research`, subject = question id,
  fact = claim ref, root version = exact source version, quote =
  locatable quote, expiry = now + 30 days suggested). Unknown origins and
  out-of-scope officials add no vote.
- Evidence is deduplicated per question/claim/article link. A later exact
  version supersedes the old W01 evidence revision; a changed version that no
  longer matches a claim revokes the old evidence; a changed/removed cited
  quote makes the old draft evidence unusable. `unchanged` adds no new
  evidence.
- Missing identity evidence fails closed: a record needs a non-empty source id,
  a known publisher and role, a non-empty origin family and non-unknown
  lineage; an `official` role also needs a non-empty duty scope. A fresh
  recheck with the same body version but a changed publisher/role/scope,
  origin family, lineage or provenance is still revalidated. `revalidateSource`
  recomputes affected claims, links, W01 evidence and the current finding
  (including a non-assertive `unknown` finding) instead of retaining old
  affirmative support.
- Claim status is recomputed from **current** W01 evidence: `refute` if any
  independent refute, `support` if independent families ≥ threshold (default
  2, or 1 when `singleSourceOk`), `partial` with one, otherwise `unknown`.
  Reposts in one origin family count once; adding URLs does not add support.
- W01 support groups back each claim derived object (`type: research_claim`):
  pairs of independent families for joint support, single-member groups for
  partial/refute, `singleSourceOk`, or an applicable official. A W01 revocation
  of a member invalidates the dependent claim; the next rebuild uses only
  remaining current evidence. In-flight revocation uses W01 `revoke` on the
  affected evidence (and W03 controls), never resurrects old revisions.
- Source reputation is updated **only** from W07 `laterResults` with
  `verified: true` and an evidence-like kind. `preference`, `preference_shift`,
  `no_reply`, `no_response`, `silence`, `unanswered`, `repost`, `repost_count`,
  `popularity`, `view_count` are ignored even if marked verified. The modest
  score is `clamp(0.5 + 0.1 × Σ weights, 0, 1)` with confirmation/replication
  +1, correction/errata −1 and retraction −3; a source with no verified result
  has `score: null` (unknown). Invalidating a question marks its reputation
  events invalid and recomputes the score from the remaining events.
  This is a deliberate minimal helper, not a claim of Solvi parity.

## Strategy review, closure and reopening

- A completed round with no new independent support family and no strong
  counter-evidence increments `stall_count`; two consecutive such rounds
  trigger a strategy review (`two_stalled`). Strong counter-evidence triggers
  it immediately (`counter_evidence`). A round with new independent support
  resets the stall count. `unchanged`, `no_match`, source errors and repeated
  same-family reposts are not progress.
- A review records `trigger`, `stall_count`, `decision`
  (`change_tool`/`change_source`/`change_hypothesis`/`wait`/`finish`/`pause`),
  `reason`, `finding`, `remaining_gap`, `next_reason` and `next_due`. The
  deterministic choice uses pending feasible targets, the public-query refresh
  window and open claims; a host-provided model may propose a decision only
  among those and only when a feasible authorized plan exists. A model's
  "finish" or "change" advice can never bypass a revoked grant. With no
  feasible next step the question is `paused` and is not read automatically; a
  paused/waiting question is still re-authorized on any later wake. There is
  no automatic third round after two stalled rounds without a recorded review.
- All claims `support`/`refute` → `finish`, a finding is stored, and the
  question closes. Findings can exist with zero publications or opening budget.
- A closed topic is reopened only for a still-current explicit owner `watch`
  plus a valid research grant with trigger `errata`, `retraction` or
  `counter_evidence`. `reopenQuestion` and verified negative later results use
  the same check; Lulu's own and owner-interest subjects never reopen, and an
  expired/missing grant denies with its reason. Excluded hypotheses remain
  excluded across reopen.

## Revocation, forgetting, late results and cost

When a grant/subject/permission changes during a read or model call, the
source runtime's in-flight check returns `revoked` and/or the finalize
transaction re-authorizes under the current clock. Then:

1. the round is marked `revoked`, its cursor is discarded and no content from
   the late result is written (no document/evidence/claim/finding/candidate);
2. every current evidence revision of that question is revoked through W01
   `revoke` (support groups propagate to dependent claim derived objects),
   links/docs/findings are marked invalid, document content is cleared and
   open gaps are closed;
3. W03 controls already withdrew grants/restrictions; a `correct` target
   changes the target and old results stay invalid; a `forget` leaves old
   evidence and derived objects unreadable and unrebuildable from old data;
4. W04 cost is settled once by the already-started meter/budget entry (late
   model advice is settled `stale` and discarded); the same round/model step
   is never replayed. Reputation events tied to the question are invalidated
   and recomputed. The question stays waiting for a future fresh
   authorization; no old cursor is resumed under a new grant revision.
- A closed or paused question is not resurrected by the sweep: it keeps its
  status, but a still-valid grant snapshot that is later revoked/expired
  invalidates its current evidence, claims and finding and records
  `grant_state = revoked`. A still-valid closed question is left untouched;
  subsequent sweeps/replays do not repeat the invalidation.

## Integration map

- **W01**: `LayerStore.transaction`, `recordContribution`, `addDerived`
  support groups, `revoke`, `currentEvidenceByKey`, `currentDerived`; own
  lazy tables; never edits `core/store/**`.
- **W03**: `ControlBook.evaluate`/`subscriptions`/`grant` state is the
  authority; watch/stops/correct/forget revoke or change grants before W08
  reads; W08 only reads W03 and calls W01 revoke on its own evidence.
  `processRegistrations` consumes W03 `control_registration` todos via
  `processRegistration` (lease/epoch/terminal state owned by W03) and
  inserts/verifies the W08 question in the callback transaction. W08 never
  writes W03 tables or duplicates its grant terms; `finishQuestion` withdraws
  an outstanding todo through W03's registration helpers.
- **W04**: `ensureBudget` at start; `usage` for remaining external/model
  budget and quota day; `reserve/start/settle` for each strategy model call;
  source operations use the host's `budgetSourceMeter` (external_read); quota
  day boundaries come from W04's calendar (`endsAt`).
- **W05**: `ResearchComputePort` wraps `ComputeClient` or `fallbackCompute`.
  `research.plan` is consulted as advice (see above); `evidence.review` and
  `experience.reduce` are accepted by the port for hosts/W09 but W08 does not
  make authoritative claim verdicts or experience changes from them. No model
  extraction is commissioned in Python.
- **W06**: `currentInterests({subject: "owner", includeTentative: true})` and
  `currentOwnIdeas` are current-subject checks; W06 never grants research and
  W08 never writes W06 facts.
- **W07**: the host provider builds a `SourcePolicy` with
  `controlBookGrant(controls)` and the question's allowed terms/types/origins/
  ids/targets/windows, then runs `SourceRuntime.check(plan, signal)` with
  `budgetSourceMeter(store, ...)` and a fresh `invocationId` job id. W08
  consumes the C08 group result (items, cursor, gap, refusals, candidates,
  budgetRefs). W07's `researchWithSources` wrapper is not used directly because
  W08 needs the per-question policy and cursor/round identity; the same
  `SourceRuntime.check` contract is used.
- **W09/W10/W11/W12**: findings/claims/evidence are readable without opening
  authority; W09 owns experience reduction; W10 owns candidate competition;
  W11 owns publication and final re-read; W12 owns config, physical cleanup
  and query.

## Acceptance fixtures (E1)

`core/test/cycle.test.ts` contains the W08 cases (fixed clock, temporary W01
SQLite, synthetic W03/W04/W06 state and local W07 adapter; zero network/model/
provider/channel calls):

- IR-01.a: 23:00 authorized night search/read finds B, persists finding across
  restart, never uses opening model/attempt; IR-01.b: exhausted opening quota
  still researches; closed night window and missing grant make zero external
  calls with reasons.
- IR-02.c: same-name Lulu topic cannot use the owner's grant; owner-only grant
  reads only its source; out-of-scope source stays a candidate.
- IR-04.a: Q source error does not block U in the same wake; restart resumes
  Q's gap/cursor/last reason; old failure is not progress. IR-04.c: one step
  left, one question starts and the other saved priority/reason is kept;
  next day re-authorizes; revoked variant is not accessed.
- IR-05.a: stop/correct/forget during read: no late content write/publish, one
  settled cost per read, old evidence/derived/findings unreadable, no replay.
- P06.c: two no-progress repost rounds trigger review; strong counter-evidence
  triggers early; no feasible next step pauses; closed topics reopen only for
  current watch + valid grant; a verified retraction reopens; preferences and
  unverified results never count for reputation; same-family/unknown/
  out-of-scope-official evidence adds no independent support.
- Budget/model: `research_model` is reserved/started before a model call and
  discarded on in-flight revocation; W05 `research.plan` advice chooses only
  among feasible actions; the TS fallback runs when Python is unavailable.
- C08@2.0 registration/evolution (`core/test/research-c.test.ts`,
  `core/test/cycle-c.test.ts`): X01/X03 one question per valid delegation,
  opening-only never registers, Lulu-own cannot borrow an owner grant, dual
  proposals dedupe, orphan/equivalent question reuse, same-id different
  plan rejected, restart epoch takeover/old holder denied, late withdrawal
  before/after handoff, split by two gaps with unique root+gap/acyclic/
  narrowing, merge intersection with subject/grant/evidence-scope/claim
  checks and old-id traceability, pause/resume reauth, finish closing todos
  and rejecting in-flight results, W09 advice-only; X07 root-fairness and
  unchanged daily budget; X05 fixed expiry, ongoing review/downgrade,
  cancellation and unchanged inferred-retention expiry.

`core/test/research-prb03.test.ts` adds the PRB-03 W08 protections: closed
question revocation/expiry invalidation with preserved status and idempotent
replay, same-body official-duty/provenance revalidation through W07
`unchanged` records, direct `revalidateSource`, and missing-identity rejection.

## Known boundaries / E2 pending (W13)

- Only E1 synthetic evidence is implemented here. Real source adapters,
  provider models, host scheduler, OS isolation, actual SQLite concurrency,
  real channels/devices and personal data are not exercised; E2 integrated
  gateway/queue/recovery evidence remains W13 pending.
- `research_document` retains exact normalized records for open-question
  version comparison; W12 must expire/delete them after closure and enforce
  the retention window physically. W08 marks them invalid/unreadable on
  revocation.
- W04 budget metering is cooperative for source I/O: the host provider must
  use `budgetSourceMeter`/`SourceRuntime`; bypassing W07 can bypass it.
  Strategy model calls use W04 directly and do settle on failure/revocation.
- This PRB-03 candidate includes the W08 side of the later F-source fix
  (`revalidateResearchSource`, qualification recomputation and fail-closed
  identity checks). It does not include the later W07 source-version/W11
  publication changes from that branch: the current W07 adapter still
  classifies a same-body qualification change as `unchanged` (W08 detects and
  revalidates it from the returned fresh record), and W11 publication is still
  outside this batch. Wiring W11's pre-send recheck to
  `revalidateResearchSource` remains a specific follow-up gap.
- A crashed `started` round is marked `interrupted` and never replayed; the
  host still owns W04 `recoverStarted` reconciliation of started budget
  entries at startup.
- The claim matcher (`matchClaimVerdict`) is a deterministic E1 fixture
  helper, not semantic NLI. Real verification quality is W14/E3; the
  `ResearchModelPort` currently advises strategy review only.
- `ResearchComputePort` accepts `research.plan`, `evidence.review` and
  `experience.reduce`, but W08 consults `research.plan` only; experience
  reduction is W09's ownership and evidence review is not authoritative.
- No independent review has been performed for W08; this is a self-check.
- C08@2.0 consumes W03 registration todos but W02's host wiring (main tool +
  observer v2, service startup/periodic invocation, `ServiceOptions`) is not
  changed by this locked workstream. The host must supply a verified public
  `registrationPlan` and call `processRegistrations` or set
  `ResearchBookOptions.registrationPlan`. W12 migration must include the new
  W08 `research_evolution` table and the new `research_question` columns in
  its W08 ownership copy list; this branch only changes `core/research/**`.
- Split/merge/revise audit is E1 synthetic only; W10 candidate competition
  and W11 publication are expected to consume only current authorized
  findings, and W09 reflection/W05 advice cannot create tasks or grants.
