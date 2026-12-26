# ADR 0136. Keep the source of a Lulu turn and deliver verified pages on request

Local implementation, 2026-12-23. Live attachment delivery remains unverified.

The shared conversation in [0134](0134-lulu-native-weixin.md) had no way to
tell the Herder which client supplied a message. A local file chip rendered
as a path on the phone. The owner could ask again and get a copy of the
source code. The task was done even though its result never reached Weixin.

Keep one conversation. Carry the surface as per-message context, separate
from the verbatim owner input. In a new Weixin scratch task for one named
HTML page, pass a file hint from the original request to the Pi launcher.
Narrow the first turn's available tools. Never approve a shell command or
write on that basis. Later turns keep their normal tools and checks.

A file card is presentation. It cannot authorize reading or sending a path.
The Host offers the adapter a limited list of pages verified against the
paired owner's approved, completed Pi writes. A fresh full quote of the
specific offer or a single-use code selects a version and requests the
transfer. Recheck the binding and bytes before upload. Never ask the model
to choose a recipient, parse its prose for filenames or silently resend an
uncertain transfer. The native adapter sends the attachment to the bound
owner only. Keep the existing channel protocol and desktop file cards.

This first path excludes arbitrary paths, edited projects, links, large
files and unverified outputs. A generic artifact store, automatic return,
preview rendering and sharing to other people remain out of scope.
