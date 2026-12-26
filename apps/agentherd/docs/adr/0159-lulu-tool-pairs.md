# ADR 0159. Reserve both Weixin progress messages for one tool call

Local implementation for [#96](https://github.com/fliu0068-cmyk/lulu/issues/96).
See [0158](0158-lulu-weixin-priority.md) for scheduling.

Recent global history let a busy task evict a different task's first
permission outcome. A second start could then present a second result.
Keep a table for each turn. Only digests of the scope and call ID are
needed. Replace a finished entry with a marker until that turn settles.
Close any open entries as unknown at settlement. A later turn may reuse
the same ID. This relies on the host's turn boundary.

Limit a channel to 32 simultaneous scopes with 1,024 distinct calls each.
Reserve space for both messages of up to 2,048 pairs across turns, from
admission until the result write finishes, even if the turn has settled.
This accommodates two full turns sharing a blocked writer. It also bounds
the optional progress backlog. It does not cap the approval queue.

At capacity, keep existing results. Stop admitting new starts in a full
turn and emit a plain notice, shared while it waits. Do not infer a count
of omitted operations from repeated notifications. No result, execution,
approval or read receipt is inferred from an absent hint. Keep raw tool
IDs, arguments and results off the wire. Revert this change separately
from the sender if turn identity or result pairing becomes unreliable.
