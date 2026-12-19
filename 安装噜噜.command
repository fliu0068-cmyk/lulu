#!/bin/zsh -f
set -eu
cd "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
trap 'print "安装没有完成，请查看上方提示或 docs/lulu-install.md。"' ERR
[[ "$(uname -s)" = Darwin && "$(uname -m)" = arm64 ]] || { print '当前试用版需要 Apple Silicon Mac。'; exit 1; }
for tool in node npm pnpm; do
  command -v "$tool" >/dev/null || { print "尚未安装 $tool，请先阅读 docs/lulu-install.md。"; exit 1; }
done
node -e 'if(process.arch!=="arm64" || +process.versions.node.split(".")[0]<24) {console.error("请使用 arm64 版 Node.js 24 或更新版本");process.exit(1)}'
xcode-select -p >/dev/null || { print '请先安装 Xcode 命令行工具。'; exit 1; }
[[ ! -e dist/Lulu-Trial-arm64.dmg ]] || { print 'dist 中已有同名镜像，请先移走再构建。'; exit 1; }
[[ ! -e apps/agentherd/apps/desktop/release/mac-arm64-preview-candidate ]] || { print '请使用干净的源码目录，以免覆盖已有候选构建。'; exit 1; }
print '1/3 正在安装构建依赖'
(cd apps/agentherd && pnpm install --frozen-lockfile)
(cd scripts/lulu-v2/weixin && npm ci)
print '2/3 正在准备执行器与桌面应用'
(cd apps/agentherd/apps/desktop && pnpm run fetch-agents && node scripts/package-mac.ts --local-preview --candidate)
print '3/3 正在组装并验证试用镜像'
/bin/bash scripts/lulu-v2/setup/package.sh
open -R dist/Lulu-Trial-arm64.dmg
