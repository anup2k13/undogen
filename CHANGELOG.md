# Changelog

## 0.3.0 · 2026-12-20

Journal operations for production runs (dry-run undo planning, resolving cut-off/pending entries, and safe pruning), a native stdlib-only `AsyncUndoableClient` for Python, and cross-runtime hardening across `undogen wrap`, shared-journal locking, replay fingerprints, and secret redaction.

Behaviour changes: `undogen wrap` now gates mutating SQL/diff/reset tools (such as `write_query`, `run_query`, `apply_diff`, and `clear_list`) instead of treating them as read-only; `--dry-run` on unsupported subcommands (`wrap --undo`, `verify`) exits with code `2` instead of running silently; upgrade TypeScript and Python writers sharing a journal file together when moving to journal format version 2 (`$undogenMeta`, persistent `undoClaim`/`pendingOwner`).

### Journal operations (TypeScript & Python)
- **Dry-run undo planning:** `client.planUndo()` / `client.plan_undo()`, `undogen undo --dry-run [--json]`, and `python -m undogen undo --dry-run [--json]` compute the full ordered undo plan (including cascades, conflicts, blocked dependents, and no-op checks) without sending any mutating requests or modifying the journal. New exported types: `UndoPlan`, `UndoPlanStep`, `UndoPlanStatus`, `PlanUndoOptions`.
- **Resolve ambiguous entries:** `client.resolveEntry()` / `client.resolve_entry()`, `undogen journal --resolve N --as confirmed|void|undone [--note TEXT] [--json]`, and `python -m undogen journal --resolve …` let operators explicitly close `pending` or `unknown` (cut-off) entries after verifying side effects out of band. New exported types: `EntryResolution`, `ResolutionKind`.
- **Safe journal pruning:** `store.prune()`, `undogen journal --prune [--older-than DUR] [--keep-last N] [--include-irreversible] [--dry-run] [--json]`, and `python -m undogen journal --prune …` drop old settled history while preserving active entries, unresolved `pending`/`unknown` entries, and (by default) irreversible replay guards. Exports `parseDurationMs` / `parse_duration_seconds`, `PruneOptions`, and `PruneResult`.

### Python async client
- **`AsyncUndoableClient`** (stdlib-only `asyncio`, Python 3.9+): native async `open()`, `call()`, `undo()`, `undo_all()`, `undo_to()`, `plan_undo()`, `resolve_entry()`, `prune()`, and `checkpoint()`, sharing the same journal format, locking protocol, replay checks, and conflict detection as `UndoableClient`. Supports both `async def` and synchronous custom `transport` callables with safe cancellation settlement.
- Async OpenAI Agents adapter (`to_openai_agents_tools`) works directly with `AsyncUndoableClient` as well as `UndoableClient`.

### Safety & hardening
- **`undogen wrap` classification, overrides & verification:** Mutating SQL/diff/reset tools (`write_query`, `sql_query`, `run_query`, `apply_diff`, `clear_list`, etc.) are no longer misclassified as `no-side-effects`; truthy coerced `unsafeFlags` (`"true"`, `1`) are enforced consistently across read authorization, session calls, and verification; override `result.*`/`before.*` bindings are validated against declared `outputSchema`s; read-only probe/snapshot paths cannot execute mutating tools; cross-session undo claims prevent concurrent double-undos in wrapped sessions.
- **Shared-journal locking & crash-safe undo claims:** Hardened lock acquisition, host/PID stale-lock takeover, trailing partial-line recovery, and persistent cross-process undo claims across TypeScript and Python (`FileJournalStore`, `UndoableClient`, `AsyncUndoableClient`). Lost-claim `UndoError` carries `provisionalIdMap` / `provisional_id_map` when parent recreation already succeeded before ownership was lost.
- **Cross-runtime replay fingerprint parity:** Unified canonical JSON fingerprinting between TypeScript and Python (including numeric edge cases and key ordering) with backward-compatible matching for pre-0.3.0 journals.
- **Secret redaction across CLIs, journals & reports:** Centralized secret redaction (`src/redact.ts`, `python/undogen/redact.py`) scrubs secret parameters, headers, bodies, URLs, and error strings in `--redact` journal views, dry-run plans, verification reports, and CLI output without over-redacting unrelated fields or journal session labels.
- **Verifier & CLI hardening:** Fixed HTTP verifier and `undogen diff` edge cases, strict integer flag parsing, `--dry-run` rejection on unsupported commands (`wrap --undo`, `verify`), and portable path handling.

### Docs, examples & contributor hygiene
- New runnable examples: [`examples/python/concurrent_conflict.py`](examples/python/concurrent_conflict.py) and [`examples/todo-archive-side-effect/`](examples/todo-archive-side-effect/README.md), plus updated [`examples/README.md`](examples/README.md) and pinned [`examples/github-workflow/undogen.yml`](examples/github-workflow/undogen.yml).
- Refreshed public API benchmarks in [`docs/benchmarks.md`](docs/benchmarks.md).
- Added [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), `.github/ISSUE_TEMPLATE/` forms, and `.github/pull_request_template.md`.

## 0.2.0 · 2026-12-16

Repeated irreversible calls are now caught in every way an agent can repeat them: a retry after a timeout, the same call sent twice in parallel, a call cut off or interrupted by a crash, and a second agent writing to the same journal. `undogen wrap` gets the replay guard that `undogen mcp` and the clients already had. Several processes, TypeScript or Python, can now share one journal file.

Behaviour changes: `undo()` with no argument undoes the calling session's latest write rather than the journal's; entry numbers can skip (a refused irreversible call uses one); `undogen mcp` and `undogen wrap` with `--irreversible allow` still ask about exact repeats; a Python `allow_irreversible` function that doesn't take `in_progress` has overlapping duplicates refused.

### Docs
- [Reading a failed undo in `report.json`](examples/reading-a-failed-undo.md): reproduce the Todo API's lost-comments failure with `verify --report`, then find and read the `deleteTodo` result.

### Safety
- **Replay guard for `undogen wrap`.** An exact repeat of an irreversible or unknown tool call (same tool and arguments, including one found in a persisted `--journal`) is no longer approved automatically by `--irreversible allow`: the human is asked again, with the earlier call named in the prompt, and a client that can't ask gets `ToolReplayBlockedError`. `undogen mcp` and `UndoableClient` already did this; `wrap` did not. Library: `approve(plan, call, { replayOf, inProgress })` and `ToolEntry.fingerprint`.
- **Identical calls that overlap.** `wrap`, `UndoableClient`, `undogen mcp` and the Python client also catch a repeat while the first call is still running or waiting for approval (an agent retrying after a timeout, or sending the same call twice in parallel), which a journal-only check misses: `ReplayInProgressError` (`ToolReplayBlockedError` in `wrap`), and `inProgress` / `in_progress` for approval functions. A Python approval function that doesn't take `in_progress` can't be told, so the repeat is refused.
- **Calls that didn't finish.** An irreversible or unknown call that times out, is cancelled or loses its connection may still have happened. It is now journaled with `outcome: "unknown"` (listed as `cut off`) and throws `RequestCutOffError` / `ToolCutOffError` with the original error as `cause`, so a retry counts as a replay, even after a restart. A `502`/`504` from a gateway on such a call is journaled the same way (the response is still returned). Previously nothing was journaled and the retry went through. A call the server answered with an error, or that was refused, is still not journaled.
- **Calls interrupted by a crash.** An irreversible or unknown call is journaled as `pending` before it is sent and replaced by its result afterwards, so a call whose process died mid-call is still a replay for the next run (listed as `no result`). Calls that never happened (refused, or answered with an error) are marked `void` and dropped when the journal is read; entry numbers can skip.
- **Several writers on one journal.** Two processes writing to one journal used to overwrite each other's entries (both numbered from the same point) and miss each other's calls. Now every write holds `<journal>.lock` for a moment (same protocol in TypeScript and Python), reads what others appended and numbers after them, so any mix of TypeScript and Python agents can share a journal. The replay check and the pending entry are written in one turn, so of two processes making the same irreversible call at once, only one makes it. Undo reads others' entries first, so it won't orphan their later writes. `compact()` is safe while others write. Stale locks from dead processes on the same host are taken over; a lock held on another host fails with `JournalLockedError` after a timeout. `JournalStore.update()` lets custom stores opt in.
- `undo()` with no argument (TypeScript and Python) undoes this session's latest write rather than the journal's, so it can't undo another agent's newer write. A client that wrote nothing still takes the journal's latest.
- `undogen mcp` no longer tells the agent to restart with `--irreversible allow` when it refused a repeat: that wouldn't help.

## 0.1.0 · 2026-12-14

First public release. Compile undo operations from OpenAPI or Swagger, verify them against a sandbox, and journal writes through `UndoableClient`. Includes a local OpenAI Agents SDK walkthrough, a CI check for the Todo API and installable Node and Python archives.

### Wrap an existing MCP server (experimental)
- `undogen wrap [--journal f] [--overrides f] -- <server command>` puts journaling, undo tools and approvals in front of any stdio MCP server; `--analyze` prints each tool's plan, `--undo --session|--seq|--all|--after` rolls back a past run. Plans come from tool names, input schemas, annotations and declared output schemas (array results bind as `entities[].name`); guesses are labelled, and a guess disproved by a real call makes later calls need approval. Tools with several actions selected by an argument (GitHub's `issue_write {method}`) are planned per action. Undo refuses to orphan later calls that use what a create made (`cascade` undoes them), and a paired action that changed nothing is not reversed. `--verify fixtures.json` proves each undo against a sandbox server (probe, call, undo, probe, diff). Library: `undogen/wrap` (`planTools`, `ToolSession`, `createWrapServer`, `verifyTools`).

### Safety
- Path parameters `.`, `..` and empty are refused, so a tool call can't reach a different route than the approved operation (found in a security review; reproduced as `DELETE …/members/..` deleting the parent project without approval).
- A spec loaded from a URL only follows `$ref`s on its own origin (every redirect hop is checked), never local files or other hosts (`--trust-refs` to allow); reserved header parameters (`Authorization`, `Cookie`, …) are ignored and configured headers always win; MCP approval prompts show the concrete request.
- **Conflict detection.** Before undoing, the client re-reads the state a call produced and refuses (`ConflictError`) if someone changed a field the agent wrote; `If-Match` is sent when the API provides ETags. `{ force: true }` overrides. Paired actions and toggles are checked by reading the state before and after the call: the fields it changed must still be as it left them, and a toggle that changed nothing is undone by doing nothing.
- A `PUT` that created a singleton (its `GET` was 404 before) is undone with the `DELETE` on the same route; it used to fail with "No captured state".
- **Verify can no longer pass a no-op.** A snapshot between the operation and its undo must show a change; otherwise the result is `inconclusive`. Previously an operation that changed nothing was reported as `verified`.
- **Irreversible verbs anywhere in the name or summary.** `createAndSendInvoice` and "Creates an invoice and emails it" are now gated (they were classified reversible). Negations ("without notifying") are respected; descriptions add caveats.
- **Replay guard.** An identical irreversible call is refused a second time (`ReplayBlockedError`), including across restarts with a persisted journal.
- Bulk `DELETE` on a collection is gated as irreversible. Kubernetes pod/service/node `proxy` and `exec` are gated (proxy was taken for a create undone by DELETE).

### Runtime
- CLI output piped into a command that closes early (`| head`) no longer crashes with EPIPE.
- Agent undo tools act on the agent's own session only; earlier sessions in a persisted journal are left to `undogen undo --journal`. Weak ETags are never sent as `If-Match`.
- Journal files are created readable by their owner only (0600); `journalDetail: 'minimal'` stores only what undo needs (conflict-check values as salted hashes). Agent tools accept only the header parameters an operation declares, so a tool call cannot replace the configured credentials.
- Persistent journals (`JournalStore`, `FileJournalStore`, `UndoableClient.open()`), undo by seq, `undogen undo` and `undogen journal`; `undogen journal` groups entries by session and `undogen undo --session <id>` rolls back one agent run (TS + Python CLIs).
- `FileJournalStore.compact()` and `undogen journal --compact` shrink a journal to the latest version of each entry.
- Checkpoints: `checkpoint()` / `undoTo(checkpoint)` (Python: `checkpoint()` / `undo_to()`), the `undogen_checkpoint` tool with `undogen_undo_all { to }`, and `undogen undo --after <seq>`, to roll back one task of a longer session.
- Dependency-aware undo (`DependencyError`, `{ cascade: true }`), id remapping after re-creation, opt-in child re-creation (`restoreChildren`, `--restore-children`), recursive up to three levels (projects → tasks → notes).
- `Idempotency-Key` on undo requests; retries for `429` and for `403` with `Retry-After` (GitHub's secondary rate limits), honouring `Retry-After`, timeouts and `5xx`; per-request timeouts; entry status (`active`, `undone`, `failed`, `conflict`).
- Query parameters, form and multipart bodies, header functions and a `beforeRequest` hook.

### Verify
- Deletes everything it created (`--keep` to inspect), probes created resources directly, `--scoped-only` for shared sandboxes.
- `--check-conflicts`: repeats each verified operation, simulates a concurrent change, and fails it if the undo would overwrite that change.
- Snapshots run in parallel (`--concurrency`) and follow `Link: rel="next"` pagination (`--max-pages`), so side effects past the first page of a list are caught.
- `report.html` (self-contained, light/dark, readable on a phone), `--junit`, `--sarif`, `--redact` (secret-looking keys are always masked), `--strict`.

### Integrations
- `undogen types` + `typed<Operations>(client)`: TypeScript interfaces generated from the spec (shared schemas as named aliases), so calls are type-checked.
- `undogen analyze --html`: a self-contained page to browse, filter and search compiled plans.
- `undogen lint <spec>`: for API owners, the concrete change that would make each structurally undoable-but-not-yet operation undoable (missing id in create responses, missing GET/DELETE, missing counterpart actions, missing operationIds).
- `undogen diff <old> <new>`: reversibility changes between two versions of a spec (regressions, new gated writes, removed and changed inverses), with Markdown output for pull requests and `--fail-on`.
- `undogen mcp`: MCP server with instructions for the model, `--tags` and `--compact` (search/describe/call tools for APIs too large to list), undo-aware tool annotations, undo/journal tools and approval through elicitation.
- `toolDefinitions()` for any agent framework, including `undogen_preview`: what undo would do for a tool, before calling it.
- Python CLI: `python -m undogen journal` / `python -m undogen undo` to inspect and roll back journals without Node.
- Python client (`python/`) with LangChain and OpenAI Agents SDK adapters (async-safe: API calls run off the event loop), sharing the journal format.
- `undogen learn`, `undogen init`, `undogen annotate` (x-undogen + OpenAPI links), `undogen arazzo`, `undogen compile`.
- GitHub Action (`action.yml`) with job summary and SARIF output; release workflow with npm provenance and PyPI trusted publishing.

### Specs
- Swagger 2.0, external `$ref`s (fetched in parallel, with retries), `oneOf`/`anyOf`, OpenAPI 3.1 type arrays and `examples`.
- Recursive schemas no longer cut off unrelated deep schemas: `$ref`s are memoised with cycle detection instead of a nesting-depth limit, and anything undogen can't use is reported in `warnings`.
- Envelope-shaped bodies (Asana `{data: {...}}`, JSON:API `data`/`attributes`, Rails `{task: {...}}`): undo restores and conflict-checks only the nested fields that were sent, so read-only fields are never written back and unrelated changes inside the envelope are not conflicts. A `PUT` with an envelope or no schema restores the fields it sent.
- JSON Patch (`application/json-patch+json`) PATCHes are undone with an inverse patch computed from the captured state; JSON Merge Patch undo removes added keys with `null`.
- New shapes: `POST`-to-item updates (Stripe, Twilio), `.json` path suffixes (Twilio), RPC-style pairs and RPC creates undone with arguments from the response (Slack `chat.postMessage` → `chat.delete {channel, ts}`), case- and separator-insensitive field matching.

### Changes since development snapshots
- Node.js 20 or newer (Node 18 is end-of-life; the test toolchain no longer supports it).
- `JournalEntry` gained `session`, `status` and request `params`; `VerifyReport.summary` gained `inconclusive`. Running `undogen` with no command exits with code 2 (was 1), like other usage errors.
