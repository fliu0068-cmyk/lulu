#!/bin/zsh -f
set -eu
cd "${0:A:h}"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
# Explicit first-time desktop pairing, without starting a second poller.
node main.mjs link
exec ../../../启动噜噜.command
