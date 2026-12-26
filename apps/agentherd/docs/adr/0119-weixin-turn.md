# ADR 0119. Private Weixin replies on the resident Herder

> Superseded by [ADR 0135](0135-retire-phone-runtime.md). The original preview decision follows.

Status: Accepted for the local Lulu preview. Rollout paused.

The desktop view mixes asynchronous events, reports and owner replies. Reading its last line could send unrelated content to Weixin. The listener passes a bounded text history through the local host API. A job in the existing Herder queue owns the reply promise. The resident agent temporarily uses a private message list, session ID and a restricted tool set. The job restores desktop state in a finally block. Keep the queue serial.

Only public lookup tools run directly. Task start, listing and pending decisions return a channel action. The listener supplies the owner's original text and applies its binding and ticket checks. No desktop transcript, persistent memory or action button is given to the model. A failed request has no automatic replay. This path does not share the normal desktop request accounting or retry flow. Revisit both before release.

2026-12-16 local validation. Desktop task instructions conflicted with phone previews. Keep the resident queue and tools, scope the prompt and task parameters to the channel, and bind a one-turn location clarification in the listener. Only the listener constructs the draft from original owner messages. The serial queue rechecks for work at teardown. Real phone rollout still requires separate acceptance.

2026-12-16 task references. The model may propose continuing but cannot pick an ID or supply prompt text. The binding index and preview ticket remain in the listener. The local host checks the saved task version and workspace, then uses the original-session policy in the task runner. Queued does not imply completion.

2026-12-16 local shared notes. Explicit shared notes bypass the Herder queue and tools. The preview listener holds the binding lock and publishes a local session marker for the matching profile. The Host verifies that marker and the observe channel on each command. A listener restart rotates the session and invalidates previous read versions.
