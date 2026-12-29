# ADR 0180: Separate personal chat, proactive openings and reminders

- Status: Accepted
- Date: 2026-12-30
- Related: [0165](0165-lulu-personal-service.md), [0171](0171-managed-capabilities.md), [0176](0176-public-web-discovery.md), [0178](0178-weixin-reply-window.md), [Lulu design questions](../../../../docs/lulu-personal-architecture.md)

## Context

An owner asks about a paper on Weixin and continues from the pet. A later
publication may justify a new conversation. A request to be reminded tomorrow
creates a separate obligation. These activities share a history but have
different reasons to run, permissions and acceptable outcomes.

The [current service](../spec/10-personal-service.md) already schedules discovery
and rechecks originals. With optional capabilities enabled, a reminder decision
can precede an ordinary answer. A failure in a shared path can leave work on hold.
We need to preserve stops without making every reply depend on background work.

## Decision

Keep one ordered owner conversation. Give three activities distinct control over
their work and failure state.

| Activity | Authority and responsibility | Completion |
| --- | --- | --- |
| Chat | A real owner turn. The model can answer or request a permitted tool. Code checks scope before any effect. | A reply, a clarification or a specific failure. |
| Proactive opening | Authorized context and current evidence. Observe after a turn, review independently and check whether to speak. | Skip, defer or publish one assistant message. Silence is valid. |
| Reminder | An explicit, current request with a known target and time. | Track the occurrence, cancellation and delivery outcome separately from optional openings. |

A completion event makes evidence available for later review. A tool catalog
describes available operations. Neither grants authority to act. Share tools
only under the caller's permissions. A research result cannot create an owner
instruction or send a message on its own.

Before publishing, check the latest owner input, source version, attention and
prior publication. Record one assistant opening with a stable reference and
one delivery intent. Replies resume ordinary chat. Keep intermediate research
out of owner turns. Separate transport acceptance, unknown outcomes and evidence
of receipt. An unknown outcome must not cause an automatic duplicate.

## Alternatives

- Add social openings to reminders. This saves wiring but lets a quiet period
  or an exhausted opening budget suppress a requested reminder.
- Replay research as a synthetic owner turn. This reuses the chat path but
  changes who appears to have asked and can expose unrelated tools.
- Keep independent decisions and share the conversation and delivery path.
  This preserves context and makes abstention and cancellation testable.

[LIA ADR-358](https://github.com/jgouviergmail/LIA-Assistant/blob/a78834390fa0fe1cd2b22bcb899cf537f0694172/docs/architecture/ADR-358-Independent-Proactive-Discussions-And-Native-Delivery.md#L24-L66)
informed the third choice. It leaves the host, hook, scheduler and process layout open.

## Consequences

A failed extraction cannot retract a valid answer. A failed reminder check
cannot authorize an action. Keep any action on hold while unresolved input or
a gap in receiving could contain a stop. Check the backlog before resuming.
This preserves the recovery constraint in ADR 0171.

This decision sets a boundary for future work. The current service and its
single listener remain in place. [ADR 0181](0181-lulu-openclaw-runtime.md)
proposes one runtime. No host or plugin is required by this decision.
