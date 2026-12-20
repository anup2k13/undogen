# undogen

[Project site](https://anup2k13.github.io/undogen/) · [Quickstart](#try-it) · [Agents SDK demo](#local-openai-agents-sdk-demo) · [90-day roadmap](https://github.com/anup2k13/undogen/issues/5)

[![CI](https://github.com/anup2k13/undogen/actions/workflows/ci.yml/badge.svg)](https://github.com/anup2k13/undogen/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/anup2k13/undogen)](https://github.com/anup2k13/undogen/releases/latest)
[![npm version](https://img.shields.io/npm/v/undogen)](https://www.npmjs.com/package/undogen)
[![PyPI version](https://img.shields.io/pypi/v/undogen)](https://pypi.org/project/undogen/)
[![Node 20+](https://img.shields.io/badge/Node.js-20%2B-398348)](#try-it)
[![Python 3.9+](https://img.shields.io/badge/Python-3.9%2B-316998)](python)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**Check whether an AI agent can undo an API call.** Derive a rollback plan from OpenAPI, run it in a sandbox, and compare the state before and after.

An agent deletes a todo, then brings it back. The todo looks right. Its comments are gone. The local demo catches that failure and a second bug in the archive operation.

![undogen verify catching a cascading delete and a hidden side effect in a demo API](docs/demo.gif)

undogen does three things:

1. **Compile.** It reads an OpenAPI spec and derives the undo for every write operation. A `POST` that creates something is undone by the matching `DELETE`. A `PATCH` snapshots the old values and writes them back. Paired actions like `archive`/`unarchive` undo each other, and endpoints that can't be called back (sending email, moving money) are flagged as irreversible.
2. **Verify.** It runs each operation, then its compiled inverse, against a test server. It diffs the state before and after. An inverse is marked *verified* only when the state is equivalent again.
3. **Guard.** A client (TypeScript, Python, or an MCP server in front of any API) journals every write with its inverse, refuses to undo over someone else's change, and blocks what can't be undone until a human approves it.

```
$ undogen verify openapi.yaml --base-url http://localhost:4010

  ✓ createTodo     POST   /todos                                reversible   state restored exactly
  ✓ replaceTodo    PUT    /todos/{todoId}                       reversible   state restored exactly
  ✓ updateTodo     PATCH  /todos/{todoId}                       reversible   state restored exactly
  ✗ deleteTodo     DELETE /todos/{todoId}                       compensable  2 difference(s) remain after undo
      GET /todos/{todoId}/comments
        $[0]          {"text":"Looks good to me"}  →  (missing)
      GET /todos/{todoId}/comments/{commentId}
        status        200  →  404
  ✗ archiveTodo    POST   /todos/{todoId}/archive               reversible   2 difference(s) remain after undo
      GET /todos
        $[0].done     false  →  true
      GET /todos/{todoId}
        $.done        false  →  true
  ✓ unarchiveTodo  POST   /todos/{todoId}/unarchive             reversible   state restored exactly
  ⛔ sendReminder   POST   /todos/{todoId}/send-reminder         irreversible never executed; blocked at runtime unless approved
  ✓ createComment  POST   /todos/{todoId}/comments              reversible   state restored exactly
  ✓ deleteComment  DELETE /todos/{todoId}/comments/{commentId}  compensable  state restored (resource re-created under a new id)

  6 verified · 2 failed · 1 gated · 0 errors · 0 skipped
```

Both failures are real bugs, and nothing in the spec reveals them:

- **Cascading delete.** Deleting a todo also deletes its comments. Re-creating the todo can never bring them back.
- **Hidden side effect.** `archive` also sets `done: true`, and `unarchive` doesn't reset it.

Reading the spec, the compiler believes both inverses are correct. Only running them shows they aren't. That's why undogen has a verifier.

**Contents:** [Try it](#try-it) · [See what's undoable](#1-see-whats-undoable-in-an-api) · [Prove it](#2-prove-the-inverses-against-a-sandbox) · [Undo for agents](#3-give-agents-an-undo-button) · [MCP](#4-put-undo-in-front-of-any-api-for-any-mcp-client) · [Python](#5-python-agents) · [CI](#6-gate-pull-requests-on-it) · [How it works](#how-the-compiler-works) · [Declaring inverses](#declaring-what-cant-be-inferred) · [Real APIs](#real-world-check) · [Limits](#limits)

## Try it

More in [examples/](examples): a Claude Desktop config, a Python agent session, and a CI workflow.

```bash
git clone https://github.com/anup2k13/undogen && cd undogen
npm ci
npm run demo        # starts a demo API, compiles, runs an agent session, verifies
```

The demo runs on Node.js 20+ using an in-memory server. Expect **6 verified, 2 failed, 1 gated**. The two failures are intentional. Use disposable sandbox data for verification because it performs real writes and deletes.

### Local OpenAI Agents SDK demo

From the clone above, with Python 3.10+ in an activated virtual environment, run

```bash
python -m pip install "./python[openai-agents]"
python examples/python/agents_demo.py
```

[The script](examples/python/agents_demo.py) registers tools with an SDK agent and calls the ungated tools directly, without a model or API key. It checks that sending a reminder requires approval, leaves the reminder unsent, undoes the creation, and compares the list with its initial state.

## Use it

Install the CLI and TypeScript library from [npm](https://www.npmjs.com/package/undogen) with Node.js 20 or later. For a Python agent, install the [PyPI client](https://pypi.org/project/undogen/) in a virtual environment and use the CLI to compile the spec once.

```bash
npm install undogen
npx undogen --version
npx undogen compile openapi.yaml -o undogen.json
python -m pip install undogen  # optional Python client
```

<details>
<summary>Install from source or GitHub release files</summary>

From a clone, run `npm ci && npm run build` and use `node dist/cli.js` in place of `npx undogen` below. Run `python -m pip install ./python` for the Python client. In an MCP configuration use `"command": "node"` and `"args": ["/absolute/path/to/undogen/dist/cli.js", "mcp", …]`.

You can also install the [GitHub release artifacts](https://github.com/anup2k13/undogen/releases/latest) directly. Download the files and verify them against the SHA256SUMS file first.

```bash
npm install ./undogen-0.3.0.tgz
npx --no-install undogen --version
python -m pip install ./undogen-0.3.0-py3-none-any.whl
```

</details>

### 1. See what's undoable in an API

```bash
npx undogen analyze openapi.yaml      # OpenAPI 3.x or Swagger 2.0, local file or URL; external $refs are followed
```

```
  createTodo     POST   /todos             reversible   delete-created          0.90
      ↺ undo     DELETE /todos/{todoId}  todoId ← response.id
  updateTodo     PATCH  /todos/{todoId}    reversible   restore-snapshot        0.90
      ◉ capture  GET /todos/{todoId}
      ↺ undo     PATCH /todos/{todoId}  body ← before[keys sent]
  deleteTodo     DELETE /todos/{todoId}    compensable  recreate-from-snapshot  0.65
      ◉ capture  GET /todos/{todoId}
      ↺ undo     POST /todos  body ← before.{title,done}
      ⚠ The re-created resource gets a new identifier
  sendReminder   POST   /todos/{todoId}/send-reminder   irreversible
```

No network calls are made. Add `--json` for machine-readable plans, or `--html plans.html` for a self-contained page to browse, filter and search them (handy for reviewing a large API with its owners).

### 2. Prove the inverses against a sandbox

```bash
npx undogen verify openapi.yaml --base-url https://sandbox.example.com \
  --header "authorization: Bearer $TOKEN" \
  --report ./undogen-report
```

For each write operation, `verify`:

- **creates real resources** for every path parameter, parents first;
- **seeds child resources** (one comment per todo, and so on), so cascading deletes have something to destroy;
- **generates request bodies that actually change state**, and **checks that they did**: if the operation changed nothing visible, the result is `inconclusive`, never `verified`;
- **snapshots every readable route**, runs the operation and its inverse, snapshots again, and diffs;
- **probes created resources directly**, so a create is tested even when the API has no list route;
- **follows identity changes** for compensable inverses: when a deleted record is re-created under a new id, it compares by content;
- **never executes** operations classified as irreversible;
- **deletes everything it created** afterwards (`--keep` to inspect it).

The exit code is `1` when any inverse fails or errors (`--strict`: or is inconclusive), so it works as a CI gate. `--report` writes `report.json`, `report.md`, a self-contained `report.html`, and a [shields.io endpoint badge](https://shields.io/badges/endpoint-badge) (`badge.json`); `--junit` and `--sarif` write JUnit XML and SARIF 2.1.0 for CI test views and code scanning. Values under secret-looking keys are always masked in terminal output and reports; `--redact` masks everything.

On a shared sandbox, `--scoped-only` snapshots only routes scoped to the resources verify created, so other people's activity can't fail the run.

`--check-conflicts` proves the runtime's safety check too: it repeats each verified operation, lets "someone else" change what it wrote (through the API's own `PATCH`/`PUT`, or by reversing an action), and requires the undo to refuse. An API whose reads don't reflect other clients' writes (a cache in front of `GET`) fails here instead of in production.

> ⚠️ `verify` creates and deletes data. Point it at a sandbox, never at production.

Add `--restore-children` and the cascading delete above stops being a failure: before deleting a todo, undogen captures its comments, and the undo re-creates them under the re-created todo:

```
$ undogen verify openapi.yaml --base-url http://localhost:4010 --restore-children --only deleteTodo
  ✓ deleteTodo    DELETE /todos/{todoId}  compensable  state restored (2 resources re-created under new ids)
```

It's opt-in because re-created children get new ids and the caller as their author.

### 3. Give agents an undo button

```ts
import { loadSpec, UndoableClient, FileJournalStore, IrreversibleOperationError } from 'undogen';

const spec = await loadSpec('openapi.yaml');
const client = await UndoableClient.open({
  spec,
  baseUrl: 'https://api.example.com',
  headers: async () => ({ authorization: `Bearer ${await getToken()}` }), // or a static object
  // Irreversible calls are blocked unless this approves them (human-in-the-loop, policy engine...)
  allowIrreversible: async (op, plan, input, { replayOf }) => askHuman(`Allow ${op.id}? ${plan.reasons[0]}`),
  store: new FileJournalStore('.undogen/journal.jsonl'), // optional: survives restarts
});

await client.call('createTodo', { body: { title: 'Ship it' } });
await client.call('updateTodo', { params: { todoId: 't1' }, body: { done: true } });

client.journal;          // every write, its captured "before" state, and the resolved inverse request
await client.undo();     // undo the most recent write
await client.undoAll();  // saga-style rollback of every write in the journal, newest first
await client.undoAll({ session: client.session }); // ...or only this process's writes, with a persisted journal

const cp = await client.checkpoint();   // before a task...
await client.undoTo(cp);                // ...roll back only this session's writes since `cp`
const preview = await client.planUndoAll({ after: cp }); // strictly read-only dry-run (GET checks only)
```

Undo is careful about the world having moved on:

- **Someone else changed the data since?** Before undoing, the client re-reads what the call produced. If a field the agent wrote (or, for an action like `archive`, a field the action changed) has a different value now, the undo stops with a `ConflictError` instead of overwriting the other person's change. A toggle that changed nothing (starring an already-starred repo) is undone by doing nothing. When the API sends ETags, the undo also carries `If-Match`. `undo(entry, { force: true })` overrides.
- **Later writes depend on it?** Undoing a create that later calls used (a todo that now has comments) raises `DependencyError`; `{ cascade: true }` undoes the dependents first.
- **Ids changed?** When undoing a delete re-creates a resource under a new id, older journal entries follow the new id automatically.
- **Retries are safe.** Undo requests carry an `Idempotency-Key`; rate limits (`429`, `Retry-After`), timeouts and `5xx` are retried where repeating is safe.
- **No accidental replays.** An identical irreversible call (same operation and arguments) is refused a second time with `ReplayBlockedError`, even when irreversible calls are allowed. That protects against an agent restored from a checkpoint repeating a payment or an email. An approval function sees `replayOf` and can allow it explicitly.
  - *Still running:* a repeat sent while the first call hasn't finished (a retry after a timeout, or the same call twice in parallel) is refused with `ReplayInProgressError`; an approval function sees `inProgress`.
  - *Cut off:* an irreversible request that doesn't finish (timeout, lost connection) may still have happened on the server. It is journaled with `outcome: 'unknown'` and the call throws `RequestCutOffError` (the original error is its `cause`), so a retry, even after a restart, counts as a replay. It can't be undone: undogen can't tell what to undo. A `502` or `504` (a gateway that gave up waiting) is treated the same way, but the response is returned as usual, with the entry.
  - *Crashed:* an irreversible call is journaled as `outcome: 'pending'` before it is sent, and the entry is replaced by its result. If the process dies mid-call, the pending entry stays, so the next run treats a repeat as a replay too. (A refused call, or one the API answered with an error, is marked `void` and dropped when the journal is read; its number is skipped.)
  - A call that got an error response, or that was refused, isn't journaled, so retrying it isn't a replay.

For type-checked calls, generate interfaces from the spec and wrap the client:

```bash
npx undogen types openapi.yaml -o src/api-types.ts
```

```ts
import { typed } from 'undogen';
import type { Operations } from './api-types.js';

const api = typed<Operations>(client);
const todo = await api.call('createTodo', { body: { title: 'Ship it' } }); // body and todo.data are typed
```

Each entry stores the *concrete* inverse request, resolved at call time. The journal is plain JSON Lines: audit it, or undo from another process:

```bash
npx undogen journal --journal .undogen/journal.jsonl
npx undogen undo openapi.yaml --base-url https://api.example.com --journal .undogen/journal.jsonl --seq 4 --dry-run
npx undogen undo openapi.yaml --base-url https://api.example.com --journal .undogen/journal.jsonl --seq 4
npx undogen undo openapi.yaml --base-url https://api.example.com --journal .undogen/journal.jsonl --all
npx undogen undo openapi.yaml --base-url https://api.example.com --journal .undogen/journal.jsonl --session 8d626b94
npx undogen journal --journal .undogen/journal.jsonl --resolve 4 --as confirmed --note "verified in inbox"
npx undogen journal --journal .undogen/journal.jsonl --prune --older-than 7d --keep-last 50 --dry-run
```

`undogen journal` lists entries under one heading per session (each client or MCP server run is a session); `--session <id>` rolls back everything one agent run did and nothing else: with `--cascade`, a write another session built on refuses the undo rather than being undone too. `python -m undogen` takes the same flags. Calls that didn't finish are listed as `cut off`, and calls with no result recorded (still running, or their process died) as `no result`.

- **Dry-run undo (`planUndo` / `planUndoAll` / `undo --dry-run [--json]`):** strictly read-only (only `GET` conflict checks, never mutates the API or journal, and works on read-only files/directories without creating lock files). Simulates `PATCH` (including exact RFC 7396 `merge-patch+json`), `PUT`, and `DELETE` overlays; when an earlier planned inverse is non-simulatable (e.g. a compensating `POST`), conflicting or dependent later checks are reported as `deferred` (`ok: false`) rather than silently treated as ready. `--dry-run` is supported on `undo` and `journal --prune` only (rejected on `wrap` and `verify`). Secret-looking fields in planned inverses, conflict diagnostics, and `describeEntry` paths are redacted automatically; use `--redact` with `journal --json` and `journal --resolve --json` to mask secrets in raw journal exports too.
- **Reconciling unresolved entries (`resolve()` / `journal --resolve <seq> --as confirmed|void|undone [--note] [--force]`):** resolves `pending` or `unknown` entries (and dead interrupted undo attempts) once an operator verifies what happened. `confirmed` keeps replay protection active; `void` drops the entry and unblocks retries; `undone` settles it as undone. Live in-progress `pending` entries and active undo attempts refuse resolution unless `--force` is passed.
- **Safe pruning (`prune()` / `journal --prune [--older-than 7d] [--keep-last N] [--include-irreversible] [--dry-run]`):** by default prunes only settled `undone` entries that have no replay fingerprint and no `idMap` remappings, while preserving a durable sequence high-water mark so pruned sequence numbers are never reused. Active undoable entries, unresolved `pending`/`unknown` entries, and `idMap` remappings remain protected. Passing `--include-irreversible` also prunes completed/undone irreversible entries, which **removes their replay-protection fingerprints** — use it only after their replay window has expired.

**Several agents can share a journal file**, in any mix of TypeScript and Python processes. Every write holds `<journal>.lock` for a moment, reads what the others appended since, and numbers its entry after theirs. A replay check happens in the same turn as writing the pending entry, and ownership is revalidated under the store lock immediately before every forward transmission (including retries) and every inverse transmission (rechecking active dependents and session scope before sending). So when two processes make the same irreversible call at the same moment, one makes it and the other gets `ReplayBlockedError`; operator resolutions during backoff or pre-send hooks stop the stale attempt from transmitting. Undo first reads what others appended and re-checks dependents right before sending, refusing to orphan another process's later write (note that against non-transactional external REST APIs, an independent remote write already on the wire at the exact instant an inverse executes cannot be prevented by client-side locking alone). `undo()` with no argument undoes this session's latest write; when a fresh client has made no writes in its own session (for example, opened specifically to roll back an earlier run), it falls back to the journal's latest active entry. A lock left by a crashed process on the same host is taken over; a writer waits up to 10 s (`new FileJournalStore(path, { lockTimeoutMs })`) for a lock held on another host, then fails with `JournalLockedError`. `undogen journal --compact` is safe while others write. Built-in `FileJournalStore` and `MemoryJournalStore` both provide atomic consumer updates (`updateFor`); custom stores opt in by implementing `update()` (without it, only one client should write at a time).

**Journal format & upgrades:** Journal format version 2 adds persistent `undoClaim` / `pendingOwner` ownership records, canonical v2 replay fingerprints (`fingerprintVersion: 2`), and `$undogenMeta` records (`formatVersion: 2`, emitted when `compact()` or `prune()` drops trailing entries while preserving a higher `maxSeq`). Readers and writers validate `formatVersion` in `1..2` before reading, repairing, or appending to any journal and reject unknown future versions rather than misinterpreting them. Pre-v2 **full** journals re-derive canonical v2 replay fingerprints automatically from stored requests; pre-v2 **minimal** journals (whose request bodies were stripped) use bounded cross-runtime legacy matching (up to 6 integral numeric slots plus Python/JS numeric/key variants) and fail closed into explicit replay approval when a stripped legacy payload exceeds exact enumeration. Because earlier runtimes do not understand `$undogenMeta` records or persistent undo claims, **upgrade all processes sharing a journal file together** rather than mixing old and new writers on the same file.

Query parameters, form and multipart bodies, header functions and a `beforeRequest` hook (for request signing) are supported.

Journals hold request and response bodies, so files are created owner-only. With `journalDetail: 'minimal'` (Python: `journal_detail="minimal"`) the store keeps only what undo needs: the undo request itself (which, for an update, contains the old values it writes back), ids, and salted hashes in place of the conflict-check values.

### 4. Put undo in front of any API, for any MCP client

```bash
npx undogen mcp openapi.yaml --base-url https://sandbox.example.com \
  --header "authorization: Bearer $TOKEN" --journal .undogen/journal.jsonl
```

This serves every operation as an MCP tool, plus `undogen_undo`, `undogen_undo_all`, `undogen_journal`, `undogen_checkpoint` (mark the start of a task, then `undogen_undo_all { to }` rolls back just that task), and `undogen_preview` (ask what undo would do *before* acting). The agent's undo tools act on its own session only: writes from earlier sessions in a `--journal` file are left for a person to undo with `undogen undo --journal`. Tool descriptions tell the agent up front what can be undone, and MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`) come from the compiled plans. Irreversible calls are put to the human through MCP elicitation; when the client can't ask, they're refused (`--irreversible allow|deny` changes that). Use `--only "issues/*,pulls/get"` or `--tags issues,pulls` to expose a subset of a large API, or `--compact` to expose any number of operations through three tools: `undogen_search` (ranked by what the operation does), `undogen_describe` and `undogen_call`.

For Claude Desktop or any client that launches stdio servers:

```json
{ "mcpServers": { "todo": { "command": "npx", "args": ["-y", "undogen", "mcp", "/path/to/openapi.yaml", "--base-url", "https://sandbox.example.com"] } } }
```

Other frameworks get the same tools from `toolDefinitions(client, spec.operations)`: a name, a JSON Schema and an `execute` function each, ready for the Vercel AI SDK (`tool({ description, inputSchema: jsonSchema(t.inputSchema), execute: t.execute })`) or OpenAI function calling.

### 4b. Put undo in front of an existing MCP server (experimental)

Already using an MCP server (an issue tracker's, a notes app's, the filesystem one)? `undogen wrap` sits in front of it ([config example](examples/mcp/wrap_config.json)): the agent sees the same tools, every write is journaled with the call that undoes it, and the undo tools above are added.

```bash
npx undogen wrap --analyze -- npx -y @modelcontextprotocol/server-memory   # what each tool's undo would be
```

```json
{ "mcpServers": { "memory": { "command": "npx", "args": ["-y", "undogen", "wrap", "--journal", ".undogen/memory.jsonl", "--", "npx", "-y", "@modelcontextprotocol/server-memory"] } } }
```

Tools don't come with routes, so plans come from names, input schemas, annotations and, where the server declares them, output schemas:

| The wrapped server has | undogen plans |
| --- | --- |
| `create_entities` + `delete_entities {entityNames}`, output `entities[]` | delete what was created: `entityNames` ← `entities[].name` |
| `create_issue`, no delete, `update_issue {state: open\|closed}` | close what was created (compensable) |
| `update_issue` + `get_issue` | read before, write the old values back; refuse if someone changed them since |
| `star_repo` / `unstar_repo`, `add_issue_labels` / `remove_issue_labels` | the counterpart, same arguments; with `get_issue`, nothing if the call changed nothing |
| `move_file {source, destination}` | move back |
| one tool with several actions, like GitHub's `issue_write {method: create\|update}` and `issue_read {method: get\|…}` | each action planned on its own: create closed via `issue_write {method: update, state: closed}`, update restored from `issue_read {method: get}`; an action not in the schema asks the human |
| `delete_issue` + `get_issue` + `create_issue` | read before, re-create under a new id (compensable) |
| `send_email`, `merge_pull_request`, other `delete_*` | irreversible: asks the human |
| `create_or_update_file`, `edit_file` (when `read_file` can't return what it writes) | unknown: asks the human |

**Safety.** Irreversible and unknown calls ask the human, as in `undogen mcp`. An exact repeat of one (same tool and arguments, also found in a `--journal` from an earlier run, or still running, as when an agent retries after a timeout) is asked about again even with `--irreversible allow`, with the earlier call named in the prompt; a client that can't ask gets it refused (`ToolReplayBlockedError`). A call the agent gave up on (timed out or cancelled) may still have happened on the wrapped server: it is journaled as `outcome: unknown`, so retrying it counts as a repeat too. A call the server answered with an error, or that was refused, doesn't count. So does a call whose plan depends on a read that failed first (an update's or a delete's snapshot), and one with a flag like `replace_parent: true` that makes it replace what undo can't put back. A plan that rests on a guess about a result the tool doesn't declare says so; if a real call disproves it, that call is journaled as not undoable and later calls of the tool ask first. Undoing a create that later calls use (same id under the same argument name, or an id-like string anywhere) is refused unless `cascade: true` undoes those first.

**Hosted servers.** Use `--url` and header auth instead of a command: `undogen wrap --url https://api.githubcopilot.com/mcp/ --header 'authorization: Bearer ${GITHUB_TOKEN}'`. undogen fills `${VAR}` in header values from its environment, so in an MCP client config the token stays in `env` rather than in `args`; non-local URLs must be https.

**Prove the plans** against a sandbox before trusting them, as `undogen verify` does for APIs: `undogen wrap --verify fixtures.json -- <server>` reads a probe (a tool that shows the state), makes each call, undoes it, reads again and diffs. Irreversible and unknown tools are never called, read-only ones are checked to change nothing, and setup calls are undone at the end.

```json
{ "probe": { "tool": "list_issues", "arguments": { "repo": "acme/sandbox" } },
  "setup": [{ "tool": "create_issue", "arguments": { "repo": "acme/sandbox", "title": "undogen verify" } }],
  "steps": [{ "tool": "update_issue", "arguments": { "repo": "acme/sandbox", "issue_number": "${setup.0.number}", "title": "changed" } },
            { "tool": "add_issue_labels", "arguments": { "repo": "acme/sandbox", "issue_number": "${setup.0.number}", "labels": ["p1"] } }] }
```

Outcomes: verified, compensated (a compensating undo, e.g. closed rather than deleted, leaves the expected difference), failed (exit 1), inconclusive (the probe didn't show the change), gated. On the reference memory server, `create_entities` and `create_relations` verify and its other writes are gated; filesystem gets undo for `move_file`.

**Overrides** declare what can't be inferred (`--overrides tools.json`). `result.*` and `before.*` bindings are validated against declared `outputSchema`s when present; when a wrapped tool declares no `outputSchema`, operator-written `result.*` bindings cannot be statically verified ahead of time and are checked at runtime on the first call:

```json
{ "create_page": { "inverse": "archive_page", "arguments": { "page_id": "result.id" } },
  "run_workflow": { "reversibility": "irreversible", "reason": "starts a deploy" } }
```

**Also:** undo a past run with `undogen wrap --journal <file> --undo --session <id> -- <server command>`. The wrapped server's resources and prompts pass through unchanged, with their change notifications, subscriptions and argument completion; tools it adds later are planned when it announces them; cancellation and progress reach it.

**Not yet:** OAuth sign-in for hosted servers. Dependencies are found by id, so short names referenced under other argument names (a memory graph's relation `from`/`to`) aren't seen.

**Cascades** (here and in the HTTP runtime): dependents are undone first, then the entry itself, so a create that the same session edited later is rolled back cleanly. Writes from other sessions anywhere in the cascade refuse it before the entry itself is undone (if another session appends a dependent right before the parent inverse is sent, same-session dependents already rolled back stay undone and the entry itself is left untouched). If the entry's own conflict check then finds someone else's change, the dependents stay undone and the error lists them.

### 5. Python agents

```bash
npx undogen compile openapi.yaml -o undogen.json   # operations + compiled plans
pip install undogen                                # no dependencies
```

```python
from undogen import AsyncUndoableClient, UndoableClient
from undogen.adapters.langchain import to_langchain_tools          # pip install "undogen[langchain]"
from undogen.adapters.openai_agents import to_openai_agents_tools  # pip install "undogen[openai-agents]"

client = UndoableClient("undogen.json", "https://sandbox.example.com")
tools = to_openai_agents_tools(client)   # irreversible tools use the SDK's needs_approval
```

The Python runtime also provides stdlib-only `AsyncUndoableClient` (Python 3.9+, `await AsyncUndoableClient.open(...)`, async `headers`/`before_request`/`allow_irreversible` callbacks, an async `await client.prune(...)` maintenance wrapper, and an optional sync or async `transport=` callable for custom HTTP stacks like `httpx` or `aiohttp`). Note that `call(..., approved=True)` satisfies the irreversible approval gate only — it does **not** bypass replay protection when `allow_replays=False`. Both sync and async clients implement the same conflict checks, dependency handling, id remapping, dry-run planning, resolution, pruning, and replay guard, sharing the exact same JSON Lines journal format with TypeScript (`undogen undo` can roll back a Python agent's session). See [python/README.md](python/README.md).

### 6. Gate pull requests on it

```yaml
- uses: anup2k13/undogen@main
  with:
    spec: openapi.yaml
    base-url: ${{ vars.SANDBOX_URL }}
    headers: |
      authorization: Bearer ${{ secrets.SANDBOX_TOKEN }}
- uses: github/codeql-action/upload-sarif@v3   # failed undos annotated on the spec
  if: always()
  with: { sarif_file: undogen-report/undogen.sarif }
```

The action writes the Markdown report to the job summary and exposes `verified`, `failed`, `report-dir` and `sarif-file` outputs.

`verify` needs a sandbox. `diff` needs nothing but two versions of the spec, so it can run on every pull request that touches the API description and catch a change that makes writes harder to undo (a removed `DELETE`, a renamed counterpart):

```yaml
- run: git show origin/main:openapi.yaml > /tmp/base.yaml
- run: npx undogen diff /tmp/base.yaml openapi.yaml --markdown >> "$GITHUB_STEP_SUMMARY"   # exits 1 on regressions
```

```
$ undogen diff v1.yaml v2.yaml
  ▼ createComment                    POST   /todos/{todoId}/comments
      reversible (DELETE /todos/{todoId}/comments/{commentId})  →  irreversible
      Creates a resource but the API has no DELETE /todos/{todoId}/comments/{commentId}
  + notifyWatchers                   POST   /todos/{todoId}/notify  irreversible
  - deleteComment                    DELETE /todos/{todoId}/comments/{commentId}

  1 regressed · 0 improved · 0 inverse changed · 1 added (1 gated) · 1 removed
```

`--fail-on gated` also fails when new write operations can't be undone; `--fail-on never` only reports.

## How the compiler works

| Pattern in the spec | Strategy | Inverse |
|---|---|---|
| `POST /things` with a `DELETE /things/{id}` | `delete-created` | `DELETE /things/{response.id}` |
| `POST /things` with no `DELETE`, but `PATCH` has `state: [open, closed]` | `soft-delete` | `PATCH /things/{id}` with `{ "state": "closed" }` |
| `POST /a/{x}/things` whose items live at a flat route `/a/things/{id}` | `delete-created` | `DELETE` at the flat route |
| `PATCH /things/{id}` | `restore-snapshot` | `GET` before, then `PATCH` back exactly the keys that were sent |
| `PUT /things/{id}` or `PUT /settings` | `restore-snapshot` | `GET` before, then `PUT` the old writable fields (or `DELETE` if the `PUT` created it) |
| `DELETE /things/{id}` | `recreate-from-snapshot` | `GET` before, then `POST /things` with the old writable fields (*compensable*: the id changes) |
| `POST /things/{id}/archive` and `/unarchive` | `paired-action` | the counterpart (25+ verb pairs, plus `x` / `unx`) |
| `PUT` and `DELETE` on `/things/{id}/star`, or `POST`/`DELETE` on `…/selected_users` | `toggle` | the opposite method (with the same body, if it takes one) |
| `POST /variables` whose request carries the id (`name`) | `delete-created` | `DELETE /variables/{request.name}` |
| One-way transitions with no counterpart (`void`, `finalize`, `capture`, `delete-request`…) | — | **irreversible**, blocked at runtime |
| `POST /things/{id}` with no `PUT`/`PATCH` (Stripe, Twilio) | `restore-snapshot` | `GET` before, then `POST` back the keys that were sent |
| `POST /conversations.archive` and `/conversations.unarchive` (Slack RPC) | `paired-action` | the counterpart, with the same arguments |
| `POST /chat.postMessage` with a `/chat.delete` (RPC create) | `delete-created` | `chat.delete` with `channel` and `ts` taken from the response |
| `DELETE /things` (the whole collection) | — | **irreversible**, blocked at runtime |
| Verbs like send, notify, charge, transfer, cancel, merge, dispatch… in the operation name or summary (`createAndSendInvoice`) | — | **irreversible**, blocked at runtime |
| Verbs like render, preview, search, validate, list, check… | `no-side-effects` | nothing needed (verify proves state is unchanged) |

Every plan comes with a confidence score, its reasons, and caveats. When undogen can't tell, it says `unknown` rather than guessing. Paths with format suffixes (`/Calls/{Sid}.json`) are matched structurally, and fields are matched ignoring case and separators (a form field `FriendlyName` restores from JSON `friendly_name`).

### Declaring what can't be inferred

In your own spec, use `x-undogen`:

```yaml
/todos/{todoId}/explode:
  post:
    operationId: explodeTodo
    x-undogen: { reversibility: irreversible, reason: "It explodes" }
```

For specs you don't control, use an overrides file (`--overrides overrides.json`):

```json
{
  "repos/create-for-authenticated-user": {
    "inverse": "repos/delete",
    "bindings": { "owner": "response.owner.login", "repo": "response.name" }
  },
  "pulls/merge": { "reversibility": "irreversible", "reason": "Merges can only be reverted, never un-merged" }
}
```

Bindings take values from `params.*`, `query.*`, `response.*`, `before.*`, `request.*`, or `location` (the id at the end of the response's `Location` header). Bodies can be `"before"`, `"before-request-keys"`, `"request"`, or `{ "literal": … }`.

Four commands help fill the gaps:

- `undogen lint <spec>` is for API owners: for every operation that can't be undone for a structural reason, the concrete change that fixes it ("return the created resource's id", "add `GET /orgs/{org}/issue-fields/{id}`", "add the opposite action"). Exits 1 on errors, so it can gate API changes.

- `undogen init <spec>` writes starter `overrides.json` and `fixtures.json`: a stub with candidate inverses for each `unknown` operation, `prepare` steps for paired actions (unarchive needs an archived item), and, with `--from-report`, body templates for operations that errored. Keys starting with `_` are notes and are ignored.
- `undogen learn <spec> --base-url … --out overrides.json` finds bindings by experiment. For creates whose response doesn't name the new id, it tries the `Location` header and id-like fields until one reads the resource back and its `DELETE` removes it. Then run `verify` with the result.
- `undogen annotate <spec> -o annotated.yaml` writes the compiled plans back into your spec as `x-undogen` declarations and OpenAPI `links`, keeping comments and formatting, so API owners can review and ship them. `undogen arazzo <spec>` exports the same plans as [Arazzo](https://spec.openapis.org/arazzo/latest.html) workflows.

## Real-world check

`undogen analyze` on official API descriptions ([full table](docs/benchmarks.md), regenerate with `npx tsx scripts/benchmark.ts`):

| API | Write operations | Undo derived | Irreversible (gated) | Unknown | Time (incl. download) |
|---|---:|---:|---:|---:|---:|
| GitHub REST | 632 | 65% | 137 | 82 | 2.0s |
| Kubernetes (Swagger 2.0) | 586 | 78% | 114 | 12 | 0.8s |
| DigitalOcean (hundreds of `$ref` files) | 500 | 58% | 98 | 111 | 10–195s |
| Stripe | 339 | 41% | 135 | 66 | 1.0s |
| Asana | 171 | 77% | 11 | 29 | 0.9s |
| Twilio | 94 | 68% | 18 | 12 | 1.0s |
| Slack (Swagger 2.0, RPC) | 94 | 32% | 11 | 53 | 0.8s |

"Undo derived" is the share of write operations that get an inverse with zero hand-written code; the rest is either gated or explicitly flagged `unknown`. On GitHub, for example:

- `issues/create` gets a soft delete: `PATCH …/issues/{response.number}` with `{"state":"closed"}`.
- `issues/create-comment` follows GitHub's flat route to `DELETE …/issues/comments/{response.id}`.
- `actions/set-github-actions-permissions-organization` takes a snapshot first and restores it afterwards.
- `issues/lock` is undone by `DELETE …/lock` (a toggle).
- `actions/cancel-workflow-run` and `repos/create-dispatch-event` are classified irreversible.

The compiled plans are hypotheses. `verify` is what turns them into facts. Confidence scores are heuristic, not calibrated.

## Limits

- Inverses are **compensations**, not distributed transactions. Webhooks that already fired, emails a server sent as a side effect, and things people saw in the meantime are outside any API's reach. undogen's job is to make that boundary explicit.
- Verification can only see state that the API exposes through `GET` routes. Lists are followed through `Link: rel="next"` pagination up to `--max-pages` (5); cursor tokens in response bodies are not followed.
- Conflict detection covers what the undo would overwrite: the fields the call wrote, or, for paired actions and toggles, the fields (or status) the call changed, read before and after it. A paired action whose effect the API doesn't expose through a `GET` is undone unchecked.
- `--restore-children` captures up to three levels (children, grandchildren, great-grandchildren) and only through list routes that return arrays.

## Roadmap

See the [90-day milestones](https://github.com/anup2k13/undogen/issues/5) and [first issues for contributors](https://github.com/anup2k13/undogen/labels/good%20first%20issue). Longer-term ideas include

- Calibrate confidence scores from `verify` results across many APIs
- GraphQL mutations
- A hosted registry of reviewed `x-undogen` declarations for popular APIs

## Development

```bash
npm test                                          # unit + end-to-end tests (CLI, MCP over stdio) against the demo API
npm run demo                                      # full walkthrough in the terminal
pip install -e "python[test]" && pytest python    # Python client (starts the demo API itself)
npx tsx scripts/benchmark.ts --out docs/benchmarks.md   # analyze public API descriptions
npm run build && python3 scripts/render_demo_gif.py     # regenerate docs/demo.gif from real CLI output (needs Pillow)
```

Requires Node.js 20 or newer. See [CONTRIBUTING.md](CONTRIBUTING.md) (including how analyzer changes are checked against real APIs with `scripts/plan-diff.ts`), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), [SECURITY.md](SECURITY.md) and [CHANGELOG.md](CHANGELOG.md).

## License

Apache-2.0
