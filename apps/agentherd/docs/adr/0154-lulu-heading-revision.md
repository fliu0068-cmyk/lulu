# ADR 0154. Bind a heading revision to an approved page version

Local implementation. See [0022](0022-pi-through-a-bundled-acp-bridge.md),
[0136](0136-lulu-weixin-page-pickup.md), [0138](0138-lulu-owner-request.md)
and [0152](0152-lulu-exclusive-page-creation.md).

A worker can see the owner's limit and still propose a whole-page write.
A card that shows only the path cannot tell the owner if the body changed.

When a paired scratch Pi task has an approved page, remember the item,
request, call, pairing fingerprint, filename, digest and completion in the
local state store. A pending write invalidates the old base. Capture the
completed item at admission. A queued edit cannot silently move to a later
version. Multiple filenames, a different pairing or an incomplete write
make the base unusable. A record grants no permission to write or send.

The Herder can mark an implicit request as heading-only. Explicit heading
requests also get a local check. Core parses the original UTF-8 HTML with
parse5 and requires a single plain h1 with source locations. An early page
made of just one plain main may change color or size only. Its literal
text must match byte for byte. A main with siblings is ineligible. Pass the
range and file identity to the bundled Pi gate for that turn. The worker
proposes the replacement h1. The gate constructs the proposed file from
the unchanged prefix and suffix. Core independently parses it, compares
the digest, preserves unrelated attributes and styles and displays the old
and new heading and the version on a one-time card. A prompt marker only
narrows tools. It cannot authorize a file operation.

Keep the extension independent of npm imports. Open without truncation or
link following in the worker's original directory. Check identity, link
count, version and bytes again after approval. Consume the decision before
writing and read back through the same descriptor. Stop on a mismatch and
restore the original tool set at the end of the turn.

This protects against changes during review. It cannot make an in-place
write transactional against a concurrent writer, a disk fault or a crash.
After an unconfirmed write, ask the owner to check the local copy. Never
report a verified revision or offer that version for pickup. A broader
project edit stays on its own approval path. No history of file contents
or standing edit grant is introduced.
