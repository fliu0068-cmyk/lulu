#!/bin/zsh
set -eu
cd "${0:A:h}"
electron="$PWD/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [[ ! -x .venv/bin/python || ! -x "$electron" ]]; then
  echo '请先按 desktop/README.md 安装运行环境并执行一次 npm run smoke。'
  exit 1
fi
exec "$electron" "$PWD/desktop"
