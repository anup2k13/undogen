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

Inspect and roll back journals without Node: `python -m undogen journal --journal …` and `python -m undogen undo undogen.json --base-url … --journal … [--seq N | --after N | --all]`.

Replays and journals work as in the TypeScript client:

- A repeat of an irreversible call that is still running (another thread, or a retry after a timeout) raises `ReplayInProgressError`. An `allow_irreversible` function that takes an `in_progress` keyword argument is asked instead; one that doesn't can't be told, so the repeat is refused rather than run twice.
- An irreversible request that doesn't finish raises `RequestCutOffError` and is journaled with `outcome: "unknown"`: it may have happened, so a retry counts as a replay, even after a restart. A `502`/`504` from a gateway is journaled the same way, and the response returned as usual.
- An irreversible call is journaled as `outcome: "pending"` before it is sent, so if the process dies mid-call, the next run treats a repeat as a replay.
- Several processes, Python or TypeScript, can write to one journal at once: each write holds `<journal>.lock` for a moment (`FileJournalStore(path, lock_timeout=10.0)`) and numbers its entry after everyone else's. Two processes making the same irreversible call at once: one makes it, the other gets `ReplayBlockedError`. Threads writing through one client are fine too.

Bodies can be JSON, form-encoded or multipart (pass files as `(filename, bytes, content_type)` tuples).
