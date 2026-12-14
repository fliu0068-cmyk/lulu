"""Small, replaceable plans. Successful tool receipts own their history."""

import json


def update_plan(finding, remaining):
    if not isinstance(finding, str) or not 1 <= len(finding.strip()) <= 240:
        raise ValueError("请简述阶段结论或调整原因，最多 240 字")
    if (
        not isinstance(remaining, list)
        or len(remaining) > 6
        or any(not isinstance(x, str) or not 1 <= len(x.strip()) <= 90 for x in remaining)
    ):
        raise ValueError("最多六个剩余步骤，每步 1 到 90 字")
    if len(set(x.strip() for x in remaining)) != len(remaining):
        raise ValueError("请合并重复步骤")
    return "已记录阶段结论和剩余步骤。最终结果仍需独立复核。"


def record_plans(job, rows):
    for row in rows:
        if row["tool_name"] != "update_plan" or row["status"] != "succeeded":
            continue
        versions = job.setdefault("plans", [])
        if any(item["id"] == row["call_id"] for item in versions):
            continue
        data = json.loads(row["args_json"])
        versions.append(
            dict(
                id=row["call_id"],
                attempt=job.get("round", 0),
                finding=data["finding"].strip(),
                remaining=[x.strip() for x in data["remaining"]],
            )
        )


def stage_note(job):
    versions = job.get("plans")
    if not versions:
        return ""
    latest = versions[-1]
    # Send only the newest pending list. A repair starts from the original tree.
    current = latest["attempt"] == job.get("round", 0)
    data = dict(
        findings=[v["finding"] for v in versions[-3:]], remaining=latest["remaining"] if current else []
    )
    label = "阶段笔记，历史判断需核实，以工具记录为准。"
    if not current:
        label += "已切换补修副本，上轮计划已失效，请按最新失败证据重新规划。"
    return "\n" + label + json.dumps(data, ensure_ascii=False)
