"""Owner-only forced-command adapter for the optional Lulu personal service."""

import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import tempfile
import threading

ROOT = Path(__file__).resolve().parent
PROFILE = ROOT / 'profile'
SDK = ROOT / 'lulu-v4' / 'lulu-service'
NODE = ROOT / 'lulu-v4' / 'node' / 'bin' / 'node'
RELEASES = ROOT / 'releases'
CURRENT = ROOT / 'current'
SIGNERS = ROOT / 'allowed_signers'
SSH_KEYGEN = '/usr/bin/ssh-keygen'
IDENTITY = 'lulu-update'
LOCKED = ('package.json', 'pnpm-lock.yaml', 'weixin/package.json',
          'weixin/package-lock.json', 'weixin/.npmrc')
BASE = ('run.mjs', 'host.mjs', *LOCKED, 'weixin/personal/start.mjs')
PROGRAM = (
    'run.mjs', 'host.mjs', 'modules.json', *LOCKED, 'weixin/bridge.mjs',
    'weixin/personal-channel.mjs', 'weixin/transport.mjs',
    'weixin/personal/listener.mjs', 'weixin/personal/start.mjs',
    'weixin/personal/phone-check.mjs', 'weixin/personal/controller.mjs',
    'weixin/personal/managed-channel.mjs', 'weixin/personal/manager.mjs',
    'weixin/personal/vault.mjs', 'weixin/personal/login-worker.mjs',
    'weixin/personal/scan.mjs',
)
TREES = ('node_modules', 'weixin/node_modules')
MAX_ENVELOPE = 5 * 1024 * 1024
MAX_PAYLOAD = 3 * 1024 * 1024
CHILD_ENV = {'HOME': str(ROOT), 'PATH': '/usr/bin:/bin', 'LANG': 'C'}
FAILURE = 'Lulu operation unavailable.\n'


def require(condition):
    if not condition:
        raise ValueError('invalid operation')


def regular(path, private=False):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1)
    if private:
        require(not info.st_mode & 0o077)
    return info.st_size


def directory(path, private=False):
    mode = path.lstat()
    require(stat.S_ISDIR(mode.st_mode) and mode.st_uid == os.getuid())
    if private:
        require(not mode.st_mode & 0o077)


def digest(path):
    regular(path)
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(128 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def base_hashes():
    return {name: digest(SDK / name) for name in BASE}


def version():
    result = subprocess.run([NODE, '--version'], capture_output=True, check=True,
                            env=CHILD_ENV, timeout=5)
    return result.stdout.decode('ascii').strip()


def port():
    config = PROFILE / 'host.json'
    require(regular(config, private=True) < 4096)
    config = json.loads(config.read_bytes())
    require(config.get('mode') == 'deepseek-flash')
    number = config.get('port')
    require(type(number) is int and 1024 <= number <= 65535)
    return number


def installed():
    if not os.path.lexists(CURRENT):
        return None
    require(CURRENT.is_symlink())
    directory(RELEASES, private=True)
    path = CURRENT.resolve(strict=True)
    require(path.parent == RELEASES and re.fullmatch(r'[0-9a-f]{64}', path.name))
    directory(path, private=True)
    return path.name


def output(**fields):
    print(json.dumps(fields, separators=(',', ':')), flush=True)


def check():
    # The report contains only public compatibility and liveness fields.
    tcp_port = port()
    try:
        with socket.create_connection(('127.0.0.1', tcp_port), timeout=2):
            listening = True
    except ConnectionRefusedError:
        listening = False
    unit = 'unknown'
    if Path('/usr/bin/systemctl').is_file():
        result = subprocess.run(['/usr/bin/systemctl', 'is-active', 'lulu-personal.service'],
                                capture_output=True, env=CHILD_ENV, timeout=4)
        state = result.stdout.decode('ascii').strip()
        if state in {'active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading'}:
            unit = state
    node = version()
    require(re.fullmatch(r'v24\.\d+\.\d+', node))
    output(ok=True, node=node, arch=os.uname().machine, port=tcp_port, listening=listening,
           unit=unit, initialized=(PROFILE / 'service.sqlite').exists(), installed=installed(),
           base=base_hashes(), runtime=digest(NODE))


def read_package():
    envelope = sys.stdin.buffer.read(MAX_ENVELOPE + 1)
    require(0 < len(envelope) <= MAX_ENVELOPE)
    message = json.loads(envelope)
    require(set(message) == {'payload', 'signature'})
    payload = base64.b64decode(message['payload'], validate=True)
    signature = base64.b64decode(message['signature'], validate=True)
    require(0 < len(payload) < MAX_PAYLOAD and 0 < len(signature) < 2048)
    regular(SIGNERS, private=True)
    with tempfile.NamedTemporaryFile(dir=ROOT) as file:
        file.write(signature)
        file.flush()
        subprocess.run([SSH_KEYGEN, '-Y', 'verify', '-n', IDENTITY, '-I', IDENTITY,
                        '-f', SIGNERS, '-s', file.name], input=payload, capture_output=True,
                       check=True, env=CHILD_ENV, timeout=6)
    return hashlib.sha256(payload).hexdigest(), json.loads(payload)


def checked_files(package):
    require(set(package) == {'format', 'base', 'runtime', 'previous', 'files'})
    require(type(package['format']) is int and package['format'] == 1)
    require(package['base'] == base_hashes() and package['runtime'] == digest(NODE))
    require(version() == 'v24.22.0' and package['previous'] == installed())
    entries = package['files']
    require(isinstance(entries, dict) and set(entries) == set(PROGRAM))
    files = {name: base64.b64decode(data, validate=True) for name, data in entries.items()}
    require(all(files.values()))
    for name in LOCKED:
        require(hashlib.sha256(files[name]).hexdigest() == package['base'][name])
    for tree in TREES:
        directory(SDK / tree)
    return files


def check_program(path):
    # Each entry must be inert on import, including the isolated login worker.
    imports = ''.join(f"await import('./{name}');" for name in PROGRAM if name.endswith('.mjs'))
    subprocess.run([NODE, '--input-type=module', '-e', imports], cwd=path,
                   stdin=subprocess.DEVNULL, capture_output=True, check=True,
                   env=CHILD_ENV, timeout=20)


def activate(key, files):
    RELEASES.mkdir(mode=0o700, exist_ok=True)
    directory(RELEASES, private=True)
    final = RELEASES / key
    # An interrupted operation may have renamed a complete tree before switching
    # current. Rebuild it from the verified payload and retire only that orphan.
    with tempfile.TemporaryDirectory(prefix='.stage-', dir=RELEASES) as temp:
        scratch = Path(temp)
        candidate = scratch / 'candidate'
        candidate.mkdir(mode=0o700)
        for name, data in files.items():
            target = candidate / name
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with target.open('xb') as stream:
                stream.write(data)
        for tree in TREES:
            (candidate / tree).symlink_to(SDK / tree, target_is_directory=True)
        check_program(candidate)
        link = scratch / 'next'
        link.symlink_to(final, target_is_directory=True)
        if os.path.lexists(final):
            require(final.name != installed())
            directory(final, private=True)
            final.rename(scratch / 'old-orphan')
        candidate.rename(final)
        os.replace(link, CURRENT)


def update():
    key, package = read_package()
    # Serialize the predecessor check and current switch, including first install.
    descriptor = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        files = checked_files(package)
        activate(key, files)
    finally:
        os.close(descriptor)
    output(ok=True, version=key, files=len(files))


def tunnel():
    with socket.create_connection(('127.0.0.1', port()), timeout=7) as connection:
        connection.settimeout(70)

        def send_input():
            try:
                while True:
                    block = os.read(0, 65536)
                    if not block:
                        break
                    connection.sendall(block)
                connection.shutdown(socket.SHUT_WR)
            except OSError:
                pass

        threading.Thread(target=send_input, daemon=True).start()
        while True:
            block = connection.recv(65536)
            if not block:
                break
            sys.stdout.buffer.write(block)
            sys.stdout.buffer.flush()


def main():
    os.umask(0o077)
    directory(ROOT, private=True)
    directory(PROFILE, private=True)
    regular(NODE)
    command = os.environ.get('SSH_ORIGINAL_COMMAND', '')
    if command == 'lulu-control':
        key = installed()
        require(key is not None)
        manager = RELEASES / key / 'weixin/personal/manager.mjs'
        regular(manager)
        # Only the fixed, framed control protocol belongs on this connection.
        # Node loader errors can include the owner's paths and dependency names.
        with open(os.devnull, 'wb') as sink:
            os.dup2(sink.fileno(), 2)
        os.execve(NODE, [str(NODE), str(manager), 'control', str(PROFILE)], CHILD_ENV)
    actions = {'lulu-check': check, 'lulu-update': update, 'lulu-tunnel': tunnel}
    actions[command]()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.stderr.write(FAILURE)
        sys.exit(1)
