# ADR 0040: After a restart, the Herder asks whether to continue cut-off tasks

- Status: Accepted; the question also names outside steps nobody saw end, see [0115](0115-outside-actions-are-recorded.md)
- Date: 2026-11-07

## Context

ADR 0039 keeps tasks across restarts and lets the owner continue an ended one, but a task that was
in the middle of work when AgentHerd stopped or crashed just stayed ended. Restarting it on its
own could repeat work or touch files the owner no longer wants touched; leaving it silently ended
means the owner may not notice. The owner (2026-11-07): "我觉得让主管问一下用户比较好".

## Decision

- On stop, the Herd records the ids of tasks that were unfinished (a turn running or queued, or a
  stage other than done/failed) in state key `tasks.interrupted`. On start, crash rows that were
  unfinished are added.
- Once the channel is up, if there is a Herder, AgentHerd sends one question card (the Herder's
  purple 「主管问你」) listing up to 5 such tasks with project and agent. Buttons: one task →
  「接着做」「不用了」「其他」; several → 「全部接着做」「不用了」, 「只接着做：<name>」 for the first two,
  「其他」.
- The answer goes to the Herder like any answer. Its prompt says: on yes, session_prompt each
  chosen task that AgentHerd restarted and it should carry on; on no, leave them ended.
- Updated 2026-12-19 for shared databases. Merge interruption IDs under a
  SQLite write lock. Claim up to five restored IDs per startup before
  asking. Keep overflow and concurrent additions for a later start.
  Without a Herder the owner gets a notice instead of a question.

## Consequences

- Nothing restarts without the owner saying so.
- Restarting AgentHerd while a task runs leads to one question on the next start.

## Recovery notice durability (2026-12-19)

Claim interruption IDs and stage their notices in one transaction.
The Herder's question has process-local buttons. Keep a plain-text
fallback until the channel accepts the question and the owner command
handler registers it. A failed send or interrupted startup moves the
fallback to the outbox. A lost acknowledgement can leave both the original
question and a plain notice visible. Never reconstruct buttons, grant
permission or dispatch a task from that notice.
