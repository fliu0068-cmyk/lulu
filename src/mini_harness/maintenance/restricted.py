"""Opt-in macOS test subprocess. Never retry outside the selected policy."""

import functools
from pathlib import Path
import subprocess
import sys
import sysconfig
import tempfile

RUNNER = "/usr/bin/sandbox-exec"
PROFILE = """
(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-exec (literal (param "EXE")) (literal (param "APP")))
(allow file-map-executable)
(allow sysctl-read)
(allow file-write-data (literal "/dev/null"))
(allow file-read-metadata)
(allow file-read* (subpath "/System") (subpath "/usr/lib")
 (subpath (param "PY")) (subpath (param "SITE")) (literal (param "CFG"))
 (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))
(allow file-read* file-write* (subpath (param "WORK")))
"""
LIMITS = """
import resource,sys,os
resource.setrlimit(resource.RLIMIT_CPU,(45,45))
resource.setrlimit(resource.RLIMIT_FSIZE,(8388608,8388608))
resource.setrlimit(resource.RLIMIT_NOFILE,(256,256))
sys.path.insert(0,os.getcwd())
"""


def command(directory, script, *args):
    if sys.platform != "darwin" or not Path(RUNNER).is_file():
        raise ValueError("本机没有可用的受限执行环境")
    paths = dict(
        WORK=directory,
        EXE=sys.executable,
        APP=Path(sys.base_prefix) / "Resources/Python.app/Contents/MacOS/Python",
        PY=sys.base_prefix,
        SITE=sysconfig.get_path("purelib"),
        CFG=Path(sys.prefix) / "pyvenv.cfg",
    )
    params = [f"-D{k}={Path(v).resolve()}" for k, v in paths.items()]
    return [RUNNER, *params, "-p", PROFILE, sys.executable, "-I", "-B", "-c", LIMITS + script, *args]


@functools.lru_cache(maxsize=1)
def available():
    if sys.platform != "darwin":
        return False
    try:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            wd = base / "work"
            wd.mkdir()
            (base / "outside").write_text("test")
            probe = """
import pathlib,socket,pytest
pathlib.Path("inside").write_text("ok")
for action in (lambda:open("../outside"), lambda:open("../new","w"),
               lambda:socket.socket().bind(("127.0.0.1",0))):
    try: action()
    except PermissionError: continue
    raise RuntimeError("restriction not active")
"""
            result = subprocess.run(
                command(wd, probe),
                cwd=wd,
                env={"HOME": str(wd), "TMPDIR": str(wd)},
                capture_output=True,
                timeout=6,
            )
            return result.returncode == 0 and (wd / "inside").exists()
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return False
