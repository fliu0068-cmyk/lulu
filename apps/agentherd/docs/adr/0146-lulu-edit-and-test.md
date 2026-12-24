# ADR 0146. Offer one edit and an account-wide test in a single request

Status: Local implementation

## Context

An owner may need to change one existing document and then test the
project in place. Requiring a second conversation after the write makes
it harder to see which steps ran. The project permissions in ADR 0140
and ADR 0145 never permit account-wide execution.

## Decision

Recognize a complete standalone owner instruction before looking up
remembered edits. Require the owner to name one existing file inside one
project and the exact old and new text. The instruction must state
whether the command is a test or installation followed by a test.
Validate the project independently with the native file and task helpers.
Both must observe the same directory identity.

Display one high-risk card. It lists the edit, file, project, commands,
time limits, access to other files and the network, and possible data
transfer. Allow only these three outcomes.

- The file step makes exactly one replacement and ends the request.
- The explicit machine choice permits the replacement and the named
  command sequence for this request alone.
- Denial ends the request without a write or script launch.

A pending decision expires in five minutes. Once accepted, the sequence
shares one five-minute execution budget. Revalidate the held project
and package observations before the machine sequence makes a write.
Use the bounded file operation from ADR 0139. Continue only on a
structured, confirmed edit. At launch, the helper in ADR 0141 checks
the original directory, runtime and package inputs again. Do not infer
execution rights from the text of a result. Do not persist this choice.

## Consequences

A newly denied operation, revocation or shutdown blocks later starts.
A native replacement already in progress can finish. An account-wide
script may change the file again, use the network or leave a detached
process. Lulu cannot roll these effects back. Distinguish the verified
write from the state of the file after arbitrary code ran.

Summarize the write, installation and test in one result. A failed
install leaves the test unstarted. Report a nonzero test exit separately
from a launch failure. A lost response leaves an unknown outcome.
Never repeat the operation to discover what happened. A new request
always requires a new machine choice.
