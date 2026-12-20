import asyncio
from dataclasses import dataclass
import json
import sys
import types

import pytest

from undogen import IrreversibleOperationError, UndoableClient, UndogenError, describe_entry, tool_definitions


def _install_fake_agents(monkeypatch):
    @dataclass
    class FakeFunctionTool:
        name: str
        description: str
        params_json_schema: dict
        on_invoke_tool: object
        strict_json_schema: bool = False
        needs_approval: object = False

    mod = types.ModuleType("agents")
    mod.FunctionTool = FakeFunctionTool
    monkeypatch.setitem(sys.modules, "agents", mod)
    return FakeFunctionTool


def _install_fake_langchain(monkeypatch):
    class FakeStructuredTool:
        def __init__(self, func, coroutine, name, description, args_schema, metadata):
            self.func = func
            self.coroutine = coroutine
            self.name = name
            self.description = description
            self.args_schema = args_schema
            self.metadata = metadata

        @classmethod
        def from_function(cls, func, coroutine, name, description, args_schema, infer_schema=False, metadata=None):
            return cls(func, coroutine, name, description, args_schema, metadata or {})

        def invoke(self, args):
            return self.func(**args)

    tools_mod = types.ModuleType("langchain_core.tools")
    tools_mod.StructuredTool = FakeStructuredTool
    core_mod = types.ModuleType("langchain_core")
    core_mod.tools = tools_mod
    monkeypatch.setitem(sys.modules, "langchain_core", core_mod)
    monkeypatch.setitem(sys.modules, "langchain_core.tools", tools_mod)
    return FakeStructuredTool


def test_langchain_tools(bundle_path, server_url):
    pytest.importorskip("langchain_core")
    from undogen.adapters.langchain import to_langchain_tools

    client = UndoableClient(bundle_path, server_url)
    tools = {t.name: t for t in to_langchain_tools(client, only=["createTodo", "sendReminder"])}
    assert set(tools) == {"createTodo", "sendReminder", "undogen_undo", "undogen_undo_all", "undogen_checkpoint", "undogen_preview", "undogen_journal"}
    out = json.loads(tools["createTodo"].invoke({"body": {"title": "lc"}}))
    assert out["status"] == 201
    refused = json.loads(tools["sendReminder"].invoke({"todoId": out["data"]["id"]}))
    assert refused["error"] == "IrreversibleOperationError"
    assert json.loads(tools["sendReminder"].invoke({"todoId": out["data"]["id"], "approved": True}))["error"] == "IrreversibleOperationError"
    assert json.loads(tools["undogen_undo"].invoke({}))["status"] == 204


def test_openai_agents_tools(bundle_path, server_url):
    pytest.importorskip("agents")
    from undogen.adapters.openai_agents import to_openai_agents_tools

    client = UndoableClient(bundle_path, server_url)
    tools = {t.name: t for t in to_openai_agents_tools(client, only=["createTodo", "sendReminder"])}
    assert tools["sendReminder"].needs_approval is True
    assert tools["createTodo"].needs_approval is False
    out = json.loads(asyncio.run(tools["createTodo"].on_invoke_tool(None, json.dumps({"body": {"title": "oa"}}))))
    assert out["status"] == 201
    # Only reached after the SDK's approval step, so it runs.
    sent = json.loads(asyncio.run(tools["sendReminder"].on_invoke_tool(None, json.dumps({"todoId": out["data"]["id"]}))))
    assert sent["status"] == 202


def test_async_tools_do_not_block_the_event_loop(bundle_path, server_url):
    pytest.importorskip("langchain_core")
    pytest.importorskip("agents")
    import time

    from undogen.adapters.langchain import to_langchain_tools
    from undogen.adapters.openai_agents import to_openai_agents_tools

    client = UndoableClient(bundle_path, server_url)
    original = client.request

    def slow_request(*a, **kw):
        time.sleep(0.3)  # a slow API
        return original(*a, **kw)

    client.request = slow_request
    oa = {t.name: t for t in to_openai_agents_tools(client, only=["listTodos"], undo_tools=False)}["listTodos"]
    lc = {t.name: t for t in to_langchain_tools(client, only=["listTodos"], undo_tools=False)}["listTodos"]

    async def main():
        ticks = 0

        async def ticker():
            nonlocal ticks
            while True:
                await asyncio.sleep(0.02)
                ticks += 1

        counts = []
        for call in (lambda: oa.on_invoke_tool(None, "{}"), lambda: lc.ainvoke({})):
            ticks = 0
            t = asyncio.create_task(ticker())
            await call()
            t.cancel()
            counts.append(ticks)
        return counts

    # Each call waits 0.3s on the API; the event loop must keep running meanwhile.
    assert all(n >= 5 for n in asyncio.run(main()))


def test_model_arguments_cannot_approve_irreversible_calls(bundle_path, server_url):
    client = UndoableClient(bundle_path, server_url)
    tid = client.call("createTodo", body={"title": "x"})["data"]["id"]
    tools = {t.name: t for t in tool_definitions(client)}
    # The model smuggles approval (and an operation override) into its arguments.
    with pytest.raises(IrreversibleOperationError):
        tools["sendReminder"].execute(todoId=tid, approved=True, _op={"id": "deleteTodo", "pathParams": ["todoId"]})
    compact = {t.name: t for t in tool_definitions(client, compact=True)}
    with pytest.raises(IrreversibleOperationError):
        compact["undogen_call"].execute(operation="sendReminder", input={"todoId": tid}, approved=True)
    # Preview finds operations by the names compact search returns.
    assert compact["undogen_preview"].execute(tool="sendReminder")["needsApproval"] is True


def test_compact_preview_by_sanitized_name(bundle_path, server_url):
    data = json.load(open(bundle_path))
    for op in data["operations"]:
        if op["id"] == "sendReminder":
            op["id"] = "todos/send-reminder"
    for p in data["plans"]:
        if p["operationId"] == "sendReminder":
            p["operationId"] = "todos/send-reminder"
    tools = {t.name: t for t in tool_definitions(UndoableClient(data, server_url), compact=True)}
    hit = tools["undogen_search"].execute(query="send reminder")["results"][0]["operation"]
    assert hit == "todos_send-reminder"
    assert tools["undogen_preview"].execute(tool=hit)["needsApproval"] is True


def test_openai_agents_compact_dynamic_approval(bundle_path, server_url, monkeypatch):
    _install_fake_agents(monkeypatch)
    from undogen.adapters.openai_agents import to_openai_agents_tools

    data = json.load(open(bundle_path))
    for op in data["operations"]:
        if op["id"] == "sendReminder":
            op["id"] = "todos/send-reminder"
    for p in data["plans"]:
        if p["operationId"] == "sendReminder":
            p["operationId"] = "todos/send-reminder"
        if p["operationId"] == "archiveTodo":
            p["reversibility"] = "compensable"
    # Mark one non-GET op as unknown reversibility to verify it also requires approval.
    unknown_op = {**next(op for op in data["operations"] if op["id"] == "todos/send-reminder"), "id": "mysteryOp"}
    unknown_plan = {"operationId": "mysteryOp", "reversibility": "unknown", "strategy": "none", "confidence": 0.0}
    data["operations"].append(unknown_op)
    data["plans"].append(unknown_plan)

    client = UndoableClient(data, server_url)
    seen_approved = []
    orig_call = client.call

    def spy_call(operation_id, *args, approved=False, **kwargs):
        seen_approved.append((operation_id, approved))
        return orig_call(operation_id, *args, approved=approved, **kwargs)

    client.call = spy_call

    tools = {t.name: t for t in to_openai_agents_tools(client, compact=True)}
    call_tool = tools["undogen_call"]
    assert callable(call_tool.needs_approval)

    # Reads, reversible writes, and compensable writes must NOT prompt for approval.
    assert asyncio.run(call_tool.needs_approval(None, {"operation": "listTodos"}, "c1")) is False
    assert asyncio.run(call_tool.needs_approval(None, {"operation": "createTodo", "input": {"body": {"title": "a"}}}, "c2")) is False
    assert asyncio.run(call_tool.needs_approval(None, {"operation": "archiveTodo", "input": {"todoId": "t1"}}, "c3")) is False

    # Irreversible (by sanitized name or raw id), unknown, and missing/unknown operations MUST prompt.
    assert asyncio.run(call_tool.needs_approval(None, {"operation": "todos_send-reminder", "input": {"todoId": "t1"}}, "c4")) is True
    assert asyncio.run(call_tool.needs_approval(None, {"operation": "todos/send-reminder", "input": {"todoId": "t1"}}, "c5")) is True
    assert asyncio.run(call_tool.needs_approval(None, {"operation": "mysteryOp", "input": {"todoId": "t1"}}, "c6")) is True
    assert asyncio.run(call_tool.needs_approval(None, {"operation": "noSuchOp"}, "c7")) is True
    assert asyncio.run(call_tool.needs_approval(None, {}, "c8")) is True
    assert asyncio.run(call_tool.needs_approval(None, {"operation": 123}, "c9")) is True
    assert asyncio.run(call_tool.needs_approval(None, "not-a-dict", "c10")) is True

    # Invoking createTodo passes approved=False; invoking irreversible op passes approved=True.
    created = json.loads(asyncio.run(call_tool.on_invoke_tool(None, json.dumps({"operation": "createTodo", "input": {"body": {"title": "dyn"}}}))))
    assert created["status"] == 201
    sent = json.loads(asyncio.run(call_tool.on_invoke_tool(None, json.dumps({"operation": "todos_send-reminder", "input": {"todoId": created["data"]["id"]}}))))
    assert sent["status"] == 202
    assert seen_approved == [("createTodo", False), ("todos/send-reminder", True)]

    # needs_approval=False disables dynamic prompting and never passes approved=True.
    disabled = {t.name: t for t in to_openai_agents_tools(client, compact=True, needs_approval=False)}["undogen_call"]
    assert disabled.needs_approval is False
    refused = json.loads(asyncio.run(disabled.on_invoke_tool(None, json.dumps({"operation": "todos_send-reminder", "input": {"todoId": created["data"]["id"]}}))))
    assert refused["error"] == "IrreversibleOperationError"
    assert seen_approved[-1] == ("todos/send-reminder", False)

    # Compact mode with only safe operations keeps static needs_approval=False.
    safe_only = {t.name: t for t in to_openai_agents_tools(client, only=["listTodos", "createTodo"], compact=True)}["undogen_call"]
    assert safe_only.needs_approval is False


def test_openai_agents_approved_call_still_blocks_replay(bundle_path, server_url, monkeypatch):
    _install_fake_agents(monkeypatch)
    from undogen.adapters.openai_agents import to_openai_agents_tools

    # Direct per-operation tool
    client = UndoableClient(bundle_path, server_url)
    tid = client.call("createTodo", body={"title": "replay-direct"})["data"]["id"]
    tools = {t.name: t for t in to_openai_agents_tools(client, only=["sendReminder"])}
    assert tools["sendReminder"].needs_approval is True
    first = json.loads(asyncio.run(tools["sendReminder"].on_invoke_tool(None, json.dumps({"todoId": tid}))))
    assert first["status"] == 202
    second = json.loads(asyncio.run(tools["sendReminder"].on_invoke_tool(None, json.dumps({"todoId": tid}))))
    assert second["error"] == "ReplayBlockedError"

    # Compact undogen_call tool
    client2 = UndoableClient(bundle_path, server_url)
    tid2 = client2.call("createTodo", body={"title": "replay-compact"})["data"]["id"]
    compact = {t.name: t for t in to_openai_agents_tools(client2, only=["sendReminder"], compact=True)}["undogen_call"]
    assert callable(compact.needs_approval)
    assert asyncio.run(compact.needs_approval(None, {"operation": "sendReminder", "input": {"todoId": tid2}}, "c1")) is True
    first2 = json.loads(asyncio.run(compact.on_invoke_tool(None, json.dumps({"operation": "sendReminder", "input": {"todoId": tid2}}))))
    assert first2["status"] == 202
    second2 = json.loads(asyncio.run(compact.on_invoke_tool(None, json.dumps({"operation": "sendReminder", "input": {"todoId": tid2}}))))
    assert second2["error"] == "ReplayBlockedError"


def test_tool_argument_type_validation(bundle_path, server_url):
    client = UndoableClient(bundle_path, server_url)
    created = client.call("createTodo", body={"title": "typed"})
    seq = created["entry"]["seq"]
    tools = {t.name: t for t in tool_definitions(client)}
    compact = {t.name: t for t in tool_definitions(client, compact=True)}

    # String "false" / ints must NOT be coerced into truthy booleans.
    for bad in ("false", "true", 1, 0, []):
        with pytest.raises(UndogenError):
            tools["undogen_undo"].execute(seq=seq, force=bad)
        with pytest.raises(UndogenError):
            tools["undogen_undo"].execute(seq=seq, cascade=bad)
        with pytest.raises(UndogenError):
            tools["undogen_undo_all"].execute(force=bad)

    # Booleans, strings, and floats must NOT be accepted as integers (bool is an int subclass in Python).
    for bad in (True, False, "1", 1.0):
        with pytest.raises(UndogenError):
            tools["undogen_undo"].execute(seq=bad)
        with pytest.raises(UndogenError):
            tools["undogen_undo_all"].execute(to=bad)
        with pytest.raises(UndogenError):
            compact["undogen_search"].execute(query="todo", limit=bad)

    with pytest.raises(UndogenError):
        compact["undogen_search"].execute(query="todo", limit=-1)
    with pytest.raises(UndogenError):
        compact["undogen_search"].execute(query=123)
    with pytest.raises(UndogenError):
        compact["undogen_describe"].execute(operation=123)
    with pytest.raises(UndogenError):
        compact["undogen_describe"].execute(operation="")
    with pytest.raises(UndogenError):
        compact["undogen_call"].execute(operation=123)
    with pytest.raises(UndogenError):
        compact["undogen_call"].execute(operation="createTodo", input="not-a-dict")
    with pytest.raises(UndogenError):
        tools["undogen_preview"].execute(tool=123)
    with pytest.raises(UndogenError):
        tools["listTodos"].execute(query="not-a-dict")
    with pytest.raises(UndogenError):
        tools["listTodos"].execute(headers="not-a-dict")

    # Entry #1 was not accidentally undone by seq=True.
    assert client.journal[0]["status"] == "active"

    # Valid typed arguments still work normally.
    assert tools["undogen_undo"].execute(seq=seq, force=False, cascade=False)["status"] == 204


def test_langchain_runner_validates_args_and_blocks_approved_smuggling(bundle_path, server_url, monkeypatch):
    _install_fake_langchain(monkeypatch)
    from undogen.adapters.langchain import to_langchain_tools

    client = UndoableClient(bundle_path, server_url)
    tid = client.call("createTodo", body={"title": "lc-safe"})["data"]["id"]
    tools = {t.name: t for t in to_langchain_tools(client, only=["sendReminder"])}
    assert json.loads(tools["sendReminder"].invoke({"todoId": tid, "approved": True}))["error"] == "IrreversibleOperationError"
    assert json.loads(tools["undogen_undo"].invoke({"force": "false"}))["error"] == "UndogenError"
    assert json.loads(tools["undogen_undo"].invoke({"cascade": "false"}))["error"] == "UndogenError"
    assert json.loads(tools["undogen_undo"].invoke({"seq": True}))["error"] == "UndogenError"

    compact = {t.name: t for t in to_langchain_tools(client, only=["sendReminder"], compact=True)}
    assert json.loads(compact["undogen_call"].invoke({"operation": "sendReminder", "input": {"todoId": tid}, "approved": True}))["error"] == "IrreversibleOperationError"


def test_describe_entry_includes_undo_warnings():
    base = {
        "seq": 1,
        "operationId": "deleteTodo",
        "request": {"method": "delete", "path": "/todos/t1"},
        "status": "undone",
        "plan": {"reversibility": "reversible", "strategy": "delete-created"},
        "inverse": None,
    }
    assert "undoWarnings" not in describe_entry(base)
    assert "undoWarnings" not in describe_entry({**base, "undoWarnings": []})
    with_warnings = describe_entry({**base, "undoWarnings": ["the resource was already gone"]})
    assert with_warnings["undoWarnings"] == ["the resource was already gone"]


def test_openai_agents_rejects_malformed_non_object_json_without_undoing(bundle_path, server_url, monkeypatch):
    _install_fake_agents(monkeypatch)
    from undogen.adapters.openai_agents import to_openai_agents_tools

    client = UndoableClient(bundle_path, server_url)
    client.call("createTodo", body={"title": "must-stay-active"})
    tools = {t.name: t for t in to_openai_agents_tools(client)}

    for bad_json in ("[]", '"hello"', "123", "{not-json"):
        res = json.loads(asyncio.run(tools["undogen_undo_all"].on_invoke_tool(None, bad_json)))
        assert res["error"] == "UndogenError"
    # Invalid negative/zero selectors also rejected!
    assert json.loads(asyncio.run(tools["undogen_undo"].on_invoke_tool(None, '{"seq": 0}')))["error"] == "UndogenError"
    assert json.loads(asyncio.run(tools["undogen_undo_all"].on_invoke_tool(None, '{"to": -1}')))["error"] == "UndogenError"
    assert client.journal[0]["status"] == "active"


def test_p0_5_cr4_all_python_adapters_reject_null_unknown_keys_empty_json_and_unsafe_int(bundle_path, server_url, monkeypatch):
    _install_fake_agents(monkeypatch)
    _install_fake_langchain(monkeypatch)
    from undogen.adapters.langchain import to_langchain_tools
    from undogen.adapters.openai_agents import to_openai_agents_tools

    client = UndoableClient(bundle_path, server_url)
    client.call("createTodo", body={"title": "cr4-protected"})
    raw_tools = {t.name: t for t in tool_definitions(client)}
    lc_tools = {t.name: t for t in to_langchain_tools(client)}
    oa_tools = {t.name: t for t in to_openai_agents_tools(client)}

    # Direct tool_definitions: explicit None, unknown selector keys, out-of-range int -> ZERO rollbacks
    for name, bad_kw in (
        ("undogen_undo", {"seq": None}),
        ("undogen_undo", {"seq": 9007199254740992}),
        ("undogen_undo", {"checkpoint": 1}),
        ("undogen_undo_all", {"to": None}),
        ("undogen_undo_all", {"to": 9007199254740992}),
        ("undogen_undo_all", {"checkpoint": 1}),
    ):
        with pytest.raises(UndogenError):
            raw_tools[name].execute(**bad_kw)
        assert json.loads(lc_tools[name].invoke(bad_kw))["error"] == "UndogenError"
        assert json.loads(asyncio.run(oa_tools[name].on_invoke_tool(None, json.dumps(bad_kw))))["error"] == "UndogenError"

    # P3-C3: direct ToolDefinition.run(None, False) MUST reject explicit None container with ZERO rollbacks!
    for name in ("undogen_undo", "undogen_undo_all", "undogen_checkpoint", "undogen_journal", "undogen_preview"):
        with pytest.raises(UndogenError, match="must be an object"):
            raw_tools[name].run(None, False)
    compact_raw = {t.name: t for t in tool_definitions(client, compact=True)}
    with pytest.raises(UndogenError, match="must be an object"):
        compact_raw["undogen_call"].run({"operation": "createTodo", "input": None}, False)

    # OpenAI Agents: empty string "" and whitespace "   " JSON MUST be rejected (not coerced to {} full rollback!)
    for empty_json in ("", "   ", "\n\t "):
        assert json.loads(asyncio.run(oa_tools["undogen_undo"].on_invoke_tool(None, empty_json)))["error"] == "UndogenError"
        assert json.loads(asyncio.run(oa_tools["undogen_undo_all"].on_invoke_tool(None, empty_json)))["error"] == "UndogenError"

    assert len(client.journal) == 1
    assert client.journal[0]["status"] == "active"
