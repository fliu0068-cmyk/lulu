# ADR 0168. Open the private Mac client before pairing

Status: Local implementation, 2026-12-27. Extends [ADR 0167](0167-private-owner-controller.md).

## Context

An owner needs to restore a paused service or an expired login before any device
can fetch history. The regular desktop runs a different listener. Reusing its
profile or starting its manager could create a second consumer.

## Decision

Give the opt-in client its own application identity, user data and in-memory web
session. Its main process owns a fixed SSH connection to two restricted commands.
A host key from an independent authenticated source protects management. Use the
private controller to obtain one device invitation. Authenticate the device API
separately with an exact, current loopback TLS leaf over the binary SSH stream.
Keep one HTTPS pool per pin. Never replay a failed mutation.

Use an owner-confirmed folder and a separate, owner-only local record for the
folder reference, destination fingerprint and revocable device session with its
TLS leaf. The current OS account, its administrators and backups are trusted.
A changed fingerprint blocks automatic connection. Losing chat access never
grants automatic enrollment. The owner may explicitly pair again over management.

Keep credentials, QR data, verification and file selection out of web content.
A separately compiled AppKit helper lives next to the personal entry in the
signed bundle. Its private input and output pipes terminate with the operation.
A scoped preload exposes owner actions and the existing conversation features.
Disconnect invalidates subscriptions, selections and pending work for that scope.

## Consequences

A Mac can forget its local connection without pausing the remote listener.
Revocation needs the active service. Keep the private controller available while
chat is stopped. If the controller itself is unavailable, check the private
connection and service independently. This entry adds no phone administration,
public application port, new runtime package or change to normal distribution.
