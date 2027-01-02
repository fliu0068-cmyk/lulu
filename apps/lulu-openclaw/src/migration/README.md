# W12 migration, cleanup and restore

Layer-10 migration and lifecycle orchestration for one verified profile/binding.
It uses the W01 single-writer SQLite connection; W12 owns only the `w12_*`
tables and never alters `core/store/**`, W03–W11 tables or the preview
`Ledger`. No real personal archive, credential, network or model is used in
its tests.

## Full migration (`migrate`)

```ts
const result = migrate({
  migrationId: "mig-2027-01-04", writerId: "operator-a",
  sourceFile: "/private/source.sqlite", targetFile: "/private/new.sqlite",
  pointerFile: "/private/active-writer.json",
  scopeRef, bindingEpoch, expectedPreviewScope,
  oldWriterStopped: true, now: () => Date.now(),
});
```

- **Sources.** Preview `user_version` 1/2 is converted by W01's
  `convertPreview` (base compatibility tables; the preview file is opened
  read-only and never upgraded). A layer-10 source (`user_version = 3`,
  `lulu.layer10.v1`) is copied table by table for every W01–W11 owned record
  set (inbound/observation, evidence/derived/holds/drafts, controls
  grants/restrictions/logs/aliases, budget meta/days/entries/carry, interests,
  research, reflection, openings including `opening_invitation_evidence`,
  publication). Unknown versions, wrong
  scope/binding, non-private files, pending journals, unknown source columns
  and any pre-existing target are refused before adoption.
- **Plan/manifest.** The plan is private JSON next to the target. It records
  `migration_id`, source fingerprint/version, target version, scope, binding,
  session, input high-water, pending/suppression keys, erased ranges, attempt
  keys, day totals, last attempt/unsettled steps, per-owner record counts,
  rejected/quarantined items, restore checkpoint, writer id, pointer
  generation, cutover ledger/budget revisions and recovery log position. The target keeps
  `w12_migration` with the plan/report/phase and a `w12_recovery` log.
- **Interruptions.** `haltAt: "copy" | "frozen" | "cutover"` stops at a
  declared boundary without writing a new pointer. Re-running the same
  migration plan resumes; `copy` discards the partial target copy and recopies
  from the unchanged source. Cutover is allowed only when all rows are copied
  or accounted for as quarantined, no verification issue remains, the source
  snapshot is unchanged, the old writer is confirmed stopped, the writer lock
  is held and the active pointer generation matches the plan.
- **Single writer.** The active writer is an atomic pointer file
  (`lulu.w12.writer.v1`) containing generation, writer id, file, scope,
  binding, cutover revision and recovery position. Generations only increase;
  files are never selected by mtime. A second writer or an ambiguous pointer
  keeps optional capabilities closed.
- **Idempotency.** Re-running the same `migrationId` + source fingerprint
  returns the stored report (`duplicate`) without writing. A different
  migration cannot adopt the same target or plan file.
- **Rollback / forward fix.** `rollbackMigration` returns the pointer to the
  old source when there are no facts newer than the cutover. With newer input,
  revocation, attempt or W04 budget facts it returns `denied/new_facts_after_cutover`
  unless the complete representable increment set is supplied and applied
  first. A W04 budget ledger change is not representable as an input/attempt
  increment: rollback is refused with `budget_changed_after_cutover`; use
  forward-fix to keep the newer usage. Missing/incomplete increments are refused
  (`incomplete_increments`, `not_representable_in_source`). Multiple late
  inputs and their observations are copied with matched SQL bindings.
  Preview day totals are compared by day key/value, independent of attempt-id
  order. `forwardFix: true`
  keeps the target as the source of truth and records `forward_fix`.

## Cleanup, forget and expiry

- `requestForget({ store, targetId?, evidenceRoots?, experienceIds?,
  contentKeys?, attemptIds?, journalFile? })` performs immediate logical
  denial in one W01 transaction (W01 revoke/invalidations + cleanup tasks,
  W03 rows, W06 contributions/topics, W08 questions/documents, W09
  experience retirement, W10 candidate/proposal withdrawal, W11 references)
  and creates a restartable `w12_cleanup_run`. A target-only forget removes
  the target's W06 contributions (including quoted owner text) and feedback
  without requiring evidence-root selectors. Expiry cleanup applies configured
  `feedbackDays` and `interestExcerptDays`, even when shorter than the stored
  expiry. It never removes unrelated
  roots, interests, notes, reminders or non-content replay/attempt marks.
  An optional safety journal receives one `deletion` increment.
- `runCleanup(store, { now, retention, haltAfter })` processes cleanup steps
  one committed transaction at a time; `haltAfter` leaves `clearing` and a
  new store instance resumes from the cursor. Steps cover W01 invalid/expired
  evidence and dependent derived/support rows, pending cleanup tasks, W06
  expired evidence, W08 old documents/rounds, W09 retired experience
  trials/suggestions, W10 expired drafts and W11 expired references.
- `runExpiryCleanup` is the startup/readiness pass for expired excerpts and
  drafts before reads. Service runs it (and pending forget runs) when the
  formal layer-10 configuration is enabled.
- Cleanup status is `disabled | clearing | partial | complete`. A forget run
  creates copy rows for main DB, logs, index, summary, cache, metrics, backup
  and late work as `unverified`; host chat/notes are `not_managed`. Only
  `markCleanupCopy(store, category, "cleared"|"purged", note)` (host/operator
  evidence) can move them, and `complete` is never reported while any managed
  copy is unverified. Physical DB success alone reports `partial`.

## Backup restore (`restoreBackup`)

A backup is copied into a fresh isolated target only. Before taking a backup
`markBackupCheckpoint(store, journalFile)` stores the safety-journal high-water
inside the store; the journal is a separate private SQLite file. Restoring
applies increments newer than that checkpoint (deletion, restriction, attempt,
usage, input, hold). Applying an `input` increment advances the restored
`scope_state.input_seq` high-water, clamps `processed_seq`, invalidates open
drafts as `new_input` and advances the ledger revision so the next normal
inbound admission cannot collide. `requiredSeq` states the newest increment that must be
present. Complete increments return `state: "complete", usable: true`;
missing increments still apply the available increments (so a newer deletion
is not revived) but return `partial/usable:false` and isolate observation,
learning, research, reflection and opening while chat and reminders remain
available. A missing journal returns `quarantined`. The live file is never
overwritten.

`journalRestriction`, `journalAttempt` and `journalBudgetUsage` are explicit
integration hooks for W03/W04/W11 (the safety journal is separate from normal
backups so an ordinary backup cannot roll it back).

## Known limits

- Source adapters for real W07 research and real provider calls are not
  constructed here; this module only migrates/copies their stored records.
- Cleanup cannot attest host logs, caches, metrics, backups or late work by
  itself; absence of operator evidence keeps status `partial`.
- W08 research and W09 reflection production scheduling is not assembled in
  the plugin index in W12 (no production W07 source/network adapter or W05
  compute runtime); only observation, W10/W11 opening/publication (main
  session, external delivery closed) and W04 budget wiring are formal.
- The `w12_cleanup_run` expiry marker accumulates one small run row per
  startup; it contains no content.

## C12@2.0 additions (L10-1231-C)

- **Terms** (`terms.ts`, table `grant_term_v2`): `defineGrantTerm/grantTerm`
  model `fixed` explicit, `fixed` `default_short` (7 days from the first
  trusted receipt, never extended by replay), `until_cancelled` +
  `next_review_at`. Legacy finite grants stay finite; a missing/null old term
  is `unprovable` (capability closed), never ongoing. `inspectSemantics`
  exposes current/old reader hooks: an unknown publication rule/term/version is
  rejected; the old reader rejects c11@2.0 and ongoing terms. Rollback is
  denied with `ongoing_term_unrepresentable`/`unknown_term_semantics` when the
  old source cannot represent the target. The final W01/W03 schema bump and
  authoritative term columns remain an integration step owned by W01/W03 (see
  the C delivery report for the exact requested change).
- **Cleanup order**: `CLEANUP_FORGET_STEPS[0] = block_invalid`, which blocks
  invalid content/revoked roots first, then runs W09 `runReflectionRecompute`
  and `ReflectionBook.reconcile`, and only then W12 physical cleanup steps.
  Both the forget worker and startup `runExpiryCleanup` use this order;
  interrupted runs resume from the cursor. Forged/cancelled invitations are
  withdrawn (`response_state='withdrawn'`), invitation evidence and send
  linkage of forgotten attempts are removed, invitation/derived rows are not
  revived, independent evidence and content-free `replay_mark`/attempt keys
  stay.
- **Restore increments**: `attempt` now also carries publication context,
  provenance, segments, invitation and invitation evidence;
  `journalInvitation` and `journalGrantTerm` add `invitation` and `term`
  increments. A restored old snapshot with a complete deletion increment
  cannot revive forgotten content, a stop rule, a withdrawn invitation or a
  known-deleted derived object; an unknown attempt stays unknown.
- **Failure state** lives in `src/status/failure.ts` (`w12_failure_notice`):
  `reason/next_condition/deadline_risk/notice_state`, bounded retry inside the
  original schedule/deadline/budget, recovery with no added notice, urgent
  notice deduplicated per failure version across endpoints, unknown external
  handoff reconcile-only.
