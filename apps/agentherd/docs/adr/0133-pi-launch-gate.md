# ADR 0133. Gate Pi execution and rescan abandoned transfers

Accepted for the isolated Lulu preview, 2026-12-19. Extends ADR 0132.

A host can die between spawn and the first database write that names the
private group. On POSIX the ACP client confirms support for a launch gate
before spawning. Only that confirmation changes the legacy starting state
to gated. The group leader is a fixed shell script that waits for one line
on a dedicated pipe. Pass the command as separate arguments. Leave stdin
for ACP. Record the group under the original writer token before permitting
exec. Losing the host before permission closes the pipe. The target cannot
run. Once permission is possible the durable record already names the group.

A gated record can be recovered after confirmed host absence. An older
starting record still requires review. A recorded group must disappear
even if the host is absent. Never infer absence from elapsed time.

While the shared host runs, check pending claims every ten seconds using
the injected clock. Stop the timer before shutdown. Recheck the token in
the recovery transaction and restore only recovered tasks. Do not repeat
the startup sweep or start a model. Queue late interruption summaries as
plain text so they cannot replace a pending question. Retain unresolved
submissions. Retry failed local releases by exact token and defer notices
until the board write succeeds.
