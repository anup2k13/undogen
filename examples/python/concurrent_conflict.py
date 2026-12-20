"""Protect a concurrent edit in Python: catch ConflictError instead of overwriting someone else's change.

    npx tsx src/cli.ts compile examples/todo-api/openapi.yaml -o undogen.json
    npx tsx examples/todo-api/server.ts 4010 &
    PYTHONPATH=python python3 examples/python/concurrent_conflict.py undogen.json http://127.0.0.1:4010

With the published packages, use ``npx undogen compile`` and omit ``PYTHONPATH=python``.
"""

import sys

from undogen import ConflictError, UndoableClient


def main(bundle: str, base_url: str) -> None:
    client_a = UndoableClient(bundle, base_url)
    client_b = UndoableClient(bundle, base_url)

    created = client_a.call("createTodo", body={"title": "Draft release notes", "done": False})
    todo_id = created["data"]["id"]
    print(f"client A created {todo_id}: title={created['data']['title']!r}")

    updated_a = client_a.call("updateTodo", params={"todoId": todo_id}, body={"title": "Publish release notes"})
    print(f"client A updated {todo_id}: title={updated_a['data']['title']!r}")

    updated_b = client_b.call("updateTodo", params={"todoId": todo_id}, body={"title": "Wait for QA sign-off"})
    print(f"client B updated {todo_id}: title={updated_b['data']['title']!r}")

    try:
        client_a.undo()
    except ConflictError as err:
        print(f"client A undo blocked (ConflictError): {err}")
    else:
        raise RuntimeError("expected ConflictError when undoing over client B's edit")

    current = client_b.call("getTodo", params={"todoId": todo_id})["data"]
    if current["title"] != "Wait for QA sign-off":
        raise RuntimeError(f"expected client B's title to be preserved, got {current['title']!r}")
    print(f"verified {todo_id} kept client B's title: {current['title']!r}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
