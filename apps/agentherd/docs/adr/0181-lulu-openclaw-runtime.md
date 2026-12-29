# ADR 0181: Use OpenClaw for a separate Lulu personal profile

- Status: Accepted
- Date: 2026-12-30
- Related: [0180](0180-lulu-conversation-and-initiative.md), [0182](0182-lulu-initiative-and-persona.md), [0165](0165-lulu-personal-service.md), [new profile](../spec/11-lulu-openclaw.md), [design review](../../../../docs/lulu-personal-architecture.md)

## Context

The existing personal service uses a Pi-derived loop. Lulu supplies its
[read-only chat tools](../../packages/personal-service/src/conversation-tools.ts),
[Weixin transport](../../../../scripts/lulu-v2/weixin/transport.mjs), optional
interpreters and scheduler. Using the Tencent package alone does not run
OpenClaw. Swapping a model cannot supply missing tools or separate failures.

A person should be able to ask about a paper from Weixin while the Mac is
off and continue later from the pet. The pet and the assistant's character
are the product. Rebuilding general chat, automation and memory in Lulu
makes each change depend on another integration.

## Decision

Use an **opt-in, fresh OpenClaw profile** as the host for the new path. The
continuously available Gateway owns one main conversation, model selection,
tool policy, long-term memory, channel routing and scheduling. Use one
receiver per binding. Keep owner reminders separate from optional openings.
Use the normal model decision to answer or request tools. Enforce permission
and effect checks in code. Do not add a mandatory classifier ahead of chat.

Use one catalog with different grants. A foreground request can use an
authorized Mac capability while the device is connected. Research gets a
bounded subset. A missing device does not disable cloud chat. The Mac holds
the pet client and its optional local capabilities. The device has no copy
of the authoritative agent state.

Use one configured model. On failure report it without automatically
switching provider, replaying the turn or repeating an uncertain effect.
Check actual provider attempts separately from the number of calls Lulu
makes to the host. A hidden retry prevents acceptance of this guarantee.

Start with a new profile. Do not import or delete legacy history, pairings,
credentials, pending work or delivery receipts. Keep the existing entry
available. A second live listener on the same binding is forbidden.

## Alternatives

| Choice | Benefit | Cost |
| --- | --- | --- |
| Keep the Pi service as the only implementation | No migration risk | Lulu keeps maintaining the general runtime. |
| Use OpenClaw for the loop or part of the host | Fewer changes to clients | Ownership remains split across services. |
| Run a complete host on both the Mac and server | Local autonomy during a server outage | Duplicate work, divergent history and harder recovery. |
| Use a single always-on host with a pet and optional device | Works while the Mac is off | Requires a working host, channel and model. |

## Consequences

The new profile needs real SDK and routing checks, a way to disable each
optional capability, and a clean shutdown. A service acknowledgment cannot
prove delivery to a phone. Mac-off continuity must be checked separately
from local file availability. The [implementation plan](../../plans/027-lulu-openclaw.md)
tracks the checks. This decision neither replaces ADR 0165 for existing
profiles nor establishes production readiness.
