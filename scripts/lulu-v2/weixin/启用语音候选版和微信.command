#!/bin/zsh -f
set -eu
cd "${0:A:h}"
export LULU_PREVIEW_BUILD=candidate
exec ./启用微信电脑控制.command
