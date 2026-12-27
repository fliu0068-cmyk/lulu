"""Offline, destructive only inside its own temporary fixture directory."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile

from gate import BASE, FAILURE, IDENTITY, LOCKED, SSH_KEYGEN, TREES
from prepare import compact, encode, package


HERE = Path(__file__).resolve().parent
# Independent baseline for this revision of the installed service kit. A change
# in either dependency environment requires its own full bootstrap and review.
BASELINE = {
    'package.json': '7660102d7d21dc2e27aeb400824f994952a0b63bc025906ae20cec6ffc4a2120',
    'pnpm-lock.yaml': '673e02a5b6e0e5b10e4cacf6dcf42602504dc0a1783e1963bf2fd2e03a850f63',
    'weixin/package.json': 'dc2ad64859a30b870b58c894ca45fc027e5f59091ac1ef76aa9519bfbec2794d',
    'weixin/package-lock.json': 'c728e9fc824319060f96214eeb20c15ea6582362b3157e211b5a0d9a4123e561',
    'weixin/.npmrc': '8f4aa6035022827cf1031320fbb5ba8f1d300952e3f873b269aeeb712dea201d',
}

# Exercise normal lulu-check dispatch without touching a real port or service
# manager. The listener probe must select only the fixture's configured loopback.
OFFLINE_CHECK = """
import runpy, sys
from pathlib import Path
from unittest.mock import patch
def probe(address, timeout):
    if address != ('127.0.0.1', 23456) or timeout != 2:
        raise ValueError('unexpected fixture endpoint')
    raise ConnectionRefusedError()
with patch('socket.create_connection', probe), patch.object(Path, 'is_file', return_value=False):
    runpy.run_path(sys.argv[1], run_name='__main__')
"""


OFFLINE_TUNNEL = """
import runpy, socket, sys, threading
from unittest.mock import patch
def connect(address, timeout):
    if address != ('127.0.0.1', 23456) or timeout != 7:
        raise ValueError('unexpected fixture endpoint')
    local, peer = socket.socketpair()
    def echo():
        with peer:
            while block := peer.recv(65536):
                peer.sendall(block)
    threading.Thread(target=echo, daemon=True).start()
    return local
with patch('socket.create_connection', connect):
    runpy.run_path(sys.argv[1], run_name='__main__')
"""


def expect(ok, label):
    if not ok:
        raise RuntimeError(label)


def file_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class Trial:
    def __init__(self, temp, build, node, synthetic_arch):
        self.temp = temp
        self.build = build
        self.site = temp / 'site'
        self.site.mkdir()
        self.profile = self.site / 'profile'
        self.profile.mkdir()
        self.sdk = self.site / 'lulu-v4/lulu-service'
        self.sdk.mkdir(parents=True)
        self.signer = temp / 'signing'
        self.synthetic_arch = synthetic_arch
        self.env = {'PATH': '/usr/bin:/bin', 'HOME': str(temp), 'LANG': 'C'}
        target = self.site / 'lulu-v4/node/bin/node'
        target.parent.mkdir(parents=True)
        shutil.copy2(node, target)
        # Keep the prior host observably different from the new bundle, while
        # its independently pinned manifests and two installed trees are real.
        for name in BASE:
            prior = self.sdk / name
            prior.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(build / name, prior)
        with (self.sdk / 'host.mjs').open('ab') as file:
            file.write(b'\n// Prior fixture revision.\n')
        for tree in TREES:
            source = build / tree
            expect(source.is_dir() and not source.is_symlink(), 'built dependency tree required')
            shutil.copytree(source, self.sdk / tree, symlinks=True)
        shutil.copyfile(HERE / 'gate.py', self.site / 'gate.py')
        (self.profile / 'host.json').write_text('{"mode":"deepseek-flash","port":23456}')
        (self.profile / 'pilot.json').write_text('{"maxSends":6}')
        (self.profile / 'private-fixture').write_bytes(os.urandom(40))
        db = sqlite3.connect(self.profile / 'service.sqlite')
        with db:
            db.execute('CREATE TABLE sample (item TEXT)')
            db.execute("INSERT INTO sample VALUES ('fixture')")
        db.close()
        subprocess.run([SSH_KEYGEN, '-q', '-t', 'ed25519', '-N', '', '-f', self.signer],
                       cwd=temp, env=self.env, capture_output=True, check=True, timeout=10)
        public = self.signer.with_suffix('.pub').read_text().split()
        (self.site / 'allowed_signers').write_text(f'{IDENTITY} {public[0]} {public[1]}\n')

    def request(self, command, data=b''):
        probes = {'lulu-check': OFFLINE_CHECK, 'lulu-tunnel': OFFLINE_TUNNEL}
        wrapper = ['-c', probes[command]] if command in probes else []
        return subprocess.run([sys.executable, '-IB', *wrapper, self.site / 'gate.py'],
                              env={**self.env, 'SSH_ORIGINAL_COMMAND': command},
                              input=data, capture_output=True, cwd=self.temp, timeout=45)

    def report(self):
        result = self.request('lulu-check')
        expect(result.returncode == 0, 'offline probe failed')
        data = json.loads(result.stdout)
        if self.synthetic_arch:
            data['arch'] = 'x86_64'
        expect(data['initialized'] and data['listening'] is False, 'unexpected probe')
        return data

    def reject(self, command, data=b''):
        result = self.request(command, data)
        expect(result.returncode != 0 and result.stdout == b'' and
               result.stderr == FAILURE.encode('ascii'), 'request was not safely rejected')

    def sign_variant(self, envelope, mutate):
        content = json.loads(base64.b64decode(json.loads(envelope)['payload']))
        mutate(content)
        payload = compact(content)
        signature = subprocess.run([SSH_KEYGEN, '-Y', 'sign', '-f', self.signer, '-n', IDENTITY, '-'],
                                   input=payload, env=self.env, cwd=self.temp, capture_output=True,
                                   check=True, timeout=10).stdout
        return compact(dict(payload=encode(payload), signature=encode(signature)))

    def snapshot(self):
        return {f.name: (file_hash(f), f.stat().st_mode, f.stat().st_ino)
                for f in self.profile.iterdir()}

    def exercise(self):
        before = self.snapshot()
        probe = self.report()
        expect(probe['node'] == 'v24.22.0', 'Node 24.22.0 required')
        expect(all(probe['base'][name] == value for name, value in BASELINE.items()),
               'prior dependency baseline changed')
        patch, first = package(self.build, probe, self.signer)
        tunnel = self.request('lulu-tunnel', b'local\x00fixture\xff')
        expect(tunnel.returncode == 0 and tunnel.stdout == b'local\x00fixture\xff'
               and not tunnel.stderr, 'fixed loopback tunnel did not relay opaque bytes')
        self.reject('unknown')
        self.reject('lulu-control extra')
        altered = json.loads(patch)
        altered['payload'] = encode(base64.b64decode(altered['payload']) + b' ')
        self.reject('lulu-update', compact(altered))
        self.reject('lulu-update', self.sign_variant(patch, lambda p: p.update(runtime='0' * 64)))
        self.reject('lulu-update', self.sign_variant(patch, lambda p: p['base'].update({'host.mjs': '0' * 64})))
        for lock in LOCKED:
            bad = self.sign_variant(patch, lambda p: p['files'].update({lock: encode(b'changed lock')}))
            self.reject('lulu-update', bad)
        self.reject('lulu-update', self.sign_variant(patch, lambda p: p['files'].update({'other.txt': ''})))
        self.reject('lulu-update', self.sign_variant(patch, lambda p: p['files'].update({
            'weixin/personal/extra.mjs': encode(b'export {};')
        })))
        self.reject('lulu-update', self.sign_variant(patch, lambda p: p['files'].pop(
            'weixin/personal/login-worker.mjs'
        )))
        tree = self.sdk / 'weixin/node_modules'
        aside = self.temp / 'saved-sdk'
        tree.rename(aside)
        try:
            self.reject('lulu-update', patch)
        finally:
            aside.rename(tree)
        expect(not os.path.lexists(self.site / 'current') and before == self.snapshot(),
               'rejected package changed installation')
        applied = self.request('lulu-update', patch)
        expect(applied.returncode == 0, 'real built program could not activate with linked dependencies')
        expect(json.loads(applied.stdout)['version'] == first, 'signed revision identifier mismatch')
        expect(self.report()['installed'] == first, 'activation missing')
        self.reject('lulu-update', patch)
        current = self.site / 'current'
        for tree in TREES:
            expect((current / tree).samefile(self.sdk / tree), 'installed dependency tree changed')
        cli = current / 'weixin/personal/manager.mjs'
        node = self.site / 'lulu-v4/node/bin/node'
        for args in (['fixture', self.profile], ['daemon', self.profile, '--continuity']):
            invalid = subprocess.run([node, cli, *args], cwd=self.temp, env=self.env,
                                     input=b'', capture_output=True, timeout=8)
            expect(invalid.returncode == 1 and not invalid.stdout and not invalid.stderr,
                   'unexpected production command accepted')
        control = self.request('lulu-control', b'{"op":"status"}\n')
        expect(control.returncode == 0 and json.loads(control.stdout) == {'ok': False, 'error': 'unavailable'},
               'built manager did not handle a stopped controller')
        snapshot = self.report()
        # Broken candidate fails its real Node import before switching current.
        valid, _ = package(self.build, snapshot, self.signer)
        bad = self.sign_variant(valid, lambda p: p['files'].update({'run.mjs': encode(b'export { missing };')}))
        self.reject('lulu-update', bad)
        expect(self.report()['installed'] == first and
               not list((self.site / 'releases').glob('.stage-*')), 'failed candidate left a staged release')
        # Use a harmless marker to represent a second accepted build revision.
        source_host = (self.build / 'host.mjs').read_bytes()
        second = self.sign_variant(valid, lambda p: p['files'].update({'host.mjs': encode(source_host + b'\n// v2\n')}))
        with ThreadPoolExecutor(max_workers=2) as threads:
            results = list(threads.map(lambda _: self.request('lulu-update', second), (1, 2)))
        success = [result for result in results if result.returncode == 0]
        failures = [result for result in results if result.returncode != 0]
        expect(len(success) == len(failures) == 1 and not failures[0].stdout
               and failures[0].stderr == FAILURE.encode('ascii')
               and (current / 'host.mjs').read_bytes() != source_host,
               'competing updates did not activate exactly once')
        self.reject('lulu-update', valid)
        # A rollback is a fresh signed package carrying the previous program
        # bytes and naming the current head. Old envelopes cannot roll it back.
        rollback, restored = package(self.build, self.report(), self.signer)
        result = self.request('lulu-update', rollback)
        expect(result.returncode == 0 and self.report()['installed'] == restored
               and (current / 'host.mjs').read_bytes() == source_host, 'signed rollback failed')
        expect(before == self.snapshot(), 'profile files changed across update or rollback')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('build', type=Path, help='isolated assembled service with both dependency trees')
    parser.add_argument('--node', type=Path, default=shutil.which('node'))
    parser.add_argument('--synthetic-linux-arch', action='store_true',
                        help='macOS fixture only: substitute x86_64 in the local signing probe')
    args = parser.parse_args()
    system = os.uname()
    expect((system.sysname == 'Linux' and system.machine == 'x86_64' and not args.synthetic_linux_arch)
           or (system.sysname == 'Darwin' and args.synthetic_linux_arch),
           'use Linux x64, or opt into the isolated macOS compatibility fixture')
    expect(args.node is not None, 'provide the Node 24.22.0 executable')
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='lulu-update-') as temp:
        Trial(Path(temp), args.build.resolve(strict=True), Path(args.node).resolve(strict=True),
              args.synthetic_linux_arch).exercise()
    print('Passed signed update, compatibility, dependency reuse, activation, replay, rollback and profile checks.')


if __name__ == '__main__':
    main()
