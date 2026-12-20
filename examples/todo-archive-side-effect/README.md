# Minimal Repro: Paired Action Leaving a Side Effect

This standalone fixture reproduces the hidden side effect in the demo Todo API ([`../todo-api/server.ts`](../todo-api/server.ts)): `POST /todos/{todoId}/archive` sets `archived: true` **and** `done: true`, while its paired inverse `POST /todos/{todoId}/unarchive` resets only `archived: false`.

[`openapi.yaml`](openapi.yaml) contains only the three operations needed to analyze and verify that pair:

- `GET /todos/{todoId}` (`getTodo`)
- `POST /todos/{todoId}/archive` (`archiveTodo`)
- `POST /todos/{todoId}/unarchive` (`unarchiveTodo`)

`createTodo` is omitted because `undogen verify` only auto-seeds resources through `POST` operations that have a matching `DELETE` (`delete-created`). Instead, you seed one todo yourself and pass its ID via [`fixtures.json`](fixtures.json) (`"todoId": "t1"`).

## Reproduce locally

In one terminal, start the in-memory Todo API sandbox:

```bash
npx tsx examples/todo-api/server.ts 4010
```

In a second terminal, seed a fresh todo (`t1` on a newly started server) and run `verify`:

```bash
curl -sS -X POST http://127.0.0.1:4010/todos \
  -H 'content-type: application/json' \
  -d '{"title":"Review PR","done":false}'

npx tsx src/cli.ts verify examples/todo-archive-side-effect/openapi.yaml \
  --base-url http://127.0.0.1:4010 \
  --fixtures examples/todo-archive-side-effect/fixtures.json \
  --only archiveTodo
```

(With the published package, use `npx undogen` in place of `npx tsx src/cli.ts`.)

## Expected output (exit code `1`)

```
undogen verify  ·  Todo Archive Side-Effect (minimal repro) 1.0.0  ·  http://127.0.0.1:4010

  ✗ archiveTodo   POST   /todos/{todoId}/archive  reversible   1 difference(s) remain after undo
      GET /todos/{todoId}
        $.done        false  →  true

  0 verified · 1 failed · 0 gated · 0 errors · 0 skipped
```

Because `archiveTodo` leaves `done: true` on `t1`, running the command a second time against the same todo will report `verified` (`before` and `after` are both `true`). Restart the server — or create another todo with `done: false` and update `todoId` in `fixtures.json` — to reproduce again.
