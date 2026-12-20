# undogen for Python

Journaled, undoable API calls for Python agents. The plans come from the
[undogen](https://github.com/anup2k13/undogen) compiler, so compile once and use them here:

```bash
# Compile the spec once using Node.js 20+ and the npm CLI
npm install undogen
npx undogen compile openapi.yaml -o undogen.json

# In a Python virtual environment, choose the client or an integration
python -m pip install undogen
python -m pip install "undogen[langchain]"
python -m pip install "undogen[openai-agents]"
```

For a self-contained example, try the [local SDK demo](https://github.com/anup2k13/undogen#local-openai-agents-sdk-demo).

```python
from undogen import UndoableClient, FileJournalStore

client = UndoableClient(
    "undogen.json",
    "https://sandbox.example.com",
    headers={"authorization": f"Bearer {token}"},
    allow_irreversible=lambda op, plan, call, replay_of: ask_human(op["id"]),
    store=FileJournalStore(".undogen/journal.jsonl"),  # same format as the TypeScript client and `undogen undo`
)

todo = client.call("createTodo", body={"title": "Ship it"})
client.call("updateTodo", params={"todoId": todo["data"]["id"]}, body={"done": True})
client.undo()        # newest first; refuses if someone else changed the data since (ConflictError)
client.undo_all()    # saga-style rollback (session=client.session: only this process's writes)
```

Tools for agent frameworks:

```python
from undogen.adapters.langchain import to_langchain_tools
from undogen.adapters.openai_agents import to_openai_agents_tools   # irreversible tools use needs_approval

tools = to_langchain_tools(client)   # one tool per operation + the undo tools
tools = to_langchain_tools(client, compact=True)   # large APIs: search / describe / call + the undo tools
```

Inspect and roll back journals without Node: `python -m undogen journal --journal … [--json --redact]` and `python -m undogen undo undogen.json --base-url … --journal … [--seq N | --after N | --all | --dry-run]`.

## Async client & custom transports

`AsyncUndoableClient` provides a stdlib-only `asyncio` API (Python 3.9+):

```python
from undogen import AsyncUndoableClient, FileJournalStore

async with await AsyncUndoableClient.open(
    "undogen.json",
    "https://sandbox.example.com",
    store=FileJournalStore(".undogen/journal.jsonl"),
) as client:
    todo = await client.call("createTodo", body={"title": "Ship it"})
    plan = await client.plan_undo()        # strictly read-only dry-run
    await client.undo()
    await client.prune(older_than_seconds=7 * 86400, dry_run=True)  # async wrapper around store.prune()
```

### Custom `transport=` contract

Both `UndoableClient` and `AsyncUndoableClient` accept a `transport` callable receiving an `OutgoingRequest` (`method`, `url`, `headers`, `body`, `timeout`):

- **Return value:** must be a `Mapping` containing an integer `"status"`, optional `"data"` (parsed JSON or text, defaults to `None`), and optional `"headers"` (`Mapping[str, str]`, lowercased by undogen). Returning another type or a non-integer `"status"` raises `UndogenError`.
- **Retries & timeouts:** undogen's retry loop retries transient network exceptions (`OSError`, `TimeoutError`, `http.client.HTTPException`, `urllib.error.URLError`) and retryable HTTP status codes (`429`, `403` with `Retry-After`, and `502`/`503`/`504` for idempotent requests); the custom `transport` is responsible for enforcing `out.timeout` on its own HTTP client.
- **Cancellation semantics (`AsyncUndoableClient`):** cancelling while awaiting an `async def` transport aborts it directly and records an irreversible write as `outcome: "unknown"`. Synchronous transports (including the default `urllib` transport) run via `asyncio.to_thread` and cannot be interrupted mid-socket in Python; if a task is cancelled after a threaded write starts, undogen lets the in-flight journal settlement finish in the background so completed writes are never dropped and partial parent recreations are marked `status: "failed"` (never falsely `undone`) before re-raising `CancelledError`.

Replays and journals work as in the TypeScript client:

- A repeat of an irreversible call that is still running (another thread, or a retry after a timeout) raises `ReplayInProgressError`. An `allow_irreversible` function that takes an `in_progress` keyword argument is asked instead; one that doesn't can't be told, so the repeat is refused rather than run twice.
- An irreversible request that doesn't finish raises `RequestCutOffError` and is journaled with `outcome: "unknown"`: it may have happened, so a retry counts as a replay, even after a restart. A `502`/`504` from a gateway is journaled the same way, and the response returned as usual.
- An irreversible call is journaled as `outcome: "pending"` before it is sent, so if the process dies mid-call, the next run treats a repeat as a replay.
- `undo()` with no argument undoes this session's latest write; when a fresh client has made no writes in its own session (opened to roll back an earlier run), it falls back to the journal's latest active entry.
- Several processes, Python or TypeScript, can write to one journal at once: each write holds `<journal>.lock` for a moment (`FileJournalStore(path, lock_timeout=10.0)`) and numbers its entry after everyone else's. Two processes making the same irreversible call at once: one makes it, the other gets `ReplayBlockedError`. Threads writing through one client are fine too. Upgrade all TypeScript and Python writers sharing a journal file together when moving to journal format version 2 (`$undogenMeta`, persistent `undoClaim`/`pendingOwner`).

Bodies can be JSON, form-encoded or multipart (pass files as `(filename, bytes, content_type)` tuples).
