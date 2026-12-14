"""Kill the actual migration worker between the fifth replacement and its DB commit."""

import multiprocessing
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys

import pytest

from mini_harness.migration import execute, plan
from mini_harness.storage import FaultInjector, SQLiteStore


DEMO = Path(__file__).resolve().parents[1] / "examples" / "migration_demo" / "workspace"


def _worker(root: Path, db: Path, items: list[dict]) -> None:
    class KillFifth(FaultInjector):
        replacements = 0

        def maybe_crash(self, point: str) -> None:
            if point == "after_tool_before_tx6":
                self.replacements += 1
                if self.replacements == 5:
                    os.kill(os.getpid(), signal.SIGKILL)

    execute(root, SQLiteStore(db), "upgrade", items, fault_injector=KillFifth())


@pytest.mark.skipif(os.name != "posix", reason="SIGKILL requires POSIX")
@pytest.mark.parametrize("edit_pending", [False, True], ids=["resume", "external-change"])
def test_resume_migration(tmp_path: Path, edit_pending: bool) -> None:
    root = shutil.copytree(DEMO, tmp_path / "sample", ignore=shutil.ignore_patterns("__pycache__"))
    db = tmp_path / "state.db"
    items = plan(root)
    paths = [root / item["path"] for item in items]
    assert len(paths) == 7
    worker = multiprocessing.get_context("spawn").Process(target=_worker, args=(root, db, items))
    worker.start()
    worker.join(15)
    if worker.is_alive():
        worker.kill()
        worker.join()
        pytest.fail("worker never reached the fifth replacement")
    assert worker.exitcode == -signal.SIGKILL
    store = SQLiteStore(db)
    rows = store.get_session_tool_calls("upgrade")
    assert [row["status"] for row in rows] == ["succeeded"] * 4 + ["executing", "intent", "intent"]
    assert all(".warning(" in p.read_text() for p in paths[:5])
    assert all(".warn(" in p.read_text() for p in paths[5:])
    # Compare actual files as well as attempt counts to detect a second replacement.
    written = [p.stat() for p in paths[:5]]
    if edit_pending:
        external = paths[5].read_bytes() + b"\n# edited outside the migration\n"
        paths[5].write_bytes(external)
        last = paths[6].read_bytes()
    result = execute(root, store, "upgrade")
    rows = store.get_session_tool_calls("upgrade")
    assert [row["attempt_count"] for row in rows[:5]] == [1] * 5
    assert all(row["status"] == "succeeded" for row in rows[:5])
    for path, before in zip(paths[:5], written):
        assert path.stat().st_ino == before.st_ino
        assert path.stat().st_mtime_ns == before.st_mtime_ns
    if edit_pending:
        assert result.status == "waiting_human"
        assert [row["attempt_count"] for row in rows[5:]] == [0, 0]
        assert paths[5].read_bytes() == external and paths[6].read_bytes() == last
        store.record_human_resolution("upgrade", rows[5]["call_id"], "failed", "skip edited file")
        execute(root, store, "upgrade")
        assert paths[5].read_bytes() == external
        assert ".warning(" in paths[6].read_text()
        assert store.get_session_tool_calls("upgrade")[5]["status"] == "failed"
        return

    assert result.status == "completed" and plan(root) == []
    assert [row["attempt_count"] for row in rows] == [1] * 7
    check = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-W", "error::DeprecationWarning", "test_catalog.py"],
        cwd=root, env={**os.environ, "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "PYTEST_ADDOPTS": ""},
        capture_output=True, text=True, timeout=30,
    )
    assert check.returncode == 0, check.stdout + check.stderr
