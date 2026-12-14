"""Run a local, operator-selected pytest target in a trusted workspace."""
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile


def target_path(root, target):
    path = (root / target).resolve(strict=True)
    if not path.is_relative_to(root) or not (path.is_dir() or path.suffix == ".py"):
        raise ValueError("pytest 目标必须为工作区内的目录或 Python 文件")
    return "./" + path.relative_to(root).as_posix()


def check(root: Path, target: str, timeout=60):
    path = target_path(root, target)
    env = {k: os.environ[k] for k in ("PATH", "LANG", "LC_ALL", "SYSTEMROOT", "TMPDIR")
           if k in os.environ}
    env.update(PYTEST_DISABLE_PLUGIN_AUTOLOAD="1", PYTHONDONTWRITEBYTECODE="1",
               PYTHONIOENCODING="utf-8")
    cmd = [sys.executable, "-m", "pytest", "-q", "--tb=short", "--color=no",
           "-p", "no:cacheprovider", "--", path]
    with tempfile.TemporaryFile() as log:
        with subprocess.Popen(cmd, cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=log,
                              stderr=subprocess.STDOUT, start_new_session=True) as proc:
            try:
                code = proc.wait(timeout=timeout)
                status = "passed" if code == 0 else "failed"
            except subprocess.TimeoutExpired:
                if os.name == "posix":
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                else:
                    proc.kill()
                proc.wait()
                code, status = None, "timeout"
        size = log.tell()
        log.seek(max(0, size - 6000))
        tail = log.read(6000).decode("utf-8", "replace")
    return dict(target=path, status=status, code=code, tail=tail, truncated=size > 6000)
