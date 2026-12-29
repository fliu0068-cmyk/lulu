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

## Scope

The implementation uses simulated providers. No live phone, alternate
channel, service deployment, account change or release is part of this plan.
