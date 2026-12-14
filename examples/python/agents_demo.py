"""Run the OpenAI Agents SDK tool layer locally. No model, API key or network account needed."""

import asyncio
import json
import subprocess
import tempfile
from pathlib import Path
from urllib.request import urlopen

from agents import Agent
from undogen import UndoableClient
from undogen.adapters.openai_agents import to_openai_agents_tools

ROOT = Path(__file__).resolve().parents[2]


async def demonstrate(bundle: str, url: str) -> None:
    client = UndoableClient(bundle, url)
    agent = Agent(name="Todo assistant", tools=to_openai_agents_tools(
        client, only=["createTodo", "sendReminder"]
    ))
    tools = {tool.name: tool for tool in agent.tools}

    async def invoke(name, args):
        # The SDK Runner normally handles approvals. Never invoke a gated callback directly.
        tool = tools[name]
        if tool.needs_approval:
            raise RuntimeError(f"{name} requires approval")
        return json.loads(await tool.on_invoke_tool(None, json.dumps(args)))

    with urlopen(url + "/todos", timeout=5) as response:
        before = json.load(response)
    created = await invoke("createTodo", {"body": {"title": "Check the release"}})
    if created.get("status") != 201:
        raise RuntimeError(created)
    print("Created", created["data"]["id"], "through the SDK tool")
    if tools["sendReminder"].needs_approval is not True:
        raise RuntimeError("Expected an approval gate")
    print("sendReminder requires approval. No reminder sent.")
    undone = await invoke("undogen_undo", {})
    with urlopen(url + "/todos", timeout=5) as response:
        if undone.get("status") != 204 or json.load(response) != before:
            raise RuntimeError("Undo did not restore the original list")
    print("Undo verified against the original todo list.")


def main():
    tsx = str(ROOT / "node_modules/.bin/tsx")
    with tempfile.TemporaryDirectory() as tmp:
        bundle = str(Path(tmp) / "plans.json")
        subprocess.run([tsx, "src/cli.ts", "compile", "examples/todo-api/openapi.yaml",
                        "-o", bundle], cwd=ROOT, check=True)
        with subprocess.Popen([tsx, "examples/todo-api/server.ts", "0"], cwd=ROOT,
                              text=True, stdout=subprocess.PIPE) as server:
            try:
                line = server.stdout.readline().strip()
                if not line.startswith("Todo API listening on http://127.0.0.1:"):
                    raise RuntimeError("Local demo server failed to start")
                asyncio.run(demonstrate(bundle, line.split()[-1]))
            finally:
                server.terminate()


if __name__ == "__main__":
    main()
