"""Replays that overlap or were cut off, and one live session per journal file (shared with the TypeScript runtime)."""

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
    JournalInUseError,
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

    store.release()  # the agent restarts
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


# -- one live session per journal file ----------------------------------------------


def test_a_second_session_cannot_write_to_a_journal_in_use(bundle_path, server_url, tmp_path):
    path = str(tmp_path / "shared.jsonl")
    first_store = FileJournalStore(path)
    first = UndoableClient(bundle_path, server_url, store=first_store)
    first.call("createTodo", body={"title": "first"})

    second = UndoableClient(bundle_path, server_url, store=FileJournalStore(path))
    with pytest.raises(JournalInUseError, match="give each agent its own journal") as info:
        second.call("createTodo", body={"title": "second"})
    assert info.value.holder["session"] == first.session and info.value.holder["pid"] == os.getpid()
    assert "second" not in [t["title"] for t in get(f"{server_url}/todos")[1]]
    assert second.call("listTodos")["status"] == 200  # reads don't write to the journal

    # Undoing from another process doesn't need the journal to be free.
    UndoableClient(bundle_path, server_url, store=FileJournalStore(path)).undo(1)

    first_store.release()
    assert not os.path.exists(path + ".lock")
    assert second.call("createTodo", body={"title": "second"})["entry"]["seq"] == 2


def test_a_lock_left_by_a_process_that_is_gone_is_taken_over(bundle_path, server_url, tmp_path):
    path = str(tmp_path / "stale.jsonl")
    gone = subprocess.Popen([sys.executable, "-c", ""])
    gone.wait()
    with open(path + ".lock", "w") as f:
        json.dump({"pid": gone.pid, "host": socket.gethostname(), "session": "crashed", "at": "2026-01-01T00:00:00Z"}, f)
    store = FileJournalStore(path)
    UndoableClient(bundle_path, server_url, store=store, session="next").call("createTodo", body={"title": "after a crash"})
    with open(path + ".lock") as f:
        assert json.load(f)["session"] == "next"
    store.release()


def test_the_lock_is_released_when_the_process_exits(tmp_path):
    path = str(tmp_path / "exit.jsonl")
    code = f"from undogen import FileJournalStore; import os; FileJournalStore({path!r}).claim('child'); print(os.path.exists({path + '.lock'!r}))"
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True)
    assert out.stdout.strip() == "True"
    assert not os.path.exists(path + ".lock")


def test_typescript_and_python_sessions_respect_each_others_lock(tmp_path):
    path = str(tmp_path / "mixed.jsonl")
    script = tmp_path / "hold.mts"
    script.write_text(
        f"import {{ FileJournalStore }} from {json.dumps(str(ROOT / 'src/index.ts'))};\n"
        f"const store = new FileJournalStore({json.dumps(path)});\n"
        "if (process.argv[2] === 'hold') {\n"
        "  await store.claim('ts-agent');\n"
        "  console.log('ready');\n"
        "  process.stdin.resume();\n"
        "  process.stdin.on('end', () => process.exit(0));\n"
        "} else {\n"
        "  try { await store.claim('ts-agent'); console.log('claimed'); } catch (e) { console.log((e as Error).name); }\n"
        "}\n"
    )
    # TypeScript holds it: Python is refused, then may write once TypeScript exits.
    ts = subprocess.Popen([str(TSX), str(script), "hold"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, cwd=ROOT)
    try:
        assert ts.stdout.readline().strip() == "ready"
        with pytest.raises(JournalInUseError, match="in use by session ts-agent"):
            FileJournalStore(path).claim("py-agent")
    finally:
        ts.stdin.close()
        ts.wait(10)
    py = FileJournalStore(path)
    py.claim("py-agent")
    # Python holds it: TypeScript is refused.
    out = subprocess.run([str(TSX), str(script), "try"], capture_output=True, text=True, cwd=ROOT)
    assert out.stdout.strip() == "JournalInUseError"
    py.release()
    out = subprocess.run([str(TSX), str(script), "try"], capture_output=True, text=True, cwd=ROOT)
    assert out.stdout.strip() == "claimed"
