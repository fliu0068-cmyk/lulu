"""Offline tests for the model turn. No real client, environment or user data."""
from copy import deepcopy
import json
from unittest.mock import Mock

import httpx
import pytest

from mini_harness.lulu import brain


def user(text):
    return {"role": "user", "content": text}


def action(args, name="tool_call"):
    return {"role": "assistant", "reasoning_content": "private", "content": None,
            "tool_calls": [{"id": "call1", "type": "function", "function": {
                "name": name, "arguments": json.dumps(args) if isinstance(args, dict) else args}}]}


@pytest.fixture
def offline(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "fake")
    catalog = Mock()
    catalog.schemas.return_value = [{"type": "function"}]
    catalog.call.return_value = "done"
    requests = []
    replies = []

    def completion(client, payload):
        requests.append(deepcopy(payload))
        return replies.pop(0)

    monkeypatch.setattr(brain, "_completion", completion)
    return catalog, requests, replies


def test_chat_and_followup(offline):
    catalog, requests, replies = offline
    replies.append({"content": "可以聊聊，也能帮你查笔记。"})
    history = [user("旧" * 24000), {"role": "assistant", "content": "完成"}, user("你会什么")]
    assert brain.reply(history, catalog, Mock(), "喜欢咖啡").startswith("可以")
    assert "喜欢咖啡" in requests[0]["messages"][0]["content"]
    assert requests[0]["messages"][1:] == history[-1:]
    catalog.call.assert_not_called()


def test_tool_cycle_recovers_invalid_args_and_guards_duplicate(offline):
    catalog, requests, replies = offline
    args = {"name": "reminder_set", "args": {"delay_seconds": 90, "text": "喝水"}}
    replies.extend([action("bad"), action(args), action(args), {"content": "已设置"}])
    history = [user("90 秒后提醒我喝水")]
    assert brain.reply(history, catalog, Mock()) == "已设置"
    assert "格式" in requests[1]["messages"][-1]["content"]
    assert requests[2]["messages"][-2]["reasoning_content"] == "private"
    assert requests[2]["messages"][-1]["tool_call_id"] == "call1"
    assert "未再次执行" in requests[3]["messages"][-1]["content"]
    catalog.call.assert_called_once_with("tool_call", args)
    assert len(history) == 1


def test_request_limit(offline):
    catalog, requests, replies = offline
    replies.extend([action({}, "tool_search")] * 30)
    with pytest.raises(RuntimeError, match="请求上限"):
        brain.reply([user("搜索")], catalog, Mock())
    assert len(requests) == 30
    assert requests[-1]["tool_choice"] == "none"
    assert catalog.call.call_count == 29


def test_legacy_provider_key_is_not_sent_elsewhere(monkeypatch):
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "fake")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://api.deepseek.com/anthropic")
    assert brain._config()[0] == "fake"
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://api.anthropic.com")
    with pytest.raises(RuntimeError, match="DEEPSEEK_API_KEY"):
        brain._config()


def test_transport_error_hides_details():
    client = Mock()
    client.post.side_effect = httpx.ConnectError("sensitive")
    with pytest.raises(RuntimeError) as error:
        brain._completion(client, {})
    assert "sensitive" not in str(error.value)
