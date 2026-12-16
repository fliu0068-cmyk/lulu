"""Create a verified offline snapshot of the first Lulu, without importing it."""
import hashlib
import json
import os
import shutil
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

os.umask(0o077)
old = Path.home() / "Library/Application Support/MiniHarness-Lulu"
output = Path(tempfile.mkdtemp(prefix="lulu-v1-", dir=Path.home()))
with closing(sqlite3.connect((old / "lulu.db").as_uri() + "?mode=ro", uri=True)) as src:
    src.execute("BEGIN")
    if src.execute("SELECT count(*) FROM chat WHERE kind='pending'").fetchone()[0]:
        raise SystemExit("Wait for the active chat before taking a backup")
    with closing(sqlite3.connect(output / "lulu.db")) as dest:
        src.backup(dest)
        if dest.execute("PRAGMA integrity_check").fetchone() != ("ok",):
            raise RuntimeError("Database integrity check failed")
        for (name,) in src.execute("SELECT name FROM sqlite_master WHERE type='table'"):
            query = 'SELECT count(*) FROM "' + name.replace('"', '""') + '"'
            if src.execute(query).fetchone() != dest.execute(query).fetchone():
                raise RuntimeError("Backup row count mismatch")
        dest.execute("PRAGMA journal_mode=DELETE")
for filename in ("codex-jobs.json", "position.json"):
    if (old / filename).exists():
        copy = Path(shutil.copyfile(old / filename, output / filename))
        data = json.loads(copy.read_text())
        if filename == "codex-jobs.json" and any(
            job["state"] in ("queued", "running") for job in data
        ):
            raise SystemExit("Wait for active tasks before switching")
files = list(output.iterdir())
(output / "SHA256SUMS").write_text("".join(
    f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in files
))
print(output)
