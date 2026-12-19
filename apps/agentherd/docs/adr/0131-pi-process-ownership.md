# ADR 0131. Verify the Pi bridge group before transferring a session

Accepted for the isolated Lulu preview, 2026-12-19. Extends ADR 0127.

A Pi child can close its pipes and still leave a helper running. A board
refresh can also persist an end timestamp before the bridge exits.

On POSIX, launch each Pi bridge as the leader of a private process group.
At the exit event, require a requested, unforced, zero-code shutdown.
Probe only the group created by this spawn with signal zero. Only ESRCH
confirms absence. Never send a termination signal based on this probe,
a historical PID or a task record. Keep the existing isolated cancellation
path separate from the desktop group.

Before closing a saved desktop Pi, reserve a unique shutdown ID in the
existing release slot. Do not replace a handoff already in progress.
Allow an ordinary close to clear only its own ID after the bridge exit
and task ownership checks. For a handoff retain the release ID until
the isolated prompt reservation. Close the isolated bridge before
committing a reply. Unverified exit leaves the reservation for review.

A descendant that starts another session can leave this group. Windows
currently checks bridge exit without the POSIX group probe. Neither case
provides proof that all descendants exited. No permission or credential
is recovered from the shutdown ID.
