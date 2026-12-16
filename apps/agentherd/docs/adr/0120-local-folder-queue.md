# ADR 0120. Queue overlapping local task folders

- Status: Accepted
- Date: 2026-12-16
- Extends [ADR 0043](0043-tasks-work-on-hidden-copies.md)

## Context

Two local agents can request writes to one ordinary folder at the same time. Separate permission cards do not protect either agent's view of the files.

## Decision

The local Host enables a per-runner queue before prompt dispatch. Compare physical paths by directory component. A task waits behind earlier turns with the same folder or an ancestor or descendant folder. Independent folders proceed. Two Git copies retain their existing snapshot and conflict handling. When only one task has a copy, compare its project root with the other folder.

Keep the slot through approval and synchronization. Release it when the turn settles, including on failure. Discard owner-cancelled waiting prompts without handing them to the Herder as new requests.

## Limits

Read-only turns may wait too. Agents may already have opened their sessions. This applies within one running Host and covers the declared working folders. Other processes, writes outside those folders and detached background work are outside the queue.
