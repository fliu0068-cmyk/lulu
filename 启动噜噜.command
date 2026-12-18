#!/bin/zsh -f
set -eu
root="${0:A:h}"
state="$HOME/Library/Application Support/MiniHarness-Lulu-Weixin"
if [[ ! -f "$state/channel.sqlite" || ! -f "$state/desktop.link" ]]; then
  print -u2 '请先按 docs/lulu-beta.md 完成桌面构建和微信关联。尚未启动监听。'
  exit 1
fi
# Use the supervisor's shared lock and reuse an existing listener.
exec "$root/scripts/lulu-v2/weixin-supervisor/switch.command" test
