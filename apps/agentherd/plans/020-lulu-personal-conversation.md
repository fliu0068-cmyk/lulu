# Plan 020: Continue one Lulu conversation while the desktop is offline

## Status

- Milestone: Lulu personal service, first local slice
- Size: L
- Risk: HIGH
- Depends on: 001, 005, ADRs 0165 and 0166. The coding catalog in 019 is deliberately outside this entry.
- Planned at: 9dd4773f60d084a07c258576d6a723f936383f10, 2026-12-27

## Why this matters

An owner who asks about an opening from a phone should be able to save the answer and
continue on the desktop. See [the personal spec](../docs/spec/10-personal-service.md).

## Current state and drift check

Run from the repository root before editing. Check the current branch, remote main and
open work. Use the legacy native channel, discovery, document and rollback tests as controls.

```sh
git diff --stat 9dd4773f60d084a07c258576d6a723f936383f10..HEAD -- apps/agentherd scripts/lulu-v2 docs
```

The previous Host combines discovery, coding, agent approvals and a local listener.
Its existing storage and protocol must remain usable. A separate profile starts empty.

## Scope and steps

1. A0. Pin Node 24, pnpm 11.18.0 and the separate Weixin npm lock. Verify the baseline.
2. A1. Compose the read-only model loop and a desktop entry that works without an executor.
3. A2 after A1. Commit complete batches. Test failures before and after dispatch and stops
   with no model budget. Freeze old sends until all available input has been considered.
4. A3 after A2. Add authenticated history, catch-up, reference resolution and part receipts.
5. A4 after A3. Exercise a fake provider while the desktop is offline. Verify unknown
   outcomes and missing context. Keep the live phone test separate.
6. A5 uses A1 identities and A2 request keys. Import two synthetic profiles twice.
   Verify every recoverable original and preserve evidence for every unresolved record.
7. A6 joins A2, A3 and A5. Open, reply, correct, save, restart, reconnect twice and read back.

## Verification and done criteria

From this workspace run `pnpm exec vitest run --maxWorkers=1 packages/personal-service/test`
and `pnpm --filter @agentherd/personal-service typecheck`. Check the renderer, native adapter,
legacy controls, lock, ADR, E2E table and index. An offline pass requires no cross-owner
data, duplicate send, stale action, lost committed original or coding process. See
[delivery](../docs/spec/07-delivery.md). A full handover also requires actual phone receipt,
a verified source inventory and recovery on a compatible service. Do not infer those here.

### Last local review

Check `personal-channel.test.mjs` at the outer boundary and `interests.test.ts` and
`proactive-service.test.ts` in the service. An unreadable direct owner event must stop
older work from overtaking it. Recovered restrictions must survive a second message,
and quoted instructions cannot grant or change authority. The interpreter and the
synthetic journey must use the same source span contract. These checks are local.
They do not establish the real provider's ability to interpret a conversation.

Follow-up for P4. Two scripted classifications initially deleted a synthetic watch
from inside an escaped JSON quotation and a tilde fence. After the narrow correction,
the same local device replay kept both watches, kept the ordinary quotation and
applied the independent owner instruction. The earlier combined run was not repeated.
The real interpretation, device, migration and delivery gates remain open.

## STOP conditions and maintenance

Stop the affected switch on a trust boundary failure, a lost record, an unplanned protocol
change, competing listeners, an unresolved source, or a repeated check failure without new
evidence. Keep the legacy entry intact. Do not connect a real owner, deploy, migrate live
data or publish as part of this plan. Treat the separate draft for public-page retries
as a different change. Do not stack a second retry loop on it.

## Local integration after A6

The following work is in progress on the same isolated branch. A local fixture
unblocks integration work. It does not authorize a production cutover.

| Step | Inputs | Evidence and remaining gate |
| --- | --- | --- |
| P2 | A1 identities, A2 step keys, A5 inventories | Two synthetic profiles, duplicate import and verified base plus block changes. Real inventory, capacity, encrypted off-site recovery and listener handover remain open. |
| P3 | A2 order, A3 timeline, P2 evidence | Injected public reader and selector, persisted candidates, original checks before publication and delayed delivery. No production search network or live page attestation. |
| P4 | P2 provenance, P3 cancellation and timing | Direct controls in the foreground. Tool-free extraction after the answer. Shared opening budget, per-device leases and continuation on one timeline. Real classification and calibration remain open. |
| P5 | A3 owner transport, P2 immutable versions | Private save, owner pickup and optional mail body steps. Only fake dialog and sender results. No live mailbox, attachment submission or recurring delivery claim. |
| P6 | A1 import boundary, P2 and P5 replacement paths | Explicit isolated client and service builds. Runtime smoke used verified full-lock dependencies. The initial offline install lacked registry policy data. The new online install and a subsequent cached offline install both passed. No install, extension or release sign-off. |

Run the personal service tests above, desktop `personal-*.test.ts` and the outer
`scripts/lulu-v2/weixin/personal-channel.test.mjs`. Check the [local guide](../../../docs/lulu-personal.md)
before building either directory. Keep the old entry until the live gates pass.

## L6. Standalone host after A6

[ADR 0166](../docs/adr/0166-personal-service-host.md) covers the operator and the optional
provider entry. Build in a fresh directory. Use the [local guide](../../../docs/lulu-personal.md)
for `check-host.mjs` and `check-weixin-host.mjs`. These are separate from the original
desktop release. The frozen service closure installed online with 88 packages. A fresh
offline directory reused them with a recent policy check. The opt-in transport needs its
own npm lock and the project's matching npm settings. Its clean install added 32 packages.

The two-client rehearsal checked restart, cancellation, an unknown submission, a saved
version and an empty second catch-up. Separate live checks reached the model from a
paired device and returned one fixed test reply to a phone. The owner confirmed one
visible reply. The combined process used synthetic HTTP responses for both providers.
Do not count either isolated check as a live end-to-end conversation. Remote continuity,
long silence, credentials after restart and migration still need independent evidence.

### Handoff to a separate pilot

L6 was recorded in this plan after the implementation. The original A1 built the
conversation entry, A4 used a fake provider and P6 verified isolated builds.
A process that owns credentials, remains alive and restarts was a missing
dependency. Preserve the local stop conditions above. [Plan 021](021-lulu-remote-continuity.md)
tracks a separately authorized trial, with its own checks and rollback.
