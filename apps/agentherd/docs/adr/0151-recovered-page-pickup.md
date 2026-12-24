# ADR 0151. Keep one verified page version with a pending completion

Local implementation for [Lulu #59](https://github.com/fliu0068-cmyk/lulu/issues/59).

A desktop completion can precede the first paired Weixin message. The
[follow-up journal](0137-lulu-follow-up.md) retains a summary. Restoring
the original report would replay private material. Looking up a filename
on reconnect could pair an old report with a later approved write.

At publication, the paired adapter can provide a digest of the task and
the sole eligible write identifier. Save only that optional reference in
the same journal entry as the pending update. A failed lookup still lets
the task result reach the desktop. No schema migration is required. Older
entries without a reference cannot create a direct offer.

Recheck the current task and attachment before offering pickup. An exact
match gets the same visible version label as the file list and a fresh
five-minute code. The code belongs to the accepted delivery attempt.
Neither a digest nor the display label is a credential. A new turn, a
cancelled update or a different binding invalidates the original offer.
Unknown attempts stay unknown. Drop the digest on settlement or dismissal.

The [page checks](0136-lulu-weixin-page-pickup.md) still apply before
upload and attachment delivery. Only an explicit owner choice sends a
file. Reverting this change restores summary-only recovery and leaves
manual pickup available. Transport acceptance cannot prove phone receipt.
