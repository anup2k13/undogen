# Examples

| Path | What it shows |
|---|---|
| [`todo-api/`](todo-api) | The demo API with two planted reversibility bugs, its spec and fixtures (used by `npm run demo` and the tests) |
| [`todo-archive-side-effect/`](todo-archive-side-effect) | Minimal OpenAPI spec + fixture reproducing `archiveTodo` leaving `done: true` behind after `unarchiveTodo` |
| [`reading-a-failed-undo.md`](reading-a-failed-undo.md) | Reproduce the Todo API's lost-comments failure with `verify --report`, then find and read the `deleteTodo` result in `report.json` |
| [`demo.ts`](demo.ts) | Compile, use `UndoableClient` like an agent, then verify, in one script |
| [`github/overrides.json`](github/overrides.json) | Overrides for operations of the GitHub REST API that undogen can't infer |
| [`mcp/claude_desktop_config.json`](mcp/claude_desktop_config.json) | Serving an API through `undogen mcp` to Claude Desktop (or any stdio MCP client) |
| [`mcp/wrap_config.json`](mcp/wrap_config.json) | Undo in front of existing MCP servers with `undogen wrap` (experimental): a local one started by command, and a hosted one over HTTP whose token comes from `env` (`${GITHUB_TOKEN}` in the header is filled from it) |
| [`python/agents_demo.py`](python/agents_demo.py) | [Local OpenAI Agents SDK walkthrough](../README.md#local-openai-agents-sdk-demo) with a check of the original state after undo |
| [`python/agent_session.py`](python/agent_session.py) | A Python agent session: writes, a refused irreversible call, rollback |
| [`python/concurrent_conflict.py`](python/concurrent_conflict.py) | Two Python `UndoableClient` instances editing the same todo: catch `ConflictError` and keep the newer edit |
| [`github-workflow/undogen.yml`](github-workflow/undogen.yml) | CI: `diff` on every spec change, `verify` against a sandbox with SARIF annotations |

## Python concurrent-edit conflict (`python/concurrent_conflict.py`)

Compile the Todo API spec, start the local sandbox in one terminal, and run the script in a second terminal (no external service or account needed):

```bash
npx tsx src/cli.ts compile examples/todo-api/openapi.yaml -o undogen.json
npx tsx examples/todo-api/server.ts 4010      # leave this running
```

```bash
PYTHONPATH=python python3 examples/python/concurrent_conflict.py undogen.json http://127.0.0.1:4010
```

(With the published packages, use `npx undogen compile` and omit `PYTHONPATH=python`.)

Expected output (exit code `0`):

```
client A created t1: title='Draft release notes'
client A updated t1: title='Publish release notes'
client B updated t1: title='Wait for QA sign-off'
client A undo blocked (ConflictError): Undo of #2 (updateTodo) refused: the state it wrote has changed since (title: expected "Publish release notes", found "Wait for QA sign-off"). Pass force=True to overwrite anyway.
verified t1 kept client B's title: 'Wait for QA sign-off'
```

## Minimal archive side-effect repro (`todo-archive-side-effect/`)

Reproduce the leftover `done: true` flag after `archiveTodo` → `unarchiveTodo` with only `getTodo`, `archiveTodo`, and `unarchiveTodo` in the spec (see [`todo-archive-side-effect/README.md`](todo-archive-side-effect/README.md) for details):

```bash
npx tsx examples/todo-api/server.ts 4010      # leave this running
```

```bash
curl -sS -X POST http://127.0.0.1:4010/todos \
  -H 'content-type: application/json' \
  -d '{"title":"Review PR","done":false}'

npx tsx src/cli.ts verify examples/todo-archive-side-effect/openapi.yaml \
  --base-url http://127.0.0.1:4010 \
  --fixtures examples/todo-archive-side-effect/fixtures.json \
  --only archiveTodo
```

Expected output (exit code `1`):

```
undogen verify  ·  Todo Archive Side-Effect (minimal repro) 1.0.0  ·  http://127.0.0.1:4010

  ✗ archiveTodo   POST   /todos/{todoId}/archive  reversible   1 difference(s) remain after undo
      GET /todos/{todoId}
        $.done        false  →  true

  0 verified · 1 failed · 0 gated · 0 errors · 0 skipped
```
