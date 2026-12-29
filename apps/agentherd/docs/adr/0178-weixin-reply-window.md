# ADR 0178. Separate Weixin reply eligibility from login and receiving

Status: Local implementation. Extends [0166](0166-personal-service-host.md)
and [0170](0170-managed-usage-policy.md). Tracks #144.

## Context

The [maintainer](https://github.com/Tencent/openclaw-weixin/issues/156#issuecomment-4448470379)
describes a 24-hour reply period refreshed by new user input. The
[protocol](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)
distinguishes polling failures from message responses. A business refusal
does not identify a universal send quota or prove credential expiry. Freezing
the binding on any refusal prevents a valid owner from restoring reply context.

## Decision

Keep one receiver. Separate the authenticated binding, receive continuity and
the ability to attempt a reply. Keep hard identity and session failures closed.
Preserve the only credential in the listener's protected store. Persist an
optional, owner-scoped row with the binding fingerprint, originating local
sequence, original time, bounded outcome metadata and counts. Compare the
stable source event and committed receive checkpoint before attaching it.
A restored row alone cannot send. A former request cannot restrict a new window.

Reserve observed attempts just before transport and count an interrupted one
as uncertain. Preserve per-part delivery state as the authority for replay.
Use the same estimate for direct status queries, Mac settings, scheduling
and final transport checks. Preserve the narrow timer wake. Late reminders
have a 30-minute first-attempt grace period. Keep reports terse and finite.

## Consequences

Previously recorded bindings stay blocked until verified by the existing recovery
flow. An older database can acquire the optional table on first use. Counts can
start mid-window after an upgrade. Neither an estimate nor acceptance establishes
phone receipt. A downgrade must preserve the conversation and prevent older
code from resubmitting retired work. Keep a compatible backup for recovery.
