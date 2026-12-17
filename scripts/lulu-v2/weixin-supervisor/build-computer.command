#!/bin/zsh -f
set -eu
umask 077
cd "${0:A:h}"
target="$HOME/Applications/Lulu Computer Plus.app"
mkdir -p "$HOME/Applications"
if [[ -e "$target" || -L "$target" ]]; then
  echo 'Lulu Computer Plus 已存在。为保留辅助功能授权，本命令不会替换它。' >&2
  exit 1
fi
tmp="$(mktemp -d "$HOME/Applications/.lulu-build.XXXXXXXX")"
trap 'rm -rf "$tmp"' EXIT
app="$tmp/Lulu Computer Plus.app"
mkdir -p "$app/Contents/MacOS"
cat > "$app/Contents/Info.plist" <<'PLIST'
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.lulu.computer.plus</string>
<key>CFBundleName</key><string>Lulu Computer Plus</string>
<key>CFBundleExecutable</key><string>LuluComputer</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
/usr/bin/swiftc -target arm64-apple-macosx14.0 computer.swift -o "$app/Contents/MacOS/LuluComputer"
/usr/bin/codesign --sign - "$app"
/usr/bin/codesign --verify --strict "$app"
mv -n "$app" "$target"
