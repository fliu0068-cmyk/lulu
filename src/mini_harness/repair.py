"""Reverse only previously applied method tokens on traceback lines."""
from pathlib import Path
import re

from .migration import _digest, _target
from .semantic import sites
from .types import canonical_json


def preview(root, job, paths, model):
    review = job["review"]
    old, new = review["new"], review["old"]
    check = job["check"]
    log = check["tail"]
    if "AttributeError" not in log:
        raise ValueError("未找到属性错误，停止自动修复")
    files, calls = {}, []
    for item in job["files"]:
        path = item["path"]
        if item["status"] != "done" or not paths or path not in paths:
            continue
        p = Path(path)
        if (p.name.startswith("test_") or p.name.endswith("_test.py") or p.name == "conftest.py"
                or any(part in ("test", "tests") for part in p.parts)
                or path == check["target"].removeprefix("./")):
            continue
        raw = _target(root, path).read_bytes()
        if _digest(raw) != item["after_sha256"]:
            raise ValueError("源文件已变化，请人工核对")
        matches = sites(raw, old)
        shift = {}
        for line, orig in sorted(item["rename"]["locations"]):
            col = orig + shift.get(line, 0)
            shift[line] = shift.get(line, 0) + len(old) - len(new)
            if not re.search(rf"^(?:\./)?{re.escape(path)}:{line}:", log, re.M):
                continue
            lines = matches.get((line, col))
            if not lines:
                raise ValueError("调用位置无法核对")
            files[path] = raw
            calls.append(dict(id=len(calls)+1, path=path, line=line, col=col,
                              context="\n".join(lines[max(0, line-7):line+1])))
    if not calls:
        raise ValueError("回溯未命中允许撤销的调用，请人工核对")
    payload = dict(old=old, new=new, intent="仅撤销有失败证据的误改，保留正确迁移。",
                   original_intent=review["intent"], pytest_tail=log, calls=calls)
    text = canonical_json([job["id"], model, payload]).encode()
    if len(text) > 30000:
        raise ValueError("修复上下文过长")
    return payload, files, _digest(text)
