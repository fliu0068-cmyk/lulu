# ADR 0179. One model selection for the private Lulu service

Status: Proposed. Extends [0166](0166-personal-service-host.md) and [0167](0167-private-owner-controller.md).

## Context

The original live profile name determines the database owner and capability binding.
Renaming it to select a different model would disconnect the existing history.
A network error must never move a private conversation or a charge to another provider.

## Decision

Keep the historical owner and profile mode. In the private manager, an explicit choice
while stopped seals the Token Plan credential and activates version 2 of the vault.
Version 1 retains the original DeepSeek key. The version 2 reader uses only the selected
key. Older programs reject version 2. Restore the original selection explicitly before
a downgrade. Do not copy an old database or reset counters to roll back a provider.

Use one Pi stream for owner conversation, read-only tools, memory, appointments and
research. Pin the China Token Plan HTTPS endpoint and the exact model snapshot. The
frozen Pi catalog predates this snapshot. A local descriptor uses the existing transport.
One attempt is reserved before each HTTP request. Reject redirects and retries.
The control status reports only the selected model ID and existing health fields.
It does not establish successful inference or subscription eligibility.

## Consequences

Chat cannot change the selection. No account secret enters the renderer or conversation
store. An operator must check the subscription's permitted uses before activation.
The standalone pipe and ordinary desktop installation retain their previous behavior.
