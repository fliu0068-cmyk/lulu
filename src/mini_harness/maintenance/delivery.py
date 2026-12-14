"""Generate portable exports from the recorded before and after images."""

from difflib import diff_bytes, unified_diff
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile

from ..migration import _digest
from .workspace import source_target


def export(service, key, kind):
    job = service.get(key)
    if (
        job.get("protocol") != 4
        or not job["files"]
        or job["status"] not in {"ready", "review", "unverified", "applied", "partial", "blocked"}
    ):
        raise ValueError("当前没有可下载的修改")
    folder = service.attempt(job)
    patch = bytearray()
    contents = {}
    for item in job["files"]:
        path = item["path"]
        before, after = (source_target(folder / name, path).read_bytes() for name in ("base", "work"))
        if (_digest(before), _digest(after)) != (item["before_sha256"], item["after_sha256"]):
            raise ValueError("文件版本已变化，已停止导出")
        contents[path] = after
        for line in diff_bytes(
            unified_diff,
            before.splitlines(True),
            after.splitlines(True),
            ("a/" + path).encode(),
            ("b/" + path).encode(),
        ):
            patch.extend(line)
            if not line.endswith(b"\n"):
                patch.extend(b"\n\\ No newline at end of file\n")
    if kind == "patch":
        return bytes(patch)
    status = {
        "ready": "所选测试通过，未写回",
        "applied": "已写回",
        "partial": "部分写回，需核对",
        "unverified": "未验证",
        "blocked": "未通过验收",
        "review": "等待复测授权",
    }[job["status"]]
    lines = ["# 维护报告", "", job["goal"], "", status]
    if job.get("manual_token"):
        lines.append("存在未经自动验证的修改。")
    for q, a in job.get("clarifications", []):
        lines.extend(["", q, "", a])
    lines.extend(
        [
            "",
            "## 修改说明",
            "",
            job.get("brief") or job.get("report") or job.get("error") or "暂无说明",
            "",
            "## 涉及文件",
            "",
            *["- `" + path + "`" for path in contents],
            "",
            "## 验证范围",
            "",
        ]
    )
    for r in job["results"]:
        lines.append(
            f"- {r['path']} · {r['before']} → {r['after']} 项通过 · "
            + ("通过" if r["ok"] else str(r.get("issue")))
        )
    if not job["results"]:
        lines.append("没有独立复测结果。")
    for v in job.get("plans", []):
        lines.extend(["", "### 阶段笔记", "", v["finding"], *["- " + step for step in v["remaining"]]])
    report = "\n".join(lines).encode()
    if kind == "md":
        return report
    buf = BytesIO()
    with ZipFile(buf, "w", ZIP_DEFLATED) as archive:
        archive.writestr("report.md", report)
        archive.writestr("changes.patch", bytes(patch))
        for path, data in contents.items():
            archive.writestr("files/" + path, data)
    return buf.getvalue()
