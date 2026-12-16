import json

from mini_harness.lulu import brain, service


def test_task_rpc_keeps_current_status_live_and_blocks_duplicate_actions(
    tmp_path, monkeypatch
):
    db = service.database(tmp_path / "chat.db")
    seen = []

    def model(history, catalog, *args, **kwargs):
        receipts = {}

        def run(**params):
            function = {
                "name": "tool_call",
                "arguments": json.dumps({"name": "codex_tasks", "args": params}),
            }
            return brain._run(
                catalog, {"function": function}, lambda _: None, receipts, None
            )

        assert run(action="list") == "1"
        assert run(action="cancel", id="1234abcd") == "2"
        assert "未再次执行" in run(action="cancel", id="1234abcd")
        assert run(action="list") == "3"
        run(action="result", id="1234abcd", conversation=99)
        run(action="followup", id="1234abcd", text=" ")
        run(action="cancel", id="1234")
        run(action="list", nonce="fake")
        return "ok"

    monkeypatch.delenv("LULU_MCP_CONFIG", raising=False)
    monkeypatch.setattr(service, "reply", model)
    service.handle(
        db,
        {"method": "send", "value": "查询任务"},
        None,
        None,
        manage_task=lambda args: seen.append(args) or str(len(seen)),
    )
    assert [a["action"] for a in seen] == ["list", "cancel", "list"]
    db.close()


def test_transport_binds_task_to_its_user_message_and_exits_on_bad_input(
    tmp_path, monkeypatch
):
    import queue
    import threading

    incoming = queue.Queue()
    outgoing = queue.Queue()
    monkeypatch.delenv("LULU_MCP_CONFIG", raising=False)
    monkeypatch.setattr(service.sys, "stdin", iter(incoming.get, None))
    monkeypatch.setattr(service, "emit", lambda **kwargs: outgoing.put(kwargs))
    monkeypatch.setattr(service, "alarms", lambda *_: None)
    monkeypatch.setattr(service.digest, "worker", lambda *_: None)

    def model(history, catalog, *args, **kwargs):
        return catalog.call(
            "tool_call", {"name": "codex_delegate", "args": {"task": "check tests"}}
        )

    monkeypatch.setattr(service, "reply", model)
    path = tmp_path / "chat.db"
    thread = threading.Thread(
        target=lambda: service.serve(service.database(path), path), daemon=True
    )
    thread.start()
    try:
        incoming.put(json.dumps({"id": 87, "method": "send", "value": "检查代码"}))
        event = outgoing.get(timeout=4)
        assert event["event"] == "codex" and event["turn"] == 87
        request = event["value"]
        assert request["conversation"] == 1
        incoming.put(
            json.dumps(
                {
                    "method": "decision",
                    "nonce": request["nonce"],
                    "state": "done",
                    "value": "已排队",
                }
            )
        )
        reply = outgoing.get(timeout=4)
        assert reply["value"]["content"] == "已排队"
        assert reply["value"]["question"] == request["question"] == 1
        incoming.put(json.dumps({"id": 88}))
        thread.join(timeout=3)
        assert not thread.is_alive()
    finally:
        incoming.put(None)
