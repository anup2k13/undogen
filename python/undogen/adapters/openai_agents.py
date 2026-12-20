"""OpenAI Agents SDK tools: ``pip install "undogen[openai-agents]"``.

    from agents import Agent
    from undogen import UndoableClient
    from undogen.adapters.openai_agents import to_openai_agents_tools

    client = UndoableClient("undogen.json", "https://sandbox.example.com")
    agent = Agent(name="ops", tools=to_openai_agents_tools(client))

Irreversible and unknown operations are marked ``needs_approval=True``, so the SDK's
human-in-the-loop flow asks before running them; once approved there, the call is made
with ``approved=True`` (which only satisfies the irreversible gate; replays remain blocked
unless ``allow_replays=True``). In ``compact=True`` mode, ``undogen_call`` uses a dynamic
``needs_approval`` callable so only irreversible, unknown, or unrecognized operations prompt
for approval and receive ``approved=True``. Pass ``needs_approval=False`` to rely on the
client's own ``allow_irreversible`` gate instead.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, List, Optional

from ..client import UndogenError, UndoableClient
from ..tools import tool_definitions


def _invoker(d, approval: bool):
    """on_invoke_tool for one tool. `approved` comes only from the SDK's needs_approval step: the model's
    arguments are passed on as one dict and can't set it."""

    async def invoke(_ctx: Any, args_json: str) -> str:
        try:
            if not isinstance(args_json, str) or not args_json.strip():
                raise UndogenError("Tool arguments must be a valid JSON object string (empty input is not valid JSON)")
            try:
                args = json.loads(args_json)
            except ValueError as err:
                raise UndogenError(f"Tool arguments must be valid JSON: {err}") from err
            if not isinstance(args, dict):
                raise UndogenError(f"Tool arguments must be a JSON object, got {type(args).__name__}")
            approved_by_sdk = bool(d.needs_approval_for(args)) if (approval and d.needs_approval_for is not None) else approval
            # The client is synchronous: run it in a thread so the agent's event loop keeps going.
            return json.dumps(await asyncio.to_thread(d.run, args, approved_by_sdk))
        except UndogenError as err:
            return json.dumps({"error": type(err).__name__, "message": str(err)})

    return invoke


def _approval_policy(d, approval: bool):
    if not approval or d.needs_approval_for is None:
        return approval

    async def _needs_approval(_ctx: Any, params: Any, _call_id: str) -> bool:
        return bool(d.needs_approval_for(params))

    return _needs_approval


def to_openai_agents_tools(
    client: UndoableClient,
    only: Optional[List[str]] = None,
    include_reads: bool = True,
    undo_tools: bool = True,
    needs_approval: bool = True,
    tags: Optional[List[str]] = None,
    compact: bool = False,
) -> list:
    from agents import FunctionTool

    tools = []
    for d in tool_definitions(client, only=only, include_reads=include_reads, undo_tools=undo_tools, tags=tags, compact=compact):
        approval = needs_approval and d.needs_approval
        invoke = _invoker(d, approval)
        tools.append(
            FunctionTool(
                name=d.name,
                description=d.description,
                params_json_schema=d.input_schema,
                on_invoke_tool=invoke,
                strict_json_schema=False,
                needs_approval=_approval_policy(d, approval),
            )
        )
    return tools
