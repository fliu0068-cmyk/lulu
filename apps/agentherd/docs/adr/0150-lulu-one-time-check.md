# ADR 0150. Approve a literal edit and a restricted test once

Status: Local implementation

## Context

An owner may want to make one change and run a named check in place
without storing a project permission. The machine command in ADR 0146
has broader effects than this request needs.

## Decision

Reuse the file operation from ADR 0139 and the named input validation
from ADR 0145. Keep the original decision, project identity and launcher
observations in memory. Require a fresh, standalone owner request and
a choice specific to the two effects. An edit-only decision stops after
the file step. A test-only answer, a machine answer or an existing grant
cannot authorize the pair.

The script and up to eight selected modules must be direct children of
the same verified project. Use the private scratch file in that project.
Keep the launcher restrictions from ADR 0141, including those on child
processes. Reject a different root, an external input, a cache override,
a missing preflight or an unverified helper. Do not offer a wider mode.

Check the original observations before dispatching the combined choice.
Require a confirmed write from the file helper. The launcher checks its
observations again when it starts. Recheck binding, cancellation and
policy between the two steps. Use one expiry and one execution budget.

## Consequences

The script cannot read the document. The file helper verifies the edit.
Report the observed test exit separately in the same result. A change
between the write and the launch may leave a completed edit and no test.
Preserve that edit, report uncertainty and never retry automatically.
No permission record or executable command survives this request.
