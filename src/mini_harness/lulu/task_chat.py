"""Scoped access to the desktop queue via the existing catalog."""

import re


def register(catalog, request):
    def invoke(args):
        action = args.get("action")
        if action == "list" and set(args) == {"action"}:
            return request(args)
        if action not in ("result", "followup", "cancel"):
            return "请使用 list、result、followup 或 cancel。"
        if not isinstance(args.get("id"), str) or not re.fullmatch(
            "[a-f0-9]{8}", args["id"]
        ):
            return "请先 list 确认任务的八位编号。"
        fields = {"action", "id"}
        if action == "followup":
            fields.add("text")
            text = args.get("text")
            if not isinstance(text, str) or not 0 < len(text.strip()) <= 2400:
                return "请提供简短明确的追问。"
        if set(args) != fields:
            return "参数不符合任务操作。"
        return request(args)

    catalog.add_tool(
        "codex_tasks",
        "查询或跟进本次对话已委派的 Codex 任务。list 列出最近任务与进度。result 经确认读取最近回复，followup 用 text 追问原会话，cancel 取消。除 list 外必须指定 id。",
        {
            "type": "object",
            "required": ["action"],
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["list", "result", "followup", "cancel"],
                },
                "id": {"type": "string", "description": "list 返回的八位编号"},
                "text": {"type": "string", "description": "仅 followup 使用"},
            },
            "additionalProperties": False,
        },
        invoke,
        tags="codex coding agent 后台 任务 状态 进度 结果 追问 继续 取消",
    )
