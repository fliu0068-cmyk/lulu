# ADR 0153. Bind spoken decisions to the displayed Weixin operation

Local implementation. Changes the transcript restriction in
[0134](0134-lulu-native-weixin.md) for decisions on already displayed
operations. Keep [0138](0138-lulu-owner-request.md) and the original
typed entry points for proposing scoped operations.

A paired owner may answer by voice after checking the action on the
phone. The Host adapter accepts only an original, fresh, identified voice
item. The server must have acknowledged a complete card with a usable
message ID before the input time. A return code, a pending item or
quoted content alone is insufficient. A full quote selects that exact
version. An unquoted decision requires the current, unambiguous display
within five minutes. A topic switch clears that focus. A selection alone
never approves a request. Multiple positive scopes require an explicit
choice. A single displayed scope may include persistent access, network
execution or an external send already offered by the Host.

Use a bounded decision grammar, not a model verdict. Route ordinary
speech to conversation. Refuse the old operation on a clear denial or
a recognized new restriction. A change needs a fresh proposal. Consume
the selected request before entering the shared decision handler.
The existing Host still arbitrates concurrent desktop decisions and
request expiry. Claim the envelope and, when available, the opaque
media reference using the existing deduplication store. Never log the
recording, its download address or the approval transcript.

The adapter cannot authenticate a speaker or recover a missing negation
from an incorrect transcript. A server receipt cannot prove human display.
Retain typed quotes and one-use codes for uncertain replies. Rolling back
disables the speech path without replaying messages or restoring grants.
