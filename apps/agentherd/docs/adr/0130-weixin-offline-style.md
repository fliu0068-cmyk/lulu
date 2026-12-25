# ADR 0130. Buffer one explicit owner style edit per Weixin binding

> Superseded by [ADR 0135](0135-retire-phone-runtime.md). The original preview decision follows.

Accepted for the isolated Lulu preview, 2026-12-18. Extends ADR 0129.

When the Host is unreachable, accept a standalone style change or removal
only with a verified local binding and a known reply style revision. Keep
one record in the binding's existing P2 database. Store the revision, owner
message time and normalized edit. Do not save the desktop style, private
profile text, chat or an authorization token in this record.

A pending removal takes precedence over offline changes. Suppress cached
styles until resolution. On reconnect, compare with the Host during an
idle period outside a handoff. If both values agree, clear the edit. If
the revision changed, require a new owner decision. Otherwise mark the
attempt before calling the conditional write. A restart or a lost reply
allows only a read to resolve an attempted edit. Never resend it blindly.
