"""Local candidate review. Browser selections identify sites, never executable edits."""
from . import migration, semantic
from .types import canonical_json


def annotate(payload, files):
    direct = {}
    if (payload["old"], payload["new"]) == ("warn", "warning"):
        for path, raw in files.items():
            migration._rewrite(raw, locations=direct.setdefault(path, set()))
    for c in payload["calls"]:
        c["direct"] = (c["line"], c["col"]) in direct.get(c["path"], ())


def select(payload, files, ids):
    chosen = set(ids)
    if len(chosen) != len(ids) or not chosen <= {c["id"] for c in payload["calls"]}:
        raise ValueError("选择与扫描结果不符")
    selected, rows = {}, []
    for c in payload["calls"]:
        decision = {k: c[k] for k in ("id", "path", "line", "col")}
        change = c["id"] in chosen
        rows.append(dict(decision, change=change, reason="已确认修改" if change else "保留原样"))
        if change:
            selected.setdefault(c["path"], []).append([c["line"], c["col"]])
    return semantic.build(payload, files, selected), rows


def batch(payload, ids):
    wanted = set(ids)
    calls = [c for c in payload["calls"] if c["id"] in wanted and not c["direct"]]
    if not calls or len(calls) != len(ids) or len(ids) > 16:
        raise ValueError("请重新选择待判断的调用")
    part = dict(payload, calls=[dict(c, id=i) for i, c in enumerate(calls, 1)])
    if len(canonical_json(part).encode()) > 20000:
        raise ValueError("待发送内容过长，请减少选择")
    return part, [c["id"] for c in calls]


def net_diff(root, original, child):
    """Reconstruct the pre-migration bytes only if both hashes can be verified."""
    undone = {f["path"]: f for f in child["files"] if f["status"] == "done"}
    result = []
    for f in original["files"]:
        if f["status"] != "done":
            continue
        path = f["path"]
        fix = undone.get(path)
        final = migration._target(root, path).read_bytes()
        if migration._digest(final) != (fix or f)["after_sha256"]:
            raise ValueError("文件已变化")
        spec = f["rename"]
        shift, positions = {}, []
        for line, col in sorted(spec["locations"]):
            positions.append([line, col + shift.get(line, 0)])
            shift[line] = shift.get(line, 0) + len(spec["new"]) - len(spec["old"])
        removed = fix["rename"]["locations"] if fix else []
        if any(p not in positions for p in removed):
            raise ValueError("无法合并修复")
        kept = [p for p, changed in zip(sorted(spec["locations"]), positions) if changed not in removed]
        offsets, reverse = {}, []
        for line, col in kept:
            reverse.append([line, col + offsets.get(line, 0)])
            offsets[line] = offsets.get(line, 0) + len(spec["new"]) - len(spec["old"])
        before = semantic.apply_rename(final, spec["new"], spec["old"], reverse) if kept else final
        if migration._digest(before) != f["before_sha256"]:
            raise ValueError("原始内容无法核对")
        if kept:
            result.append(dict(migration._item(path, before, final, len(kept)), status="done"))
    return result
