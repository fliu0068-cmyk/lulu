# ADR 0157. Confirm one Mac window on the paired phone

Local implementation. Extends [0134](0134-lulu-native-weixin.md) and
[0153](0153-lulu-spoken-decisions.md). The private title reader in
[0143](0143-lulu-private-titles.md) remains independent.

A request for a picture of one application is not a coding task. The
Herder can propose an application mentioned in the current Weixin input.
Only the adapter holds the short-lived, one-use proposal. It checks the
original message and binding. Questions, full-screen requests, forwarded
content, another recipient and a mixed tool call grant no access. The
Herder never receives a list of running applications, window metadata,
capture handles or pixels. The owner's own question can enter normal chat.

The phone displays only the named app, position and size. The owner
chooses among distinct windows before deciding. Use the existing pending
operation map and spoken focus. Require an acknowledged card and a later
direct owner decision. Its scope is the image of this window at capture
time, once, back to this paired account. A list selection, an emergency
code, a generic model response or an operating-system permission cannot
substitute for consent. A replacement offer retires the old operation.
Expire the proposal five minutes after the original request.

Use a packaged helper with only a permission check, a metadata list and a
single-window capture. Check the console user, login and an explicit
Boolean lock reading from the I/O Registry. An absent or conflicting
console signal stops the request. Some unlocked sessions have no
per-session lock flag. If present, it can veto a capture. These OS signals
must be retested when macOS changes. Check existing Accessibility and
Screen Recording access without prompting. Match a signed running app,
the process start time, one visible standard accessibility window and
one compositor window. Bind the compositor ID and window properties
together so replacing a window at the same position invalidates consent.
Do not send the native title, URL or document name to the channel.

After consuming the decision, recheck identity before capture and again
before releasing the image. Use Apple's [single-window filter](https://developer.apple.com/documentation/screencapturekit/sccontentfilter/init%28desktopindependentwindow%3A%29).
No screen fallback, activation, clicks, typing, clipboard or file access.
Window contents can still change. Validate the bounded PNG, upload once
from memory and send one image to the original owner. Drop stale results.
Do not persist, echo, offer for pickup, retry or infer human receipt.
A send with an unknown result may already have reached the phone.
Revocation cannot recall a sent image.

Rollback removes the proposal tool, adapter handler and helper together.
No approved operation or image survives a restart. The user may still
hold an image in Weixin.
