#!/bin/zsh -f
set -eu
cd "${0:A:h}"
target="$HOME/Applications/Lulu UI.app"
mkdir -p "$target/Contents/MacOS"
cat > "$target/Contents/Info.plist" <<'EOF'
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.lulu.ui</string>
<key>CFBundleName</key><string>Lulu UI</string>
<key>CFBundleExecutable</key><string>LuluUI</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
EOF
swiftc -target arm64-apple-macosx14.0 desktop.swift -o "$target/Contents/MacOS/LuluUI"
codesign --force --sign - "$target"
