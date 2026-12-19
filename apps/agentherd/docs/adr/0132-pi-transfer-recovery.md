# ADR 0132. Recover a local Pi writer after a host crash

Accepted for the isolated Lulu preview, 2026-12-19. Extends ADR 0131.

A shutdown ticket identifies work to reconcile. It cannot prove that the
previous host or its bridge has exited. Keep a separate writer claim in the
local SQLite database. Bind it to the task, start time, session, host PID,
platform and hostname digest, and a unique attempt ID. Record the launch
gap before spawn. The ACP client reports the private group synchronously
before initialization. Live handoff retains the same claim until retirement
and replaces its group only after the old group disappears.

On POSIX, a restart or an explicit owner retry may recover a matching claim
inside a write transaction. Require ESRCH from signal zero for the host
and each recorded private group. A host which explicitly finished its
operation can leave a settled claim for a surviving group. In that case
the group must still disappear. A pre-launch claim has no group yet.
An interrupted spawn without group registration, permission errors, PID
reuse, legacy records and mismatched ownership all block recovery. Never
terminate a process from persisted identifiers. Never use an age cutoff.

Keep unresolved prompts and existing shutdown tickets. Fence a recovered
session for desktop review. Do not inherit a grant, retry a prompt or
assume an outside action succeeded. Other hosts skip occupied open tasks
and their actions during restart. Recheck ownership when writing a board
snapshot or committing a phone turn.

This assumes a trusted local database in a single PID namespace. A hostname
digest is a mismatch check, not machine authentication. Database migration,
Windows and descendants that leave the private group require separate
verification. A crash in the launch gap still requires manual review.
