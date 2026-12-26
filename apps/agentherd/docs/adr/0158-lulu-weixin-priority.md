# ADR 0158. Let owner decisions pass queued Weixin progress

Local implementation for [#94](https://github.com/fliu0068-cmyk/lulu/issues/94).
Keep the single owner channel from [0134](0134-lulu-native-weixin.md).

A long tail of tool updates used to delay the next card. A second sender
would make ordering and receipts ambiguous. Keep one writer and schedule
at the boundary between complete views. Preserve the order of fragments,
the order in each lane and the original run of each tool pair.

1. Prefer approvals, closing notices, questions, errors and alerts.
2. Give replies, requested files and successful reports a turn after eight
   urgent groups when waiting. A turn for progress does not cancel that debt.
3. Give waiting tool progress a turn after 24 other groups. A group can
   have multiple writes. There is no wall-clock guarantee.

Validate a queued write when it starts. Keep each caller's result separate
from the promise that the writer has drained. Leave uploads, polling and
tool execution outside the writer. Do not replay an uncertain send.
A delayed interactive reply can now arrive after a newer card. Invalidate
unquoted choices in that case. A complete quote still needs the current
operation, binding, time and server identity.

The trade-off is later progress under load. The scheduler cannot recover
events omitted before they reach it, or drain faster than the transport.
Revert the scheduling change if fragments interleave, references drift or
delivery state becomes unreliable. Keep inbound claims and send reservations.
