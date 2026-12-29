# ADR 0173. Keep personal mail interpretation separate from submission

Status: Local implementation, 2026-12-28. Extends [ADR 0165](0165-lulu-personal-service.md).

## Context

An owner can ask whether to send a letter, request a draft or ask Lulu to send a
particular version. A name supplied later can resolve a recipient only for an
existing instruction. An attachment or a reported instruction may itself contain
a different address. A weekly request also needs a fresh decision about the
eligible final version at each occurrence.

## Decision

Keep the optional mail capability on the personal writer. An injected Pi model
can propose one structured interpretation. Its only tool describes that proposal.
The writer checks the complete current text, the cited range and the proposed
order. It resolves the recipient and files independently. Keep the existing
trusted classifier interface for local fixtures. Neither path can start a coding
task, modify a project, grant approval or discover credentials.

Use one provider claim for a single body and its optional exact attachment.
Require independent attachment support from the account. Persist references,
lengths and digests. Resolve bytes from the owner's store again before submission.
The original remains available for private pickup if submission fails.

Represent an explicit weekly rule with a standing action that is never submitted.
This reuses the writer's stop, hold and recovery rules. Each eligible local week
gets an independent action and receipt. Keep skipped weeks in the same request.
A trusted clock invokes the mail capability. It never starts a timer on import.
An injected owner workflow supplies finalization evidence. No model supplies a
final flag. When a submission is uncertain, use the original account and claim ID
to query the provider. Never create a replacement claim for the same occurrence.

## Consequences

No new database tables, system services, model credentials or provider connections
are required. The managed read-only host still refuses mail. A missing clock tick
does not cause a late send. The current adapter supports one attachment and weekly
body delivery. It cannot prove human receipt, reading, live provider support or
model accuracy. Check those separately with an authorized account and scope.
