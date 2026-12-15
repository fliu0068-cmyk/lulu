#!/bin/zsh -f
set -eu
cd "${0:A:h}"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
exec node main.mjs control
