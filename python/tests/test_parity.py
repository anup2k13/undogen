"""The TypeScript and Python runtimes write the same journal for the same session.

A journal written by one runtime is undone by the other (`undogen undo` or
`python -m undogen undo`), so their entries must agree field by field: inverse
requests, conflict checks, created ids, statuses and (minimal journals) which
values are hashed.
"""
import json
import re
import subprocess

import pytest

from undogen import FileJournalStore, UndoableClient

from .conftest import ROOT, TSX, todo_server

TRANSPORT_HEADERS = {"connection", "keep-alive", "date"}


def python_session(bundle_path, url, journal, detail):
    c = UndoableClient(bundle_path, url, store=FileJournalStore(journal), journal_detail=detail)
    t = c.call("createTodo", body={"title": "Grüße", "tags": ["a"]})["data"]["id"]
    c.call("updateTodo", params={"todoId": t}, body={"title": "changed", "done": True})
    c.call("replaceTodo", params={"todoId": t}, body={"title": "replaced"})
    c.call("archiveTodo", params={"todoId": t})
    cm = c.call("createComment", params={"todoId": t}, body={"text": "hi"})["data"]["id"]
    c.call("deleteComment", params={"todoId": t, "commentId": cm})
    t2 = c.call("createTodo", body={"title": "second"})["data"]["id"]
    c.call("deleteTodo", params={"todoId": t2})
    c.undo_all()


def python_children_session(bundle_path, url, journal, detail):
    c = UndoableClient(bundle_path, url, store=FileJournalStore(journal), journal_detail=detail)
    t = c.call("createTodo", body={"title": "with comments"})["data"]["id"]
    c.call("createComment", params={"todoId": t}, body={"text": "first"})
    c.call("createComment", params={"todoId": t}, body={"text": "second"})
    c.call("deleteTodo", params={"todoId": t})
    c.undo_all()


def normalized(journal):
    """Entries with what legitimately differs between two runs (session, times, salted hashes, transport, pid/uuids) taken out."""
    out = []
    for line in open(journal, encoding="utf-8"):
        entry = json.loads(line)
        text = json.dumps(entry, ensure_ascii=False).replace(entry["session"], "SESSION")
        text = re.sub(r'"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"', '"UUID"', text)
        text = re.sub(r'"[0-9a-f]{32}(?:[0-9a-f]{32})?"', '"HASH"', text)  # salted with the session
        text = re.sub(r'"\d{4}-\d\d-\d\dT[^"]+"', '"TIME"', text)

        def clean(x):
            if isinstance(x, dict):
                cleaned = {}
                for k, v in x.items():
                    if v is None or k.lower() in TRANSPORT_HEADERS:
                        continue
                    if k in ("entryId", "attemptId", "runtimeId"):
                        cleaned[k] = "ID"
                    elif k == "pid":
                        cleaned[k] = 0
                    else:
                        cleaned[k] = clean(v)
                return cleaned
            if isinstance(x, list):
                return [clean(v) for v in x]
            return x

        out.append(clean(json.loads(text)))
    return out


@pytest.mark.parametrize("detail", ["full", "minimal"])
def test_typescript_and_python_write_the_same_journal(bundle_path, tmp_path, detail):
    ts_journal, py_journal = str(tmp_path / "ts.jsonl"), str(tmp_path / "py.jsonl")
    with todo_server() as url:
        subprocess.run([str(TSX), str(ROOT / "test/fixtures/parity-session.ts"), url, ts_journal, detail], cwd=ROOT, check=True)
    with todo_server() as url:
        python_session(bundle_path, url, py_journal, detail)
    ts, py = normalized(ts_journal), normalized(py_journal)
    assert len(ts) == len(py) == 32  # 8 calls, each saved with undoClaim, pre-send sending, and undone
    for a, b in zip(ts, py):
        assert a == b, f"entry #{a.get('seq')} ({a.get('operationId')}) differs"


@pytest.mark.parametrize("detail", ["full", "minimal"])
def test_child_restore_and_id_remap_match(children_bundle_path, tmp_path, detail):
    ts_journal, py_journal = str(tmp_path / "ts.jsonl"), str(tmp_path / "py.jsonl")
    with todo_server() as url:
        subprocess.run([str(TSX), str(ROOT / "test/fixtures/parity-session.ts"), url, ts_journal, detail, "children"], cwd=ROOT, check=True)
    with todo_server() as url:
        python_children_session(children_bundle_path, url, py_journal, detail)
    ts, py = normalized(ts_journal), normalized(py_journal)
    assert [e["status"] for e in ts if e["status"] == "undone"] == ["undone"] * 4
    assert len(ts) == len(py) == 16
    for a, b in zip(ts, py):
        assert a == b, f"entry #{a.get('seq')} ({a.get('operationId')}) differs"


def test_number_ids_hash_like_javascript():
    from undogen.client import _body_refs, _js_str, _ref_hash

    assert [_js_str(v) for v in (12345.0, 12345, 1.5, True, None, "x")] == ["12345", "12345", "1.5", "true", "null", "x"]
    assert _ref_hash("12345", "s") in _body_refs({"boardId": 12345.0}, "s")  # the JavaScript form (plus older str() forms)


def test_minimal_hash_parity_numbers_missing_and_nested_objects():
    from undogen.client import HASHED, _compare, _hash_values, _stable_js

    payload = {"n": 10.0, "small": 1e-7, "big": 1e21, "negZero": -0.0, "ok": True, "empty": None}
    py_json = _stable_js(payload)
    ts_json = subprocess.run(
        [str(TSX), "-e", f"import('./src/runtime.ts').then(m => process.stdout.write(m.stableStringify({json.dumps(payload)})))"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    assert py_json == ts_json == '{"big":1e+21,"empty":null,"n":10,"negZero":0,"ok":true,"small":1e-7}'

    # Missing (JS undefined) must not match explicit JSON null when comparing hashed values.
    hashed_null = _hash_values({"x": None}, "s")
    assert _compare(hashed_null, {}, "", "s") != []
    assert _compare(hashed_null, {"x": None}, "", "s") == []
    hashed_missing = _hash_values({}, "s", missing={"x"})
    assert _compare(hashed_missing, {}, "", "s") == []
    assert _compare(hashed_missing, {"x": None}, "", "s") != []

    # Non-envelope nested object is hashed whole so concurrent nested key additions are detected.
    state = {"id": "u1", "settings": {"theme": "light"}}
    hashed = _hash_values({"settings": {"theme": "light"}}, "s", state)
    assert HASHED in hashed["settings"]
    assert _compare(hashed, {"id": "u1", "settings": {"theme": "light", "admin": True}}, "", "s") != []
    assert _compare(hashed, {"id": "u1", "settings": {"theme": "light"}}, "", "s") == []

    # Envelope nested object still hashes leaf-by-leaf so unrelated sibling edits don't conflict.
    env_state = {"data": {"gid": "t1", "name": "new", "notes": "n"}}
    env_hashed = _hash_values({"data": {"name": "new"}}, "s", env_state)
    assert HASHED in env_hashed["data"]["name"]
    assert _compare(env_hashed, {"data": {"gid": "t1", "name": "new", "notes": "edited"}}, "", "s") == []

    # H7: integer-index keys sort identically in TS and Python (code-point order, not V8 numeric key order)
    idx_payload = {"2": "b", "10": "a", "a": 1}
    py_idx = _stable_js(idx_payload)
    ts_idx = subprocess.run(
        [str(TSX), "-e", f"import('./src/runtime.ts').then(m => process.stdout.write(m.stableStringify({json.dumps(idx_payload)})))"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    assert py_idx == ts_idx == '{"10":"a","2":"b","a":1}'


def test_golden_value_fingerprint_and_hash_parity_without_normalization(bundle_path, tmp_path):
    """Exact byte-for-byte SHA-256 parity between real TypeScript and Python runtimes without regex normalization."""
    session = "golden-session-fixed"
    py_j = str(tmp_path / "py-golden.jsonl")
    ts_j = str(tmp_path / "ts-golden.jsonl")

    # Run identical minimal-journal writes (with Unicode, float-int, numeric keys, and bodyRefs) through both real runtimes!
    def run_py():
        with todo_server() as url:
            c = UndoableClient(bundle_path, url, store=FileJournalStore(py_j), session=session, journal_detail="minimal", allow_irreversible=True)
            t = c.call("createTodo", body={"title": "Grüße", "tags": ["a"]})["data"]["id"]
            c.call("updateTodo", params={"todoId": t}, body={"title": "Grüße-2", "done": True})
            c.call("sendReminder", params={"todoId": t})
            return t

    py_tid = run_py()
    # Run the real TS runtime with the EXACT same session and todoId (mocked fetch so IDs match identically!)
    ts_script = f"""
(async () => {{
  const {{ FileJournalStore, loadSpec, UndoableClient }} = await import('./src/index.ts');
  const spec = await loadSpec('examples/todo-api/openapi.yaml');
  const tid = {json.dumps(py_tid)};
  let state = {{ id: tid, title: 'Grüße', tags: ['a'], done: false }};
  const mockFetch = async (url, init) => {{
    const m = (init?.method ?? 'GET').toUpperCase();
    if (m === 'GET') return new Response(JSON.stringify(state), {{ status: 200 }});
    if (m === 'POST' && String(url).endsWith('/todos')) return new Response(JSON.stringify(state), {{ status: 201 }});
    if (m === 'PATCH') {{ state = {{ ...state, ...JSON.parse(String(init.body)) }}; return new Response(JSON.stringify(state), {{ status: 200 }}); }}
    return new Response(JSON.stringify({{ sent: true }}), {{ status: 202 }});
  }};
  const c = await UndoableClient.open({{ spec, baseUrl: 'http://mock', store: new FileJournalStore({json.dumps(ts_j)}), session: {json.dumps(session)}, journalDetail: 'minimal', allowIrreversible: true, fetch: mockFetch }});
  await c.call('createTodo', {{ body: {{ title: 'Grüße', tags: ['a'] }} }});
  await c.call('updateTodo', {{ params: {{ todoId: tid }}, body: {{ title: 'Grüße-2', done: true }} }});
  await c.call('sendReminder', {{ params: {{ todoId: tid }} }});
}})();
"""
    subprocess.run([str(TSX), "-e", ts_script], cwd=ROOT, check=True)

    py_entries = FileJournalStore(py_j).load()
    ts_entries = FileJournalStore(ts_j).load()
    assert len(py_entries) == len(ts_entries) == 3

    # Exact SHA-256 bodyRefs hashes on #1 (createTodo with 4+ char title "Grüße") — NO regex normalization!
    assert py_entries[0]["request"]["bodyRefs"] == ts_entries[0]["request"]["bodyRefs"]
    assert py_entries[0]["request"]["bodyRefs"]  # non-empty
    # Exact SHA-256 check-value hashes on #2 (updateTodo) — NO regex normalization!
    assert py_entries[1]["check"]["expected"] == ts_entries[1]["check"]["expected"]
    # Exact SHA-256 replay fingerprint on #3 (sendReminder) — NO regex normalization!
    assert py_entries[2]["fingerprint"] == ts_entries[2]["fingerprint"]
    assert py_entries[2]["fingerprintVersion"] == ts_entries[2]["fingerprintVersion"] == 2

    # Also verify exact golden hashes for float-int, -0.0, scientific notation, and numeric-index keys!
    from undogen.client import HASHED, _fingerprint_of, _hash_values, _ref_hash

    complex_body = {"title": "Grüße", "amount": 10.0, "negZero": -0.0, "small": 1e-7, "big": 1e21, "nested": {"2": "b", "10": "a"}}
    py_fp = _fingerprint_of("op", {"id": "t-42"}, {"ok": True}, complex_body)
    py_hashed = _hash_values({"title": "Grüße", "amount": 10.0, "nested": {"2": "b", "10": "a"}}, session)
    py_ref = _ref_hash("12345", session)
    ts_check = f"""
import {{ createHash }} from 'node:crypto';
import {{ stableStringify }} from './src/runtime.ts';
const session = {json.dumps(session)};
const body = {{ title: 'Grüße', amount: 10.0, negZero: -0.0, small: 1e-7, big: 1e21, nested: {{ '2': 'b', '10': 'a' }} }};
const fp = createHash('sha256').update(stableStringify({{ operationId: 'op', params: {{ id: 't-42' }}, query: {{ ok: true }}, body }})).digest('hex').slice(0, 32);
const h = (v) => createHash('sha256').update(session + stableStringify(v)).digest('hex');
const ref = createHash('sha256').update(session + '\\u0000' + '12345').digest('hex').slice(0, 32);
console.log(JSON.stringify({{ fp, title: h('Grüße'), amount: h(10), nested: h({{ '2': 'b', '10': 'a' }}), ref }}));
"""
    ts_vals = json.loads(subprocess.run([str(TSX), "-e", ts_check], cwd=ROOT, capture_output=True, text=True, check=True).stdout)
    assert py_fp == ts_vals["fp"]
    assert py_hashed["title"][HASHED] == ts_vals["title"]
    assert py_hashed["amount"][HASHED] == ts_vals["amount"]
    assert py_hashed["nested"][HASHED] == ts_vals["nested"]
    assert py_ref == ts_vals["ref"]
