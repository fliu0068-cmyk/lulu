# ADR 0174. Keep project execution on a separately installed device

Status: Local implementation. Extends [ADR 0165](0165-lulu-personal-service.md)
and preserves the [coding guard](0007-tiered-decisions-fail-open-to-human.md).

## Context

A personal conversation must keep working without a coding runtime. Reconnecting
a sleeping computer must not recreate a request whose outcome is uncertain.
A device should receive only the operation its local policy permits.

## Decision

The personal service accepts a dedicated, exact owner command. It has no executor
dependency. A configured route binds one owner to one device and one project. An
operator supplies an authenticated exchange. No runtime, remote shell or service
credential is discovered. The route projects the command to a registered task name.
A task cannot be inferred from a quoted example, a failed mail submission or a
model response.

Negotiate protocol version 1 and an installation session before dispatch. Persist
the registration in the conversation before a single run attempt. The device
journals a request before calling its local handler. Bind the receipt to the device,
project, task, session, request and original five-minute deadline. Persist only an
exact, bounded text result after checking its digest. Query or cancel against the
same registration. A different installation cannot complete the original request.

## Consequences

A lost receipt can leave a request unresolved. Reconnect and installation have no
replay loop. Removing the package leaves the saved artifact and timeline in the
personal service. The operator keeps the separate device journal for outstanding
lookups. The built-in example prepares a reviewed change as a patch without editing
the workspace. It does not grant general project access. Registered handlers and
the private transport remain trusted and must enforce their own constraints.
Cancellation prevents a late result from being accepted. It cannot undo an
independent side effect. Ordinary desktop execution, data migration, retirement of
an old channel and public distribution each retain their own checks.
