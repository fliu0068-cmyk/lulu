# ADR 0182: Keep initiative and persona independent of the host

- Status: Accepted
- Date: 2026-12-30
- Related: [0180](0180-lulu-conversation-and-initiative.md), [0181](0181-lulu-openclaw-runtime.md), [personal profile](../spec/11-lulu-openclaw.md)

## Context

A new paper, an unfinished discussion and a spontaneous social question need
different reasons to interrupt the owner. A reminder has an explicit due
time. Treating all four as timed prompts loses that distinction. Giving
each its own chat history loses continuity.

## Decision

Keep a host-independent TypeScript module with an OpenClaw adapter in the
same process. The module owns active interests, evidence, review times,
opening limits, and Lulu's own interests, mood and reflection. The host
owns personal long-term memory. Link a watch to a turn without mirroring the
whole conversation. A pause in recommendations does not delete a preference.
A request to forget invalidates related evidence and pending openings.

Update the module asynchronously from authenticated owner activity.
Revisit eligible subjects on a bounded wake. Let the module skip, defer
or propose an opening. It can explore an approved source, follow up on an
unfinished topic or start a low-frequency conversation with no news.
Use separate controls and a shared attention budget. A social opener may
express curiosity but cannot invent a development or a request.

Use the same persona for replies and openings. Keep expression separate
from authority. A mood, a reflection, generated text or a quoted instruction
cannot grant access, resurrect a watch, change reminders or identify the
model. No hook or model gets an unrestricted sender.

## Alternatives

- A skill and timer are easy to try but cannot guarantee cancellation or
  recover an uncertain publication on their own.
- A single host-specific plugin is simple to install but couples every
  policy test and state change to the SDK.
- A separate service offers process isolation at the cost of a second
  deployment, API and recovery protocol. It can follow if isolation proves
  necessary.

For the initial implementation adapt Lulu's evidence and publication rules.
Compare OpenClaw Soul against the same checks before switching engines.
[Hermes Muse](https://github.com/xiaohei-info/hermes-muse/blob/9df6d332f4c6e72d46a287d8bdc730c20c5cbb53/README.md#L48-L66)
informs the review cycle. [LIA ADR-358](https://github.com/jgouviergmail/LIA-Assistant/blob/a78834390fa0fe1cd2b22bcb899cf537f0694172/docs/architecture/ADR-358-Independent-Proactive-Discussions-And-Native-Delivery.md#L24-L66)
informs the publication boundary. Neither runtime is a dependency.

## Consequences

The adapter supplies authenticated context, permitted tools, original
verification, the host clock and a single route back to the session.
The core can be tested with a clock, an isolated store and fake transports.
A host restart pauses the adapter. Persistent state must prevent duplicate
work when it resumes. Independent logic in one process does not provide
process isolation.
