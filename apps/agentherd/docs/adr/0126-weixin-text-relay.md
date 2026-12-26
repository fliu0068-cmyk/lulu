# ADR 0126. Invite one desktop task for a Weixin report or text turn

> Superseded by [ADR 0135](0135-retire-phone-runtime.md). The original preview decision follows.

Accepted for the isolated Lulu preview, 2026-12-18.

The desktop runner can hold permissions that the phone never received.
Sharing the desktop relay pointer would also allow a background change of
focus to redirect a message. Keep the desktop relay independent.

The desktop owner opens one task for three minutes. Only this task can
appear in discovery. The bound phone confirms a single-use offer after the
preview has a transport receipt. A report invitation cannot yield a text
grant. The grant lasts fifteen minutes and stays in memory. Desktop
reclaim, binding changes and expiry invalidate the control generation.

A text turn needs a finished, idle, original Pi session and a verified
launch configuration. Start a separate ACP connection with the text gate
already enabled. Check the gate, original session, saved messages, backing
file, idle state and configured model before the only prompt. Fail closed
on an older bridge. Never create a replacement or queue work for later.

Reserve the inbound request before starting. Keep its digest across
reclaim and restart. A lost result can mean the model already saw the
message. Leave it unresolved and suppress automatic continuation. Even a
successful transport receipt cannot establish that the phone displayed
a reply. The offline tests use a synthetic Pi and prove no live delivery.
