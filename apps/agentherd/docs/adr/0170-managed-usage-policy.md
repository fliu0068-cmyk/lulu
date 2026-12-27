# ADR 0170. Let a local operator select ongoing managed usage

Status: Local implementation, 2026-12-27. Extends [ADR 0167](0167-private-owner-controller.md)
and [ADR 0166](0166-personal-service-host.md) for the managed profile only.

## Context

Six Weixin submissions can end partway through a conversation. Each split part
and every model HTTP attempt can consume capacity even if its result is lost.
A signed program change, a login or a chat message cannot authorize more spending.

## Decision

Require one private policy file. Keep the existing six-part pilot and its positive
host request limit. A trusted operator can explicitly select ongoing use for both
counters in that same file. Keep the finite host settings intact for a return to
pilot use. Keep the model, output ceiling, single attempt, owner, binding, recovery
and cancellation checks in both modes.

Pin the policy when opening the writer. Check the file before each reservation.
A discrepancy disables both kinds of submission until a controlled pause and start.
Seal the mode with the existing resume intent. An old running profile without a
recorded mode can only resume the pilot. A crash cannot authorize a change.
An expired login cannot clear resume intent. A failed automatic resume requires
an explicit pause before a new scan. Keep the original counters in the vault and SQLite. Stop before loss of integer
precision. A failed reservation cannot grant permission.

Report the selected mode and both cumulative counts separately from availability.
Use an additional ongoing readiness flag. Original clients require a positive
remainder for readiness, so they see no remaining allowance and no send readiness
in ongoing mode. See [the wire contract](../spec/10-personal-service.md#managed-usage-policy).

## Consequences

Ongoing operation has no fixed trial budget. The owner remains responsible for
provider charges. Before changing modes the operator must check outstanding work
and settle the writer. Returning to pilot use preserves every reservation.
A reader that rejects a counter above six cannot reopen such a profile. Never
restore a previous counter to make old code start. The controller has no policy
setter and the program update carries no owner configuration.
