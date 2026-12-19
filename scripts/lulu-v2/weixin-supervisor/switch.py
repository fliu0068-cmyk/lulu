"""Switch Lulu's single Weixin poller. Never run two pollers on one binding."""
import fcntl
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time

LAB = Path(__file__).resolve().parent
WX = LAB.parent / 'weixin'
STATE = Path.home() / 'Library/Application Support/MiniHarness-Lulu-Weixin'
COMMANDS = {'test': ['node', 'listener.mjs'], 'original': ['node', 'main.mjs', 'preview']}
TIMEOUT = 45
INTERVAL = .5


class SwitchError(Exception):
    pass


def folder(label):
    return LAB if label == 'test' else WX


def locked():
    # Use the binding directory, so other copies of this switch share the lock.
    handle = (STATE / '.lulu-switch.lock').open('a')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        raise SwitchError('已有切换在进行，未重复启动')
    return handle


def find():
    result = []
    for label, command in COMMANDS.items():
        pattern = '^' + ' '.join(command).replace('.', '[.]') + '$'
        ps = subprocess.run(['/usr/bin/pgrep', '-u', str(os.getuid()), '-f', pattern],
                            capture_output=True, text=True, timeout=5)
        if ps.returncode not in (0, 1):
            raise SwitchError('无法核对监听进程')
        for pid in ps.stdout.split():
            cwd = subprocess.run(['/usr/sbin/lsof', '-a', '-p', pid, '-d', 'cwd', '-Fn'],
                                 capture_output=True, text=True, timeout=5)
            if cwd.returncode:
                # The process may have exited during discovery.
                try:
                    os.kill(int(pid), 0)
                except ProcessLookupError:
                    continue
                raise SwitchError('无法核对监听目录，未切换')
            # Explicit one-time migration from a previously installed copy.
            old = os.environ.get('LULU_PREVIOUS_SUPERVISOR')
            if label == 'test' and old and 'n' + str(Path(old).resolve()) in cwd.stdout.splitlines():
                if not all((Path(old) / f).is_file() for f in ('listener.mjs','p2.mjs','switch.py')):
                    raise SwitchError('原监听目录未通过校验')
                if Path(old).resolve() != LAB:
                    result.append((int(pid), 'previous'))
                    continue
            if 'n' + str(folder(label)) in cwd.stdout.splitlines():
                result.append((int(pid), label))
    return result


def preflight(target):
    if not shutil.which('node'):
        raise SwitchError('Node 不可用')
    if not (STATE / 'channel.sqlite').is_file():
        raise SwitchError('未发现微信绑定库')
    files = [WX / 'main.mjs', WX / 'bridge.mjs', WX / 'transport.mjs',
             WX / 'controls.mjs', WX / 'preview.mjs', WX / 'supervisor.mjs']
    if target == 'test':
        files.extend(p for p in LAB.glob('*.mjs') if not p.name.endswith('.test.mjs'))
        if not (LAB / 'listener.mjs').is_file() or not (STATE / 'desktop.link').is_file():
            raise SwitchError('缺少测试监听入口或桌面绑定')
    subprocess.run(['node', '-e', 'require("node:sqlite"); if(!require("node:module").registerHooks) process.exit(1)'],
                   check=True, timeout=10)
    for file in files:
        subprocess.run(['node', '--check', file], check=True, timeout=10)
    if target == 'test':
        subprocess.run(['node', '--input-type=module', '-e',
                        'await import("./runtime.mjs"); await import("./p2.mjs"); await import("../weixin/transport.mjs"); '
                        'await import("../weixin/controls.mjs"); await import("../weixin/preview.mjs")'],
                       cwd=LAB, check=True, timeout=20)
        subprocess.run(['node', '--test', 'channel.test.mjs', 'runtime.test.mjs'], cwd=LAB,
                       check=True, timeout=60)


def stop_existing(active):
    if find() != [active]:
        raise SwitchError('监听已变化，请重新检查')
    os.kill(active[0], signal.SIGTERM)
    deadline = time.monotonic() + TIMEOUT
    while time.monotonic() < deadline:
        time.sleep(INTERVAL)
        listeners = find()
        if not listeners:
            return
        if listeners != [active]:
            raise SwitchError('出现其他监听，未重复启动')
    raise SwitchError('原监听尚未退出，未重复启动')


def start(label):
    if find():
        raise SwitchError('已有监听接管，未重复启动')
    with tempfile.NamedTemporaryFile(prefix='lulu-' + label + '-', delete=False) as log:
        revision = subprocess.run(['git','rev-parse','--short','HEAD'], cwd=LAB,
                                  capture_output=True, text=True, timeout=5)
        build = revision.stdout.strip() or 'unversioned'
        print('启动', label, build, folder(label), flush=True)
        proc = subprocess.Popen(COMMANDS[label], cwd=folder(label), start_new_session=True,
                                env={**os.environ, 'LULU_BUILD': build},
                                stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        print('PID', proc.pid, log.name, flush=True)
        healthy = False
        try:
            deadline = time.monotonic() + TIMEOUT
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise SwitchError(label + ' 启动后退出，请核对日志')
                if '微信轮询已连通' in Path(log.name).read_text(errors='replace'):
                    time.sleep(INTERVAL)
                    if proc.poll() is None and find() == [(proc.pid, label)]:
                        healthy = True
                        print('微信已连通', label)
                        return
                    raise SwitchError('目标监听未稳定运行')
                time.sleep(INTERVAL)
            raise SwitchError(label + ' 等待微信轮询超时')
        finally:
            # Only stop a process we just created. Reap it before rollback.
            if not healthy and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)


def switch(action):
    if action not in ('test', 'original', 'restart', 'check'):
        raise SwitchError('请选择 test、original、restart 或 check')
    target = 'original' if action == 'original' else 'test'
    with locked():
        preflight(target)
        active = find()
        if len(active) > 1:
            raise SwitchError('检测到多个监听，未切换')
        if action == 'check':
            print('离线预检通过，未切换。当前监听', active)
            return
        if active and active[0][1] == target and action != 'restart':
            print('目标监听进程已存在，未重复启动，连接状态未核实')
            return
        if active:
            stop_existing(active[0])
        try:
            start(target)
        except (SwitchError, OSError, subprocess.SubprocessError, KeyboardInterrupt) as error:
            fallback = 'original' if target == 'test' else 'test'
            if target == 'original' and not active:
                raise
            try:
                start(fallback)
            except (SwitchError, OSError, subprocess.SubprocessError) as failure:
                raise SwitchError(f'切换失败（{error}），回退也失败（{failure}）') from failure
            raise SwitchError(f'切换失败（{error}），已恢复 {fallback} 监听') from error


if __name__ == '__main__':
    try:
        switch(sys.argv[1] if len(sys.argv) > 1 else 'test')
    except (SwitchError, OSError, subprocess.SubprocessError) as exc:
        raise SystemExit(str(exc))
