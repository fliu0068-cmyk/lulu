"""Sign a built code-only delta on the owner's machine."""

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from gate import (BASE, IDENTITY, LOCKED, MAX_PAYLOAD, PROGRAM, SSH_KEYGEN, require)


def encode(data):
    return base64.b64encode(data).decode('ascii')


def compact(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode('ascii')


def package(folder, report, signer):
    require(report['ok'] is True and report['node'] == 'v24.22.0' and report['arch'] == 'x86_64')
    base = report['base']
    require(isinstance(base, dict) and set(base) == set(BASE))
    digests = [report['runtime'], *base.values()]
    if report['installed'] is not None:
        digests.append(report['installed'])
    require(all(isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value) for value in digests))
    folder = folder.resolve(strict=True)
    # A new adapter entry requires a deliberate update to both ends of the gate.
    personal = folder / 'weixin/personal'
    require({p.relative_to(folder).as_posix() for p in personal.iterdir()} ==
            {name for name in PROGRAM if name.startswith('weixin/personal/')})
    files = {}
    for name in PROGRAM:
        path = folder / name
        require(path.resolve(strict=True) == path and path.is_file())
        require(0 < path.stat().st_size < MAX_PAYLOAD)
        data = path.read_bytes()
        require(b'/Users/' not in data and b'BEGIN OPENSSH PRIVATE KEY' not in data)
        if name in LOCKED:
            require(hashlib.sha256(data).hexdigest() == base[name])
        files[name] = encode(data)
    payload = compact(dict(format=1, base=base, runtime=report['runtime'],
                           previous=report['installed'], files=files))
    require(len(payload) < MAX_PAYLOAD)
    signature = subprocess.run([SSH_KEYGEN, '-Y', 'sign', '-f', signer, '-n', IDENTITY, '-'],
                               input=payload, capture_output=True, check=True, timeout=15).stdout
    require(signature.startswith(b'-----BEGIN SSH SIGNATURE-----'))
    envelope = json.dumps(dict(payload=encode(payload), signature=encode(signature)),
                          separators=(',', ':')).encode('ascii')
    return envelope, hashlib.sha256(payload).hexdigest()


def main():
    if len(sys.argv) != 5:
        sys.exit('Usage: prepare.py BUILT_DIRECTORY CHECK_JSON SIGNING_KEY NEW_ENVELOPE')
    folder, report, signer, output = map(Path, sys.argv[1:])
    data, key = package(folder, json.loads(report.read_bytes()), signer)
    os.umask(0o077)
    with output.open('xb') as stream:
        stream.write(data)
    print(key)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit('Could not prepare the Lulu update.')
