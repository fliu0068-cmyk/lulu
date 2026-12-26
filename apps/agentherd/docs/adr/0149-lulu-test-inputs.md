# ADR 0149. Revise named test inputs before one restricted run

Status: Local implementation

## Context

An owner preparing a [restricted test](0141-lulu-project-tests.md) may
need one module in a sibling folder and a different place for the scratch
file. Access to every file in that folder would expose unrelated work.
The selected modules can execute code inside the test.

## Decision

Accept a replacement from the paired owner for a pending restricted
request. Retire the old card and its references before validating the
replacement. Keep the original entry, project and runtime. Require both
a complete module list (possibly empty) and one scratch directory. The
cache-only operation keeps the selected modules. Neither operation runs
a command. Show the complete new scope and require a new decision.

Record identity evidence for each external file and its containing
directory. Match retained input evidence by name across revisions.
Recheck the selection at launch. Keep directory descriptors out of the
child. Pass individual file descriptors and one unlinked scratch file.
Resolve relative CommonJS imports from the importing module using only
the selected sources. The same sandbox still applies to the entire run.

## Consequences

A script may import a selected file by relative path. It cannot use
ordinary filesystem calls to open that path, enumerate a sibling folder
or use the old scratch location. Removed inputs cease to be available
through the loader. The owner must initiate another request if the
replacement fails. This flow cannot install packages, select machine
access or extend a [saved check](0145-lulu-project-check.md).
