# ADR 0138. End a paired owner request before answering a refusal

Local implementation. See [0134](0134-lulu-native-weixin.md) and
[0137](0137-lulu-follow-up.md).

One task and its ACP session can outlive several owner instructions. A
permission response can also wake a worker synchronously. Closing a card
after that response let the same turn ask again using different arguments.
A task-wide denial would interfere with the next instruction.

Carry one in-memory request from direct owner input through delegation and
queuing. Reserve it once before launch. On a refusal, skip, expiry, failed
card send or binding loss, record the terminal state first. Detach its
waiting siblings, then answer and cancel the active turn. A late approval,
an app callback and a worker that ignores cancellation must all see the
closed state. Distinguish tool-reported completion from authorization.
Do not persist an executable right in conversation history. Existing PR
and scheduled work keep their independent policies.
