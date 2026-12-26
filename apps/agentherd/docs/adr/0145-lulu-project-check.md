# ADR 0145. Remember one restricted check for an exact project edit

Status: Local implementation

## Context

[ADR 0140](0140-lulu-project-edits.md) permits a specific kind of owner
edit. [ADR 0141](0141-lulu-project-tests.md) asks for a fresh decision
for every standalone test. The owner also needs to repeat a combined
request without granting general authority to run project code.

## Decision

Keep the original edit action unchanged. Offer a separate project choice
that names one top-level CommonJS test and up to eight read-only modules.
Show the project, scope and names before accepting. Save no command,
arguments, environment, custom cache or file content. Saving never runs
the script or edits a file. A new selection requires revocation and a
new decision.

Use a versioned action in the existing project table. Its canonical
payload holds the ordered names and a fingerprint of the observations
from the restricted launcher. These bind the project, its own scratch
location, Node, the OS sandbox launcher and the input files. This is
metadata evidence, not a content signature. Bind the action to the same
private receipt and live profile as the text decision. Old readers ignore
the unknown action. An edited row or a database-only restore after
revocation lacks a matching receipt. A full profile restore is outside
this guarantee.

Only a new, standalone, paired owner instruction can request both steps.
Capture the exact row before awaiting any metadata. Verify the choice
when offered, when accepted and before the edit. Recheck policy, binding
and the same decision before the next operation. The launcher compares
the held file observations again before running the selected check.
A changed input suspends that test. A plain edit may still use the
unchanged text scope. A combined request cannot silently become a plain
edit or a one-shot test.

One five-minute deadline covers both steps. Only one combined request
per decision can run at a time. Revocation aborts that request. Stop a
running restricted process group, but let an already dispatched native
file swap finish its checks. A later grant cannot resume that request.

## Consequences

The edit helper must return a structured, confirmed change before the
test can start. Report the two outcomes together, retaining a completed
edit if the second step fails or is cancelled. The script can list the
project root but cannot read the edited document. Its exit status says
nothing about the content of that document. Never retry, install, send
a file or fall back to account-wide execution.

The desktop can display the decision even when the check is unavailable.
The owner can inspect and revoke it from either surface. No schema change
or migration of existing edit decisions is needed for this extension.
