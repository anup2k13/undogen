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
