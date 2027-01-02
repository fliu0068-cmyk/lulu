# W09 reflection, attribution and retirement (C09)

This directory implements the layer-10 reflection layer: comparable experience
records, trials, tool/action attribution, withdrawal recompute and bounded
strategy suggestions. It runs on the W01 single-writer SQLite connection and
writes only inside `LayerStore.transaction`. It opens no second connection, no
socket, no timer and no model/provider by itself. Model calls go through an
injected port and W04 `research_model` metering; W05 compute advice is accepted
only as non-authoritative advice.

Reflection has **no** path to send, remind, schedule, bind, change a grant or
create an opening. Strategy suggestions are durable proposals; W08 and W10
remain the actors and re-check current permissions before every effect.

Import from `core/reflection/index.ts` (also re-exported by `core/index.ts`).

## Files

| File | Purpose |
|---|---|
| `schema.ts` | Lazy `reflection_*` DDL, module/schema versions; W01 schema untouched |
| `types.ts` | C09 vocabulary: experience, applicability, trajectory, trials, strategy suggestions, compute/model ports |
| `support.ts` | Pure helpers: conditions, trigger priority, stage thresholds, gap attribution, compute outcome mapping |
| `book.ts` | `ReflectionBook`: declaration, trials, attribution, reads/apply, reconciliation, strategy review, compute advice |
| `recompute.ts` | `ReflectionRecomputeDriver` / `runReflectionRecompute`: consume W01 `pending_task` recompute rows, reconcile each experience, settle done/blocked; ownership matcher `isReflectionRecomputeTask` |
| `adapter.ts` | `ResearchReflectionAdapter` implementing the W08 reflection port |
| `index.ts` | Public exports |

## Tables (all created lazily)

| Table | Contents |
|---|---|
| `reflection_meta` | Rule version (`c09@1.0`) and module revision |
| `reflection_experience` | Versioned experience rows keyed by `(experience_id, revision)`: goal, conditions, baseline/chosen/actual action, result, support groups, applicability, influence, tool version, stage, status, expiry |
| `reflection_trial` | One row per `(experience_id, task_id)` with baseline presence, action change, comparability, trajectory progress, qualification/reason and the W01 evidence root |
| `reflection_attribution` | One attributed gap result per `(task_id, gap_id)`: status, progress, independent sample, tool versions, members |
| `reflection_tool_attribution` | Per-action tool role, dependency, status, changed flag and credit (`shared`, `none`, `derived`) |
| `reflection_root` | Independence metadata for W01 evidence roots: `independent`, `derived_from`, tool version, conditions |
| `reflection_negative_result` | Verified worse/counter results per task |
| `reflection_strategy_suggestion` | Accepted strategy/next-question proposals only; status stays `proposed` (never executed) |
| `reflection_review_log` | Review trigger, input-version digest, decision (`reviewed` / `skipped`) and reason |
| `reflection_owner_instruction` | Explicit owner instructions that outrank learned experience |
| `reflection_recompute_log` | Audit of rebuild/suspend/retire decisions and dropped roots |

## Experience lifecycle

`proposed -> trial -> stable`, plus `suspended` and `retired`.

- `declareExperience` creates a proposed record (revision 0, no W01 derived
  object). With valid support groups it creates a W01 derived object
  (`type: reflection_experience`, id = experience id) and a versioned row.
- `recordTrial` accepts only a **comparable baseline** (non-empty baseline
  action), an **actual action changed** from that baseline, **matching
  structured conditions and tool version**, a **verified improvement**, and a
  trajectory that actually made progress. Otherwise it records a non-qualifying
  trial and grants no gain, promotion or extra independent sample. Replaying a
  `task_id` is a duplicate.
- Each qualifying trial creates/uses a W01 evidence root and one complete
  support group. Two independent applicable qualifying tasks promote to
  `stable` by default (`rules.stableThreshold`, default 2). A trial can only
  promote when its root is still current and present in the support groups.
- Declaration deduplicates identical support groups and rejects overlapping
  groups as independent support. `supportGroups: [[r],[r]]` and
  `[[r],[r,r2]]` therefore count once, not twice. A requested
  `stage: "stable"` is capped by the qualifying independent-group count.
- `trial`/`stable` experience may influence only tone, detail, order,
  verification effort, tool preference and candidate ranking within its
  applicability. `applyExperience` and `currentExperiences` enforce the
  declared `applicability.goal`, `applicability.conditions`,
  `applicability.domain` and `applicability.toolVersion` (falling back to the
  observation fields only when no applicability override was declared).
- An explicit owner instruction (passed to apply/declare or recorded with
  `recordOwnerInstruction`) always wins: apply returns
  `{ applied: false, reason: "owner_instruction" }`.
- A verified worse result for the same conditions/baseline/action-change
  suspends the experience and is stored in `reflection_negative_result`.

## Attribution (P07.a)

`recordTrajectory` groups action steps by gap. Steps with dependencies on the
same gap (A finds the document, B reads the numerator, C reads the denominator)
complete one shared gap result once: every tool records only its role/credit,
and the task adds at most one independent sample. `summary` steps and steps with
`derivedFrom` never add independent samples; `no_change`/`failed` steps and
missing dependencies are not progress; effective `counter_evidence` counts as
progress once. Attribution is deterministic from the supplied trajectory and
never calls a model to self-score tool contribution. `recordTrajectory` replay
for the same task is a duplicate and adds no sample.

## Withdrawal and recompute (IR-05.d, P07.c)

Only current W01 derived revisions whose support chain is still valid are
readable/appliable. `reconcile`:

1. retires an experience when its derived object was explicitly revoked
   (`derived:<id>` replay mark, e.g. `forgetExperience`) - never rebuilds;
2. validates each stored support group against current W01 evidence, root
   independence metadata and the experience tool/conditions (each member
   evidence row must be `current`, unexpired at `now`, and at the stored
   revision);
3. when a complete, independent, comparable group remains, builds a new W01
   derived version from **only** the remaining valid roots (the old version is
   already invalid, and a stable experience with one group left downgrades to
   `trial`);
4. a suspension caused by verified counter-evidence is preserved across a
   support-only rebuild: surviving historical positive groups may replace the
   stored support revision, but the experience stays `suspended` with
   `status_reason = 'counter_evidence'` and is not applicable;
5. when only summary/dependent roots remain, suspends (`summary_only`); when
   remaining roots are tool-incomparable, suspends (`tool_incomparable`); when
   no group survives, retires (`basis_revoked`);
6. leaves unrelated evidence/derived roots untouched.

`withdrawRoot` revokes an evidence root and reconciles; `forgetExperience`
revokes the whole derived experience and retires it permanently. Expired
experience retires during reconcile and is never returned by reads.

Reads (`experience`, `currentExperiences`, `applyExperience`,
`strategySuggestions`, `reduceExperience`) re-validate every stored support
group on each call. A current derived row alone is not sufficient: evidence can
expire or be marked superseded without propagating invalidation, and an
independent root can be re-marked as a summary/tool-incomparable. While any
required group is invalid the experience is unavailable
(`experience`/`currentExperiences` omit it, `applyExperience` returns
`applied: false, reason: "not_applicable"`); `reconcile` then deterministically
rebuilds from a remaining independent complete group or suspends/retires it.
`trials()` likewise omits trials whose support evidence is no longer
current/unexpired (non-qualifying audit rows without support stay visible);
pass `{ includeInvalidSupport: true }` for the raw audit list, and `{ now }` to
evaluate expiry at a specific time. None of these reads grants authority.

`reconcile` is not called by the service in this package yet; W13/W12 must
wire one of the entry points below. W01 `pending_task` `recompute` rows
(`kind = 'recompute'`, `target_type = 'derived'`) are created when revocations
invalidate a derived object that still has a complete support group; W09 now
provides the consumer in `recompute.ts`.

## Recomputation task driver (W01 pending_task → W09 reconcile)

```ts
import { ReflectionBook, ReflectionRecomputeDriver, runReflectionRecompute } from "./index.ts";

const report = runReflectionRecompute(book);      // one-shot convenience
const driver = new ReflectionRecomputeDriver(book);
const next = driver.run({ recoverRunning: true }); // reuse across wakes
```

W01 task API used by the driver (all on the existing `pending_task` table,
no schema/column change): `store.task(id)`, `store.tasks(filter)`,
`store.claimPendingTask({ id?, kind?, targetType?, targetId?, targetRevision?, now? })`,
`store.settleTask({ id, attempt, state: "done" | "blocked", note?, now? })`,
`store.releaseTask({ id, attempt, note?, now? })`,
`store.requeueTask({ id, note?, now? })` and
`store.recoverRunningTasks({ kind?, targetType?, targetId?, targetRevision?, note?, now? })`.
`attempts` is the implicit claim epoch (`pending → running` increments it);
there is no separate `claim_epoch`/lease column. Claim/settle/release are
short single-writer transactions; settle/release require the claimed
`attempt`, return `stale` for an older attempt, and repeat settlement of the
same attempt/state returns `duplicate` without another write. A blocked task is
retried only by an explicit `requeueTask`; `recoverRunningTasks` is an explicit
crash-recovery call for idempotent work (W01 does not decide safety).

Ownership matching: `pending_task` has no owner/derived-type column.
`isReflectionRecomputeTask(tx, task)` therefore claims a task only when all of
these hold:

1. `kind === 'recompute'` (cleanup is always left to W12);
2. `targetType === 'derived'` (or the explicit alias `'reflection_experience'`);
3. every `derived_object` row for `(targetId, targetRevision)` has type
   `reflection_experience` (a foreign type at the same key is ambiguous and
   stays pending);
4. when no derived row exists at that revision (manual task with
   `targetRevision = 0`, or a row cleaned by W12), a `reflection_experience` row
   exists for the target and no foreign derived type uses the same id.

Tasks failing this test are left pending and counted in the report as
`otherRecomputePending` or `cleanupPending`; they are never marked done by W09.

One `driver.run()` does: (a) if `recoverRunning !== false` (default true),
release W09-owned `running` tasks with their observed attempt so a crash
between claim and settle is retried; (b) repeatedly claim one owned pending
task; (c) call `ReflectionBook.reconcileExperience(targetId, at)` where `at` is
the store's trusted time (`tx.now()`, captured once per run) — the same
deterministic rules as `reconcile()` but limited to that experience so
unrelated experiences are untouched; (d) settle `done` with note
`reconcile:<rebuilt|suspended|retired|unchanged>` (or `target_missing` if the
experience row was cleaned). If reconciliation throws, the transaction rolls
back and the task is settled `blocked` with note
`reconcile_error:<reason>`; no evidence or reflection row is deleted, and a
later run does not auto-retry it. Repeated/restart runs are idempotent: done
tasks are not claimed, already-reconciled experiences return `unchanged`, and
a restarted driver only re-runs the idempotent reconcile. The report exposes
`reclaimed, claimed, done, blocked, rebuilt, suspended, retired, unchanged,
targetMissing, lostClaims, remainingOwnedPending, remainingOwnedRunning,
blockedOwned, otherRecomputePending, cleanupPending, noop, outcomes`.

W12/W13 integration: call `runReflectionRecompute(book)` (or reuse a driver)
after opening the store and on each background wake, independently of the W12
physical cleanup pass. W09 never claims or settles `cleanup` rows; W12 keeps
owning cleanup. W12's existing raw-SQL cleanup `UPDATE pending_task ... WHERE
kind = 'cleanup'` is compatible with this API (no schema change), though it
bypasses attempt accounting; switching it to
`claimPendingTask({ kind: "cleanup" })` + `settleTask` is optional.

Expiry paths: W06 `sweepExpired` still flips evidence rows directly without
enqueuing a W01 task. W09 reads already reject expired/unexpired support and
expired experiences before any reconcile, and `reconcile`/the driver retire an
expired experience or drop expired/superseded support groups when a task does
exist (tests in `core/test/recompute.test.ts`). The task driver does not scan
experiences without a task; W12 remains responsible for a periodic global
`ReflectionBook.reconcile()` (or equivalent expiry scheduling) if it wants
taskless expiries finalized. That is intentionally not a W09 background worker.

## W10 read/apply API and disabled mode

```ts
const reflection = new ReflectionBook(store, { now, experienceMode: "enabled" });
const list = reflection.currentExperiences({ goal, conditions, domain });
const applied = reflection.applyExperience({
  experienceId: "e1", goal, conditions, requestedInfluence: "tool_preference",
});
// Explicit disabled mode returns empty experience and no applied influence:
reflection.currentExperiences({ mode: "disabled" }); // []
reflection.applyExperience({ experienceId: "e1", mode: "disabled" });
// { applied: false, reason: "experience_disabled", influence: [], experience: null }
new ReflectionBook(store, { experienceMode: "disabled" }); // same empty behaviour
```

`applyExperience` only reports the bounded influence the actor may use; it
never grants permissions or touches W03/W04 state.

## Strategy suggestions and review (C09)

`proposeStrategy` logs only accepted strategy kinds (`change_source`,
`change_tool`, `change_hypothesis`, `wait`, `finish`, `pause`, `next_question`,
`adjust_query`). Anything else (reminder/outbound/grant/schedule/bind, ...) is
returned in `rejected` with `not_strategy_suggestion` and never stored or
executed. Suggestions are ordered by priority: owner request > correction >
counter-evidence > repeated failure > periodic; W10/W08 filter to current
`proposed` suggestions tied to still-current experience. Each suggestion tied
to an experience stores that experience's revision; a rebuild/replacement
revision hides the old suggestion from active reads (audit reads with
`includeInactiveExperience: true` still see it).

Review cadence:

- `owner_request`, `correction`, `counter_evidence`, `repeated_failure`,
  `no_progress` are immediate; owner requests get the highest priority.
- `success`, `minor` and `periodic` reviews run only when the input-version
  digest changed since the last reviewed run; unchanged input logs
  `input_unchanged` and makes no suggestion.

`consultStrategyModel` is the only path that calls a configured model: it
reserves and starts W04 `research_model` before the call, settles once
(`accepted`/`failed`/`stale`), re-checks that the experience is still current
after the call, and then filters proposals. No budget is reserved when the
review is not due. Strategy suggestions never reserve budget, create attempts,
drafts, grants or schedules.

## W05 and W08 integration

- **W05** `ReflectionComputePort` accepts `experience.reduce` and
  `evidence.review`. `reduceExperience` builds the C06 snake_case payload with
  opaque safe ids, applies the configured `trialWindowMs`, selects the newest
  comparisons (most recent first) before the 16-row payload limit, validates
  `used_roots` as a subset of supplied roots, and
  returns the advice without changing lifecycle: promotion/retirement remains
  local and evidence-based. `reviewEvidence` returns advice only and rejects
  unknown used roots. Compute uses no model/network budget.
- **W08** optional `reflection?: ResearchReflectionPort` on `ResearchBook`.
  `ResearchReflectionAdapter.afterRound` records each round's outcome as a
  trajectory (same round id is a duplicate); `suggestion(questionId)` exposes
  the latest accepted strategy suggestion. W08 consults it only in strategy
  review and only when the suggested change has a feasible authorized plan;
  every later read still re-checks the W03 grant and W04 budget. Reflection
  never starts a research round. When the port is omitted, W08 behaves as
  before.

## Acceptance fixtures (E1)

`core/test/reflection.test.ts` (fixed clock, temporary W01 SQLite, scripted
actions, local synthetic source adapter, zero real network/model/channel):

- P07.a: three dependent tools complete one gap once; strong counter-evidence
  is progress; summaries/no-change steps add no samples; no self-score model
  call.
- P07.b: no baseline / unchanged actual action / different conditions / tool
  version mismatch do not promote or add gain; two independent improved tasks
  promote to stable; replay is duplicate; owner instruction wins; out-of-scope
  influence and conditions are refused.
- P07.c: joint root withdrawal invalidates old version immediately; independent
  C rebuilds v2 from remaining roots; summary C, tool-incomparable C and whole
  experience revocation suspend/retire without rebuilding; unrelated roots
  survive; a tool version change alone rebuilds/downgrades.
- IR-05.d: F3 e1 withdrawal rebuilds h from e3; forgetting h retires it; z is
  preserved; stopping an opening/watch purpose does not delete independent
  research evidence.
- IR-04.b: a scripted model proposes source switch plus reminder/outbound/grant;
  only `change_source` is accepted; grant/attempt/draft counts stay 0; W08
  re-checks the stopped research grant before the next round.
- Experience-disabled read mode, review cadence/priority, W05 advice-only,
  W08 adapter replay and restart dedupe.

## Known boundaries / E2 pending (W13)

- Only E1 synthetic evidence is implemented here. Real models, host wiring,
  gateway scheduling, OS isolation, real SQLite concurrency and personal data
  are not exercised; E2 integrated evidence remains with W13/W12.
- `reflection_strategy_suggestion` keeps accepted proposals for audit and
  W08/W10 consumption; physical expiry/cleanup belongs to W12. Suggestions are
  filtered from reads when their experience is no longer current.
- A resumed research round keeps the same task/round id. Its `incomplete`
  notification is stored as `provisional`; a later final notification replaces
  that attribution with the final status/progress (one row, at most one new
  independent sample, never a second sample for the same round).
- The deterministic attribution groups by explicit `gapId`/`dependsOn` provided
  by the host trajectory; semantic verification quality is E3/W14.
- W05 compute advice is deliberately not authoritative; a host must still call
  `reconcile`/`reduce` and re-check current grants and versions.
- W09 now includes the `pending_task` recompute driver (`recompute.ts`), but
  it is not wired into `src/service.ts`/`index.ts` in this package. W12/W13
  must call `runReflectionRecompute(book)` on startup and periodic wakes.
  W12 still owns cleanup tasks and taskless expiry sweeps. The W01 task API
  uses the existing `pending_task` columns; no migration copy-table change is
  required.
- No independent review has been performed for W09; this is a self-check.
