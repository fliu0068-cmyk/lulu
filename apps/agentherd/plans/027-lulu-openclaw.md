# Plan 027: Continue one Lulu conversation on OpenClaw while the Mac is off

## Status

- Milestone: opt-in Lulu personal profile, IN PROGRESS
- Size: L
- Risk: HIGH for real routing and effects
- Depends on: [ADR 0180](../docs/adr/0180-lulu-conversation-and-initiative.md), [0181](../docs/adr/0181-lulu-openclaw-runtime.md), [0182](../docs/adr/0182-lulu-initiative-and-persona.md)
- Planned at: `8c0d0217b46b8bab65f9131f5285bf1768aa3d3f`, 2026-12-30
- Contract: [new profile](../docs/spec/11-lulu-openclaw.md) and [E2E checks](../docs/spec/07-delivery.md#e2e-lulu-openclaw)

## Why this matters

One owner can ask about a paper on Weixin, continue on the pet and later
reply to a verified update. A disconnected Mac removes only its own
capabilities. A failed optional activity must not block the initial answer.

## Current state

The baseline [personal service](../docs/spec/10-personal-service.md) owns a
Pi-derived loop and a separate read-only tool list. The listener coordinates
both reminder and research timers. The [design review](../../../docs/lulu-personal-architecture.md)
maps these paths to the ten decisions. Keep the existing entry unchanged.
Run `git diff --stat 8c0d021..HEAD -- apps scripts/lulu-v2/weixin` before
integration. Recheck changed assumptions before continuing.

## Scope

Build an isolated host, independent initiative module, thin plugin and pet
client. No in-place upgrade, history transfer, background access to private
Mac files, second receiver, coding agent, distribution or production cutover.
Reference projects are optional. Use Node 24 compatible with the pinned
OpenClaw release. Exercise stable SDK behavior against 2026.12.23 before
considering upgrades. Use a fresh directory and synthetic identities.

## Steps and checks

### 1. Establish the contracts

Check [the ADR index](../docs/adr/README.md), the spec and Q01–Q10 against
each other. Give each state transition one owner. Pin evidence for SDK
behavior, especially what an assistant notice adds to the following turn.

**Verify** with `git diff --check` and a local Markdown link scan.
The old spec and all existing profile entry points remain usable.

### 2. Implement independent initiative

[Issue 152](https://github.com/fliu0068-cmyk/lulu/issues/152) owns
`apps/lulu-openclaw/core/`. Deliver the contract for observing a real turn,
applying evidence, releasing or cancelling pending work, persona updates and
a bounded cycle before integrating the plugin. Use injected host functions.
Persist revisions and publication claims across restarts. Compare all three
opening types with no activity, busy input and explicit withdrawal.

**Verify** with Node's test runner on the core tests. Check the same turn
twice, a corrected topic, forgetting and replay, a source changed in flight,
a busy owner, daily limits and a crash around publication. A check that
ends in silence can pass. Importing the core must not load OpenClaw.

### 3. Wire the Gateway

[Issue 153](https://github.com/fliu0068-cmyk/lulu/issues/153) owns the
manifest, entry point, host adapters and isolated launch instructions.
Check the SDK while step 2 runs. Integrate only after its contract is
available. Keep the ordinary model path native. Authenticate an owner
before observation. Limit background tools and never turn a tool result
into a new user request. Keep channel delivery separately opt-in.

**Verify** the actual plugin loads on the pinned host. Run a direct answer,
a permitted tool, a failure with request counting, a cancelled candidate,
a successful assistant opening and its follow-up. Compare route mismatch,
disabled delivery, stale state and unknown send outcomes. Verify reminders
separately with a synthetic schedule and no external recipient.

### 4. Connect the pet and optional Mac node

[Issue 154](https://github.com/fliu0068-cmyk/lulu/issues/154) owns
`apps/lulu-pet/`. This can proceed alongside steps 2 and 3 using the same
session contract. Keep the privileged client separate from rendering.
Limit file lookup to an active owner grant. Do not assume a path in cloud
history exists on the Mac.

**Verify** a phone question followed by a pet continuation. Disconnect
the client, publish on the host, reconnect and check order without
resending. Exercise expired access, cancellation, unauthorized paths and
an offline node. An isolated client test cannot prove phone receipt.

### 5. Integrate, check and hand over

Use one fresh profile, one session and generated test data. Exercise the
[scenario matrix](../docs/spec/07-delivery.md#e2e-lulu-openclaw). Record
versions, request counts, first-answer time, background activity, failure
stages and any skipped integration separately. Keep private identifiers out
of reports. Attach exact verification commands to the owning change.
Check the final diff independently after each change, run applicable
workflows, and confirm the actual main commit after merging.

## Done criteria

- [ ] Accepted decisions and their implementation boundaries are indexed.
- [ ] Initiative and persona tests pass, including restart and withdrawal.
- [ ] A real host loads the plugin and handles chat, tools and failures.
- [ ] The pet keeps the same conversation and loses only local capabilities when offline.
- [ ] The combined route handles an opening, a reply, a cancellation and a lost acknowledgment without duplicates.
- [ ] Each result distinguishes fixtures, loopback, live provider, physical device and rollout.

## Stop conditions and rollback

Stop only the affected step on an identity mismatch, an uncontrolled
external action, an ambiguous publication or a requirement to reuse an
active binding. A missing device or phone confirmation leaves that field
check open. Keep running independent offline checks. If the host cannot
honor a contract, document the failing input and withhold the affected
feature. Do not relax a test or access policy to pass.

Disable initiative, stop the isolated Gateway and close the optional client.
Return to the unchanged previous profile only after verifying a single
receiver. Preserve stores and unknown outcomes. Do not replay pending work.

## Maintenance notes

Keep adapter code out of the core. Repeat the host compatibility checks
when upgrading OpenClaw. Check ownership, original verification, cancellation
and delivery before considering a different initiative engine.
