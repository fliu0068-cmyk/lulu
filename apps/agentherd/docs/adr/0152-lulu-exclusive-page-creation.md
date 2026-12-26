# ADR 0152. Create a new Weixin page without replacing another writer's file

Local implementation. See [0022](0022-pi-through-a-bundled-acp-bridge.md),
[0136](0136-lulu-weixin-page-pickup.md) and [0138](0138-lulu-owner-request.md).

A page can appear while its approval is open. A path check before asking,
or even a second check just before a normal write, leaves time for another
writer to save a file. The owner asked to create a new page. Replacing
another file requires a separate decision.

For the first turn of an explicit standalone HTML request from Weixin
or the desktop pet sharing that pairing,
the Pi gate offers one operation, `lulu_create_html`, when the profile
already has both read and write access. The operation reserves one attempt
and uses the normal ACP permission path. The decision applies to one
call ID, the requested basename and the reviewed content. Closing the turn
invalidates a late answer. The next turn restores the prior tool list.

Open the basename exclusively in the worker's own scratch directory. Keep
the descriptor open for verification and check that the single-link file
at that name still has the same identity. An occupied name, including a
link, cannot be opened for writing. Do not inspect the competing contents,
rename them or delete the destination after an error.

A failed approved create stops this request. Send the program's failure
notice directly, even if the model would summarize the task as successful.
The ordinary checks on a completed edit, human approval and file digest
still apply before offering pickup. Transfer requires a separate request.

This leaves existing-project edits, unpaired starts and later instructions
on their existing paths. It adds no standing permission. Exclusive creation
protects an occupied name. It cannot guarantee a complete new file after
a disk write failure or a process crash. An unverified result gets no pickup.
