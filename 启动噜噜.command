#!/bin/zsh -f
set -eu
for app in "$HOME/Applications/噜噜.app" "/Applications/噜噜.app"; do
  if [[ -f "$app/Contents/Resources/trial/scripts/lulu-v2/weixin/native-channel.mjs" ]]; then
    exec /usr/bin/open "$app"
  fi
done
print -u2 '请先安装原生微信版噜噜，详见 docs/lulu-install.md。'
exit 1
