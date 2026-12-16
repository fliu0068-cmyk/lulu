"""Run the two smoke desktops sequentially. Never point a running app at real data."""
import argparse
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def restore(snapshot, dest):
    dest.mkdir(mode=0o700)
    for line in (snapshot / "SHA256SUMS").read_text().splitlines():
        checksum, name = line.split("  ", 1)
        assert Path(name).name == name and name not in ("", ".", "..")
        source = snapshot / name
        assert source.is_file() and not source.is_symlink()
        assert digest(source) == checksum
        if name.endswith("-shm"):
            continue
        copy = Path(shutil.copyfile(source, dest / name))
        assert digest(copy) == checksum
        if name.endswith(".json"):
            json.loads(copy.read_text())
    with closing(sqlite3.connect((dest / "lulu.db").as_uri() + "?mode=ro", uri=True)) as db:
        assert db.execute("pragma integrity_check").fetchall() == [("ok",)]
        db.execute("select count(*) from chat").fetchone()


def main():
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    parser = argparse.ArgumentParser()
    parser.add_argument("--snapshot", type=Path)
    parser.add_argument("--live", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    launcher = ROOT / "启动噜噜.command"
    before = digest(launcher)
    with tempfile.TemporaryDirectory(prefix="lu-switch-", dir="/tmp") as temp:
        root = Path(temp)
        if args.snapshot:
            restore(args.snapshot, root / "offline-check")
            print("Existing snapshot hashes and SQLite integrity verified", flush=True)
        env = {k: os.environ[k] for k in ("USER","PATH","LANG","SHELL") if k in os.environ}
        env.update(HOME=temp,TMPDIR=temp,PYTHONDONTWRITEBYTECODE="1")
        old = root / "Library/Application Support/MiniHarness-Lulu"
        old.parent.mkdir(parents=True)
        electron = ROOT / "desktop/node_modules/.bin/electron"

        def legacy(*flags):
            result = subprocess.run([electron, ROOT / "scripts/lulu-v2/legacy-smoke.cjs", "--smoke", *flags],
                                    cwd=root, env=env, capture_output=True, text=True, timeout=45)
            assert result.returncode == 0, "legacy smoke failed"
            folder = Path(result.stdout.split("Desktop ready, collapsed and reopened ")[1].splitlines()[0])
            assert folder.resolve().parent == root.resolve()
            return folder

        legacy().rename(old)
        with closing(sqlite3.connect(old / "lulu.db")) as db:
            db.execute("CREATE TABLE rollback_probe AS SELECT 9 AS value")
        marker = digest(old / "lulu.db")
        snapshot = Path(subprocess.check_output(["python3", ROOT / "scripts/lulu-v2/backup.py"],
                                               env=env, cwd=root, text=True).strip())
        assert snapshot.resolve().parent == root.resolve()
        print("Legacy pet closed, synthetic snapshot ready", flush=True)
        cmd = ["node", ROOT / "scripts/lulu-v2/desktop-test.mjs", "--switch"]
        if args.live:
            cmd.append("--live")
        subprocess.run(cmd, cwd=root, env=env, check=True, timeout=600)
        assert digest(old / "lulu.db") == marker
        restore(snapshot, root / "restored")
        reopened = legacy("--restore-fixture")
        with closing(sqlite3.connect(reopened / "lulu.db")) as db:
            assert db.execute("SELECT value FROM rollback_probe").fetchall() == [(9,)]
        assert digest(launcher) == before
        print("Legacy smoke reopened, originals unchanged")


if __name__ == "__main__":
    main()
