#!/usr/bin/env bash
# Run from the checkout root. CI provisions both builds before disabling egress.
set -euo pipefail
umask 077
layout=${1:?expected the private build root}
suite=apps/agentherd/packages/personal-service/bin
shift
case "$(uname -s):$(uname -m):$*" in
  Linux:x86_64:)
    test "$#" = 0
    python3 -c 'import socket, sys; sys.exit([name for _, name in socket.if_nameindex()] != ["lo"])'
    ;;
  Darwin:*:--synthetic-linux-arch)
    test "$#" = 1
    echo "Local Mac simulation only. Linux network isolation and architecture are unverified."
    ;;
  *) echo "Expected a loopback-only Linux x86_64 runner or an explicit Mac simulation." >&2; exit 1 ;;
esac
# A relocated build must resolve its dependencies without the checkout or pnpm's store.
python3 - "$layout/service" <<'PYTHON'
from pathlib import Path
import sys
for name in ("node_modules", "weixin/node_modules"):
    root = Path(sys.argv[1]) / name
    if root.is_symlink() or not root.is_dir():
        raise RuntimeError("Missing standalone dependency tree")
    for entry in root.rglob("*"):
        if entry.is_symlink():
            if entry.readlink().is_absolute() or root.resolve() not in entry.resolve(strict=True).parents:
                raise RuntimeError("A dependency link leaves the standalone tree")
PYTHON
for check in check-built check-host check-weixin-host check-manager; do
  node "$suite/$check.mjs" "$layout/service"
done
node "$suite/check-manager.mjs" "$layout/service" --renewal
node "$suite/check-manager.mjs" "$layout/service" --continuity
node "$suite/check-manager.mjs" "$layout/service" --usage
if error=$(node "$suite/check-manager.mjs" "$layout/service" --unknown 2>&1); then
  echo "Unknown manager check mode accepted" >&2
  exit 1
fi
[[ "$error" == *"usage: check-manager.mjs"* ]]
node scripts/lulu-v2/personal-update/check-client.mjs "$layout/client"
(
  cd apps/agentherd
  ./node_modules/.bin/vitest run --maxWorkers=1 apps/desktop/test/personal-*.test.ts
)
python3 -B scripts/lulu-v2/personal-update/check.py "$layout/service" --node "$(node -p 'process.execPath')" "$@"
