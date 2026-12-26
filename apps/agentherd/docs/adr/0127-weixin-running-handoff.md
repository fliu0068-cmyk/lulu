# ADR 0127. Retire an active Pi at a turn boundary

> Superseded by [ADR 0135](0135-retire-phone-runtime.md). The original preview decision follows.

Accepted for the isolated Lulu preview, 2026-12-18. Extends ADR 0126.

An open desktop Pi can still use the desktop tool policy. Sending a phone
message through its prompt or steering queue would give the message the
same permissions. A completed task on the board can also have a live Pi
process. The board alone cannot prove exclusive ownership.

Allow the owner to invite an active Pi task. A waiting grant names one
desktop turn. New desktop input, a native relay, a permission request or
cancellation invalidates that turn's invitation. Do not retain a pending
phone prompt for execution. After a normal finish the phone must query
progress. Rotate the version and require an acknowledged ready message
before accepting fresh text. Waiting consumes the original grant lifetime.

The first eligible message reserves the task. Revoke its MCP token. Ask
the desktop bridge to retire the idle Pi through the private ACP extension
`_agentherd/releaseText` (capability `releaseText: 1`). Refuse an active
turn, pending messages, compaction, a mismatched model or an unverified
session. Retire the bridge before the first await. Require a clean Pi exit
and the same file identity and revision across shutdown. Persist a marker
before shutdown. Keep it through isolated load so a failed file check
cannot be bypassed by requesting another invitation. Exchange the exact
release ID for a pending prompt in one transaction. On cancellation or
restart, require the desktop owner to reconcile the original session.

The new isolated bridge must advertise `textRelay: 4`. Version 3 could
acknowledge a reply before process retirement. Version 4 waits for a
clean exit and drains final output before acknowledging. Compare the saved
file fingerprint at load and again before the only text prompt. Keep
normal prompts, tools, steering, file delivery and approvals unavailable.
A timeout or late permission dialog prevents handoff. The old desktop
process may already have exited. Keep the original session pointer and
require reconciliation instead of starting a replacement.

The model and session can be verified only within the supported local
Pi bridge. A synthetic CLI tests ordering and rejection cases. Live
provider behavior and handset delivery remain unverified.

An MCP approval may outlive its desktop turn. Track pending calls per
task through settlement, even across token rotation. Reject handoff while
one is pending and recheck token ownership before dispatch. The isolated
child receives no inherited desktop gateway credentials. A later explicit
desktop resume gets a fresh token.
