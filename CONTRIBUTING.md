# Contributing

## Setup

```bash
npm install
pip install -e "python[test]"        # optional: the Python client
bash scripts/check.sh               # typecheck, TypeScript tests, Python tests: must exit 0 before a commit
```

Node.js 20+ and Python 3.9+.

## Where things live

| Path | What |
|---|---|
| `src/spec.ts` | Loading OpenAPI 3.x / Swagger 2.0, `$ref` resolution, schema normalization |
| `src/analyze.ts` | The compiler: one rule per API shape, producing an `InversePlan` per write operation |
| `src/runtime.ts` | `UndoableClient`: journaling, conflict checks, undo, id remapping, stores |
| `src/verify.ts` | Proving plans against a sandbox |
| `src/tools.ts`, `src/mcp.ts` | Agent tools and the MCP server |
| `src/wrap/` | Experimental MCP proxy (`undogen wrap`): planning, session, server, verification and CLI for existing MCP servers |
| `src/report.ts` | Terminal, Markdown, HTML, JUnit, SARIF and badge output with secret redaction |
| `src/typegen.ts` | TypeScript interface generation (`undogen types`) |
| `src/lint.ts`, `src/diff.ts`, `src/learn.ts`, `src/init.ts`, `src/export.ts` | The other commands |
| `src/cli.ts`, `src/index.ts`, `src/types.ts`, `src/version.ts` | CLI entry point, public exports, shared types and package version |
| `python/undogen/` | The Python runtime and CLI, reading plans compiled by `undogen compile` |
| `python/undogen/adapters/` | Framework adapters (`langchain`, `openai_agents`) |
| `examples/todo-api/` | The demo API with two planted reversibility bugs |
| `test/fixtures/` | Other test APIs (a three-level projects API, MCP server fixtures, parity helper) |

## Changing the analyzer

Analyzer rules are heuristics, so every change is checked against real APIs:

1. Add a test with a small spec that shows the shape (`test/analyze.test.ts`).
2. Run `npx tsx scripts/plan-diff.ts`. It compiles GitHub, Stripe, Twilio, Asana, Slack and Kubernetes with your working tree and with `HEAD`, and lists every plan that changed. **Read every change.** Most false positives in this project were found this way (a token revocation paired with a read-only check, a team deletion matched to adding team access).
3. Run `npx tsx scripts/audit-plans.ts`: it flags plans whose strategy contradicts the operation's own name (a "create" not named like one, a proxied request treated as undoable). It also runs weekly in CI against the latest specs.
4. If the numbers move, regenerate `docs/benchmarks.md` with `npx tsx scripts/benchmark.ts --out docs/benchmarks.md` and update the table in the README.

When in doubt, prefer `unknown` to a wrong inverse: an unknown operation is gated, a wrong inverse silently does the wrong thing.

## Changing the runtime

The TypeScript and Python runtimes share the journal format, so a session started in one can be undone by the other. Change both, and keep the cross-runtime tests in `python/tests/test_client.py` passing.

## Releasing

Bump the version in `package.json`, `python/pyproject.toml`, and `python/undogen/__init__.py`, add the changes to `CHANGELOG.md`, and merge to `main`. The `Release` workflow detects the untagged version, runs the full TypeScript/Python test suites and `scripts/release-check.sh`, tags `v<version>`, publishes to npm (OIDC trusted publishing with provenance) and PyPI (trusted publishing), and creates the GitHub Release with `SHA256SUMS`. Pushing a `v<version>` tag or running `workflow_dispatch` also works and safely skips targets that are already published.
