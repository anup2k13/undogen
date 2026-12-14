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

Bodies can be JSON, form-encoded or multipart (pass files as `(filename, bytes, content_type)` tuples).
