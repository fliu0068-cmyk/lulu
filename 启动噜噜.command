#!/bin/zsh -f
set -eu
# LaunchServices owns the app, so quitting Terminal does not stop Lulu.
exec /usr/bin/open -n "${0:A:h}/scripts/lulu-mac/噜噜.app"
