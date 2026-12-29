# ADR 0181: Evaluate OpenClaw as the personal runtime for Lulu

- Status: Proposed
- Date: 2026-12-30
- Related: [0180](0180-lulu-conversation-and-initiative.md), [0165](0165-lulu-personal-service.md), [0179](0179-personal-model-route.md), [Q01 and Q02](../../../../docs/lulu-personal-architecture.md)

## Context

The personal service uses a Pi-derived conversation loop. Lulu supplies
[read-only chat tools](../../packages/personal-service/src/conversation-tools.ts)
and separately wires discovery, reminders and the
[Weixin transport](../../../../scripts/lulu-v2/weixin/transport.mjs).
Using a channel package does not provide an OpenClaw Gateway. Replacing the
model alone would leave these boundaries unchanged.

Maintaining a second general assistant runtime adds integration work every
time a tool, channel or recovery rule changes. Lulu's visible identity can be
as small as a persona prompt and the desktop pet. Proactivity is a separate
capability that should remain replaceable.

## Decision

Prefer deep reuse of OpenClaw for the next design comparison (Q01).
Evaluate the Gateway as the sole owner of the main session, model and tool
loop, tool policy, channel routing, scheduling and delivery attempts.
Prefer native memory, reminders and persona configuration where they meet the
owner's requirements. Retain only the integrations needed to close proven gaps.

Lulu supplies the persona content and pet client. The proactive component
uses authorized evidence to maintain interests, research them and propose
an opening. The host commits and delivers the accepted message through one
path. The component must also work with delivery disabled.

Q02 keeps two candidates open. Adapt the current Lulu discovery logic or
evaluate OpenClaw Soul behind the same publication boundary. Compare each
against the same scenarios in the [design review](../../../../docs/lulu-personal-architecture.md).
Hermes Muse and LIA are design references. Their runtimes are optional.

## Alternatives

| Scope | Benefit | Cost |
| --- | --- | --- |
| Keep the current service and Pi loop | Preserves existing ownership and storage | Lulu continues to maintain general capabilities. |
| Use only the OpenClaw loop and tools | Limits changes to clients | Session, listener and scheduling integration stay in Lulu. |
| Share more work but keep custom reminder and memory services | Preserves existing operations | Each new operation crosses two sets of contracts. |
| Reuse the full host where compatible | Keeps the product layer small | Requires proof that one host can preserve existing behavior across clients and restarts. |

## Consequences

Test one conversation across Weixin and the pet, one active receiver, scoped
tools, a corrected interest, a cancelled reminder and an uncertain send. Keep
one authority per record. A model prompt cannot enforce a stop, suppress a
duplicate or prove delivery. A missing guarantee needs an explicit adapter or
a documented reason to reconsider this proposal.

Long-term memory ownership, access to Mac files, the source of the proactive
component, physical packaging and migration remain open. The proposal does
not supersede ADR 0165 or activate another listener. An implementation plan
must identify the changed contracts, data handover and rollback first.
