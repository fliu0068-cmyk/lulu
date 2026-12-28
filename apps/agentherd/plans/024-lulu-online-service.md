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

### Owner policy contract

A trusted operator may provision exactly one of two private JSON objects in the existing owner-only `pilot.json`. The existing `{"maxSends":6}` uses the configured model limit. Only `{"maxSends":"ongoing","maxRequests":"ongoing"}` selects continuous operation. Do not grant this authority to chat, add a remote policy setter, replace `host.json`, weaken its validation or change non-managed modes. A live file change must not broaden a running service's permissions. Re-read through a controlled stop, operator change and reload. Invalid or changed policy cannot admit more sends. Preserve original pilot denial behavior. Guard safe-integer overflow and counter integrity, including a transition back to a limited configuration. No synthetic giant number on screen.

Keep the old status frame usable for the old pilot. Add an explicit indicator of ongoing use, cumulative Weixin submissions, and an accurate availability signal for new clients. The existing Mac requires a positive remaining count when the old canSend flag is true. Keep legacy status conservative in ongoing mode, with an explicit additional flag for new clients as needed. Verify the old client never infers a fake allowance or crashes. Validate the signal and active state on the new client. Unknown values do not authorize a send. Use read-only operator evidence of actual policy and attempts after reload. No login reset. Document the contract and owner's display.

**Local result.** [ADR 0170](../docs/adr/0170-managed-usage-policy.md) records the
private opt-in and the pause required to change it. The assembled synthetic run
reached five model requests and nine Weixin submissions, preserved the device and
counters through restart, and denied further work after returning to the pilot.
The Mac fixture displayed ongoing usage and accepted the original pilot frame.
An expired restart now requires an explicit pause before scanning, whether the
owner checks status first or opens login directly. Both orders retained the
original counters and device in the synthetic check. No live account was used.

## Task 3. Keep a late phone question behind a newer desktop decision

[An isolated case](https://github.com/fliu0068-cmyk/lulu/issues/115#issuecomment-8124488735) on c55bf55 showed that an earlier Weixin question received after a desktop stop or correction could start a stale model turn or interrupt a newer Mac answer. The cloud acceptance time of a desktop input and the provider creation time of the phone message are distinct from when a backlog is stored. Protect the newest effective instruction across both entry points. A verified ordinary Weixin question strictly older than a newer accepted desktop instruction must remain readable once, but must not claim a model turn, supersede that instruction, restore an abandoned action, invalidate a newer answer in flight or release duplicate delivery. Preserve receipt and cursor consistency. A late genuine stop can still narrow permission. Preserve precedence for equal timestamps, a strictly new question, a correction during an in-flight turn, unrelated owners, a binding change, restoration of the same existing profile and deduplication. Do not use word matches to decide authorization or drop historical rows. Explain the clock assumption and exact boundary in the specification.

Use the supplied synthetic controls. Write failing cases against the real inbox and runner before changing behavior. Exercise a completed desktop stop, completed correction, in-flight correction, equal and later timestamps, a delayed stop, restart, and a split or reversed backlog as applicable. Verify the earlier same-channel fix still works. Use structural checks of model invocations, record order and state rather than final text alone. Run focused tests and the relevant assembled continuity check. Keep unrelated fixtures and dependency manifests out of the change.

**Local result.** The isolated managed channel reproduced a stale model
request after a desktop stop, a completed or running correction and a restart.
The fixed channel made no stale calls and preserved the desktop answer.
Equal and later phone questions could still interrupt it. A late stop
still cancelled work.
An older phone tie with no saved numeric position stayed held without taking
the desktop turn. The assembled synthetic continuity check passed with two
model calls, three submissions, restart and revocation. Live delivery and
clock agreement remain separate checks.

## Review follow-up

The paired Mac fixture reproduced a pause prompt during a receive outage.
It now checks that refresh reads only status, an extended outage calls for
investigation and login expiry still requires a pause before renewal.
The installed driver runs the default, continuity and usage checks in sequence.
A local simulation checked the call order. Linux isolation needs separate evidence.

The paired Mac recovery fixture also covers a failed foreground request followed
by healthy device polls. The window rechecks its identity and catches up from
its own cursor, keeping an unconfirmed send or stop available for owner review.

## Acceptance

Track each review, the installed Linux result, local Apple Silicon evidence and any real deployment as separate evidence in [#116](https://github.com/fliu0068-cmyk/lulu/pull/116). Verify that current code is actually loaded after a service restart and that a connected owner can still read the original dialogue without another login. The operator must check counts before and after, and distinguish API responses from phone receipt. Keep human review and release separate.
