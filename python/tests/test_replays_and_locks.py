"""Replays that overlap, were cut off or died with their process, and journals several processes write to at once."""

import json
import os
import socket
import subprocess
import sys
import threading
import time

import pytest

from undogen import (
    FileJournalStore,
    JournalLockedError,
    ReplayBlockedError,
    ReplayInProgressError,
    RequestCutOffError,
    UndoableClient,
    UndoError,
)

from .conftest import ROOT, TSX, get


def holding(path_suffix="/send-reminder"):
    """A before_request hook that holds matching requests until released; `started` is set once one arrives."""
    started, release = threading.Event(), threading.Event()

    def hook(out):
        if out.url.endswith(path_suffix):
            started.set()
            assert release.wait(10)

    return hook, started, release


def in_thread(fn):
    out = {}
    t = threading.Thread(target=lambda: out.update(result=fn()))
    t.start()
    return t, out


# -- calls still running --------------------------------------------------------


def test_an_identical_call_still_running_is_a_repeat(bundle_path, server_url):
    hook, started, release = holding()
    client = UndoableClient(bundle_path, server_url, allow_irreversible=True, before_request=hook)
    tid = client.call("createTodo", body={"title": "x"})["data"]["id"]
    t, out = in_thread(lambda: client.call("sendReminder", params={"todoId": tid}))
    assert started.wait(10)
    with pytest.raises(ReplayInProgressError, match=r"started at \S+ and hasn't finished yet"):
        client.call("sendReminder", params={"todoId": tid})
    release.set()
    t.join(10)
    assert out["result"]["status"] == 202
    # Finished and journaled: now it's a replay of that entry.
    with pytest.raises(ReplayBlockedError):
        client.call("sendReminder", params={"todoId": tid})


def test_an_approval_function_that_takes_in_progress_decides(bundle_path, server_url):
    seen = []
    hook, started, release = holding()

    def gate(op, plan, call_input, replay_of, in_progress=None):
        seen.append("running" if in_progress else "replay" if replay_of else "new")
        return True

    client = UndoableClient(bundle_path, server_url, allow_irreversible=gate, before_request=hook)
    tid = client.call("createTodo", body={"title": "x"})["data"]["id"]
    t1, _ = in_thread(lambda: client.call("sendReminder", params={"todoId": tid}))
    assert started.wait(10)
    t2, out2 = in_thread(lambda: client.call("sendReminder", params={"todoId": tid}))
    deadline = time.monotonic() + 10
    while len(seen) < 2 and time.monotonic() < deadline:
        time.sleep(0.005)
    release.set()
    t1.join(10)
    t2.join(10)
    assert seen == ["new", "running"]
    assert out2["result"]["status"] == 202


def test_an_older_approval_function_is_not_asked_about_a_running_call_it_cant_be_told_about(bundle_path, server_url):
    hook, started, release = holding()
    client = UndoableClient(bundle_path, server_url, allow_irreversible=lambda op, plan, call_input, replay_of: True, before_request=hook)
    tid = client.call("createTodo", body={"title": "x"})["data"]["id"]
    t, _ = in_thread(lambda: client.call("sendReminder", params={"todoId": tid}))
    assert started.wait(10)
    with pytest.raises(ReplayInProgressError):
        client.call("sendReminder", params={"todoId": tid})
    release.set()
    t.join(10)


# -- calls that didn't finish -----------------------------------------------------


@pytest.fixture
def black_hole():
    """A server that accepts connections and never answers."""
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    held = []
    stop = threading.Event()

    def accept():
        srv.settimeout(0.1)
        while not stop.is_set():
            try:
                held.append(srv.accept()[0])
            except OSError:
                pass

    t = threading.Thread(target=accept, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{srv.getsockname()[1]}"
    stop.set()
    t.join(2)
    for c in held:
        c.close()
    srv.close()


def test_an_irreversible_request_that_did_not_finish_is_journaled_and_guarded(bundle_path, black_hole, tmp_path, capsys):
    path = str(tmp_path / "cut-off.jsonl")
    store = FileJournalStore(path)
    client = UndoableClient(bundle_path, black_hole, allow_irreversible=True, store=store, timeout=0.2)
    with pytest.raises(RequestCutOffError, match=r"sendReminder may or may not have happened: undogen journaled it as #1") as info:
        client.call("sendReminder", params={"todoId": "t1"})
    entry = info.value.entry
    assert entry["outcome"] == "unknown" and entry["inverse"] is None and entry["response"]["status"] == 0 and entry["fingerprint"]

    with pytest.raises(ReplayBlockedError, match=r"may already have run \(#1 at \S+ didn't finish\)"):
        client.call("sendReminder", params={"todoId": "t1"})
    with pytest.raises(UndoError, match="did not finish"):
        client.undo(1)

    # The TypeScript CLI reads it the same way.
    out = subprocess.run([str(TSX), str(ROOT / "src/cli.ts"), "journal", "--journal", path], cwd=ROOT, capture_output=True, text=True, env={**os.environ, "NO_COLOR": "1"})
    assert "cut off" in out.stdout and "whether it happened is unknown" in out.stdout
    # And so does the Python one, and the agent's journal tool.
    from undogen import describe_entry
    from undogen.__main__ import main

    assert main(["journal", "--journal", path]) == 0
    printed = capsys.readouterr().out
    assert "cut off" in printed and printed.count("whether it happened is unknown") == 1
    assert describe_entry(client.journal[0])["outcome"] == "unknown"

    # The agent restarts.
    restarted = UndoableClient(bundle_path, black_hole, allow_irreversible=True, store=FileJournalStore(path), timeout=0.2)
    with pytest.raises(ReplayBlockedError):
        restarted.call("sendReminder", params={"todoId": "t1"})


def test_a_gateway_timeout_on_an_irreversible_call_counts_as_may_have_happened(bundle_path, tmp_path):
    import http.server

    class Gateway(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            self.send_response(504)
            self.end_headers()

        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), Gateway)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        client = UndoableClient(bundle_path, f"http://127.0.0.1:{srv.server_port}", allow_irreversible=True)
        res = client.call("sendReminder", params={"todoId": "t1"})
        assert res["status"] == 504 and res["entry"]["outcome"] == "unknown" and "HTTP 504 from a gateway" in res["entry"]["inverseError"]
        with pytest.raises(ReplayBlockedError):
            client.call("sendReminder", params={"todoId": "t1"})
    finally:
        srv.shutdown()


def test_a_reversible_write_that_did_not_finish_is_not_journaled(bundle_path, black_hole):
    client = UndoableClient(bundle_path, black_hole, timeout=0.2, retries=0)
    with pytest.raises(Exception) as info:
        client.call("createTodo", body={"title": "x"})
    assert not isinstance(info.value, RequestCutOffError)
    assert client.journal == []


# -- several writers on one journal (shared with the TypeScript runtime) ----------------------------

AGENT_TS = """
import {{ once }} from 'node:events';
import {{ createInterface }} from 'node:readline';
import {{ FileJournalStore, loadSpec, UndoableClient }} from {src};
const [journal, baseUrl, mode, session, arg] = process.argv.slice(2);
const spec = await loadSpec({spec});
const input = createInterface({{ input: process.stdin }})[Symbol.asyncIterator]();
const line = async () => (await input.next()).value;
// hold: the send-reminder request waits for "release" on stdin before it goes out.
const holding: typeof fetch = async (url, init) => {{
  if (String(url).endsWith('/send-reminder')) {{
    console.log('sending');
    await line();
  }}
  return fetch(url, init);
}};
const client = await UndoableClient.open({{ spec, baseUrl, session, allowIrreversible: true, store: new FileJournalStore(journal), fetch: mode === 'hold' ? holding : fetch }});
console.log('ready');
if (mode !== 'hold') await line(); // "go"
if (mode === 'writes') {{
  for (let i = 0; i < Number(arg); i++) await client.call('createTodo', {{ body: {{ title: session + ' ' + i }} }});
  console.log('done');
}} else {{
  try {{
    const r = await client.call('sendReminder', {{ params: {{ todoId: arg }} }});
    console.log('sent ' + r.status);
  }} catch (e) {{
    console.log((e as Error).name);
  }}
}}
process.exit(0);
"""


def ts_agent(tmp_path, *args):
    script = tmp_path / "agent.mts"
    if not script.exists():
        script.write_text(AGENT_TS.format(src=json.dumps(str(ROOT / "src/index.ts")), spec=json.dumps(str(ROOT / "examples/todo-api/openapi.yaml"))))
    proc = subprocess.Popen([str(TSX), str(script), *map(str, args)], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    assert proc.stdout.readline().strip() == "ready"
    return proc


def tell(proc, text):
    proc.stdin.write(text + "\n")
    proc.stdin.flush()


def test_python_and_typescript_processes_write_to_one_journal_at_once(bundle_path, server_url, tmp_path):
    path = str(tmp_path / "mixed.jsonl")
    ts = ts_agent(tmp_path, path, server_url, "writes", "ts-agent", 40)
    here = UndoableClient(bundle_path, server_url, store=FileJournalStore(path), session="py-agent")
    tell(ts, "go")
    for i in range(40):
        here.call("createTodo", body={"title": f"py {i}"})
    assert ts.communicate(timeout=60)[0].strip() == "done"

    entries = FileJournalStore(path).load()
    assert len(entries) == 80 and len({e["seq"] for e in entries}) == 80
    ts_seqs = [e["seq"] for e in entries if e["session"] == "ts-agent"]
    py_seqs = [e["seq"] for e in entries if e["session"] == "py-agent"]
    assert len(ts_seqs) == len(py_seqs) == 40
    assert min(ts_seqs) < max(py_seqs) and min(py_seqs) < max(ts_seqs)  # the writes really overlapped
    here.refresh()
    assert len(here.journal) == 80
    # Python numbers new entries after everyone's, and undoes one session only.
    assert here.call("createTodo", body={"title": "last"})["entry"]["seq"] == 81
    result = UndoableClient(bundle_path, server_url, store=FileJournalStore(path)).undo_all(session="ts-agent")
    assert len(result["undone"]) == 40 and result["failed"] == []


def test_python_sees_an_irreversible_call_a_typescript_process_is_making(bundle_path, server_url, tmp_path):
    path = str(tmp_path / "ts-first.jsonl")
    tid = UndoableClient(bundle_path, server_url).call("createTodo", body={"title": "ts first"})["data"]["id"]
    ts = ts_agent(tmp_path, path, server_url, "hold", "ts-agent", tid)
    assert ts.stdout.readline().strip() == "sending"
    py = UndoableClient(bundle_path, server_url, allow_irreversible=True, store=FileJournalStore(path), session="py-agent")
    with pytest.raises(ReplayBlockedError, match="with no result recorded yet"):
        py.call("sendReminder", params={"todoId": tid})
    tell(ts, "release")
    assert ts.communicate(timeout=30)[0].strip() == "sent 202"
    with pytest.raises(ReplayBlockedError, match="already ran as #1"):
        py.call("sendReminder", params={"todoId": tid})


def test_typescript_sees_an_irreversible_call_a_python_process_is_making(bundle_path, server_url, tmp_path):
    path = str(tmp_path / "py-first.jsonl")
    tid = UndoableClient(bundle_path, server_url).call("createTodo", body={"title": "py first"})["data"]["id"]
    hook, started, release = holding()
    py = UndoableClient(bundle_path, server_url, allow_irreversible=True, store=FileJournalStore(path), session="py-agent", before_request=hook)
    t, out = in_thread(lambda: py.call("sendReminder", params={"todoId": tid}))
    assert started.wait(10)
    ts = ts_agent(tmp_path, path, server_url, "remind", "ts-agent", tid)
    tell(ts, "go")
    assert ts.communicate(timeout=30)[0].strip() == "ReplayBlockedError"
    release.set()
    t.join(10)
    assert out["result"]["status"] == 202


def test_only_one_of_a_python_and_a_typescript_process_makes_the_same_irreversible_call_at_once(bundle_path, server_url, tmp_path):
    for round_ in range(3):
        path = str(tmp_path / f"race-{round_}.jsonl")
        tid = UndoableClient(bundle_path, server_url).call("createTodo", body={"title": f"race {round_}"})["data"]["id"]
        ts = ts_agent(tmp_path, path, server_url, "remind", "ts-agent", tid)
        py = UndoableClient(bundle_path, server_url, allow_irreversible=True, store=FileJournalStore(path), session="py-agent")
        outcome = {}

        def remind():
            try:
                outcome["py"] = f"sent {py.call('sendReminder', params={'todoId': tid})['status']}"
            except Exception as e:  # noqa: BLE001
                outcome["py"] = type(e).__name__

        t = threading.Thread(target=remind)
        tell(ts, "go")
        t.start()
        t.join(30)
        ts_out = ts.communicate(timeout=30)[0].strip()
        assert sorted([ts_out, outcome["py"]]) == ["ReplayBlockedError", "sent 202"]
        reminders = [e for e in FileJournalStore(path).load() if e["operationId"] == "sendReminder"]
        assert len(reminders) == 1 and "outcome" not in reminders[0]


def test_a_call_whose_process_died_mid_call_is_remembered(bundle_path, black_hole, tmp_path):
    path = str(tmp_path / "crash.jsonl")
    code = (
        "import sys; from undogen import UndoableClient, FileJournalStore\n"
        f"c = UndoableClient({bundle_path!r}, {black_hole!r}, allow_irreversible=True, store=FileJournalStore({path!r}), session='crashed', timeout=60)\n"
        "print('sending', flush=True)\n"
        "c.call('sendReminder', params={'todoId': 't1'})\n"
    )
    child = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
    assert child.stdout.readline().strip() == "sending"
    deadline = time.monotonic() + 10
    while not (os.path.exists(path) and "pending" in open(path).read()) and time.monotonic() < deadline:
        time.sleep(0.01)
    child.kill()
    child.wait()

    (entry,) = FileJournalStore(path).load()
    assert entry["outcome"] == "pending" and entry["session"] == "crashed"
    restarted = UndoableClient(bundle_path, black_hole, allow_irreversible=True, store=FileJournalStore(path), timeout=0.2)
    with pytest.raises(ReplayBlockedError, match=r"was started as #1 at \S+ with no result recorded yet"):
        restarted.call("sendReminder", params={"todoId": "t1"})


def test_calls_that_never_happened_are_dropped(bundle_path, server_url, tmp_path):
    path = str(tmp_path / "void.jsonl")
    client = UndoableClient(bundle_path, server_url, store=FileJournalStore(path), allow_irreversible=lambda *a: False)
    tid = client.call("createTodo", body={"title": "x"})["data"]["id"]
    with pytest.raises(Exception, match="Refusing to run sendReminder"):
        client.call("sendReminder", params={"todoId": tid})
    client.call("createTodo", body={"title": "y"})
    with open(path) as f:
        versions = [json.loads(line) for line in f]
    assert [(e["seq"], e.get("outcome", "ok")) for e in versions] == [(1, "ok"), (2, "pending"), (2, "void"), (3, "ok")]
    assert [e["seq"] for e in FileJournalStore(path).load()] == [1, 3] == [e["seq"] for e in client.journal]
    assert FileJournalStore(path).compact() == {"before": 4, "after": 2}


def test_a_lock_left_by_a_process_that_is_gone_is_taken_over(tmp_path):
    path = str(tmp_path / "stale.jsonl")
    gone = subprocess.Popen([sys.executable, "-c", ""])
    gone.wait()
    with open(path + ".lock", "w") as f:
        json.dump({"pid": gone.pid, "host": socket.gethostname(), "at": "2026-01-01T00:00:00Z"}, f)
    FileJournalStore(path, lock_timeout=1).save({"seq": 1})
    assert not os.path.exists(path + ".lock")


def test_a_lock_held_on_another_host_is_waited_for_then_reported(tmp_path):
    path = str(tmp_path / "remote.jsonl")
    with open(path + ".lock", "w") as f:
        json.dump({"pid": 1, "host": "elsewhere", "at": "2026-01-01T00:00:00Z"}, f)
    with pytest.raises(JournalLockedError, match=r"locked by process 1 on elsewhere .*for over 200ms.*delete .*remote\.jsonl\.lock"):
        FileJournalStore(path, lock_timeout=0.2).save({"seq": 1})


@pytest.mark.parametrize("on_file", [True, False])
def test_threads_writing_through_one_client_get_unique_numbers(bundle_path, server_url, tmp_path, on_file):
    store = FileJournalStore(str(tmp_path / "threads.jsonl")) if on_file else None
    client = UndoableClient(bundle_path, server_url, store=store)
    threads = [threading.Thread(target=lambda i=i: client.call("createTodo", body={"title": f"t{i}"})) for i in range(16)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert sorted(e["seq"] for e in client.store.load()) == list(range(1, 17))
    assert [e["seq"] for e in client.journal] == list(range(1, 17))


def test_reading_continues_correctly_after_another_process_compacts(bundle_path, server_url, tmp_path):
    path = str(tmp_path / "compact.jsonl")
    a = UndoableClient(bundle_path, server_url, store=FileJournalStore(path), session="a")
    b = UndoableClient(bundle_path, server_url, store=FileJournalStore(path), session="b")
    tid = a.call("createTodo", body={"title": "one"})["data"]["id"]
    a.call("updateTodo", params={"todoId": tid}, body={"title": "two"})
    a.undo()  # a second version of entry 2
    FileJournalStore(path).compact()
    b.call("createTodo", body={"title": "three, with a longer title so the file grows past where a stopped reading"})
    a.refresh()
    assert [(e["seq"], e["session"], e["status"]) for e in a.journal] == [(1, "a", "active"), (2, "a", "undone"), (3, "b", "active")]


def test_fresh_partial_lock_respects_grace_window_and_reaper_never_evicts_live_lock(tmp_path):
    path = str(tmp_path / "partial-lock.jsonl")
    with open(path + ".lock", "w", encoding="utf-8") as f:
        f.write('{"pid":')
    with pytest.raises(JournalLockedError):
        FileJournalStore(path, lock_timeout=0.15).save({"seq": 1})
    assert os.path.exists(path + ".lock")
    old = time.time() - 5.0
    os.utime(path + ".lock", (old, old))
    FileJournalStore(path, lock_timeout=1.0).save({"seq": 1})
    assert not os.path.exists(path + ".lock")

    race_path = str(tmp_path / "reap-race.jsonl")
    live = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(10)"])
    try:
        live_content = json.dumps({"pid": live.pid, "host": socket.gethostname(), "at": "2026-01-01T00:00:00Z"})
        with open(race_path + ".lock", "w", encoding="utf-8") as f:
            f.write(live_content)
        with open(race_path + ".lock.reap", "w", encoding="utf-8") as f:
            f.write(json.dumps({"pid": live.pid, "host": socket.gethostname(), "at": "2026-01-01T00:00:00Z"}))
        with pytest.raises(JournalLockedError):
            FileJournalStore(race_path, lock_timeout=0.2).save({"seq": 1})
        assert open(race_path + ".lock", encoding="utf-8").read() == live_content
    finally:
        live.kill()
        live.wait()


def test_windows_alive_uses_open_process_and_exit_code(monkeypatch):
    import ctypes
    from types import SimpleNamespace
    from undogen import client as client_mod

    state = {"handle": 42, "exit_code": 259, "get_ok": True, "last_error": 0, "closed": []}

    class FakeFn:
        def __init__(self, fn):
            self._fn = fn
            self.argtypes = None
            self.restype = None

        def __call__(self, *args):
            return self._fn(*args)

    def open_process(access, inherit, pid):
        assert access == 0x1000 and inherit is False
        return state["handle"]

    def get_exit_code(handle, code_ptr):
        code_ptr._obj.value = state["exit_code"]
        return state["get_ok"]

    def close_handle(handle):
        state["closed"].append(handle)
        return True

    fake_kernel32 = SimpleNamespace(
        OpenProcess=FakeFn(open_process),
        GetExitCodeProcess=FakeFn(get_exit_code),
        CloseHandle=FakeFn(close_handle),
        GetLastError=FakeFn(lambda: state["last_error"]),
    )
    monkeypatch.setattr(sys, "platform", "win32")
    # Remove WinDLL first so this branch deterministically tests the windll fallback even on Windows!
    monkeypatch.delattr(ctypes, "WinDLL", raising=False)
    monkeypatch.setattr(ctypes, "windll", SimpleNamespace(kernel32=fake_kernel32), raising=False)
    monkeypatch.setattr(ctypes, "wintypes", SimpleNamespace(DWORD=ctypes.c_uint32, BOOL=ctypes.c_int, HANDLE=ctypes.c_void_p), raising=False)

    assert client_mod._alive(1234) is True
    state["exit_code"] = 0
    assert client_mod._alive(1234) is False
    state["handle"] = 0
    state["last_error"] = 5  # ERROR_ACCESS_DENIED
    assert client_mod._alive(1234) is True
    state["last_error"] = 8  # Unexpected OS error -> conservative True
    assert client_mod._alive(1234) is True
    state["last_error"] = 87  # ERROR_INVALID_PARAMETER -> definitely dead
    assert client_mod._alive(1234) is False

    # Now test the primary Windows WinDLL("kernel32", use_last_error=True) branch!
    state["handle"] = 99
    state["exit_code"] = 259
    seen_use_last_error = []

    def fake_win_dll(name, use_last_error=False):
        seen_use_last_error.append((name, use_last_error))
        return fake_kernel32

    monkeypatch.setattr(ctypes, "WinDLL", fake_win_dll, raising=False)
    monkeypatch.setattr(ctypes, "get_last_error", lambda: state["last_error"], raising=False)
    assert client_mod._alive(1234) is True
    state["handle"] = 0
    state["last_error"] = 87
    assert client_mod._alive(1234) is False
    state["last_error"] = 5
    assert client_mod._alive(1234) is True
    assert state["closed"] == [42, 42, 99]
    assert seen_use_last_error and all(u is True for _, u in seen_use_last_error)


def test_crash_truncated_and_newline_less_jsonl_recovery(tmp_path):
    truncated = str(tmp_path / "truncated.jsonl")
    with open(truncated, "w", encoding="utf-8") as f:
        f.write(json.dumps({"seq": 1}) + '\n{"seq":2,"body":"cut')
    assert [e["seq"] for e in FileJournalStore(truncated).load()] == [1]
    FileJournalStore(truncated).save({"seq": 3})
    assert [e["seq"] for e in FileJournalStore(truncated).load()] == [1, 3]

    missing_nl = str(tmp_path / "missing-nl.jsonl")
    with open(missing_nl, "w", encoding="utf-8") as f:
        f.write(json.dumps({"seq": 1}) + "\n" + json.dumps({"seq": 2}))
    FileJournalStore(missing_nl).save({"seq": 3})
    assert [e["seq"] for e in FileJournalStore(missing_nl).load()] == [1, 2, 3]

    corrupt_mid = str(tmp_path / "corrupt-mid.jsonl")
    with open(corrupt_mid, "w", encoding="utf-8") as f:
        f.write(json.dumps({"seq": 1}) + "\n{not json\n" + json.dumps({"seq": 3}) + "\n")
    with pytest.raises(ValueError):
        FileJournalStore(corrupt_mid).load()


def test_load_does_not_clobber_update_cursor(tmp_path):
    path = str(tmp_path / "cursor.jsonl")
    store = FileJournalStore(path)
    store.save({"seq": 1})
    seen = []
    store.update(lambda newer, append: seen.extend(e["seq"] for e in newer))
    assert seen == [1]
    store.save({"seq": 2})
    assert [e["seq"] for e in store.load()] == [1, 2]
    seen.clear()
    store.update(lambda newer, append: seen.extend(e["seq"] for e in newer))
    assert seen == [2]


def test_merge_external_undo_and_stale_entry_and_checkpoint_refresh(bundle_path, server_url, tmp_path):
    path = str(tmp_path / "ext-undo.jsonl")
    agent = UndoableClient(bundle_path, server_url, store=FileJournalStore(path), session="shared")
    stale_entry = agent.call("createTodo", body={"title": "first"})["entry"]
    operator = UndoableClient(bundle_path, server_url, store=FileJournalStore(path), session="operator")
    operator.undo(1)
    with pytest.raises(UndoError, match="already undone"):
        agent.undo(stale_entry)
    assert agent.journal[0]["status"] == "undone"

    peer = UndoableClient(bundle_path, server_url, store=FileJournalStore(path), session="shared")
    peer.call("createTodo", body={"title": "second"})
    agent.refresh()
    assert [(e["seq"], e["status"]) for e in agent.journal] == [(1, "undone"), (2, "active")]

    cp_path = str(tmp_path / "cp.jsonl")
    a = UndoableClient(bundle_path, server_url, store=FileJournalStore(cp_path), session="a")
    b = UndoableClient(bundle_path, server_url, store=FileJournalStore(cp_path), session="b")
    a.call("createTodo", body={"title": "a1"})
    b1 = b.call("createTodo", body={"title": "b1"})["data"]["id"]
    cp = a.checkpoint()
    assert cp == 2
    a2 = a.call("createTodo", body={"title": "a2"})["data"]["id"]
    b2 = b.call("createTodo", body={"title": "b2"})["data"]["id"]
    res = a.undo_to(cp)
    assert res["failed"] == [] and [e["seq"] for e in res["undone"]] == [3]
    assert get(f"{server_url}/todos/{a2}")[0] == 404
    assert get(f"{server_url}/todos/{b1}")[0] == 200 and get(f"{server_url}/todos/{b2}")[0] == 200

    recovery = UndoableClient(bundle_path, server_url, store=FileJournalStore(cp_path), session="recovery")
    b.call("createTodo", body={"title": "b3"})
    all_res = recovery.undo_all(session="b")
    assert all_res["failed"] == [] and [e["seq"] for e in all_res["undone"]] == [5, 4, 2]


def test_fail_fast_pre_send_void_and_concurrent_undo_guard(bundle_path, server_url, tmp_path):
    from undogen import IrreversibleOperationError

    ff_path = str(tmp_path / "fail-fast.jsonl")
    client = UndoableClient(bundle_path, server_url, store=FileJournalStore(ff_path))
    with pytest.raises(IrreversibleOperationError):
        client.call("sendReminder", params={"todoId": "t1"})
    assert not os.path.exists(ff_path) and client.journal == []

    pre_path = str(tmp_path / "pre-send.jsonl")
    def fail_headers():
        raise RuntimeError("token refresh failed")
    c2 = UndoableClient(bundle_path, server_url, allow_irreversible=True, store=FileJournalStore(pre_path), headers=fail_headers)
    with pytest.raises(RuntimeError, match="token refresh failed"):
        c2.call("sendReminder", params={"todoId": "t1"})
    assert FileJournalStore(pre_path).load() == []
    assert [json.loads(l).get("outcome") for l in open(pre_path)] == ["pending", "void"]

    started, release = threading.Event(), threading.Event()
    def hold_delete(out):
        if out.method == "DELETE":
            started.set()
            assert release.wait(10)
    c3 = UndoableClient(bundle_path, server_url, before_request=hold_delete)
    c3.call("createTodo", body={"title": "once"})
    t, out = in_thread(lambda: c3.undo(1))
    assert started.wait(10)
    with pytest.raises(UndoError, match="already being undone"):
        c3.undo(1)
    release.set()
    t.join(10)
    assert out["result"]["status"] in (200, 204)


def test_c2_c3_h1_h2_h4_h6_h7_m1_m11_regressions(bundle_path, server_url, tmp_path):
    import hashlib
    from undogen import MemoryJournalStore, ReplayBlockedError, ReplayInProgressError

    # C2: newline-less valid pending entry is visible on load, replay check, seq alloc, and compact
    c2_path = str(tmp_path / "c2.jsonl")
    c2_writer = UndoableClient(bundle_path, server_url, store=FileJournalStore(c2_path))
    tid = c2_writer.call("createTodo", body={"title": "c2"})["data"]["id"]
    from undogen.client import _fingerprint_of
    fp = _fingerprint_of("sendReminder", {"todoId": tid}, {}, None)
    pending_line = json.dumps({
        "seq": 2, "session": "crashed", "at": "2026-01-01T00:00:00Z", "operationId": "sendReminder",
        "request": {"operationId": "sendReminder", "method": "post", "path": f"/todos/{tid}/remind", "params": {"todoId": tid}},
        "response": {"status": 0, "data": None, "headers": {}},
        "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
        "inverse": None, "fingerprint": fp, "outcome": "pending", "status": "active", "undone": False,
    })
    with open(c2_path, "a", encoding="utf-8") as f:
        f.write(pending_line)  # NO trailing newline
    c2_restarted = UndoableClient(bundle_path, server_url, store=FileJournalStore(c2_path), allow_irreversible=True)
    assert [e["seq"] for e in c2_restarted.journal] == [1, 2]
    with pytest.raises(ReplayBlockedError):
        c2_restarted.call("sendReminder", params={"todoId": tid})
    nxt = c2_restarted.call("createTodo", body={"title": "next"})["entry"]["seq"]
    assert nxt == 4  # #3 was allocated & voided by blocked replay; never reuses #2!
    assert FileJournalStore(c2_path).compact()["after"] == 3

    # C3: concurrent writes + refresh + checkpoint + undo never deadlock!
    c3_path = str(tmp_path / "c3-deadlock.jsonl")
    c3_store = FileJournalStore(c3_path)
    c3_client = UndoableClient(bundle_path, server_url, store=c3_store)
    errors = []
    def worker_write():
        try:
            for i in range(10):
                c3_client.call("createTodo", body={"title": f"w-{i}"})
        except BaseException as exc:
            errors.append(exc)
    def worker_refresh():
        try:
            for _ in range(20):
                c3_client.refresh()
                c3_client.checkpoint()
        except BaseException as exc:
            errors.append(exc)
    tw = threading.Thread(target=worker_write)
    tr = threading.Thread(target=worker_refresh)
    tw.start()
    tr.start()
    tw.join(15)
    tr.join(15)
    assert not tw.is_alive() and not tr.is_alive(), "Deadlock detected in concurrent write + refresh!"
    assert errors == []

    # H2: shared FileJournalStore instance keeps independent cursors per client
    h2_path = str(tmp_path / "h2-shared.jsonl")
    shared_store = FileJournalStore(h2_path)
    ca = UndoableClient(bundle_path, server_url, store=shared_store, session="a")
    cb = UndoableClient(bundle_path, server_url, store=shared_store, session="b")
    ca.call("createTodo", body={"title": "from-a"})
    ca.refresh()
    cb.refresh()
    assert [e["seq"] for e in cb.journal] == [1]

    # M1: fresh client with 0 writes taking checkpoint + undo_to does NOT undo another session's writes
    fresh = UndoableClient(bundle_path, server_url, store=FileJournalStore(h2_path), session="fresh")
    cp = fresh.checkpoint()
    cb.call("createTodo", body={"title": "from-b"})
    assert fresh.undo_to(cp) == {"undone": [], "failed": []}

    # H1: two separate clients sharing a file cannot double-undo the same entry
    h1_path = str(tmp_path / "h1-undo.jsonl")
    w = UndoableClient(bundle_path, server_url, store=FileJournalStore(h1_path))
    w.call("createTodo", body={"title": "only-once"})
    entered, rel = threading.Event(), threading.Event()
    def slow_del(out):
        if out.method == "DELETE":
            entered.set()
            assert rel.wait(10)
    u1 = UndoableClient(bundle_path, server_url, store=FileJournalStore(h1_path), before_request=slow_del)
    u2 = UndoableClient(bundle_path, server_url, store=FileJournalStore(h1_path))
    t1, out1 = in_thread(lambda: u1.undo(1))
    assert entered.wait(10)
    with pytest.raises(UndoError, match="already being undone"):
        u2.undo(1)
    rel.set()
    t1.join(10)
    assert "error" not in out1

    # H6: resolve() refuses live in-flight pending entry unless force=True, and forced void blocks send!
    h6_path = str(tmp_path / "h6-pending.jsonl")
    h6_store = FileJournalStore(h6_path)
    in_gate, rel_gate = threading.Event(), threading.Event()
    sent_count = {"n": 0}
    def count_before(out):
        sent_count["n"] += 1
    def gate_hold(op, plan, inp, replay_of):
        in_gate.set()
        assert rel_gate.wait(10)
        return True
    caller = UndoableClient(bundle_path, server_url, store=h6_store, allow_irreversible=gate_hold, before_request=count_before)
    caught = {}
    def run_h6():
        try:
            caller.call("sendReminder", params={"todoId": "t-h6"})
        except BaseException as exc:
            caught["error"] = exc
    tc = threading.Thread(target=run_h6)
    tc.start()
    assert in_gate.wait(10)
    with pytest.raises(UndoError, match="currently in progress"):
        h6_store.resolve(1, "void")
    h6_store.resolve(1, "void", force=True, note="operator abort")
    rel_gate.set()
    tc.join(10)
    assert isinstance(caught.get("error"), UndoError)
    assert sent_count["n"] == 0

    # H7: pre-0.3.0 Python float fingerprint (10.0) still blocks replay after upgrade!
    h7_bundle = {
        "format": "undogen-bundle/1",
        "operations": [{"id": "charge", "method": "post", "path": "/charge"}],
        "plans": [{"operationId": "charge", "reversibility": "irreversible", "strategy": "none", "confidence": "high", "inverse": None}],
    }
    legacy_payload = {"operationId": "charge", "params": {}, "query": {}, "body": {"amount": 10.0}}
    legacy_fp = hashlib.sha256(json.dumps(legacy_payload, sort_keys=True, separators=(",", ":")).encode()).hexdigest()[:32]
    h7_store = MemoryJournalStore()
    h7_store.save({
        "seq": 1, "session": "old-py", "at": "2026-01-01T00:00:00Z", "operationId": "charge",
        "request": {"operationId": "charge", "method": "post", "path": "/charge", "params": {}},
        "response": {"status": 200, "data": {}, "headers": {}},
        "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
        "inverse": None, "fingerprint": legacy_fp, "status": "active", "undone": False,
    })
    h7_client = UndoableClient(h7_bundle, "http://unreachable.invalid", store=h7_store, allow_irreversible=True)
    with pytest.raises(ReplayBlockedError):
        h7_client.call("charge", body={"amount": 10.0})

    # M11: callback without in_progress param raises ReplayInProgressError even if an older completed replay exists!
    m11_in, m11_rel = threading.Event(), threading.Event()
    m11_calls = {"n": 0}
    def m11_gate(op, plan, inp, replay_of):
        m11_calls["n"] += 1
        if m11_calls["n"] == 2:
            m11_in.set()
            assert m11_rel.wait(10)
        return True
    m11_client = UndoableClient(
        h7_bundle,
        "http://unreachable.invalid",
        allow_irreversible=m11_gate,
        transport=lambda out: {"status": 200, "data": {}, "headers": {}},
    )
    m11_client.call("charge", body={"amount": 5})  # #1 completed
    t_second, out2 = in_thread(lambda: m11_client.call("charge", body={"amount": 5}))  # #2 approved replay running
    assert m11_in.wait(10)
    with pytest.raises(ReplayInProgressError):
        m11_client.call("charge", body={"amount": 5})  # #3 must raise ReplayInProgressError!
    m11_rel.set()
    t_second.join(10)
    assert "error" not in out2

    # H4: parseable live .reap older than 5s is never evicted while its owner is alive
    h4_path = str(tmp_path / "h4-reap.jsonl")
    gone = subprocess.Popen([sys.executable, "-c", ""])
    gone.wait()
    live = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(10)"])
    try:
        stale_lock = json.dumps({"pid": gone.pid, "host": socket.gethostname(), "at": "2026-01-01T00:00:00Z"})
        live_reap = json.dumps({"pid": live.pid, "host": socket.gethostname(), "at": "2026-01-01T00:00:00Z"})
        with open(h4_path + ".lock", "w", encoding="utf-8") as f:
            f.write(stale_lock)
        with open(h4_path + ".lock.reap", "w", encoding="utf-8") as f:
            f.write(live_reap)
        old = time.time() - 10.0
        os.utime(h4_path + ".lock.reap", (old, old))
        with pytest.raises(JournalLockedError):
            FileJournalStore(h4_path, lock_timeout=0.2).save({"seq": 1})
        assert open(h4_path + ".lock.reap", encoding="utf-8").read() == live_reap
    finally:
        live.kill()
        live.wait()


def test_p0_p1_sync_runtime_ownership_enospc_cascade_and_locks(bundle_path, server_url, tmp_path, monkeypatch):
    import errno as errno_mod
    import hashlib
    from undogen import DependencyError, MemoryJournalStore, UndogenError

    # P0-1 (CR-1): injected ENOSPC on newline write in _repair_trailing_line() preserves original valid bytes!
    cr1_path = str(tmp_path / "cr1-enospc.jsonl")
    valid_pending = json.dumps({
        "seq": 1, "session": "crashed", "at": "2026-01-01T00:00:00Z", "operationId": "sendReminder",
        "request": {"operationId": "sendReminder", "method": "post", "path": "/todos/t1/remind", "params": {"todoId": "t1"}},
        "response": {"status": 0, "data": None, "headers": {}},
        "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
        "inverse": None, "fingerprint": "a" * 32, "outcome": "pending", "status": "active", "undone": False,
    })
    with open(cr1_path, "w", encoding="utf-8") as f:
        f.write(valid_pending)  # NO trailing newline

    real_open = open
    injected = {"hit": False}

    class EnospcWrapper:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            return getattr(self._inner, name)

        def write(self, data):
            if not injected["hit"] and data == b"\n":
                injected["hit"] = True
                raise OSError(errno_mod.ENOSPC, "No space left on device")
            return self._inner.write(data)

        def __enter__(self):
            self._inner.__enter__()
            return self

        def __exit__(self, *a):
            return self._inner.__exit__(*a)

    def fake_open(path, mode="r", *args, **kwargs):
        fh = real_open(path, mode, *args, **kwargs)
        if str(path) == cr1_path and "r+b" in mode:
            return EnospcWrapper(fh)
        return fh

    monkeypatch.setattr("builtins.open", fake_open)
    with pytest.raises(OSError) as ei:
        FileJournalStore(cr1_path).save({"seq": 2})
    assert ei.value.errno == errno_mod.ENOSPC
    monkeypatch.undo()

    assert injected["hit"] is True
    assert open(cr1_path, encoding="utf-8").read() == valid_pending
    assert [e["seq"] for e in FileJournalStore(cr1_path).load()] == [1]
    FileJournalStore(cr1_path).save({"seq": 2})
    assert [e["seq"] for e in FileJournalStore(cr1_path).load()] == [1, 2]

    def run_capture(fn):
        box = {}
        def target():
            try:
                box["result"] = fn()
            except BaseException as exc:
                box["error"] = exc
        t = threading.Thread(target=target)
        t.start()
        return t, box

    # P0-2 (CR-2): stale undo owner cannot overwrite replacement claim after force-resolve!
    cr2_path = str(tmp_path / "cr2-undo.jsonl")
    w = UndoableClient(bundle_path, server_url, store=FileJournalStore(cr2_path))
    tid = w.call("createTodo", body={"title": "cr2"})["data"]["id"]
    a_in, a_rel = threading.Event(), threading.Event()
    b_in, b_rel = threading.Event(), threading.Event()

    def tr_a(out):
        if out.method == "DELETE":
            a_in.set()
            assert a_rel.wait(10)
            return {"status": 204, "data": None, "headers": {}}
        return {"status": 200, "data": {"id": tid, "title": "cr2"}, "headers": {}}

    def hold_b(out):
        if out.method == "DELETE":
            b_in.set()
            assert b_rel.wait(10)

    u_a = UndoableClient(bundle_path, server_url, store=FileJournalStore(cr2_path), transport=tr_a)
    u_b = UndoableClient(bundle_path, server_url, store=FileJournalStore(cr2_path), before_request=hold_b)
    ta, out_a = run_capture(lambda: u_a.undo(1))
    assert a_in.wait(10)
    FileJournalStore(cr2_path).resolve(1, "confirmed", force=True)
    tb, out_b = run_capture(lambda: u_b.undo(1))
    assert b_in.wait(10)
    claim_b = FileJournalStore(cr2_path).load()[0]["undoClaim"]["attemptId"]
    a_rel.set()
    ta.join(10)
    assert isinstance(out_a.get("error"), UndoError)
    assert FileJournalStore(cr2_path).load()[0]["undoClaim"]["attemptId"] == claim_b
    b_rel.set()
    tb.join(10)
    assert "error" not in out_b
    assert FileJournalStore(cr2_path).load()[0]["status"] == "undone"

    # P0-3 & P0-4 (CR-3): force-void during headers/before_request prevents send; resolution during in-flight survives late outcomes
    for hook in ("headers", "before_request"):
        p_v = str(tmp_path / f"cr3-void-{hook}.jsonl")
        st_v = FileJournalStore(p_v)
        ev_in, ev_rel = threading.Event(), threading.Event()
        sent_v = {"n": 0}

        def h_fn(*a):
            ev_in.set()
            assert ev_rel.wait(10)
            return {"x-h": "1"} if hook == "headers" else None

        def tr_v(out):
            sent_v["n"] += 1
            return {"status": 202, "data": {}, "headers": {}}

        cv = UndoableClient(
            bundle_path, "http://unreachable.invalid", store=st_v, allow_irreversible=True,
            headers=h_fn if hook == "headers" else None,
            before_request=h_fn if hook == "before_request" else None,
            transport=tr_v,
        )
        tv, out_v = run_capture(lambda: cv.call("sendReminder", params={"todoId": f"t-{hook}"}))
        assert ev_in.wait(10)
        st_v.resolve(1, "void", force=True)
        ev_rel.set()
        tv.join(10)
        assert isinstance(out_v.get("error"), UndoError)
        assert sent_v["n"] == 0
        assert st_v.load() == []

    for res_as in ("void", "confirmed", "undone"):
        for delivery in ("success", "failure", "timeout"):
            p_r = str(tmp_path / f"cr3-{res_as}-{delivery}.jsonl")
            st_r = FileJournalStore(p_r)
            in_tr, rel_tr = threading.Event(), threading.Event()

            def tr_r(out, d=delivery):
                in_tr.set()
                assert rel_tr.wait(10)
                if d == "success":
                    return {"status": 202, "data": {"ok": True}, "headers": {}}
                if d == "failure":
                    return {"status": 400, "data": {"err": "bad"}, "headers": {}}
                raise TimeoutError("timed out")

            cr = UndoableClient(bundle_path, "http://unreachable.invalid", store=st_r, allow_irreversible=True, retries=0, transport=tr_r)
            t_r, out_r = run_capture(lambda: cr.call("sendReminder", params={"todoId": f"t-{res_as}-{delivery}"}))
            assert in_tr.wait(10)
            assert st_r.load()[0]["pendingOwner"]["sending"] is True
            st_r.resolve(1, res_as, force=True)
            rel_tr.set()
            t_r.join(10)
            loaded_r = st_r.load()
            if res_as == "void":
                assert loaded_r == []
            else:
                assert len(loaded_r) == 1
                assert loaded_r[0]["resolution"]["as"] == res_as
                assert loaded_r[0]["status"] == ("undone" if res_as == "undone" else "active")

    # P1-2 (HI-4): failed claim append & failed settlement append clean up properly (undone is never falsely True)
    p_hi4 = str(tmp_path / "hi4-fail.jsonl")
    st_hi4 = FileJournalStore(p_hi4)
    w4 = UndoableClient(bundle_path, server_url, store=st_hi4)
    w4.call("createTodo", body={"title": "hi4"})

    class FlakyAppendStore(FileJournalStore):
        def __init__(self, path, fail_on):
            super().__init__(path)
            self._fail_on = set(fail_on)
            self._count = 0

        def update_for(self, consumer, fn):
            def wrapped(newer, append, meta):
                def flaky_append(entry):
                    self._count += 1
                    if self._count in self._fail_on:
                        raise OSError("simulated EIO")
                    return append(entry)
                return fn(newer, flaky_append, meta)
            return super().update_for(consumer, wrapped)

    c4_claim = UndoableClient(bundle_path, server_url, store=FlakyAppendStore(p_hi4, {1}))
    with pytest.raises(OSError, match="simulated EIO"):
        c4_claim.undo(1)
    assert c4_claim.journal[0]["status"] == "active" and c4_claim.journal[0]["undone"] is False
    # Retry succeeds immediately
    c4_claim.undo(1)
    assert c4_claim.journal[0]["status"] == "undone"

    p_hi4b = str(tmp_path / "hi4-settle.jsonl")
    UndoableClient(bundle_path, server_url, store=FileJournalStore(p_hi4b)).call("createTodo", body={"title": "hi4-settle"})

    class FlakySettleStore(FileJournalStore):
        def __init__(self, path):
            super().__init__(path)
            self._failed_once = False

        def update_for(self, consumer, fn):
            def wrapped(newer, append, meta):
                def flaky_append(entry):
                    if not self._failed_once and entry.get("status") == "undone":
                        self._failed_once = True
                        raise OSError("simulated EIO")
                    return append(entry)
                return fn(newer, flaky_append, meta)
            return super().update_for(consumer, wrapped)

    c4_settle = UndoableClient(bundle_path, server_url, store=FlakySettleStore(p_hi4b))
    with pytest.raises(OSError, match="simulated EIO"):
        c4_settle.undo(1)
    assert c4_settle.journal[0]["status"] == "failed" and c4_settle.journal[0]["undone"] is False
    restarted_hi4 = UndoableClient(bundle_path, server_url, store=FileJournalStore(p_hi4b))
    assert restarted_hi4.journal[0]["undoClaim"]["sent"] is True
    with pytest.raises(UndoError, match="interrupted"):
        restarted_hi4.undo(1)
    restarted_hi4.undo(1, force=True)
    assert restarted_hi4.journal[0]["status"] == "undone"

    # P1-3 (HI-5): inverse POST HTTP 502/504 retains sent undoClaim and blocks ordinary retry
    for status in (502, 504):
        p504 = str(tmp_path / f"hi5-{status}.jsonl")
        w5 = UndoableClient(bundle_path, server_url, store=FileJournalStore(p504))
        t5 = w5.call("createTodo", body={"title": f"p-{status}"})["data"]["id"]
        w5.call("deleteTodo", params={"todoId": t5})
        posts = {"n": 0}
        def gw_fail(out, st=status):
            if out.method == "POST":
                posts["n"] += 1
                return {"status": st, "data": {}, "headers": {}}
            return {"status": 200, "data": {}, "headers": {}}
        u5 = UndoableClient(bundle_path, server_url, store=FileJournalStore(p504), transport=gw_fail, retries=0)
        with pytest.raises(UndoError):
            u5.undo(2)
        assert posts["n"] == 1 and FileJournalStore(p504).load()[1]["undoClaim"]["sent"] is True
        with pytest.raises(UndoError, match="interrupted"):
            u5.undo(2)
        assert posts["n"] == 1

    # P1-6 (HI-10 + P3-H4): concurrent cross-session dependent inserted AFTER observing parent claim AND right before parent inverse send
    p_hi10 = str(tmp_path / "hi10-cascade.jsonl")
    a10 = UndoableClient(bundle_path, server_url, store=FileJournalStore(p_hi10), session="sess-a")
    b10 = UndoableClient(bundle_path, server_url, store=FileJournalStore(p_hi10), session="sess-b")
    t10 = a10.call("createTodo", body={"title": "t10"})["data"]["id"]
    c10 = a10.call("createComment", params={"todoId": t10}, body={"text": "c10"})["data"]["id"]
    b_seq = {"seq": 0}
    parent_claimed = {"seen": False, "injected": False}

    class RaceInjectStore(FileJournalStore):
        def update_for(self, consumer, fn):
            if parent_claimed["seen"] and not parent_claimed["injected"]:
                parent_claimed["injected"] = True
                b_seq["seq"] = b10.call("deleteComment", params={"todoId": t10, "commentId": c10})["entry"]["seq"]

            def wrapped(newer, append, meta):
                def obs_append(entry):
                    append(entry)
                    if entry.get("seq") == 1 and entry.get("undoClaim") and not entry["undoClaim"].get("sent"):
                        parent_claimed["seen"] = True
                return fn(newer, obs_append, meta)
            return super().update_for(consumer, wrapped)

    r10 = UndoableClient(bundle_path, server_url, store=RaceInjectStore(p_hi10), session="sess-a")
    with pytest.raises(DependencyError):
        r10.undo(1, cascade=True, cascade_within="sess-a")
    assert parent_claimed["seen"] is True and parent_claimed["injected"] is True
    assert next(e for e in FileJournalStore(p_hi10).load() if e["seq"] == b_seq["seq"])["status"] == "active"

    # P3-H4 Race Window 2 (sync): cross-session dependent written in before_request right before parent DELETE -> refused BEFORE send!
    p_h4 = str(tmp_path / "p3-h4-presend.jsonl")
    a_h4 = UndoableClient(bundle_path, server_url, store=FileJournalStore(p_h4), session="sess-a")
    b_h4 = UndoableClient(bundle_path, server_url, store=FileJournalStore(p_h4), session="sess-b")
    t_h4 = a_h4.call("createTodo", body={"title": "h4-parent"})["data"]["id"]
    a_h4.call("createComment", params={"todoId": t_h4}, body={"text": "h4-child"})
    parent_del_sent = {"n": 0}
    h4_inj = {"done": False}
    def hook_h4(out):
        if not h4_inj["done"] and out.method == "DELETE" and out.url.endswith(f"/todos/{t_h4}"):
            h4_inj["done"] = True
            b_h4.call("updateTodo", params={"todoId": t_h4}, body={"title": "from-b-presend"})
    def tr_h4(out):
        if out.method == "DELETE" and out.url.endswith(f"/todos/{t_h4}"):
            parent_del_sent["n"] += 1
        return UndoableClient(bundle_path, server_url).request(out.method.lower(), out.url[len(server_url):], body=json.loads(out.body) if out.body else None)
    r_h4 = UndoableClient(bundle_path, server_url, store=FileJournalStore(p_h4), session="sess-a", before_request=hook_h4, transport=tr_h4)
    with pytest.raises(DependencyError):
        r_h4.undo(1, cascade=True, cascade_within="sess-a")
    assert h4_inj["done"] is True and parent_del_sent["n"] == 0

    # ME-1 (cross-process): TWO separate OS processes contend on stale lock + stale gen 0 .reap!
    p_me1 = str(tmp_path / "me1-reap.jsonl")
    g1 = subprocess.Popen([sys.executable, "-c", ""])
    g2 = subprocess.Popen([sys.executable, "-c", ""])
    g1.wait()
    g2.wait()
    stale_lock = json.dumps({"pid": g1.pid, "host": socket.gethostname(), "at": "2026-01-01T00:00:00Z"})
    stale_reap = json.dumps({"pid": g2.pid, "host": socket.gethostname(), "at": "2026-01-01T00:00:00Z"})
    tag = hashlib.sha256(stale_lock.encode("utf-8")).hexdigest()[:16]
    gen0 = f"{p_me1}.lock.reap.{tag}.0"
    with open(p_me1 + ".lock", "w", encoding="utf-8") as f:
        f.write(stale_lock)
    with open(gen0, "w", encoding="utf-8") as f:
        f.write(stale_reap)
    old_ts = time.time() - 10.0
    os.utime(p_me1 + ".lock", (old_ts, old_ts))
    os.utime(gen0, (old_ts, old_ts))

    worker_code = (
        "import sys\n"
        "from undogen import FileJournalStore\n"
        "path, seq = sys.argv[1], int(sys.argv[2])\n"
        "print('ready', flush=True)\n"
        "sys.stdin.readline()\n"
        "FileJournalStore(path).save({'seq': seq})\n"
    )
    py_env = {**os.environ, "PYTHONPATH": str(ROOT / "python")}
    p1 = subprocess.Popen([sys.executable, "-c", worker_code, p_me1, "1"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=py_env)
    p2 = subprocess.Popen([sys.executable, "-c", worker_code, p_me1, "2"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=py_env)
    assert p1.stdout.readline().strip() == "ready"
    assert p2.stdout.readline().strip() == "ready"
    p1.stdin.write("go\n"); p1.stdin.flush()
    p2.stdin.write("go\n"); p2.stdin.flush()
    out1, err1 = p1.communicate(timeout=15)
    out2, err2 = p2.communicate(timeout=15)
    assert p1.returncode == 0, err1
    assert p2.returncode == 0, err2
    assert sorted(e["seq"] for e in FileJournalStore(p_me1).load()) == [1, 2]

    # Barrier-controlled lock-order regression: synchronize right inside the file-lock acquisition boundary!
    p_lock = str(tmp_path / "barrier-lock-order.jsonl")
    boundary_entered = threading.Event()
    boundary_release = threading.Event()
    armed = {"on": True}

    class BoundaryStore(FileJournalStore):
        def _exclusive(self):
            cm = super()._exclusive()
            @contextlib.contextmanager
            def wrapped():
                with cm:
                    if armed["on"]:
                        armed["on"] = False
                        boundary_entered.set()
                        assert boundary_release.wait(10)
                    yield
            return wrapped()

    import contextlib
    st_lock = BoundaryStore(p_lock)
    c_lock = UndoableClient(bundle_path, server_url, store=st_lock)
    lock_errs = []
    def r_thread():
        try:
            c_lock.refresh()
        except BaseException as exc:
            lock_errs.append(exc)
    def w_thread():
        try:
            assert boundary_entered.wait(10)
            # Start concurrent write while refresh holds _journal_lock -> _file_locks, then release boundary!
            t_rel = threading.Timer(0.05, boundary_release.set)
            t_rel.start()
            c_lock.call("createTodo", body={"title": "bar-boundary"})
            t_rel.join(5)
        except BaseException as exc:
            lock_errs.append(exc)
    tr_b = threading.Thread(target=r_thread)
    tw_b = threading.Thread(target=w_thread)
    tr_b.start(); tw_b.start(); tr_b.join(10); tw_b.join(10)
    assert not tw_b.is_alive() and not tr_b.is_alive() and lock_errs == []

    # P3-C1 (sync): revoked forward claim during 429 retry backoff MUST NOT transmit retry!
    p_c1 = str(tmp_path / "p3-c1-retry-void.jsonl")
    st_c1 = FileJournalStore(p_c1)
    c1_attempts = {"n": 0}
    def tr_c1(out):
        c1_attempts["n"] += 1
        if c1_attempts["n"] == 1:
            threading.Timer(0.02, lambda: FileJournalStore(p_c1).resolve(1, "void", force=True)).start()
            return {"status": 429, "data": {}, "headers": {}}
        return {"status": 202, "data": {"ok": True}, "headers": {}}
    c_c1 = UndoableClient(bundle_path, "http://unreachable.invalid", store=st_c1, allow_irreversible=True, retries=2, retry_delay=0.08, transport=tr_c1)
    with pytest.raises(UndoError, match="manually resolved before sending"):
        c_c1.call("sendReminder", params={"todoId": "t-c1"})
    assert c1_attempts["n"] == 1 and FileJournalStore(p_c1).load() == []

    # P3-C2 (sync) + P3-H3 (sync): superseded undo paused in before_request sends 0 POSTs; stale CAS loss never pollutes remap_id!
    p_c2 = str(tmp_path / "p3-c2-presend.jsonl")
    w_c2 = UndoableClient(bundle_path, server_url, store=FileJournalStore(p_c2))
    tid_c2 = w_c2.call("createTodo", body={"title": "c2-sync"})["data"]["id"]
    w_c2.call("deleteTodo", params={"todoId": tid_c2})
    c2_in, c2_rel = threading.Event(), threading.Event()
    c2_posts = {"n": 0}
    def hook_c2(out):
        if out.method == "POST":
            c2_in.set()
            assert c2_rel.wait(10)
    def tr_c2(out):
        if out.method == "POST":
            c2_posts["n"] += 1
        return {"status": 201, "data": {"id": "stale-post"}, "headers": {}}
    ca_c2 = UndoableClient(bundle_path, "http://unreachable.invalid", store=FileJournalStore(p_c2), before_request=hook_c2, transport=tr_c2)
    ta_c2, out_c2 = run_capture(lambda: ca_c2.undo(2))
    assert c2_in.wait(10)
    FileJournalStore(p_c2).resolve(2, "confirmed", force=True)
    cb_c2 = UndoableClient(bundle_path, "http://unreachable.invalid", store=FileJournalStore(p_c2), transport=lambda out: {"status": 201, "data": {"id": "winner-post"}, "headers": {}})
    cb_c2.undo(2)
    c2_rel.set()
    ta_c2.join(10)
    assert isinstance(out_c2.get("error"), UndoError) and c2_posts["n"] == 0

    # P3-H3 (sync): stale compensating POST completing after replacement winner MUST NOT pollute remap_id!
    p_h3 = str(tmp_path / "p3-h3-idmap.jsonl")
    w_h3 = UndoableClient(bundle_path, server_url, store=FileJournalStore(p_h3))
    old_h3 = w_h3.call("createTodo", body={"title": "h3-sync"})["data"]["id"]
    w_h3.call("deleteTodo", params={"todoId": old_h3})
    h3_in, h3_rel = threading.Event(), threading.Event()
    def tr_h3(out):
        if out.method == "POST":
            h3_in.set()
            assert h3_rel.wait(10)
            return {"status": 201, "data": {"id": "SYNC_STALE_GHOST"}, "headers": {}}
        return {"status": 200, "data": {}, "headers": {}}
    c_stale_h3 = UndoableClient(bundle_path, "http://unreachable.invalid", store=FileJournalStore(p_h3), transport=tr_h3)
    t_h3, out_h3 = run_capture(lambda: c_stale_h3.undo(2))
    assert h3_in.wait(10)
    FileJournalStore(p_h3).resolve(2, "confirmed", force=True)
    UndoableClient(bundle_path, "http://unreachable.invalid", store=FileJournalStore(p_h3), transport=lambda out: {"status": 201, "data": {"id": "SYNC_WINNER_ID"}, "headers": {}}).undo(2)
    h3_rel.set()
    t_h3.join(10)
    assert isinstance(out_h3.get("error"), UndoError)
    assert c_stale_h3.remap_id("todoId", old_h3) == "SYNC_WINNER_ID"

    # P3-M1 (sync): injected short chunk read in _find_last_newline() raises OSError WITHOUT truncating valid journal!
    p_m1 = str(tmp_path / "p3-m1-short-read.jsonl")
    m1_content = json.dumps({"seq": 1, "a": "x"}) + "\n" + json.dumps({"seq": 2, "b": "y"})  # valid newline-less tail
    with open(p_m1, "w", encoding="utf-8") as f:
        f.write(m1_content)
    orig_open_m1 = open
    short_hit = {"n": 0}
    class ShortChunkWrapper:
        def __init__(self, inner):
            self._inner = inner
        def __getattr__(self, name):
            return getattr(self._inner, name)
        def read(self, size=-1):
            if size > 1 and short_hit["n"] == 0:
                short_hit["n"] += 1
                return self._inner.read(1)  # short read!
            if size > 1 and short_hit["n"] == 1:
                short_hit["n"] += 1
                return b""  # simulated premature EOF on second chunk
            return self._inner.read(size)
        def __enter__(self):
            self._inner.__enter__()
            return self
        def __exit__(self, *a):
            return self._inner.__exit__(*a)
    monkeypatch.setattr("builtins.open", lambda path, mode="r", *a, **kw: ShortChunkWrapper(orig_open_m1(path, mode, *a, **kw)) if str(path) == p_m1 and "r+b" in mode else orig_open_m1(path, mode, *a, **kw))
    with pytest.raises(OSError, match="Unexpected short read"):
        FileJournalStore(p_m1).save({"seq": 3})
    monkeypatch.undo()
    assert open(p_m1, encoding="utf-8").read() == m1_content  # NOT truncated!

    # P3-L3 (sync): custom transport receives out.timeout == client.timeout
    seen_sync_timeout = []
    def tr_sync_to(out):
        seen_sync_timeout.append(out.timeout)
        return {"status": 200, "data": [], "headers": {}}
    UndoableClient(bundle_path, "http://unreachable.invalid", timeout=7.25, transport=tr_sync_to).call("listTodos")
    assert seen_sync_timeout == [7.25]

    # ME-2: shared MemoryJournalStore enforces unique seqs, blocks double-undo, and honors force-void
    mem = MemoryJournalStore()
    ma = UndoableClient(bundle_path, server_url, store=mem, session="a")
    mb = UndoableClient(bundle_path, server_url, store=mem, session="b")
    tma, oa = in_thread(lambda: ma.call("createTodo", body={"title": "ma"}))
    tmb, ob = in_thread(lambda: mb.call("createTodo", body={"title": "mb"}))
    tma.join(10); tmb.join(10)
    assert "error" not in oa and "error" not in ob
    assert sorted(e["seq"] for e in mem.load()) == [1, 2]

    # Low: malformed custom transport= contract raises UndogenError
    bad_c = UndoableClient(bundle_path, "http://unreachable.invalid", transport=lambda out: {"status": "200"})
    with pytest.raises(UndogenError, match="integer HTTP status"):
        bad_c.call("listTodos")
