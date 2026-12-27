"""Offline native prompt checks. Uses pipes and non-presenting inputs only."""
import base64
import json
from pathlib import Path
import struct
import subprocess
import zlib

build = Path(__file__).resolve().parent / "build"


def frame(obj):
    return json.dumps(obj, separators=(",", ":")).encode() + b"\n"


def qr(size):
    def chunk(tag, payload):
        return (struct.pack(">I", len(payload)) + tag + payload
                + struct.pack(">I", zlib.crc32(tag + payload)))
    # Blank, square, 1-bit fixture. Contains no payload or account information.
    header = struct.pack(">2I5B", size, size, 1, 0, 0, 0, 0)
    row = bytes(1 + (size + 7) // 8)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
            + chunk(b"IDAT", zlib.compress(row * size)) + chunk(b"IEND", b""))


def png(data):
    return frame({"event": "qr", "png": "data:image/png;base64,"
                  + base64.b64encode(data).decode("ascii")})


def check(program, data, expected, args=()):
    p = subprocess.run([build / program, *args], input=data, capture_output=True,
                       timeout=10, check=False)
    assert (p.returncode, p.stdout, p.stderr) == (expected, b"", b""), (program, expected, p.returncode)


check("prompt-checks", frame({"op": "model"}) + frame({"event": "verify"})
      + png(qr(420)) + png(qr(21)) + frame({"op": "close"}), 0)
for data, expected in [
    (b"", 0), (frame({"op": "close"}), 0), (b'{"op":"close"}', 65),
    (b"\n", 65), (b"x" * 201025 + b"\n", 65), (b"[]\n", 65),
    (frame({"op": "model", "extra": "field"}), 65),
    (frame({"event": "verify", "code": "000"}), 65),
    (frame({"event": "qr", "png": "https://invalid.invalid/"}), 65),
    (frame({"event": "qr", "png": "data:image/png;base64,???"}), 65),
    (png(b"invalid"), 65), (png(qr(20)), 65), (png(qr(2049)), 65),
    (png(qr(21)[:-12]), 65), (png(qr(21) + b"trailing"), 65),
    (frame({"event": "qr", "png": "data:image/png;base64," + "a" * 200000}), 65)
]:
    check("lulu-private-prompt", data, expected)
check("lulu-private-prompt", b"", 64, ("unsupported",))
print("Passed native protocol, fixed reply validation and silent fail-closed checks.")
