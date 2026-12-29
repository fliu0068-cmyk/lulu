# Plan 027: Continue one Lulu conversation on OpenClaw while the Mac is off

## Status

- Milestone: isolated source preview, field checks pending
- Size: L
- Risk: HIGH for real routing and effects
- Depends on: [ADR 0180](../docs/adr/0180-lulu-conversation-and-initiative.md), [0181](../docs/adr/0181-lulu-openclaw-runtime.md), [0182](../docs/adr/0182-lulu-initiative-and-persona.md)
- Planned at: `8c0d0217b46b8bab65f9131f5285bf1768aa3d3f`, 2026-12-30
- Contract: [new profile](../docs/spec/11-lulu-openclaw.md) and [E2E checks](../docs/spec/07-delivery.md#e2e-lulu-openclaw)

## Why this matters

One owner can ask about a paper on Weixin, continue on the pet and later
reply to a verified update. A disconnected Mac removes only its own
capabilities. A failed optional activity must not block the initial answer.

## Baseline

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

## Integration record

The [source preview](../../lulu-openclaw/README.md) uses a new directory and a
single Gateway. [Core #155](https://github.com/fliu0068-cmyk/lulu/pull/155)
and [pet #156](https://github.com/fliu0068-cmyk/lulu/pull/156) merged in
that order. The [host change #157](https://github.com/fliu0068-cmyk/lulu/pull/157)
owns the combined tests. The source preview leaves the installed service
alone. These findings concern this profile only.

| Scenarios | Evidence | Boundary |
| --- | --- | --- |
| OC-01, OC-07 | A paired client sent an ordinary message to OpenClaw 2026.12.23. The first answer and start of observation took about 2.8 seconds in one local run. Independent foreground and observation 503 cases count provider requests. A new owner turn can succeed after failure. | The model endpoint is a synthetic HTTP server. The timing is a sample, not an SLA. |
| OC-02 | A real paired node returned one filename from a selected directory. Offline and revoked cases were checked separately. A public page fetch succeeded. A public web search timed out and returned a provider error. | The search tool was exposed. No successful public query is claimed. No private PDF content was read. |
| OC-03, OC-04 | The independent core tests exercise duplicate evidence, out-of-order completion, scoped forgetting, changing originals and interrupted publication. The adapter also fences a message arriving between dispatch and prompt preparation. | Test sources and controlled owner events, not live publication. |
| OC-05 | The installed scheduler created two one-shot reminders through the paired operator. One was cancelled. After a Gateway restart, the remaining literal reminder appeared once without a model request at the due time. The independent opening types have separate eligibility checks. | Main conversation only. A stop between claiming a reminder and recording its text can lose that occurrence. |
| OC-06, OC-08 | One assistant opening was read from history and referenced in the following model request. The client restored simulated Weixin history after disconnect. The offline route replay uses Tencent 2.4.10, SDK functions and synthetic inputs. | The replay projects some host events. It does not exercise login, a phone, a physical Mac shutdown or production networking. |
| OC-09 | The CLI checked fresh, login-only and selected configurations. Reuse, wrong owner, mixed credentials, an existing receiver lock and changed settings are rejected. | A directory check cannot establish whether a remote listener has stopped. |

A terminal assistant error can accompany an SDK success event. The adapter
requires an actual completed answer before optional model work. Disabling
ordinary provider retry alone did not stop two independent context checkpoint
requests. The profile also disables automatic pre-compaction, idle summaries
and automatic memory flush. A separate `before_model_request` policy stops
the pinned host's overflow recovery from silently summarizing and retrying a
request. With a synthetic `context_length_exceeded` response, the client got
an error after one provider request, three earlier replies stayed in the
same session and a fresh turn succeeded. Explicit notes use an owner-only action in the
host workspace. The native memory index can lag a file update.

One local rerun had less than 512 MiB free. The Gateway reported ready
while plugin source loading failed. The launcher now checks the volume
before startup. Both the conversation and reminder services must signal
readiness before the Weixin receiver starts. The reminder test also checks
registration and verifies the stored job marker before trusting a schedule.

See the [operator guide](../../lulu-openclaw/README.md) for exact commands,
known hold behavior, setup and rollback. Do not promote this evidence to a
live Weixin delivery, a model quality evaluation or a release approval.

## Done criteria

- [x] Accepted decisions and their implementation boundaries are indexed.
- [x] Initiative and persona tests pass, including restart and withdrawal.
- [x] A real host loads the plugin and handles chat, tools and failures.
- [x] The pet keeps the same conversation and loses only local capabilities when offline.
- [x] The isolated route covers opening and reply, cancellation and lost-acknowledgment recovery across the Gateway and client suites.
- [ ] Check one live conversation across Weixin and the pet with the Mac powered off and back on, then confirm phone receipt separately.
- [x] Each result distinguishes fixtures, loopback, live provider, physical device and rollout.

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
