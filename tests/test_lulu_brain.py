"""Offline tests for the model turn. No real client, environment or user data."""

import asyncio
import json
import threading
from copy import deepcopy
from unittest.mock import Mock

import httpx
import pytest

from mini_harness.lulu import brain


def user(text):
    return {"role": "user", "content": text}


def action(args, name="tool_call"):
    return {
        "role": "assistant",
        "reasoning_content": "private",
        "content": None,
        "tool_calls": [
            {
                "id": "call1",
                "type": "function",
                "function": {
                    "name": name,
                    "arguments": json.dumps(args) if isinstance(args, dict) else args,
                },
            }
        ],
    }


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
    history = [
        user("旧" * 24000),
        {"role": "assistant", "content": "完成"},
        user("你会什么"),
    ]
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


def event(reason=None, **part):
    choice = {"delta": part, "finish_reason": reason, "index": 0}
    return "data: " + json.dumps({"choices": [choice]}, ensure_ascii=False) + "\r\n\r\n"


DONE = "data: [DONE]\n\n"


class Bytes(httpx.AsyncByteStream):
    """Split both UTF-8 text and SSE event boundaries across network reads."""

    def __init__(self, data):
        self.data = data.encode()

    async def __aiter__(self):
        for idx in range(0, len(self.data), 3):
            yield self.data[idx : idx + 3]


@pytest.fixture
def stream(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "offline")
    catalog = Mock()
    catalog.schemas.return_value = []
    catalog.call.return_value = "ok"
    requests, responses, deltas = [], [], []

    async def handle(request):
        requests.append(json.loads(request.content))
        data = responses.pop(0)
        if callable(data):
            return await data()
        return httpx.Response(
            200,
            stream=Bytes(data),
            headers={"Content-Type": "text/event-stream; charset=utf-8"},
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(brain.httpx, "AsyncClient", lambda **kw: client)
    return catalog, requests, responses, deltas


def test_stream_fragments_and_private_reasoning(stream):
    catalog, requests, responses, deltas = stream
    tool = [
        {
            "index": 0,
            "id": "a",
            "type": "function",
            "function": {"name": "tool_", "arguments": '{"name": "history_search",'},
        },
        {"index": 1, "id": "b", "function": {"name": "tool_show", "arguments": "{"}},
    ]
    more = [
        {"index": 1, "type": None, "function": {"arguments": '"name": "notes_read"}'}},
        {
            "index": 0,
            "function": {"name": "call", "arguments": '"args":{"query":"笔记"}}'},
        },
    ]
    responses.extend(
        [
            ": ping\n\n"
            + event(role="assistant", reasoning_content="private")
            + event(content="稍等")
            + event(tool_calls=tool)
            + event(tool_calls=more)
            + event("tool_calls")
            + DONE,
            event(content="找到了")
            + event(content="。")
            + event("stop")
            + 'data: {"choices":[],"usage":{}}\n\n'
            + DONE,
        ]
    )
    result = brain.reply([user("找笔记")], catalog, Mock(), delta=deltas.append)
    assert result == "找到了。"
    assert deltas == ["稍等", "", "找到了", "。"]
    assert catalog.call.call_count == 2
    assert requests[0]["stream"]
    msgs = requests[1]["messages"]
    assert msgs[-3]["reasoning_content"] == "private"
    assert msgs[-3]["tool_calls"][0]["function"]["name"] == "tool_call"
    assert [x["tool_call_id"] for x in msgs[-2:]] == ["a", "b"]
    assert catalog.call.call_args_list[0].args == (
        "tool_call",
        {"name": "history_search", "args": {"query": "笔记"}},
    )


@pytest.mark.parametrize(
    "suffix",
    [
        "",
        DONE,
        event("stop"),
        event("length") + DONE,
        'data: {"error":"private"}\n\n',
        "data: {\n\n",
        event("content_filter") + DONE,
    ],
)
def test_stream_drops_partial_answers(stream, suffix):
    catalog, requests, responses, deltas = stream
    responses.append(event(content="草稿") + suffix)
    with pytest.raises(RuntimeError) as exc:
        brain.reply([user("写作")], catalog, Mock(), delta=deltas.append)
    assert "private" not in str(exc.value)
    assert deltas == ["草稿", ""]
    assert len(requests) == 1
    catalog.call.assert_not_called()


def write(i=0):
    return {
        "index": i,
        "id": str(i),
        "type": "function",
        "function": {
            "name": "tool_call",
            "arguments": json.dumps({"name": "memory_add", "args": {"text": str(i)}}),
        },
    }


@pytest.mark.parametrize(
    "suffix", ["", event("stop") + DONE, event("tool_calls"), event("length") + DONE]
)
def test_tools_wait_for_complete_turn(stream, suffix):
    catalog, _, responses, deltas = stream
    responses.append(event(tool_calls=[write()]) + suffix)
    with pytest.raises(RuntimeError):
        brain.reply([user("记住")], catalog, Mock(), delta=deltas.append)
    catalog.call.assert_not_called()


def test_stream_cancels_in_flight_request_before_first_byte(stream):
    catalog, requests, responses, deltas = stream
    stop = threading.Event()
    closed = threading.Event()

    async def hanging():
        stop.set()
        try:
            await asyncio.sleep(2)
            pytest.fail("HTTP request was not interrupted")
        finally:
            closed.set()

    responses.append(hanging)
    with pytest.raises(brain.Cancelled):
        brain.reply([user("test")], catalog, Mock(), delta=deltas.append, cancel=stop)
    assert closed.is_set()
    assert len(requests) == 1
    catalog.call.assert_not_called()


def test_stream_cancel_after_write_stops_next_call(stream):
    catalog, requests, responses, _ = stream
    stop = threading.Event()
    responses.append(event(tool_calls=[write(), write(1)]) + event("tool_calls") + DONE)

    def tool(*args):
        stop.set()
        return "ok"

    catalog.call.side_effect = tool
    with pytest.raises(brain.Cancelled, match="核实"):
        brain.reply([user("test")], catalog, Mock(), cancel=stop)
    assert len(requests) == 1
    catalog.call.assert_called_once()


def test_sse_disconnect_after_write_does_not_retry(stream):
    catalog, requests, responses, deltas = stream
    responses.extend(
        [
            event(tool_calls=[write()]) + event("tool_calls") + DONE,
            event(content="半句话"),
        ]
    )
    with pytest.raises(RuntimeError, match="核实"):
        brain.reply([user("记住")], catalog, Mock(), delta=deltas.append)
    assert len(requests) == 2
    assert deltas == ["半句话", ""]
    catalog.call.assert_called_once()


def test_repeated_empty_external_call_is_one_operation(offline):
    catalog, requests, replies = offline
    replies.extend(
        [
            action({"name": "mcp__publish"}),
            action({"name": "mcp__publish", "args": {}}),
            {"content": "好了"},
        ]
    )
    brain.reply([user("发布")], catalog, Mock())
    catalog.call.assert_called_once()
    assert "未再次执行" in requests[-1]["messages"][-1]["content"]


def test_cancel_mid_text_clears_draft_and_never_executes(stream):
    catalog, _, responses, deltas = stream
    stop = threading.Event()

    def delta(text):
        deltas.append(text)
        stop.set()

    responses.append(
        event(content="等一下")
        + event(tool_calls=[write()])
        + event("tool_calls")
        + DONE
    )
    with pytest.raises(brain.Cancelled):
        brain.reply([user("test")], catalog, Mock(), cancel=stop, delta=delta)
    assert deltas == ["等一下", ""]
    catalog.call.assert_not_called()
