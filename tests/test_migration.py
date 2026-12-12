import json
from pathlib import Path

import pytest

from mini_harness import migration
from mini_harness.migration import MigrationPaused, execute, plan
from mini_harness.storage import FaultInjector, SimulatedCrashError, SQLiteStore


OLD = b'import logging\nlogging.warn("hello")\n'
NEW = OLD.replace(b"warn", b"warning")


def test_plan_preserves_format_and_avoids_unrelated_calls(tmp_path: Path):
    file = tmp_path / "app.py"
    before = ('\ufeffimport logging as log\r\n'
              'log.warn("中文"); log.warn("log.warn()")  # log.warn()\r\n'
              'other.warn("skip")\r\n').encode()
    file.write_bytes(before)
    file.chmod(0o755)
    for i, content in enumerate((
        OLD + b'def f(logging): logging.warn("other")\n',
        OLD + b'logging = another_module\n',
        OLD + b'from other import logging\n',
        OLD + b'logging.warn = my_function\n',
        b'logging.warn("no import")',
        b'bad syntax !',
    )):
        (tmp_path / f"skip_{i}.py").write_bytes(content)
    for d in (".venv", ".git", "build"):
        (tmp_path / d).mkdir()
        (tmp_path / d / "skip.py").write_bytes(OLD)
    (tmp_path / "link.py").symlink_to(file)
    items = plan(tmp_path)
    assert len(items) == 1 and items[0]["changes"] == 2
    assert items[0]["path"] == "app.py" and file.read_bytes() == before
    assert '+log.warning(' in items[0]["diff"]
    store = SQLiteStore(tmp_path / "db")
    result = execute(tmp_path, store, "format", items)
    assert result.total_input_tokens == 0
    assert file.read_bytes() == before.replace(b"log.warn(", b"log.warning(", 2)
    assert file.stat().st_mode & 0o777 == 0o755
    assert plan(tmp_path) == []
    assert "中文" not in store.get_session_tool_calls("format")[0]["args_json"]


def test_pause_before_next_file_and_skip_conflicting_change(tmp_path: Path):
    files = [tmp_path / f"{n}.py" for n in "abc"]
    for file in files:
        file.write_bytes(OLD)
    db = SQLiteStore(tmp_path / "m.db")
    items = plan(tmp_path)
    done = []
    with pytest.raises(MigrationPaused):
        execute(tmp_path, db, "pause", items, should_pause=lambda: bool(done),
                on_progress=lambda: done.append(True))
    assert [p.read_bytes() for p in files] == [NEW, OLD, OLD]
    external = OLD + b"# edited manually"
    files[1].write_bytes(external)
    result = execute(tmp_path, db, "pause")
    assert result.status == "waiting_human"
    row, = result.waiting_calls
    assert row["status"] == "waiting_human" and row["attempt_count"] == 0
    assert json.loads(row["args_json"])["path"] == "b.py"
    assert files[2].read_bytes() == OLD
    db.record_human_resolution("pause", row["call_id"], "failed", "skipped")
    assert execute(tmp_path, db, "pause").status == "completed"
    assert [p.read_bytes() for p in files] == [NEW, external, NEW]
    assert execute(tmp_path, db, "pause").turns == 0


def test_early_crash_keeps_plan_and_detects_replaced_path(tmp_path: Path):
    file = tmp_path / "a.py"
    file.write_bytes(OLD)
    db = SQLiteStore(tmp_path / "m.db")
    fi = FaultInjector()
    fi.arm("before_llm")
    with pytest.raises(SimulatedCrashError):
        execute(tmp_path, db, "early", plan(tmp_path), fault_injector=fi)
    file.unlink()
    other = tmp_path / "b.py"
    other.write_bytes(OLD)
    file.symlink_to(other)
    assert execute(tmp_path, db, "early").status == "waiting_human"
    assert other.read_bytes() == OLD


def test_limits_and_duplicate_path(tmp_path: Path, monkeypatch):
    (tmp_path / "one.py").write_bytes(OLD)
    items = plan(tmp_path)
    with pytest.raises(ValueError, match="duplicate"):
        execute(tmp_path, SQLiteStore(tmp_path / "db"), "invalid", items * 2)
    monkeypatch.setattr(migration, "_MAX_FILES", 0)
    with pytest.raises(ValueError, match="smaller"):
        plan(tmp_path)
