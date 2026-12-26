# ADR 0143. Keep visible conversation titles on the requesting surface

Local implementation. Extends [ADR 0142](0142-lulu-folder-checks.md).

A request for visible titles can accidentally lead to a general lookup or
a second copy in shared chat. The owner can ask directly in the pet or
by a fresh standalone text from the paired phone. The Host and phone
adapter handle that narrow request before conversation dispatch. The
model has no title tool. Attachments, quotes, transcripts, requests for
previews and attempts to continue into message content grant no access.

The Mac panel checks only the trust status of the packaged helper.
A separate owner request runs a bounded passive read. Require an unlocked
console, Accessibility trust, the foreground client identity and version,
a single eligible window and the expected sidebar. For each visible
numeric conversation link, corroborate its separate title against the
known action label. Stop when evidence is incomplete. No automatic
activation, navigation, capture, disk lookup or second attempt is allowed.
An absent lock indicator or missing independent title can therefore make
a client unavailable. A missing row does not establish an empty list.

Keep only a flag for recognizing a follow-up, with no title text.
The desktop returns a transient field to the focused pet. A late result
cannot repopulate a dismissed view. The phone receives one reply in its
original live context, without a quote mapping or delivery retry. The
recipient's own chat app can retain its copy. The direct reply bypasses
model prompts, saved conversation, local notifications and other surfaces.
