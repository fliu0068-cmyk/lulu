# ADR 0134. Share the desktop Herd with personal Weixin in Lulu

Accepted for the local Lulu preview, 2026-12-21.

The separate phone listener used its own conversation and a subset of desktop
operations. A question asked on the phone could disappear from the pet. The
paired preview now chooses a Weixin Channel inside the desktop Host. The setup
worker still handles pairing. Only the host holds the polling lock. Keep the
saved local profile compatible with the previous build. Unpaired profiles and
Feishu keep their existing transports. Lulu is the only selectable figure.

This replaces the isolated phone conversation and per-task invitation flow for
this profile. Desktop inputs may travel with replies to the paired owner after
the first phone message. Apply the shared review policy to permission requests
from either surface. Explicit denies still apply. Leave old history in place.

Weixin lacks the desktop card buttons. Render one message per operation and map
a complete quoted server ID to its open item in memory. Invalidate that mapping
when the item changes or closes. An explicit short-lived code covers missing
quote support. Never infer permission from the latest message or a transcript.
Persist inbound claims and keyed send reservations before performing the work.

The existing channel protocol stays unchanged. The host passes optional tool
events to the adapter. Tencent SDK progress items carry no raw arguments or
results. A receipt proves neither client rendering nor delivery to a person.
