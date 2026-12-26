#!/bin/bash
# Package the local Electron build in a private staging directory. No signing identity required.
set -euo pipefail
cd "$(dirname "$0")/../../.."
root=$PWD
version=1.0.4
desktop="$root/apps/agentherd/apps/desktop"
candidate="${1:-$desktop/release/mac-arm64-preview-candidate/噜噜预览.app}"
output="${2:-$root/dist}"
mkdir -p "$output"
temp=$(mktemp -d "${TMPDIR:-/tmp}/lulu-install.XXXXXXXX")
trap 'rm -rf "$temp"' EXIT
stage="$temp/image"
mkdir -p "$stage"
app="$stage/噜噜.app"
# Check the original deployment before ditto can hide shared inodes.
codesign --verify --deep --strict "$candidate"
host="$candidate/Contents/Resources/host"
shared=$(find "$host" -type f -links +1 -print -quit)
if [[ -n "$shared" ]]; then
  echo "候选 Host 仍有硬链接，请重新构建：$shared" >&2
  exit 1
fi
for package in "$host/packages/"*; do
  diff -qr "$root/apps/agentherd/packages/${package##*/}/src" "$package/src" || {
    echo "候选 Host 与当前源码不一致，请重新构建。" >&2
    exit 1
  }
done
ditto "$candidate" "$app"
res="$app/Contents/Resources"
# A stale preview host would silently boot without the native Weixin transport.
grep -q LULU_NATIVE_WEIXIN "$res/host/packages/host/src/run.ts" &&
test -f "$res/host/packages/host/src/weixin-pages.ts" &&
test -f "$res/host/packages/host/src/window-capture.ts" &&
grep -q prepareFileGrant "$res/host/packages/host/src/host.ts" &&
test -f "$res/host/packages/host/src/scoped-files.ts" &&
test -f "$res/host/packages/host/src/task-exec.ts" &&
test -f "$res/host/packages/host/src/macos-exec.ts" &&
test -f "$res/host/packages/core/src/project-grants.ts" &&
test -f "$res/host/packages/core/src/project-check.ts" &&
test -f "$res/host/packages/core/src/edit-and-test.ts" &&
test -f "$res/host/packages/core/src/request-grants.ts" &&
test -f "$res/host/packages/core/src/request-lifecycle.ts" || {
  echo "请先用当前源码重新构建桌面 Host。" >&2
  exit 1
}
for retired in "$res/trial" "$res/Helpers" "$res/host/packages/host/src/weixin-dispatch.ts" "$res/host/packages/core/src/weixin-text.ts" "$res/host/packages/herder/src/weixin-shadow.ts"; do
  if [[ -e "$retired" ]]; then echo "候选包还包含旧版运行时，请从源码重新构建。" >&2; exit 1; fi
done
runtime="$res/trial"
mkdir -p "$runtime/scripts/lulu-v2" "$runtime/apps" "$res/app/setup"
xcrun swiftc -target arm64-apple-macosx14.0 -O "$desktop/native/LuluFiles.swift" -o "$runtime/LuluFiles"
codesign --force --sign - "$runtime/LuluFiles"
codesign --verify --strict "$runtime/LuluFiles"
xcrun swiftc -target arm64-apple-macosx14.0 -O "$desktop/native/LuluTasks.swift" -o "$runtime/LuluTasks"
codesign --force --sign - "$runtime/LuluTasks"
codesign --verify --strict "$runtime/LuluTasks"
xcrun swiftc -parse-as-library -target arm64-apple-macosx14.0 -O "$desktop/native/LuluTitles.swift" -o "$runtime/LuluTitles"
codesign --force --sign - "$runtime/LuluTitles"
codesign --verify --strict "$runtime/LuluTitles"
xcrun swiftc -parse-as-library -target arm64-apple-macosx14.0 -O "$desktop/native/LuluWindow.swift" -o "$runtime/LuluWindow"
codesign --force --sign - "$runtime/LuluWindow"
codesign --verify --strict "$runtime/LuluWindow"
ln -s ../../host "$runtime/apps/agentherd"
mkdir -p "$runtime/scripts/lulu-v2/"{weixin,setup}
cp scripts/lulu-v2/weixin/{native-channel,bridge,media,spoken-decisions,transport,window-request}.mjs "$runtime/scripts/lulu-v2/weixin/"
cp scripts/lulu-v2/setup/{access,models,profile,worker}.mjs "$runtime/scripts/lulu-v2/setup/"
ditto scripts/lulu-v2/weixin/node_modules "$runtime/scripts/lulu-v2/weixin/node_modules"
mkdir -p "$res/host/packages/cli"
ln -s ../../packages/host "$res/host/node_modules/@agentherd/host"
cp -R apps/agentherd/packages/cli/{src,bin,package.json} "$res/host/packages/cli/"
cp apps/agentherd/LICENSE "$runtime/AgentHerd-LICENSE"
cp scripts/lulu-v2/setup/{access.html,access.js,access.cjs,access-preload.cjs,index.html,style.css,view.js,preload.cjs,main.cjs,startup.cjs,entry.mjs} "$res/app/setup/"
cp desktop/renderer/lulu.png "$res/app/setup/lulu.png"
mkdir "$temp/lulu.iconset"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" desktop/renderer/lulu.png --out "$temp/lulu.iconset/icon_${size}x${size}.png" >/dev/null
  sips -z "$((size*2))" "$((size*2))" desktop/renderer/lulu.png --out "$temp/lulu.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns -o "$res/icon.icns" "$temp/lulu.iconset"
cp "$desktop/src/renderer/src/pet/figures/lulu/activity-greet.webp" "$res/app/setup/greet.webp"
node -e 'const fs=require("node:fs"),file=process.argv[1],p=JSON.parse(fs.readFileSync(file)); p.main="setup/entry.mjs"; p.productName="噜噜"; p.version=process.argv[2]; fs.writeFileSync(file,JSON.stringify(p))' "$res/app/package.json" "$version"
mv "$app/Contents/MacOS/噜噜预览" "$app/Contents/MacOS/噜噜"
for field in CFBundleExecutable CFBundleName CFBundleDisplayName; do
  plutil -replace "$field" -string 噜噜 "$app/Contents/Info.plist"
done
plutil -replace CFBundleVersion -string "$version" "$app/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$version" "$app/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string local.lulu.trial "$app/Contents/Info.plist"
lipo "$(node -p 'process.execPath')" -thin arm64 -output "$res/trial/node" 2>/dev/null || cp "$(node -p 'process.execPath')" "$res/trial/node"
chmod +x "$runtime/node"
codesign --force --sign - "$runtime/node"
codesign --force --deep --sign - "$app"
codesign --verify --deep --strict "$app"
mkdir "$temp/clean"
(
 cd "$runtime"
 HOME="$temp/clean" ./node --input-type=module -e 'await import("./scripts/lulu-v2/setup/profile.mjs"); await import("./scripts/lulu-v2/weixin/transport.mjs"); await import("./scripts/lulu-v2/weixin/native-channel.mjs");'
 HOME="$temp/clean" AGENTHERD_HOME="$temp/clean/test" ./node apps/agentherd/packages/cli/bin/agentherd.ts model providers > "$temp/models"
 grep -q deepseek-flash "$temp/models"
)
HOME="$temp/clean" AGENTHERD_HOME="$temp/clean/test" LULU_TEST_CANDIDATE="$app" \
  "$runtime/node" --test scripts/lulu-v2/setup/release.test.mjs scripts/lulu-v2/setup/access.test.mjs \
    scripts/lulu-v2/setup/visible-titles.test.mjs scripts/lulu-v2/setup/window-capture.test.mjs scripts/lulu-v2/weixin/visible-titles.test.mjs \
    scripts/lulu-v2/weixin/page-journey.test.mjs scripts/lulu-v2/weixin/scoped-files.test.mjs \
    scripts/lulu-v2/weixin/project-tests.test.mjs
codesign --verify --deep --strict "$app"
ln -s /Applications "$stage/Applications"
dmg="$output/Lulu-arm64.dmg"
if [ -e "$dmg" ]; then echo "目标文件已存在，请移走旧镜像后重试。"; exit 1; fi
hdiutil create -volname "噜噜" -srcfolder "$stage" -format UDZO "$dmg"
hdiutil verify "$dmg"
(cd "$output" && shasum -a 256 Lulu-arm64.dmg > Lulu-arm64.dmg.sha256)
echo "镜像已生成：$dmg"
