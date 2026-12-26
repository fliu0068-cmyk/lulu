# ADR 0144. Stop the Pi turn before releasing a refused owner tool

Local implementation. Extends [ADR 0138](0138-lulu-owner-request.md).

Closing an owner request prevents another tool or card. Pi can still
start another model call when it sees a denied tool before the separate
session cancellation arrives. A signed page journey observed this order.
The file stayed untouched.

The Host marks only denials for an already closed owner request with
an optional ACP response field, `_meta.agentherd.endTurn`. The existing
permission outcome still denies the tool. The Pi bridge captures the
turn that asked, drains its queued messages and writes one abort to the
worker pipe before answering that tool. An abort can wait for the tool
to finish, so the bridge does not wait for an abort acknowledgment
before releasing the gate. Concurrent cancellation shares the same stop.

Another turn cannot inherit the marker. An ordinary single-tool rejection
can still return a tool error. Peers that ignore the optional field still
receive the original outcome and normal session cancellation. The Host
continues to enforce the closed request independently of worker behavior.
