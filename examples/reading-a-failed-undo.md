# Reading a failed undo in `report.json`

`undogen verify` says in the terminal which undo failed. In CI you usually only have the report it wrote. This guide reproduces a known failure with the local Todo API and shows how to find it in `report.json`: deleting a todo and then undoing it brings the todo back but loses its comments.

You need only this repository; no network access or credentials.

## 1. Reproduce the failure

From a fresh clone:

```bash
npm ci && npm run build
npx tsx examples/todo-api/server.ts 4010      # leave this running
```

In a second terminal:

```bash
node dist/cli.js verify examples/todo-api/openapi.yaml \
  --base-url http://localhost:4010 \
  --fixtures examples/todo-api/fixtures.json \
  --report undogen-report
```

The run ends with `6 verified · 2 failed · 1 gated` and exits with code `1`, which is what fails a CI job. (With the published package, use `npx undogen` in place of `node dist/cli.js`.) It writes `report.json`, `report.md`, `report.html` and `badge.json` to `undogen-report/`. That folder is in `.gitignore`, so generated reports aren't committed.

## 2. Find the failure in the report

List every failed operation:

```bash
jq -r '.results[] | select(.outcome == "failed") | "\(.operationId)\t\(.detail)"' undogen-report/report.json
```

```
deleteTodo	2 difference(s) remain after undo
archiveTodo	2 difference(s) remain after undo
```

Then select the `deleteTodo` result:

```bash
jq '.results[] | select(.operationId == "deleteTodo")' undogen-report/report.json
```

Without `jq`:

```bash
node -e 'const r = require("./undogen-report/report.json"); console.log(JSON.stringify(r.results.find((x) => x.operationId === "deleteTodo"), null, 2))'
```

## 3. What it says

```json
{
  "operationId": "deleteTodo",
  "method": "DELETE",
  "path": "/todos/{todoId}",
  "reversibility": "compensable",
  "strategy": "recreate-from-snapshot",
  "diffs": [
    { "resource": "GET /todos/{todoId}/comments", "path": "$[0]", "before": { "text": "Looks good to me" } },
    { "resource": "GET /todos/{todoId}/comments/{commentId}", "path": "status", "before": 200, "after": 404 }
  ],
  "outcome": "failed",
  "detail": "2 difference(s) remain after undo"
}
```

Read it top to bottom:

- **`strategy: recreate-from-snapshot`, `reversibility: compensable`.** The API has no "undelete", so before the `DELETE` undogen read the todo, and the undo `POST`s it back. The re-created todo gets a new id. `verify` follows the id change and compares by content, so the new id alone is not a failure.
- **`diffs`** lists what was still different after the undo, one entry per difference. `resource` is the route that was read, `path` is where in the response the difference is, and `before` / `after` are the values before the operation and after its undo.
- **The first diff** is the missing comment. Before the delete, `verify` had added one comment to the todo (it adds child resources so cascading deletes have something to destroy, and took the text from the spec's example). After the undo, the comment list is empty: `$[0]` has a `before` and **no `after` key**, which means the item is gone. Only `text` is shown because ids and timestamps are left out before comparing; they always change when something is re-created.
- **The second diff** is the same loss seen from the comment's own route: it returned `200` before and `404` after.

The cause is in the API, not in undogen. Deleting a todo also deletes its comments ([`server.ts`](todo-api/server.ts), the first `BUG` comment), and re-creating the todo can't bring them back. That is the kind of problem `verify` is there to catch before an agent relies on the undo.

`archiveTodo` fails for a different reason: archiving also sets `done: true`, and unarchiving doesn't reset it. You can read it the same way with `select(.operationId == "archiveTodo")`.

## 4. Fixing it

Pass `--restore-children`: undogen then reads the todo's comments before deleting it, and the undo re-creates them under the re-created todo.

```bash
node dist/cli.js verify examples/todo-api/openapi.yaml --base-url http://localhost:4010 \
  --fixtures examples/todo-api/fixtures.json --restore-children --only deleteTodo
```

```
  ✓ deleteTodo    DELETE /todos/{todoId}  compensable  state restored (2 resources re-created under new ids)
```

At runtime, the same thing is the `restoreChildren` option of `UndoableClient`.

## Sharing an excerpt

Values under secret-looking keys (`token`, `password`, `authorization`, …) are always masked in reports. Before you paste an excerpt from a real sandbox into an issue, run with `--redact` to mask every value. The comment then shows as `"before": { "text": "‹redacted string(16)›" }`; the shape of the diff and the status codes stay readable.
