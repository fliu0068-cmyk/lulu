# ADR 0175. Bind built-in controls to the selected personal profile

Status: Proposed. Extends [0171](0171-managed-capabilities.md) and
[0169](0169-signed-personal-update.md).

## Context

A managed operator could select a capability but had to supply application
callbacks to interpret an owner request or read a source. A distribution
needs one way to validate these choices without giving a chat turn access to
configuration or adding another listener.

## Decision

Keep the absent selection read-only. Version 1 retains the external adapter
contract. Version 2 builds its controls from a closed set of feature names.
Use the existing owner binding and model counter. Accept public lookups only
through a separately selected policy. The fixed catalogue remains available.
[ADR 0176](0176-public-web-discovery.md) adds optional open discovery. Never infer a subscription from a
catalogue entry. The selected owner can narrow a watch even during recovery.

Ship the offline preparation command in an operator directory, separate from
the fixed signed program. A dry check reads a private request file only.
Preparation writes a new directory and cannot activate it. Reject mail in
version 2. The optional sender-free build drops the legacy sender too.

## Consequences

A program update alone enables no new access. An operator must still inspect
the selected account, time zone, request budget and sources before activation.
An unavailable source cannot be replaced by a model claim. Active site
coverage, owner relevance and receipt on a phone need separate observation.
