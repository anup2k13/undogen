# Examples

| Path | What it shows |
|---|---|
| [`todo-api/`](todo-api) | The demo API with two planted reversibility bugs, its spec and fixtures (used by `npm run demo` and the tests) |
| [`reading-a-failed-undo.md`](reading-a-failed-undo.md) | Reproduce the Todo API's lost-comments failure with `verify --report`, then find and read the `deleteTodo` result in `report.json` |
| [`demo.ts`](demo.ts) | Compile, use `UndoableClient` like an agent, then verify, in one script |
| [`github/overrides.json`](github/overrides.json) | Overrides for operations of the GitHub REST API that undogen can't infer |
| [`mcp/claude_desktop_config.json`](mcp/claude_desktop_config.json) | Serving an API through `undogen mcp` to Claude Desktop (or any stdio MCP client) |
| [`mcp/wrap_config.json`](mcp/wrap_config.json) | Undo in front of existing MCP servers with `undogen wrap` (experimental): a local one started by command, and a hosted one over HTTP whose token comes from `env` (`${GITHUB_TOKEN}` in the header is filled from it) |
| [`python/agents_demo.py`](python/agents_demo.py) | [Local OpenAI Agents SDK walkthrough](../README.md#local-openai-agents-sdk-demo) with a check of the original state after undo |
| [`python/agent_session.py`](python/agent_session.py) | A Python agent session: writes, a refused irreversible call, rollback |
| [`github-workflow/undogen.yml`](github-workflow/undogen.yml) | CI: `diff` on every spec change, `verify` against a sandbox with SARIF annotations |
