# Plan 024. Keep the paired personal service online

## Status

Milestone Lulu, medium size, high impact on private delivery. Planned at c55bf55 on 2026-12-27. Follow [023](023-lulu-managed-connection.md) and [#115](https://github.com/fliu0068-cmyk/lulu/issues/115#issuecomment-8124269417). [Spec 10](../docs/spec/10-personal-service.md), [delivery cases](../docs/spec/07-delivery.md), ADRs 0165 through 0169 and the repository rules apply. The accepted pilot connected a Mac and phone. The owner confirmed three outbound messages once each, in order. A pause and resume preserved both usage counts. The service in this exercise preceded the final ordering fixes.

## Global constraints

Start with the smallest failing reproduction. Fix only the managed path. Preserve default pilot admission, identity and owner-only replies, private credentials, the sole listener and writer, durable ordering, the catch-up barrier, explicit pause, no automatic resubmission after uncertain delivery, and forward-compatible use of the existing private store. Preserve the installed program allowlist and both frozen dependency trees. No new dependency, public port, system-wide change, broad remote command, credentials in output, production fixture hook, automatic migration of unrelated data or new model provider. Use isolated fixtures and fake transports in automated tests. Only the operator handles live sessions and deployment outside this plan.

Read the relevant specification and ADRs before changing behavior. Update spec 10, scenarios in 07, relevant baseline, Chinese owner instructions, this plan and its index in the same commit as each behavior. Add and index a decision record for any architectural change. Use English inside the embedded project. Commit only the planned changes on the current feature branch. Verify the affected tests, type checks for changed TypeScript and assembled checks as appropriate. Record exact commands and skips. Stop the affected operation on uncertain identity, broken persistence, replay, an incompatible update or a second listener.

## Task 1. Recover from a prolonged temporary receive outage

The managed wrapper spends a lifetime allowance of three listener starts, including healthy stretches. A temporary outage can leave the process running but unable to receive another owner message. Reproduce with the actual managed wrapper, a deterministic isolated transport and more than three failed receives followed by recovery. Check a second outage after a healthy period. Keep a single cancellable receive loop. Allow sustained recovery with bounded backoff for transient transport failures, reset backoff after a healthy receive, and show honest offline or recovering state until a genuine successful drain. Do not busy-loop, resubmit uncertain sends, treat malformed pages or lost cursors as successful, or automatically reopen a blocked binding. Expired credentials, terminal account failures, broken persistence and explicit stop must not retry indefinitely. Keep cancellation prompt during backoff, receive and shutdown. Prove no second active poll, no duplicate reply, full drain before delivery, and that stopping prevents future wakes. Verify managed fixtures and nearby channel tests, including expiry and invalid responses. Document exact retry and stop behavior. Do not change usage policy in this task.

**Local result.** The original wrapper stopped before the fourth read. The
[managed fixture](../../../scripts/lulu-v2/weixin/personal-managed.test.mjs)
now covers two outages with a single listener, capped delays, a lost reply,
replayed input, cancellation and terminal failures. The assembled Mac check
resumed after three HTTP 503 responses with the same exhausted pilot count.
These are synthetic results. They do not establish installed uptime or real receipt.
See [the retry and stop rules](../docs/spec/10-personal-service.md#private-owner-management).

## Task 2. Support a private, explicit ongoing usage policy

Preserve the exact six-submission pilot in the absence of an explicit owner change. Reject absent, malformed or unsafe policy files. Add a tightly scoped opt-in ongoing mode selected by a protected local operator configuration, only for this managed path. Do not enable ongoing usage from chat, by default, or merely by installing a newer program. Keep accounting in the original protected counters. Never erase, decrease, wrap, or refund an attempt. Keep the model output ceiling, trusted provider, one transport attempt, sender/recipient checks, activity cancellation and per-part reservations. Do not hide charges behind a new database. The default pilot must stay exhausted if reselected after six or more sends. Preserve existing configured positive numeric model limits and allow explicit ongoing use without a fixed pilot cap. Avoid fake large quota values in the UI. A paused or running owner can see the current policy, cumulative real attempts and sends when known. Missing information is not evidence of permission. Keep old pilot clients compatible with the new service in pilot mode and the new Mac compatible with the existing service. Add input validation, restart, exhaustion, paused status, transport failure and malformed-policy tests, including attempts beyond the old limits. Document how a trusted operator switches modes after checking for outstanding work. Do not touch a real account.

## Acceptance

Track each review, the installed Linux result, local Apple Silicon evidence and any real deployment as separate evidence in [#116](https://github.com/fliu0068-cmyk/lulu/pull/116). Verify that current code is actually loaded after a service restart and that a connected owner can still read the original dialogue without another login. The operator must check counts before and after, and distinguish API responses from phone receipt. Keep human review and release separate.
