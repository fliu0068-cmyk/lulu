#!/bin/zsh -f
set -eu
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
unset ALL_PROXY all_proxy HTTP_PROXY http_proxy HTTPS_PROXY https_proxy
export LULU_PREVIEW_BUILD=independent
umask 077
cd "${0:A:h}"
exec python3 switch.py "${1:-test}"
