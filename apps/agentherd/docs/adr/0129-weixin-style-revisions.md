# ADR 0129. Compare Weixin reply style revisions at write time

> Superseded by [ADR 0135](0135-retire-phone-runtime.md). The original preview decision follows.

Accepted for the isolated Lulu preview, 2026-12-18. Extends ADR 0122.

A phone can read an old style just before the desktop changes or removes
it. An edit based on that value could silently restore a deleted preference.
Expose a narrow Host method for a style snapshot or conditional edit. Only
the four shared choices or a deletion are valid. Private profile entries
block the operation without exposing their contents.

Bind the revision to the owner link and the native reply style row identities,
versions, statuses and update times. Include superseded and deleted rows to
distinguish two periods with no active value. Unrelated profile changes do
not conflict. Keep the revision outside model context and chat.

Check the live session on read and again inside the native memory write
transaction. A stale revision returns a conflict. Never retry an uncertain
write through the unversioned command path. Existing direct desktop and
legacy chat commands remain available. Offline buffering is a separate step.
