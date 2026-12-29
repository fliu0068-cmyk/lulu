# ADR 0171. Select capabilities on a private managed profile

Status: Local candidate, 2026-12-28.

## Context

The [read-only service](0165-lulu-personal-service.md) has one device writer.
An appointment must survive a restart, but an old appointment cannot make
chat discover a scheduler, a coding agent or a credential on its own.

## Decision

Require an explicit host selection and a separate owner-only policy bound to
one owner, bot, sender and generation. Reject unknown features, missing
adapters and mismatched profiles. A one-use selection combines the permitted
callbacks with the existing host model. Operator-provided adapters are trusted
code. Chat and model output cannot edit the selection or register adapters.
A changed policy stops use until a fresh start. Use one existing receive loop.
Start timers only after an empty continuous drain. Release timers during
recovery, stop or unbinding. Keep the existing model and submission counters.

An independent mail interpreter cannot release a pending appointment or a
research candidate. Select the mail adapter on its own until a joint decision
can be proved safe. Research receives no sender. Device pickup still requires
the exact original and a transport able to send it.

## Consequences

A normal profile is unchanged. Never enable a candidate by changing a running
installation. Pause it before changing the policy. Reverting to the ordinary
read-only configuration cannot undo an external submission. Keep the original
database and reconcile unknown outcomes. An older program needs an independent
compatibility check before it can open a newer profile.
