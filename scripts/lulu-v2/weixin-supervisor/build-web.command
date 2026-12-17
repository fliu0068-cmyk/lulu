#!/bin/zsh -f
set -eu
cd "${0:A:h}"
target="$HOME/Applications/Lulu Web.app"
mkdir -p "$target/Contents/MacOS"
cat > "$target/Contents/Info.plist" <<'EOF'
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.lulu.web</string>
<key>CFBundleName</key><string>Lulu Web</string>
<key>CFBundleExecutable</key><string>LuluWeb</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
EOF
swiftc -target arm64-apple-macosx14.0 webpage.swift -o "$target/Contents/MacOS/LuluWeb"
codesign --force --sign - "$target"
