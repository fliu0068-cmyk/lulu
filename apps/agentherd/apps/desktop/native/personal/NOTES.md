# Private prompt for the optional Mac client

Build `LuluPrivatePrompt.swift` as `lulu-private-prompt` on macOS. The helper has no runtime dependencies beyond system frameworks. It opens a dedicated foreground AppKit window to accept model credentials or present the current Weixin scan. Regular desktop packaging does not need the helper.

## Privileged Electron caller

Resolve `lulu-private-prompt` next to the unarchived `main.js` in the opt-in application. Spawn it directly with an empty argument list and `stdio: "pipe"`. Drain and discard stderr. Never invoke a shell or open a terminal. Retain the process and pipes in main. Its input and output descriptors must be pipes or sockets. Keep input open during user interaction. Do not pipe either side to logging, crash reports, a file or a renderer. The executable rejects all arguments.

Send compact UTF-8 JSON objects with an LF terminator and no leading or trailing spaces. Input is limited to 201024 bytes per line. Use one of the following two sessions per process.

| Session | Main writes to helper | Helper writes to main |
| --- | --- | --- |
| Model | `{"op":"model"}` exactly once | On submit, `{"key":"…"}` exactly once. The key is 12–512 visible ASCII characters, excluding space. |
| Scan | `{"event":"qr","png":"data:image/png;base64,…"}`, refreshed QR frames and `{"event":"verify"}` as requested by the authenticated controller | On each submitted verification prompt, `{"code":"…"}`. Preserve leading zeroes. Accept 3–12 ASCII digits. |
| End | `{"op":"close"}` or EOF at a line boundary | No output. |
| Cancel | The user presses Escape, Cancel or closes the window before model submission or during a scan | One `{"op":"cancel"}`, followed by exit. After model submission the Close button just exits. |

Main wraps a returned key as the controller's `model` request and a code as the controller's `verify` continuation. A code submission clears the field and waits for the next frame. A replacement frame discards the previous QR or typed digits. Do not deliver a submitted value twice. Close the helper when the controller returns a final result, disconnects or times out. Abort the upstream scan if the helper cancels or exits unexpectedly. Session context distinguishes clean EOF from a completed remote operation. A successful helper exit never implies remote acceptance.

The helper accepts only a square single-frame PNG of 21–2048 pixels per side with the exact data URL prefix and at most 200000 bytes of ASCII URL data. A fixed chunk allowlist accepts the project's QR producer. It draws the decoded bitmap with a white margin and nearest-neighbor interpolation. Credentials travel only through memory and the private pipes. Secure fields suppress completion and text corrections. The window opts out of AppKit restoration and sharing. The host OS, the current login session and the privileged app remain trusted.

The exit status is 0 for clean close, EOF or user cancellation, 64 for wrong invocation/descriptors, 65 for invalid input/session transitions and 74 for a failed reply write. Discard malformed or unexpected replies and use a safe local error message.

## Build and checks

Run these commands in this directory.

```sh
mkdir -p build/cache build/tmp
export TMPDIR="$PWD/build/tmp"
xcrun swiftc -swift-version 5 -parse-as-library -module-cache-path "$PWD/build/cache" \
  -O LuluPrivatePrompt.swift -o build/lulu-private-prompt
xcrun swiftc -swift-version 5 -parse-as-library -module-cache-path "$PWD/build/cache" \
  -D PROMPT_TESTS LuluPrivatePrompt.swift PromptChecks.swift -o build/prompt-checks
PYTHONDONTWRITEBYTECODE=1 python3 check.py
```

Use the same deployment target and architectures as the opt-in Electron app. For a universal app, build a slice with the appropriate `-target` for each architecture, then combine with `lipo -create`. Stage the executable as nested code outside the ASAR. Sign it with the application's build identity before signing the enclosing bundle. Apply the app's existing hardened-runtime and timestamp settings for a distributed build, and verify the final nested code and outer signature. For a local ad hoc build, sign the executable with `codesign --force --sign - PATH` before signing the enclosing app.

The checks exercise a 420-pixel synthetic PNG, replacement frame decoding, validation of model/verification replies, a fragmented oversized line, malformed PNGs, size limits, extra fields, clean EOF and silent invalid invocations. No real QR, credentials, user session, interaction or network is involved in those checks. Manual keyboard navigation, VoiceOver announcements, window activation and signing in the final app bundle require the installed app.
