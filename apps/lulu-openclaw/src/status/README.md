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
