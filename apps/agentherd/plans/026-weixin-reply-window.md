# Plan 026. Keep receiving after a refused Weixin reply

Tracks #144, #115 and #117. Builds on [024](024-lulu-online-service.md)
and [025](025-bound-personal-profile.md).

## Order and acceptance

1. Reproduce loss of receive continuity on rejection and test a real
   session-expiry signal separately. Keep one cancellable listener.
2. Bind the estimate and counters to the exact committed owner event.
   Verify the 24-hour boundary, restore, conflicts and late receipts.
3. Use the same read-only projection in an owner conversation and the Mac.
   Distinguish send readiness, trial limits and observed outcomes.
4. Re-evaluate a scheduled occurrence after any owner change. Permit a
   first attempt through minute 30. Consolidate older misses. Keep uncertain
   submissions terminal unless reliable reconciliation supplies evidence.
5. Check [the synthetic scenario](../docs/spec/07-delivery.md#e2e-lulu-weixin-reply-window).
   Stop on a second submission, wrong identity, exposed credential or stale approval.

## Recovery checks

- After a clock correction, keep an observed expiry closed across a poll,
  restart and reattachment. Require a fresh eligible event to resume.
- Separate a live revision from a recovered request. After the old cutoff,
  an exact, untouched occurrence can still move until it has been reported.
  A recovered request can only narrow work or leave it on hold. Check a
  fresh reissue and cancellation of a paused move across restart, and prove
  that the second appointment can still fire independently. Check a fresh
  quote of the exact confirmation and a conflicting quote.
- Preserve one local refusal code and time within the same binding. Check a
  late receipt, fresh input, successful submission and replacement binding.
- Check the advisory volume estimate at scheduling and revision, including
  queued parts and the late label. Keep observed counts and send gates unchanged.

## Scope

The implementation uses simulated providers. No live phone, alternate
channel, service deployment, account change or release is part of this plan.
