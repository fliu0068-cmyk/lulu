# W12 owner query and redacted diagnostics

`ownerQuery` (C12) explains, for the **current verified owner only**, what the
layer-10 store currently holds: per-capability switches/readiness, targets
with reasons, expiry, evidence retrievability and affected purposes, recent
research progress, day usage (`reserved/started/settled/unknown/released/used/
remaining` and unknown cost), recent attempts with receipt layers and unknown
submits, pending/unverified input, and the allowed corrections/next steps.

- The host authenticates the owner and current binding before calling.
  `ownerVerified: false`, a different `scopeRef`, a different `bindingEpoch`
  or an old `currentBindingEpoch` returns `{ outcome: "denied", view: null }`
  with no target, content, usage or id.
- The function only issues `SELECT` statements. It never re-reads a source,
  sends, retries, extends or clears a limit, releases a hold/restriction or
  grants a permission. Budget usage is computed from `budget_*` rows without
  advancing the W04 calendar. Meter totals sum each entry's `count` units
  (`SUM(count)` per meter/state), so a multi-unit reservation is reported as
  that many used units rather than one row.
- Distinct reasons are kept for pending confirmation, unverified input,
  scoped holds, stop/pause restrictions, exhausted quotas, source failure,
  unknown submits and per-capability readiness. `explanations` records that
  conversation/reminders and host notes/sent messages have independent
  controls.

`redactedDiagnostics` returns only a fixed schema (`lulu.w12.diagnostics.v1`):
opaque capability enums, counts, cleanup state/copy categories and migration
phase counters. It never includes message text, evidence excerpts, paths,
credentials, targets or model output; `assertRedacted` is the test guard.

Both views are read-only: use `LayerStore.open({ readOnly: true })` or the
existing single-writer connection from `Service.ownerStatus` /
`Service.diagnostics`.

## C12@2.0 additions (L10-1231-C)

- `ownerQuery(...)` remains strictly read-only and owner/current-binding only.
  It now also returns `conditions` distinguishing `unauthorized`,
  `waiting_verification`, `pending_confirmation`, `quota_exhausted`,
  `source_incomplete`, `active_silence` and `channel_unknown`, plus `silence`
  and `failures` (reason/next_condition/deadline_risk/notice_state). Attempts
  expose idempotency key, route signal, visibility, provenance and segment
  state.
- **Lost original** (`lost-original.ts`, X10):
  `lostOriginalScope(store, eventId)` returns the actual affected grants/
  subscriptions/holds/targets/counts and an exact `scopeFingerprint`.
  `repairTrustedOriginalFromSnapshot(...)` requires the stored fingerprint (or
  matching text hash) and expected revision and calls only
  `repairTrustedOriginal`. `disposeLostOriginal(...)` requires the exact
  snapshot fingerprint/revision plus explicit owner evidence: `continue`
  applies one scoped grant only, `stop`/`forget` affect one target only, and
  only `global_revoke` with matching `confirmation` and `scopeShown: true`
  reaches the broad `resolveLostOriginal`. A changed scope/version returns
  `stale` with no mutation. The broad core method is never called
  accidentally by query or by a bare "continue".
- **Failure** (`failure.ts`): `registerFailure/classifyFailure/recoverFailure/
  claimFailureNotice/confirmFailureNotice/planFailureRetry/
  authorizeFailureRetry`. Ordinary ongoing failures are natural-chat only;
  urgent explicit-deadline/high-impact failures are announced at most once per
  failure version across endpoints and only through an authorized, available
  entry; without one the state stays owner-query-visible (`state_only`).
  Unknown external handoff is reconcile-only and never retried.
