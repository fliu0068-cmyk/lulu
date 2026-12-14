"""Private copies for trusted projects. This is not a process sandbox."""

import ast
import collections.abc
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from importlib.metadata import version
from pathlib import Path

from ..migration import _IGNORED, _MAX_BYTES, _digest, _item, _target
from ..semantic import apply_rename, sites
from ..tools.builtins import _stop_process_group
from .patches import manifest, replace_fragment


# Only UTF-8 source in the existing project. Build configuration, hidden paths,
# dependency trees and common secret filenames are outside the model's scope.
SOURCE_EXTENSIONS = frozenset(
    ".py .java .kt .js .jsx .mjs .cjs .ts .tsx .vue .svelte .html .css .scss .go .rs".split()
)
_RESERVED = re.compile(
    r"(?:^|[._-])(?:secrets?|credentials?|settings|config|env|passwords?|tokens?|private[_-]?key)(?:$|[._-])",
    re.I,
)


def source_target(root: Path, path: str) -> Path:
    """Resolve one existing regular source file without following links."""
    rel = Path(path)
    target = root / rel
    if (
        rel.is_absolute()
        or rel.as_posix() != path
        or rel.suffix not in SOURCE_EXTENSIONS
        or not path.isprintable()
        or "\\" in path
        or any(p.startswith(".") or p in _IGNORED or p == "target" or _RESERVED.search(p) for p in rel.parts)
        or rel.name in {"setup.py", "sitecustomize.py", "usercustomize.py", "conftest.py"}
        or target.resolve() != target.absolute()
        or not target.is_file()
        or target.stat().st_nlink != 1
        or target.stat().st_size > _MAX_BYTES
    ):
        raise ValueError("仅支持项目中已有的普通业务源码")
    content = target.read_bytes()
    if b"\x00" in content:
        raise ValueError("不支持二进制文件")
    content.decode("utf-8-sig")
    return target


def source_files(root: Path):
    for p in root.rglob("*"):
        if p.suffix not in SOURCE_EXTENSIONS:
            continue
        try:
            yield source_target(root, p.relative_to(root).as_posix())
        except (ValueError, OSError, RuntimeError):
            continue


def snapshot(root, dest):
    total = 0
    dest.mkdir(mode=0o700)
    for base, dirs, names in os.walk(root):
        dirs[:] = [
            d
            for d in dirs
            if d not in _IGNORED and not d.startswith(".") and not (Path(base) / d).is_symlink()
        ]
        for name in names:
            p = Path(base) / name
            if (
                name.startswith(".")
                or p.is_symlink()
                or not p.is_file()
                or p.suffix.lower() in {".pem", ".key", ".p12", ".pyc", ".db", ".sqlite", ".env"}
                or name.lower() in {"credentials.json", "secrets.json", "id_rsa"}
            ):
                continue
            total += p.stat().st_size
            if total > 100_000_000:
                raise ValueError("项目超过 100 MB，请选择较小的副本")
            out = dest / p.relative_to(root)
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(p, out)


def test_config(root):
    """Compare test discovery inputs at review and apply, including new files."""
    names = {
        "pytest.ini",
        "pytest.toml",
        "pyproject.toml",
        "tox.ini",
        "setup.cfg",
        "conftest.py",
    }
    result = {}
    for base, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in _IGNORED and not d.startswith(".")]
        for name in names.intersection(files):
            path = Path(base) / name
            if path.is_symlink() or not path.is_file() or path.stat().st_size > 100_000_000:
                raise ValueError("无法安全核对测试配置")
            result[str(path.relative_to(root))] = _digest(path.read_bytes())
    return result


def test_file(path):
    p = Path(path)
    return (
        p.name.startswith("test_")
        or p.name.endswith("_test.py")
        or any(part in ("test", "tests") for part in p.parts)
    )


# Only equivalent unittest aliases are editable in tests. Parameters, counts and
# surrounding text must remain identical, including comments and skip markers.
ALIASES = {
    "assertAlmostEquals": "assertAlmostEqual",
    "assertNotAlmostEquals": "assertNotAlmostEqual",
    "failUnlessEqual": "assertEqual",
    "failIfEqual": "assertNotEqual",
    "failUnlessRaises": "assertRaises",
    "failUnless": "assertTrue",
    "failIf": "assertFalse",
    "assertEquals": "assertEqual",
    "assertRegexpMatches": "assertRegex",
    "assertRaisesRegexp": "assertRaisesRegex",
    "assertNotEquals": "assertNotEqual",
    "assertNotRegexpMatches": "assertNotRegex",
}


def replacement(root, path, old, new, lines):
    if old == new:
        raise ValueError("方法名没有变化，请重新核对调用类型")
    if Path(path).as_posix() != path or ".." in Path(path).parts:
        raise ValueError("请使用规范的项目相对路径")
    if Path(path).name in {"setup.py", "conftest.py", "__init__.py"}:
        raise ValueError("不能修改初始化或测试配置")
    if test_file(path) and ALIASES.get(old) != new:
        raise ValueError("测试文件只允许等价的 unittest 断言升级")
    if not isinstance(lines, list) or not lines or any(type(n) is not int or n <= 0 for n in lines):
        raise ValueError("请提供明确的行号")
    target = _target(root, path)
    raw = target.read_bytes()
    chosen = [loc for loc in sites(raw, old) if loc[0] in lines]
    if len(chosen) != len(set(lines)) or {n for n, _ in chosen} != set(lines):
        raise ValueError("每个指定行必须恰好有一个匹配的方法调用")
    if test_file(path):
        allowed = {
            (a.end_lineno, a.end_col_offset - len(old))
            for a in ast.walk(ast.parse(raw))
            if isinstance(a, ast.Attribute)
            and a.attr == old
            and isinstance(a.value, ast.Name)
            and a.value.id == "self"
        }
        if not set(chosen) <= allowed:
            raise ValueError("仅允许修改 self 的旧断言")
    return raw, apply_rename(raw, old, new, chosen)


def atomic(path, raw, expected):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        f.write(raw)
    try:
        shutil.copymode(path, tmp)
        if path.is_symlink() or _digest(path.read_bytes()) != expected:
            raise ValueError("写入前文件发生变化，已停止")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def changes(base, work, *, multi=False):
    result = []
    for p in sorted(source_files(work) if multi else work.rglob("*.py")):
        path = p.relative_to(work).as_posix()
        source = source_target(base, path) if multi else base / path
        raw, after = source.read_bytes(), p.read_bytes()
        if raw != after:
            item = _item(path, raw, after, 0)
            item["changes"] = sum(line.startswith("+") for line in item["diff"].splitlines()[2:])
            result.append(item)
    return result


def migration_profile(goal):
    """Opt into stricter validation only for an explicit Pydantic v2 target."""
    if not re.search(r"(?i)pydantic[ -]*(?:v|>=|==)? *2(?!\d)", goal):
        return ""
    installed = version("pydantic")
    if not installed.startswith("2."):
        raise ValueError("请在已安装 Pydantic 2 的环境中运行")
    return installed


# Record actual pytest items and outcomes independently of the model's answer.
_RUN = """
import json,pytest,sys
class Results:
    def __init__(self):
        self.rows={}
        self.failures=[]
        self.errors=[]
        self.duplicates=False
        self.deselected=0
    def pytest_deselected(self, items):
        self.deselected+=len(items)
    def pytest_collectreport(self, report):
        if report.failed or report.skipped:
            self.failures.append(report.nodeid)
    def pytest_exception_interact(self, node, call, report):
        if report.when == "collect":
            exc=call.excinfo.value
            if type(exc).__name__ == "CollectError" and isinstance(exc.__context__, ImportError):
                exc=exc.__context__
            self.errors.append([report.nodeid,type(exc).__name__,str(exc)[:300]])
    def pytest_collection_finish(self, session):
        self.rows={i.nodeid: 'missing' for i in session.items}
        self.duplicates=len(self.rows)!=len(session.items)
    def pytest_runtest_logreport(self, report):
        if report.when=='call' or not report.passed:
            # A passing parent (or later sibling) must not erase a failing subtest.
            previous = self.rows.get(report.nodeid)
            if previous == 'failed' or (report.passed and previous in ('skipped', 'xfail')):
                return
            self.rows[report.nodeid]='xfail' if hasattr(report,'wasxfail') else report.outcome
r=Results()
if sys.argv[4]:
    import collections.abc
    name=sys.argv[4]
    if name not in collections.abc.__all__ or hasattr(collections,name):
        raise RuntimeError("unsupported compatibility baseline")
    setattr(collections,name,getattr(collections.abc,name))
filters = []
if sys.argv[3]:
    import pydantic
    if pydantic.__version__ != sys.argv[3]:
        raise RuntimeError("Pydantic version mismatch")
    filters = ['-W', 'error::pydantic.warnings.PydanticDeprecationWarning']
from pathlib import Path
module=Path(sys.argv[1])
# Keep a nested namespace test module's qualified name when fixtures import it.
if (len(module.parts)>2 and (Path(module.parts[0])/'__init__.py').is_file()
        and not (module.parent/'__init__.py').exists()):
    filters.append('--import-mode=importlib')
rc=pytest.main(filters+['-q','--tb=short','--color=no','-p','no:cacheprovider','--',sys.argv[1]],plugins=[r])
with open(sys.argv[2],'w') as f:json.dump(vars(r),f)
sys.exit(rc)
"""


def check(
    source,
    path,
    stopped,
    profile="",
    *,
    compat="",
    expected_tree=None,
    restricted=False,
):
    if not test_file(path):
        raise ValueError("请选择具体的测试模块")
    _target(source, path)
    with tempfile.TemporaryDirectory() as d, tempfile.TemporaryFile() as log:
        wd = shutil.copytree(source, Path(d) / "repo")
        report = Path(d) / "out.json"
        env = {k: os.environ[k] for k in ("PATH", "LANG", "SYSTEMROOT") if k in os.environ}
        env.update(PYTEST_DISABLE_PLUGIN_AUTOLOAD="1", PYTHONIOENCODING="utf-8", HOME=d)
        cmd = [
            sys.executable,
            "-B",
            "-c",
            _RUN,
            "./" + path,
            str(report),
            profile,
            compat,
        ]
        if restricted:
            from .restricted import command

            env["TMPDIR"] = d
            cmd = command(Path(d), _RUN, "./" + path, str(report), profile, compat)
        if expected_tree and manifest(wd) != expected_tree:
            raise ValueError("最终运行副本与授权版本不一致")
        with subprocess.Popen(
            cmd,
            cwd=wd,
            stdout=log,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            env=env,
            start_new_session=True,
        ) as proc:
            for _ in range(240):
                if stopped() or log.tell() > 5_000_000:
                    break
                try:
                    proc.wait(timeout=0.25)
                    break
                except subprocess.TimeoutExpired:
                    pass
            if proc.poll() is None:
                _stop_process_group(proc)
                raise ValueError("测试超时、取消或输出超过限制")
            log.seek(max(0, log.tell() - 48000))
            text = log.read(48000).decode(errors="replace").replace(str(wd), ".")
            if report.is_symlink() or (
                report.exists()
                and (not report.is_file() or report.stat().st_nlink != 1 or report.stat().st_size > 8_388_608)
            ):
                raise ValueError("测试报告文件异常")
            data = json.loads(report.read_text()) if report.exists() else {}
            if restricted and not data:
                raise ValueError("受限测试未生成有效报告，已停止。请核对运行环境。")
            rows = data.get("rows", {})
            return dict(
                path=path,
                code=proc.returncode,
                rows=rows,
                failures=data.get("failures", []),
                errors=data.get("errors", []),
                deselected=data.get("deselected", 0),
                duplicates=data.get("duplicates", False),
                tail=text,
                passed=list(rows.values()).count("passed"),
                total=len(rows),
            )


def verified(before, after):
    return (
        bool(before["rows"])
        and all(
            not r.get("duplicates") and not r.get("failures") and not r.get("deselected")
            for r in (before, after)
        )
        and before["code"] in (0, 1)
        and after["code"] == 0
        and before["rows"].keys() == after["rows"].keys()
        and all(v == "passed" for v in after["rows"].values())
    )


def collection_alias(before, files, calls, base):
    """Allow a reference run only for one proven obsolete collections import."""
    if before["code"] != 2 or before["rows"] or before["failures"] != [before["path"]]:
        return ""
    if len(before["errors"]) != 1 or not files:
        return ""
    node, kind, message = before["errors"][0]
    match = re.match(r"cannot import name '(\w+)' from 'collections' ", message)
    if node != before["path"] or kind != "ImportError" or not match:
        return ""
    name = match[1]
    if name not in collections.abc.__all__ or hasattr(collections, name):
        return ""
    edits = {
        c["tool_name"] for c in calls if c["status"] == "succeeded" and c["side_effect"] == "keyed-idempotent"
    }
    if edits != {"upgrade_collections"} or any(test_file(f["path"]) for f in files):
        return ""
    for f in files:
        tree = ast.parse(_target(base, f["path"]).read_bytes())
        if any(
            isinstance(n, ast.ImportFrom)
            and not n.level
            and n.module == "collections"
            and any(a.name == name for a in n.names)
            for n in tree.body
        ):
            return name
    return ""


def verification_issue(before, after):
    if verified(before, after):
        return ""
    for label, run in (("原项目", before), ("修改后", after)):
        if run.get("deselected"):
            return f"{label}有测试被过滤，请检查 pytest 配置"
        if run.get("duplicates"):
            return f"{label}存在重复测试编号，无法逐项核对"
        if run.get("failures") and run["code"] in (0, 1):
            return f"{label}存在未成功收集的测试"
        if run["code"] not in (0, 1) or not run["rows"]:
            missing = re.search(r"ModuleNotFoundError: No module named '([\w.]+)'", run["tail"])
            if missing:
                return f"{label}无法导入 {missing[1]}，请检查依赖和模块路径"
            if run["code"] == 5 or (not run["rows"] and run["code"] == 0):
                return f"{label}未收集到测试，请核对测试文件"
            return f"{label}测试未正常完成，请展开日志检查环境或导入错误"
    if before["rows"].keys() != after["rows"].keys():
        return "前后测试用例不同，请核对收集范围"
    return "修改后仍有失败或未通过的测试，请查看复测日志"


def _split_imports(raw, tree, names):
    """Keep binding order, aliases, BOM and line endings. Never relocate comments."""
    lines = raw.split(b"\n")
    for node in reversed(tree.body):
        if not isinstance(node, ast.ImportFrom) or node.level or node.module != "collections":
            continue
        moved = [a.name in names for a in node.names]
        if not any(moved) or all(moved):
            continue
        pos = node.lineno - 1
        line = lines[pos]
        prefix = b"\xef\xbb\xbf" if pos == 0 and line.startswith(b"\xef\xbb\xbf") else b""
        last = lines[node.end_lineno - 1]
        end = node.end_col_offset + (len(prefix) if node.lineno == node.end_lineno else 0)
        if (
            node.col_offset
            or last[end:].strip()
            or any(b"#" in part for part in lines[pos : node.end_lineno])
            or any(a.lineno != a.end_lineno for a in node.names)
        ):
            raise ValueError("带注释、跨行别名或同行多语句的混合导入需人工拆分")
        groups = []
        previous = None
        for alias, move in zip(node.names, moved, strict=True):
            if previous != move:
                groups.append(b"from collections.abc import " if move else b"from collections import ")
            else:
                groups[-1] += b", "
            offset = len(prefix) if alias.lineno == node.lineno else 0
            groups[-1] += lines[alias.lineno - 1][offset + alias.col_offset : offset + alias.end_col_offset]
            previous = move
        newline = b"\r\n" if line.endswith(b"\r") else b"\n"
        lines[pos : node.end_lineno] = [prefix + newline.join(groups) + last[end:]]
    return b"\n".join(lines)


def modernize_collections(root, path):
    """Upgrade supported ABC references, retaining aliases and unrelated imports."""
    if (
        test_file(path)
        or Path(path).name in {"setup.py", "conftest.py", "__init__.py"}
        or Path(path).as_posix() != path
    ):
        raise ValueError("仅允许迁移普通 Python 源码")
    raw = _target(root, path).read_bytes()
    tree = ast.parse(raw)
    names = set(collections.abc.__all__)
    original = raw
    raw = _split_imports(raw, tree, names)
    if original != raw:
        tree = ast.parse(raw)
    aliases, edits = set(), []
    bom = 3 if raw.startswith(b"\xef\xbb\xbf") else 0
    for node in tree.body:
        if isinstance(node, ast.Import):
            aliases.update(a.asname or a.name for a in node.names if a.name == "collections")
        if isinstance(node, ast.ImportFrom) and not node.level and node.module == "collections":
            moved = [a for a in node.names if a.name in names]
            if not moved:
                continue
            if len(moved) != len(node.names):
                raise ValueError("混合导入需人工拆分")
            line = raw.split(b"\n")[node.lineno - 1]
            start = node.col_offset + (bom if node.lineno == 1 else 0)
            match = re.match(rb"from[ \t]+collections\b", line[start:])
            if not match:
                raise ValueError("不支持跨行模块名")
            edits.append((node.lineno, start + match.end(), b".abc"))
    if aliases:
        for n in ast.walk(tree):
            if isinstance(n, (ast.Import, ast.ImportFrom)):
                for a in n.names:
                    if isinstance(n, ast.Import) and n in tree.body and a.name == "collections":
                        continue
                    if a.name == "*" or (a.asname or a.name.split(".")[0]) in aliases:
                        raise ValueError("存在重名导入")
            if not isinstance(n, ast.alias) and getattr(n, "name", None) in aliases:
                raise ValueError("存在重名定义")
    need_import = False
    for n in ast.walk(tree):
        if (isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store) and n.id in aliases) or (
            isinstance(n, ast.arg) and n.arg in aliases
        ):
            raise ValueError("模块名称被遮蔽")
        if (
            isinstance(n, ast.Attribute)
            and isinstance(n.value, ast.Name)
            and n.value.id in aliases
            and n.attr in names
            and isinstance(n.ctx, ast.Load)
        ):
            edits.append(
                (
                    n.value.end_lineno,
                    n.value.end_col_offset + (bom if n.value.end_lineno == 1 else 0),
                    b".abc",
                )
            )
            need_import = True
    if not edits and raw == original:
        raise ValueError("没有可迁移的 collections 抽象基类引用")
    lines = raw.split(b"\n")
    if need_import:
        # Import the submodule without adding a new binding for aliased imports.
        first = next(
            n
            for n in tree.body
            if isinstance(n, ast.Import) and any(a.name == "collections" for a in n.names)
        )
        newline = b"\r\n" if b"\r\n" in raw else b"\n"
        if first.col_offset or "collections" not in aliases:
            raise ValueError("请人工核对别名或同行导入")
        pos = first.lineno - 1
        prefix = 3 if pos == 0 and raw.startswith(b"\xef\xbb\xbf") else 0
        edits.append((first.lineno, prefix, b"import collections.abc" + newline))
    for lineno, col, token in sorted(set(edits), reverse=True):
        line = lines[lineno - 1]
        lines[lineno - 1] = line[:col] + token + line[col:]
    after = b"\n".join(lines)
    compile(after, path, "exec")
    return original, after


def rebuild_candidate(candidate, rows, *, multi=False):
    """Reconstruct only authorized transformations in a disposable clean tree."""
    transforms = {
        "edit_file": replace_fragment,
        "rename_method": replacement,
        "upgrade_collections": modernize_collections,
    }
    for row in rows:
        if (
            row["status"] == "succeeded"
            and row.get("side_effect") == "keyed-idempotent"
            and row["tool_name"] not in transforms
        ):
            raise ValueError("未知修改工具")
        if row["status"] != "succeeded" or row["tool_name"] not in transforms:
            continue
        args = json.loads(row["args_json"])
        expected = json.loads(row["probe_meta_json"] or "{}")
        if multi:
            source_target(candidate, args["path"])
        if row["tool_name"] == "edit_file":
            before, after = replace_fragment(candidate, **args, multi=multi)
        else:
            before, after = transforms[row["tool_name"]](candidate, **args)
        computed = {"before": _digest(before), "after": _digest(after)}
        if row["tool_name"] == "edit_file":
            computed["version"] = 1
        if expected != computed:
            raise ValueError("变更与执行账本不一致，停止验收")
        target = source_target if multi else _target
        target(candidate, args["path"]).write_bytes(after)
