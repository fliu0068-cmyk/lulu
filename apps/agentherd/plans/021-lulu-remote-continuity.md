# Plan 021: Continue a private Lulu conversation while the Mac sleeps

## Status

- Milestone: Lulu L7, a time-limited owner pilot. Size L, risk HIGH.
- Depends on [020](020-lulu-personal-conversation.md) A2–A4, L6, P6 and [ADR 0166](../docs/adr/0166-personal-service-host.md).
- Planned at `9dd4773f60d084a07c258576d6a723f936383f10`, local L6 tree `a61961580d749665b9cdf711641a6434e449513d`, 2026-12-27. Local issue draft L7.

## Historical handoff boundary

[Plan 023](023-lulu-managed-connection.md) tracks the subsequent Mac management,
startup and recovery work. The following account records the earlier handoff.
Phone visibility and a real sleep test remain separate acceptance items.

At handoff, the machine owner coordinated installation with the server operator.
The operator confirmed a compatible Ubuntu x86-64 machine and created an empty
private directory. No upload, startup or real binding followed. Hand off the
standalone Linux payload and the configuration contract. Do not run more
rehearsals or change the host in this workstream. A direct start may proceed
without Step 2. Its unrun recovery checks stay open. The remaining steps below
are acceptance references, not commands to execute during handoff.

## Why this matters

A phone must receive a known opening while the desktop sleeps. A follow-up and
correction must use the same history. See [the personal spec](../docs/spec/10-personal-service.md).
Separate owner approval for this pilot is required. Plan 020 stays local.

## Scope at handoff

First check `git diff --stat 9dd4773f..HEAD -- apps/agentherd scripts/lulu-v2 docs`
and compare the working tree to the L6 snapshot, including untracked files.
The local host binds loopback. The combined provider test used synthetic HTTP.
There is no mobile evidence for this combination. A successful library import
does not start a process. Do not use a public socket, change a system service,
purchase infrastructure, migrate history, release, or alter the installed app.

## Steps and tests

1. **L7a. Establish the environment.** Verify the authorized existing machine and
   account in the private console. Read architecture, memory, disk and running
   consumers. Use an empty private directory, verified Linux Node 24 and the pinned
   L6 payload. Check hashes before extraction. Do not install global packages.
   Verify with `node --version`, `node --input-type=module -e "import 'node:sqlite'"`
   and an inert import of the built module. Reject any mismatched digest.
2. **L7b. Optional Linux recovery evidence (deferred).** The verification
   fixtures belong to the separate L6 development kit, outside the runtime.
   Use only synthetic profiles. Run the `node bin/check-host.mjs "$PWD"` and
   `node bin/check-weixin-host.mjs "$PWD"` against both production dependency
   trees. Require a local-only listener, clean shutdown, authenticated catch-up,
   no replay and rejection of a different binding. No live login in this step.
3. **L7c. Prepare a bounded live session.** Keep the transport private. Check
   local and remote consumers before fresh owner binding. Use only private pipes
   or an authenticated encrypted transfer to this machine. No secret in source,
   command arguments, console history, diagnostics or deliverables. Limit live
   input to agreed test text. Before QR login, specify the recipient, duration,
   send and model caps, stop control and possible invalidation of an old login.
   Check a wrong sender, a stale or absent context, a failed poll, duplicate
   input and unknown delivery in a synthetic run before live use.
4. **L7d. Observe the phone.** Get an owner-only round trip. With the Mac
   asleep and no wake-up message, issue one agreed opening. Record the elapsed
   silence, result, phone visibility and duplicate count independently. The
   owner follows up and corrects the turn. On wake, authenticate a client,
   fetch the contiguous history twice and expect zero new entries on the
   second read. Record actual desktop UI separately. Test restart without a new
   inbound message separately. A short test says nothing about overnight use.
5. **L7e. End the pilot.** Check process identity, stop the pilot listener and
   confirm closure. Preserve the isolated profile and unresolved receipts. Use
   a compatible reader only. Report storage and ask once before any cleanup.

## Done criteria and STOP conditions

- [x] Machine and private directory confirmed. No system-wide changes.
- [ ] L7a runtime and actual startup confirmed by the server operator.
- [ ] L7b Linux recovery evidence deferred. This does not gate first startup.
- [ ] L7c has exclusive binding, verified custody and enforced limits.
- [ ] L7d has separate evidence for provider acceptance, owner visibility,
      real sleep, continuity, correction, catch-up and restart without input.
- [ ] L7e and [plan index](README.md) reflect actual results and open gates.

Stop the affected step on target or identity mismatch, a competing listener,
an unavailable private path, exposure risk, a lost record, duplicate delivery,
a second failed check without new evidence, or an unplanned protocol change.
Hold an ambiguous outcome. Never retry it automatically. If stopped, keep local
and remote evidence separate and continue only independent checks. Any required
product work gets a scoped change and negative test before implementation.
