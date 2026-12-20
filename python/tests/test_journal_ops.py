"""Tests for dry-run undo planning, unresolved entry reconciliation, safe pruning, and CLI hardening."""
from __future__ import annotations

import json
import subprocess
import sys
import time
from datetime import datetime, timezone

import pytest

from undogen import (
    FileJournalStore,
    MemoryJournalStore,
    UndoError,
    UndoableClient,
    live_entries,
    parse_duration_seconds,
)
from undogen.__main__ import main

from .conftest import ROOT, TSX, get, todo_server


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def _recording_transport(real_base_url: str, seen: list):
    """Forward requests to real_base_url while recording every method+path."""
    import urllib.error
    import urllib.request

    def send(out):
        seen.append((out.method, out.url))
        req = urllib.request.Request(out.url, data=out.body, headers=out.headers, method=out.method)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                raw = resp.read()
                return {
                    "status": resp.status,
                    "data": json.loads(raw) if raw else None,
                    "headers": dict(resp.headers.items()),
                }
        except urllib.error.HTTPError as err:
            raw = err.read()
            return {
                "status": err.code,
                "data": json.loads(raw) if raw else None,
                "headers": dict(err.headers.items()) if err.headers else {},
            }

    return send


def test_plan_undo_statuses_and_strictly_read_only(bundle_path, tmp_path):
    with todo_server() as url:
        jpath = str(tmp_path / "plan.jsonl")
        store = FileJournalStore(jpath)
        c = UndoableClient(bundle_path, url, store=store, allow_irreversible=True)

        # #1 create, #2 update, #3 second update on same todo
        t1 = c.call("createTodo", body={"title": "v0", "tags": ["a"]})["data"]["id"]
        c.call("updateTodo", params={"todoId": t1}, body={"title": "v1"})
        c.call("updateTodo", params={"todoId": t1}, body={"title": "v2"})
        # #4 irreversible (no inverse)
        c.call("sendReminder", params={"todoId": t1})
        # #5 create + undo -> already-undone
        t2 = c.call("createTodo", body={"title": "temp"})["data"]["id"]
        c.undo(5)

        # #6 pending, #7 unknown synthetic entries
        store.save({
            "seq": 6, "session": c.session, "at": _iso(time.time()), "operationId": "sendReminder",
            "request": {"operationId": "sendReminder", "method": "post", "path": f"/todos/{t1}/remind", "params": {"todoId": t1}},
            "response": {"status": 0, "data": None, "headers": {}},
            "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
            "inverse": None, "inverseError": "still running", "fingerprint": "fp-pending",
            "outcome": "pending", "status": "active", "undone": False,
        })
        store.save({
            "seq": 7, "session": c.session, "at": _iso(time.time()), "operationId": "sendReminder",
            "request": {"operationId": "sendReminder", "method": "post", "path": f"/todos/{t1}/remind", "params": {"todoId": t1}},
            "response": {"status": 0, "data": None, "headers": {}},
            "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
            "inverse": None, "inverseError": "timed out", "fingerprint": "fp-unknown",
            "outcome": "unknown", "status": "active", "undone": False,
        })

        before_bytes = open(jpath, "rb").read()
        seen = []
        planner = UndoableClient(bundle_path, url, store=FileJournalStore(jpath), transport=_recording_transport(url, seen))

        # Missing explicit seq
        miss = planner.plan_undo(999)
        assert miss["ok"] is False and miss["blocked"] == 1
        assert miss["steps"][0]["status"] == "missing" and miss["steps"][0]["willRun"] is False

        # Already undone
        au = planner.plan_undo(5)
        assert au["ok"] is True and au["steps"][0]["status"] == "already-undone" and au["steps"][0]["willRun"] is False

        # No inverse
        ni = planner.plan_undo(4)
        assert ni["ok"] is False and ni["blocked"] == 1 and ni["steps"][0]["status"] == "no-inverse"

        # Cut-off pending & unknown
        for seq in (6, 7):
            co = planner.plan_undo(seq)
            assert co["ok"] is False and co["blocked"] == 1 and co["steps"][0]["status"] == "cut-off"

        # Blocked by dependents when cascade=False
        bd = planner.plan_undo(1, cascade=False)
        assert bd["ok"] is False and bd["blocked"] == 1
        assert bd["steps"][0]["status"] == "blocked-by-dependents"
        assert {d["seq"] for d in bd["steps"][0]["dependents"]} == {2, 3}

        # Cascade newest-first with overlay simulation (create -> update -> update succeeds cleanly!)
        cas = planner.plan_undo(1, cascade=True)
        assert cas["ok"] is True and cas["ready"] == 3 and cas["blocked"] == 0
        assert [s["seq"] for s in cas["steps"]] == [3, 2, 1]
        assert [s.get("cascade", False) for s in cas["steps"]] == [True, True, False]
        assert all(s["willRun"] is True for s in cas["steps"])

        # plan_undo_all plans cleanly across all entries, reporting cut-off & no-inverse
        pall = planner.plan_undo_all()
        by_seq = {s["seq"]: s for s in pall["steps"]}
        assert by_seq[1]["status"] == "ready"
        assert by_seq[2]["status"] == "ready"
        assert by_seq[3]["status"] == "ready"
        assert by_seq[4]["status"] == "no-inverse"
        assert by_seq[6]["status"] == "cut-off"
        assert by_seq[7]["status"] == "cut-off"
        assert pall["ok"] is False and pall["ready"] == 3 and pall["blocked"] == 3

        # Zero mutating HTTP calls and zero journal writes
        assert all(m == "GET" for m, _ in seen), f"unexpected non-GET call: {seen}"
        assert open(jpath, "rb").read() == before_bytes


def test_plan_undo_conflict_force_and_noop(bundle_path, tmp_path):
    with todo_server() as url:
        jpath = str(tmp_path / "conflict.jsonl")
        a = UndoableClient(bundle_path, url, store=FileJournalStore(jpath))
        t1 = a.call("createTodo", body={"title": "v0", "done": False})["data"]["id"]
        a.call("updateTodo", params={"todoId": t1}, body={"title": "v1"})

        # External edit touches an unrelated field (done) -> update #2 is ready, create #1 conflicts after overlay!
        b = UndoableClient(bundle_path, url)
        b.call("updateTodo", params={"todoId": t1}, body={"done": True})

        seen = []
        planner = UndoableClient(bundle_path, url, store=FileJournalStore(jpath), transport=_recording_transport(url, seen))
        cas = planner.plan_undo(1, cascade=True)
        assert [s["seq"] for s in cas["steps"]] == [2, 1]
        assert cas["steps"][0]["status"] == "ready"
        assert cas["steps"][1]["status"] == "conflict"
        assert cas["steps"][1]["conflicts"][0]["field"] == "done"
        assert cas["ok"] is False

        # --force turns conflict into ready with warning
        forced = planner.plan_undo(1, cascade=True, force=True)
        assert forced["ok"] is True and forced["ready"] == 2
        assert forced["steps"][1]["conflicts"][0]["field"] == "done"
        assert forced["steps"][1]["warnings"] == ["--force would overwrite 1 conflict(s)"]

        # Already-deleted resource on DELETE inverse -> noop
        t2 = a.call("createTodo", body={"title": "gone"})["data"]["id"]
        b.call("deleteTodo", params={"todoId": t2})
        noop = planner.plan_undo(3)
        assert noop["ok"] is True and noop["noop"] == 1
        assert noop["steps"][0]["status"] == "noop" and noop["steps"][0]["willRun"] is False
        assert "already gone" in noop["steps"][0]["warnings"][0]

        # Cross-session cascade refusal in plan_undo_all(session=..., cascade=True)
        cross = UndoableClient(bundle_path, url, store=FileJournalStore(jpath), session="other")
        cross.call("updateTodo", params={"todoId": t1}, body={"title": "other-session"})
        scoped = planner.plan_undo_all(session=a.session, cascade=True)
        by_seq = {s["seq"]: s for s in scoped["steps"]}
        assert by_seq[1]["status"] == "blocked-by-dependents"
        assert any(d["session"] == "other" for d in by_seq[1]["dependents"])

        assert all(m == "GET" for m, _ in seen)


def test_plan_undo_default_empty_and_noop_flag():
    bundle = {
        "format": "undogen-bundle/1",
        "operations": [{"id": "ping", "method": "post", "path": "/ping"}],
        "plans": [{"operationId": "ping", "reversibility": "reversible", "strategy": "no-side-effects", "confidence": "high", "inverse": None}],
    }
    store = MemoryJournalStore()
    c = UndoableClient(bundle, "http://example.invalid", store=store)
    assert c.plan_undo() == {"steps": [], "ok": True, "ready": 0, "noop": 0, "blocked": 0}
    store.save({
        "seq": 1, "session": c.session, "at": _iso(time.time()), "operationId": "ping",
        "request": {"operationId": "ping", "method": "post", "path": "/ping", "params": {}},
        "response": {"status": 200, "data": {}, "headers": {}},
        "plan": {"reversibility": "reversible", "strategy": "no-side-effects", "confidence": "high"},
        "inverse": None, "status": "active", "undone": False,
    })
    planner = UndoableClient(bundle, "http://example.invalid", store=store)
    p = planner.plan_undo(1)
    assert p["ok"] is True and p["noop"] == 1 and p["steps"][0]["status"] == "noop"


def test_resolve_confirmed_void_undone_and_replay_contract(bundle_path, tmp_path):
    from undogen import ReplayBlockedError

    with todo_server() as url:
        jpath = str(tmp_path / "resolve.jsonl")
        store = FileJournalStore(jpath)
        c = UndoableClient(bundle_path, url, store=store, allow_irreversible=True)
        tid = c.call("createTodo", body={"title": "r"})["data"]["id"]

        # Create a pending entry with a real fingerprint by inserting directly
        pending_entry = {
            "seq": 2, "session": c.session, "at": _iso(time.time()), "operationId": "sendReminder",
            "request": {"operationId": "sendReminder", "method": "post", "path": f"/todos/{tid}/remind", "params": {"todoId": tid}},
            "response": {"status": 0, "data": None, "headers": {}},
            "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
            "inverse": None, "inverseError": "started, no result",
            "fingerprint": "fp-test-1", "outcome": "pending", "status": "active", "undone": False,
        }
        store.save(pending_entry)
        c.refresh()

        # Validate errors
        with pytest.raises(ValueError):
            store.resolve(2, "invalid")
        with pytest.raises(ValueError):
            store.resolve(True, "void")  # type: ignore[arg-type]
        with pytest.raises(UndoError, match="No journal entry #99"):
            store.resolve(99, "void")
        with pytest.raises(UndoError, match="not unresolved"):
            store.resolve(1, "confirmed")

        # Confirm #2 -> removes outcome, keeps fingerprint, updates inverseError
        confirmed = c.resolve(2, "confirmed", note="verified in logs")
        assert "outcome" not in confirmed
        assert confirmed["fingerprint"] == "fp-test-1"
        assert confirmed["status"] == "active" and confirmed["undone"] is False
        assert confirmed["resolution"]["as"] == "confirmed"
        assert confirmed["resolution"]["note"] == "verified in logs"
        assert "verified in logs" in confirmed["inverseError"]
        assert c.journal[1]["resolution"]["as"] == "confirmed"

        # Already confirmed -> cannot resolve again
        with pytest.raises(UndoError, match="not unresolved"):
            c.resolve(2, "void")

        # Real cut-off call: resolve void unblocks replay!
        dead_client = UndoableClient(bundle_path, "http://127.0.0.1:1", store=store, allow_irreversible=True, retries=0, timeout=1.0)
        with pytest.raises(Exception):
            dead_client.call("sendReminder", params={"todoId": tid})
        c.refresh()
        cutoff = next(e for e in c.journal if e.get("outcome") == "unknown")
        with pytest.raises(ReplayBlockedError):
            c.call("sendReminder", params={"todoId": tid}, approved=True)

        voided = c.resolve(cutoff["seq"], "void", note="never reached server")
        assert voided["outcome"] == "void"
        assert all(e["seq"] != cutoff["seq"] for e in c.journal)
        assert all(e["seq"] != cutoff["seq"] for e in live_entries(store.load()))
        # Now replay is unblocked!
        res = c.call("sendReminder", params={"todoId": tid}, approved=True)
        assert res["status"] < 300

        # Resolve as undone on another unknown entry
        store.save({**pending_entry, "seq": 10, "outcome": "unknown", "fingerprint": "fp-10"})
        settled = c.resolve(10, "undone", note="reversed manually")
        assert "outcome" not in settled
        assert settled["status"] == "undone" and settled["undone"] is True
        assert settled["resolution"]["as"] == "undone"

        # MemoryJournalStore parity
        mem = MemoryJournalStore()
        mem.save({**pending_entry, "seq": 1, "outcome": "unknown"})
        u = mem.resolve(1, "void", note="mem void")
        assert u["outcome"] == "void" and mem.load() == []

        # wrap (kind="tool") entry works in FileJournalStore.resolve
        wrap_path = str(tmp_path / "wrap.jsonl")
        wstore = FileJournalStore(wrap_path)
        wstore.save({
            "kind": "tool", "seq": 1, "session": "ws", "at": _iso(time.time()), "tool": "send_email",
            "outcome": "unknown", "status": "active", "undone": False, "inverse": None,
            "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
            "fingerprint": "fp-wrap",
        })
        wres = wstore.resolve(1, "confirmed", note="sent once")
        assert wres["kind"] == "tool" and "outcome" not in wres and wres["resolution"]["as"] == "confirmed"


def test_parse_duration_seconds():
    assert parse_duration_seconds("30s") == 30.0
    assert parse_duration_seconds("1.5m") == 90.0
    assert parse_duration_seconds("24H") == 86400.0
    assert parse_duration_seconds("7d") == 604800.0
    assert parse_duration_seconds("2w") == 1209600.0
    for bad in ("", "0s", "-1h", "10", "5x", "abc", "inf s", "nan d", 123):
        with pytest.raises(ValueError):
            parse_duration_seconds(bad)  # type: ignore[arg-type]


def test_prune_safety_invariants_and_filters(tmp_path):
    now = 1_700_000_000.0
    old = _iso(now - 7200)
    recent = _iso(now - 60)

    def make(seq, at, **kw):
        e = {
            "seq": seq, "session": "s", "at": at, "operationId": "op",
            "plan": {"reversibility": "reversible", "strategy": "delete-created", "confidence": "high"},
            "inverse": {"method": "delete", "path": f"/x/{seq}"},
            "status": "undone", "undone": True,
        }
        e.update(kw)
        return e

    jpath = str(tmp_path / "prune.jsonl")
    store = FileJournalStore(jpath)
    entries = [
        # Old undone normal (eligible)
        make(1, old),
        make(2, old),
        # Recent undone normal (eligible, kept by older_than and keep_last)
        make(3, recent),
        # Unparseable timestamp undone normal (kept conservatively with older_than)
        make(4, "not-a-date"),
        # Active undoable (PROTECTED)
        make(5, old, status="active", undone=False),
        # Pending unresolved (PROTECTED even with include_irreversible)
        make(6, old, status="active", undone=False, inverse=None, outcome="pending", fingerprint="fp6",
             plan={"reversibility": "irreversible", "strategy": "none", "confidence": "high"}),
        # Unknown unresolved (PROTECTED even with include_irreversible)
        make(7, old, status="active", undone=False, inverse=None, outcome="unknown", fingerprint="fp7",
             plan={"reversibility": "unknown", "strategy": "none", "confidence": "low"}),
        # Undone with fingerprint (PROTECTED unless include_irreversible=True)
        make(8, old, fingerprint="fp8"),
        # Completed irreversible inverse=None (PROTECTED unless include_irreversible=True)
        make(9, old, status="active", undone=False, inverse=None, fingerprint="fp9",
             plan={"reversibility": "irreversible", "strategy": "none", "confidence": "high"}),
        # Active reversible with inverse=None (PROTECTED even with include_irreversible=True!)
        make(10, old, status="active", undone=False, inverse=None,
             plan={"reversibility": "reversible", "strategy": "delete-created", "confidence": "high"}),
    ]
    for e in entries:
        store.save(e)
    # Append a duplicate version of #1 so before > live count
    store.save({**entries[0], "note": "v2"})

    # dry_run leaves file untouched
    raw_before = open(jpath, "rb").read()
    dry = store.prune(older_than_seconds=3600, keep_last=1, dry_run=True, now=now)
    assert dry["before"] == 11
    assert dry["prunedSeqs"] == [1, 2]
    assert dry["pruned"] == 2
    assert dry["protected"] == 6  # #5,#6,#7,#8,#9,#10
    assert dry["kept"] == 8
    assert open(jpath, "rb").read() == raw_before

    # Apply combined older_than + keep_last (eligible=[1,2,3,4], keep_last=1 keeps 4, older_than keeps 3 -> prunes 1,2)
    res = store.prune(older_than_seconds=3600, keep_last=1, now=now)
    assert res == {"before": 11, "after": 8, "pruned": 2, "kept": 8, "protected": 6, "prunedSeqs": [1, 2]}
    remaining_seqs = [e["seq"] for e in store.load()]
    assert remaining_seqs == [3, 4, 5, 6, 7, 8, 9, 10]

    # include_irreversible=True with keep_last=0 and no older_than prunes #3,#4,#8,#9 but STILL protects #5,#6,#7,#10!
    res2 = store.prune(include_irreversible=True, keep_last=0, now=now)
    assert res2["prunedSeqs"] == [3, 4, 8, 9]
    assert res2["protected"] == 4
    assert [e["seq"] for e in store.load()] == [5, 6, 7, 10]

    # MemoryJournalStore symmetry
    mem = MemoryJournalStore()
    for e in entries[:5]:
        mem.save(e)
    mres = mem.prune(older_than_seconds=3600, keep_last=1, now=now)
    assert mres["prunedSeqs"] == [1, 2]
    assert [e["seq"] for e in mem.load()] == [3, 4, 5]

    # older_than_seconds <= 0 rejected (matches TS olderThanMs <= 0)
    with pytest.raises(ValueError):
        mem.prune(older_than_seconds=0)
    with pytest.raises(ValueError):
        store.prune(older_than_seconds=-1)

    # wrap ToolEntry with top-level reversibility (no nested plan) is eligible under include_irreversible=True
    wrap_path = str(tmp_path / "wrap-prune.jsonl")
    wstore = FileJournalStore(wrap_path)
    wstore.save({
        "kind": "tool", "seq": 1, "session": "ws", "at": old, "tool": "send_email",
        "status": "active", "undone": False, "inverse": None, "reversibility": "irreversible",
    })
    assert wstore.prune(include_irreversible=False, now=now)["pruned"] == 0
    assert wstore.prune(include_irreversible=True, now=now)["prunedSeqs"] == [1]

    # No-op prune(dry_run=False) skips rewriting the file (same inode)
    import os
    noop_path = str(tmp_path / "noop-prune.jsonl")
    nstore = FileJournalStore(noop_path)
    nstore.save(make(5, old, status="active", undone=False))
    ino_before = os.stat(noop_path).st_ino
    assert nstore.prune(dry_run=False, now=now)["pruned"] == 0
    assert os.stat(noop_path).st_ino == ino_before


def test_audit_regressions_overlays_trailing_non_dict_and_void_pending(tmp_path):
    from undogen.client import _apply_plan_overlays

    # Exact RFC 7396 JSON member matching + null deletion + non-object whole-document replacement
    fetched = {"status": 200, "data": {"data": {"attributes": {"user_name": "A", "userName": "B", "extra": "gone"}}}, "headers": {}}
    overlays = [
        (2, {"method": "patch", "path": "/r/1", "contentType": "application/merge-patch+json", "body": {"data": {"attributes": {"userName": None, "extra": None}}}}),
    ]
    sim, unsim = _apply_plan_overlays(fetched, overlays)
    assert unsim == []
    assert sim["data"] == {"data": {"attributes": {"user_name": "A"}}}

    # Whole-document non-object replacement under RFC 7396
    sim_whole, unsim_whole = _apply_plan_overlays(fetched, [(3, {"method": "patch", "path": "/r/1", "contentType": "application/merge-patch+json", "body": ["replaced"]})])
    assert unsim_whole == []
    assert sim_whole["data"] == ["replaced"]

    # Loose-key + nested envelope overlay for standard JSON PATCH (non-merge-patch)
    fetched_loose = {"status": 200, "data": {"data": {"attributes": {"friendly_name": "new"}}}, "headers": {}}
    sim_loose, unsim_loose = _apply_plan_overlays(
        fetched_loose,
        [(4, {"method": "patch", "path": "/r/1", "contentType": "application/json", "body": {"data": {"attributes": {"friendlyName": "old"}}}})],
    )
    assert unsim_loose == []
    assert sim_loose["data"] == {"data": {"attributes": {"friendlyName": "old"}}}

    # _repair_trailing_line truncates non-dict JSON tails (null, 123, [])
    for bad_tail in (b"null", b"123", b"[1,2]"):
        p = tmp_path / f"tail-{bad_tail.decode()}.jsonl"
        p.write_bytes(b'{"seq":1,"status":"active","undone":false}\n' + bad_tail)
        st = FileJournalStore(str(p))
        st.save({"seq": 2, "status": "active", "undone": False})
        assert [e["seq"] for e in st.load()] == [1, 2]

    # _void_pending removes pending entry from in-memory journal if refresh merged it
    mem = MemoryJournalStore()
    bundle = {
        "format": "undogen-bundle/1",
        "operations": [{"id": "op", "method": "post", "path": "/op"}],
        "plans": [{"operationId": "op", "reversibility": "irreversible", "strategy": "none", "confidence": "high", "inverse": None}],
    }
    c = UndoableClient(bundle, "http://example.invalid", store=mem)
    pending = {"seq": 1, "session": c.session, "status": "active", "undone": False, "outcome": "pending"}
    c.journal.append(pending)
    c._void_pending(pending)
    assert c.journal == []
    assert mem.load() == []


def test_cli_dry_run_resolve_prune_and_clean_errors(bundle_path, tmp_path, capsys):
    with todo_server() as url:
        jpath = str(tmp_path / "cli.jsonl")
        store = FileJournalStore(jpath)
        c = UndoableClient(bundle_path, url, store=store)
        t1 = c.call("createTodo", body={"title": "one"})["data"]["id"]
        c.call("updateTodo", params={"todoId": t1}, body={"title": "two"})

        # undo --dry-run --json (ok -> exit 0)
        assert main(["undo", bundle_path, "--base-url", url, "--journal", jpath, "--all", "--dry-run", "--json"]) == 0
        plan = json.loads(capsys.readouterr().out)
        assert plan["ok"] is True and plan["ready"] == 2
        # Confirm server resource still untouched
        assert get(f"{url}/todos/{t1}")[1]["title"] == "two"

        # undo --dry-run human output blocked (exit 1)
        assert main(["undo", bundle_path, "--base-url", url, "--journal", jpath, "--seq", "1", "--dry-run"]) == 1
        assert "blocked-by-dependents" in capsys.readouterr().out

        # Add unresolved entry and test journal --resolve
        store.save({
            "seq": 3, "session": c.session, "at": _iso(time.time() - 86400), "operationId": "sendReminder",
            "request": {"operationId": "sendReminder", "method": "post", "path": f"/todos/{t1}/remind", "params": {"todoId": t1}},
            "response": {"status": 0, "data": None, "headers": {}},
            "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
            "inverse": None, "inverseError": "cut off", "fingerprint": "fp-cli",
            "outcome": "unknown", "status": "active", "undone": False,
        })
        # Validation errors -> exit 2
        assert main(["journal", "--journal", jpath, "--resolve", "0", "--as", "void"]) == 2
        assert main(["journal", "--journal", jpath, "--resolve", "-1", "--as", "void"]) == 2
        assert main(["journal", "--journal", jpath, "--resolve", "3"]) == 2
        assert main(["journal", "--journal", jpath, "--as", "void"]) == 2
        assert main(["journal", "--journal", jpath, "--resolve", "3", "--as", "void", "--compact"]) == 2
        assert main(["journal", "--journal", jpath, "--prune", "--session", c.session]) == 2
        assert main(["journal", "--journal", jpath, "--prune", "--older-than", "bad"]) == 2
        assert main(["journal", "--journal", jpath, "--prune", "--keep-last", "-1"]) == 2
        assert main(["journal", "--journal", jpath, "--dry-run"]) == 2
        capsys.readouterr()

        # Non-unresolved -> exit 1
        assert main(["journal", "--journal", jpath, "--resolve", "1", "--as", "void"]) == 1
        capsys.readouterr()

        # Valid resolve --json -> exit 0
        assert main(["journal", "--journal", jpath, "--resolve", "3", "--as", "void", "--note", "dup", "--json"]) == 0
        resolved = json.loads(capsys.readouterr().out)
        assert resolved["outcome"] == "void" and resolved["resolution"]["note"] == "dup"

        # Undo #2 so we can test --prune --dry-run and real --prune
        assert main(["undo", bundle_path, "--base-url", url, "--journal", jpath, "--seq", "2"]) == 0
        capsys.readouterr()
        assert main(["journal", "--journal", jpath, "--prune", "--dry-run", "--json"]) == 0
        pr_dry = json.loads(capsys.readouterr().out)
        assert pr_dry["prunedSeqs"] == [2]
        assert main(["journal", "--journal", jpath, "--prune"]) == 0
        assert "1 pruned" in capsys.readouterr().out

        # Missing bundle & corrupt journal -> clean exit 2 without traceback (via subprocess)
        missing_proc = subprocess.run(
            [sys.executable, "-m", "undogen", "undo", str(tmp_path / "missing.json"), "--base-url", url, "--journal", jpath],
            capture_output=True, text=True, env={"PYTHONPATH": str(ROOT / "python")},
        )
        assert missing_proc.returncode == 2
        assert "error:" in missing_proc.stderr and "Traceback" not in missing_proc.stderr

        corrupt = tmp_path / "corrupt.jsonl"
        corrupt.write_text("{not valid json\n", encoding="utf-8")
        corrupt_proc = subprocess.run(
            [sys.executable, "-m", "undogen", "journal", "--journal", str(corrupt)],
            capture_output=True, text=True, env={"PYTHONPATH": str(ROOT / "python")},
        )
        assert corrupt_proc.returncode == 2
        assert "error:" in corrupt_proc.stderr and "Traceback" not in corrupt_proc.stderr


def test_cross_runtime_resolved_journal_schema_readable_by_ts(tmp_path):
    """Ensure a journal resolved and pruned by Python loads cleanly in TS FileJournalStore."""
    jpath = str(tmp_path / "interop.jsonl")
    store = FileJournalStore(jpath)
    store.save({
        "seq": 1, "session": "s1", "at": _iso(time.time() - 7200), "operationId": "sendReminder",
        "request": {"operationId": "sendReminder", "method": "post", "path": "/todos/t1/remind", "params": {"todoId": "t1"}},
        "response": {"status": 0, "data": None, "headers": {}},
        "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
        "inverse": None, "inverseError": "cut off", "fingerprint": "fp-interop",
        "outcome": "unknown", "status": "active", "undone": False,
    })
    store.resolve(1, "confirmed", note="checked by py")
    store.save({
        "seq": 2, "session": "s1", "at": _iso(time.time() - 7200), "operationId": "createTodo",
        "request": {"operationId": "createTodo", "method": "post", "path": "/todos", "params": {}},
        "response": {"status": 201, "data": {"id": "t2"}, "headers": {}},
        "plan": {"reversibility": "reversible", "strategy": "delete-created", "confidence": "high"},
        "inverse": {"method": "delete", "path": "/todos/t2", "params": {"todoId": "t2"}, "pathTemplate": "/todos/{todoId}"},
        "status": "undone", "undone": True,
    })
    store.prune(older_than_seconds=3600)

    out = subprocess.run(
        [
            str(TSX),
            "-e",
            f"import('./src/runtime.ts').then(async m => {{ const s = new m.FileJournalStore({json.dumps(jpath)}); console.log(JSON.stringify(await s.load())); }})",
        ],
        cwd=ROOT, capture_output=True, text=True, check=True,
    ).stdout
    ts_entries = json.loads(out)
    assert len(ts_entries) == 1
    assert ts_entries[0]["seq"] == 1
    assert ts_entries[0]["resolution"]["as"] == "confirmed"
    assert ts_entries[0]["resolution"]["note"] == "checked by py"
    assert ts_entries[0]["fingerprint"] == "fp-interop"
    assert "outcome" not in ts_entries[0]


def test_c4_h3_h8_m5_m6_m7_l2_regressions(bundle_path, tmp_path):
    from undogen import ConflictError

    # L2: reject non-ASCII Unicode digits in duration and non-positive seq in resolve()
    with pytest.raises(ValueError):
        parse_duration_seconds("٣٠s")
    mem_l2 = MemoryJournalStore()
    with pytest.raises(ValueError):
        mem_l2.resolve(0, "void")

    # C4 + H3: prune protects idMap entries, persists durable highWaterSeq, and reconciles live clients
    with todo_server() as url:
        p = str(tmp_path / "c4-idmap.jsonl")
        st = FileJournalStore(p)
        c = UndoableClient(bundle_path, url, store=st)
        old_id = c.call("createTodo", body={"title": "keep-map"})["data"]["id"]
        c.call("deleteTodo", params={"todoId": old_id})
        c.undo(2)
        new_id = c.remap_id("todoId", old_id)
        assert new_id != old_id
        assert st.prune()["pruned"] == 0  # #2 has non-empty idMap -> protected!
        restarted = UndoableClient(bundle_path, url, store=FileJournalStore(p))
        restarted.undo(1)
        assert get(f"{url}/todos/{new_id}")[0] == 404

        # H3: durable highWaterSeq after pruning all entries + live client deletion reconciliation
        hwm_path = str(tmp_path / "h3-hwm.jsonl")
        ca = UndoableClient(bundle_path, url, store=FileJournalStore(hwm_path), session="a")
        stale_entry = ca.call("createTodo", body={"title": "first"})["entry"]
        ca.undo(1)
        cb = UndoableClient(bundle_path, url, store=FileJournalStore(hwm_path), session="b")
        assert [e["seq"] for e in cb.journal] == [1]
        assert FileJournalStore(hwm_path).prune()["prunedSeqs"] == [1]
        cb.refresh()
        assert cb.journal == []
        cc = UndoableClient(bundle_path, url, store=FileJournalStore(hwm_path), session="c")
        assert cc.call("createTodo", body={"title": "second"})["entry"]["seq"] == 2
        # Stale entry object rejected when identity differs
        spoof_store = MemoryJournalStore()
        spoof_store.save({**stale_entry, "entryId": "other-id", "session": "other", "at": "2026-02-02T00:00:00Z"})
        spoof_client = UndoableClient(bundle_path, url, store=spoof_store)
        with pytest.raises(UndoError, match="Stale entry reference"):
            spoof_client.undo(stale_entry)

    # H8: JSON Patch field removal persists explicit absence sentinel in live + full journal!
    patch_bundle = {
        "format": "undogen-bundle/1",
        "operations": [
            {"id": "getItem", "method": "get", "path": "/items/{id}"},
            {"id": "patchItem", "method": "patch", "path": "/items/{id}", "requestContentType": "application/json-patch+json"},
        ],
        "plans": [{
            "operationId": "patchItem",
            "reversibility": "reversible",
            "strategy": "restore-snapshot",
            "confidence": "high",
            "capture": {"operationId": "getItem", "method": "get", "path": "/items/{id}", "bindings": {"id": {"from": "params", "key": "id"}}},
            "inverse": {"operationId": "patchItem", "method": "patch", "path": "/items/{id}", "bindings": {"id": {"from": "params", "key": "id"}}, "body": {"from": "before-json-patch"}},
            "check": {"operationId": "getItem", "method": "get", "path": "/items/{id}", "bindings": {"id": {"from": "params", "key": "id"}}},
        }],
    }
    state = {"id": "1", "email": "old@example.com"}
    def patch_transport(out):
        if out.method == "GET":
            return {"status": 200, "data": dict(state), "headers": {}}
        for op in json.loads(out.body):
            k = op["path"].lstrip("/")
            if op["op"] == "remove":
                state.pop(k, None)
            else:
                state[k] = op["value"]
        return {"status": 200, "data": dict(state), "headers": {}}
    h8_path = str(tmp_path / "h8-absent.jsonl")
    h8_c1 = UndoableClient(patch_bundle, "http://mock", store=FileJournalStore(h8_path), transport=patch_transport)
    h8_c1.call("patchItem", params={"id": "1"}, body=[{"op": "remove", "path": "/email"}])
    state["email"] = "restored@example.com"
    with pytest.raises(ConflictError, match="email"):
        h8_c1.undo(1)  # live journal catches it!
    h8_c2 = UndoableClient(patch_bundle, "http://mock", store=FileJournalStore(h8_path), transport=patch_transport)
    with pytest.raises(ConflictError, match="email"):
        h8_c2.undo(1)  # reloaded full journal catches it too!

    # M5 + M6 + M7: fill_path fetch_error -> conflict, failed GET cache, recursive merge-patch, deferred status, force parity
    m_store = MemoryJournalStore()
    m_store.save({
        "seq": 1, "session": "s", "at": "2026-01-01T00:00:00Z", "operationId": "updateTodo",
        "request": {"operationId": "updateTodo", "method": "patch", "path": "/todos/t1", "params": {}},
        "response": {"status": 200, "data": {}, "headers": {}},
        "plan": {"reversibility": "reversible", "strategy": "restore-snapshot", "confidence": "high"},
        "inverse": {"operationId": "updateTodo", "method": "patch", "path": "/todos/t1", "body": {"title": "a"}},
        "check": {"pathTemplate": "/todos/{todoId}", "params": {}, "expected": {"title": "a"}},
        "status": "active", "undone": False,
    })
    m_client = UndoableClient(bundle_path, "http://mock", store=m_store, transport=lambda out: {"status": 200, "data": {}, "headers": {}})
    m5_plan = m_client.plan_undo(1)
    assert m5_plan["ok"] is False and m5_plan["steps"][0]["status"] == "conflict"
    assert "Missing path parameter" in m5_plan["steps"][0]["reason"]

    # Failed GET caching
    err_calls = {"n": 0}
    def err_tr(out):
        err_calls["n"] += 1
        raise ConnectionError("down")
    err_store = MemoryJournalStore()
    for seq in (1, 2):
        err_store.save({
            "seq": seq, "session": "s", "at": "2026-01-01T00:00:00Z", "operationId": "updateTodo",
            "request": {"operationId": "updateTodo", "method": "patch", "path": "/todos/t1", "params": {"todoId": "t1"}},
            "response": {"status": 200, "data": {}, "headers": {}},
            "plan": {"reversibility": "reversible", "strategy": "restore-snapshot", "confidence": "high"},
            "inverse": {"operationId": "updateTodo", "method": "patch", "path": "/todos/t1", "body": {"title": "a"}},
            "check": {"pathTemplate": "/todos/{todoId}", "params": {"todoId": "t1"}, "expected": {"title": "a"}},
            "status": "active", "undone": False,
        })
    err_client = UndoableClient(bundle_path, "http://mock", store=err_store, transport=err_tr, retries=0)
    assert err_client.plan_undo_all()["blocked"] == 2
    assert err_calls["n"] == 1  # failed GET cached!
    assert err_client.plan_undo_all(force=True)["ok"] is True  # M7 force parity!

    # M6 recursive merge-patch (case-insensitive contentType) + M7 deferred status
    from undogen.client import _apply_plan_overlays
    fetched = {"status": 200, "data": {"id": 1, "settings": {"theme": "dark", "enabled": True, "extra": 1}}, "headers": {}}
    sim, unsim = _apply_plan_overlays(fetched, [(2, {"method": "patch", "path": "/x", "contentType": "Application/Merge-Patch+JSON", "body": {"settings": {"theme": "light", "extra": None}}})])
    assert unsim == []
    assert sim["data"] == {"id": 1, "settings": {"theme": "light", "enabled": True}}

    def_store = MemoryJournalStore()
    def_store.save({
        "seq": 1, "session": "s", "at": "2026-01-01T00:00:00Z", "operationId": "updateTodo",
        "request": {"operationId": "updateTodo", "method": "patch", "path": "/todos/t1", "params": {"todoId": "t1"}},
        "response": {"status": 200, "data": {}, "headers": {}},
        "plan": {"reversibility": "reversible", "strategy": "restore-snapshot", "confidence": "high"},
        "inverse": {"operationId": "updateTodo", "method": "patch", "path": "/todos/t1", "body": {"title": "a"}},
        "check": {"pathTemplate": "/todos/{todoId}", "params": {"todoId": "t1"}, "expected": {"title": "old"}},
        "status": "active", "undone": False,
    })
    def_store.save({
        "seq": 2, "session": "s", "at": "2026-01-01T00:00:00Z", "operationId": "deleteTodo",
        "request": {"operationId": "deleteTodo", "method": "delete", "path": "/todos/t1", "params": {"todoId": "t1"}},
        "response": {"status": 204, "data": None, "headers": {}},
        "plan": {"reversibility": "compensable", "strategy": "recreate-from-snapshot", "confidence": "high"},
        "inverse": {"operationId": "createTodo", "method": "post", "path": "/todos/t1", "body": {}},
        "status": "active", "undone": False,
    })
    def_client = UndoableClient(bundle_path, "http://mock", store=def_store, transport=lambda out: {"status": 200, "data": {"id": "t1", "title": "changed"}, "headers": {}})
    def_plan = def_client.plan_undo_all()
    assert def_plan["ok"] is False and def_plan["blocked"] == 1
    assert def_plan["steps"][1]["status"] == "deferred"
    assert def_plan["steps"][1]["conflicts"][0]["field"] == "title"

    # L1 + H12: malformed bundle exits 2 cleanly without traceback; ConflictError redacts secret fields
    bad_bundle = tmp_path / "bad_bundle.json"
    bad_bundle.write_text(json.dumps({"format": "undogen-bundle/1", "operations": [{}], "plans": []}), encoding="utf-8")
    j_ok = tmp_path / "j_ok.jsonl"
    j_ok.write_text("", encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, "-m", "undogen", "undo", str(bad_bundle), "--base-url", "http://127.0.0.1:1", "--journal", str(j_ok)],
        capture_output=True, text=True, env={"PYTHONPATH": str(ROOT / "python")},
    )
    assert proc.returncode == 2 and "Traceback" not in proc.stderr and "error:" in proc.stderr

    ce = ConflictError(
        {"seq": 1, "operationId": "updateCred"},
        [{"field": "credentials.api_key", "expected": "sk_old", "actual": "sk_new"}],
    )
    assert "sk_old" not in str(ce) and "sk_new" not in str(ce)
    assert ce.conflicts[0]["expected"] == "‹hidden›" and ce.conflicts[0]["actual"] == "‹hidden›"


def test_p1_dry_run_invariance_legacy_fp_markers_redaction_and_cli_hygiene(bundle_path, tmp_path):
    import hashlib
    import os
    from undogen import ConflictError, ReplayBlockedError, UndogenError, describe_entry

    # P1-4 (HI-6): Byte-for-byte dry-run invariance on valid newline-less, truncated, and 0o444/0o555 read-only journals
    e1 = {
        "seq": 1, "session": "s1", "at": "2026-01-01T00:00:00Z", "operationId": "createTodo",
        "request": {"operationId": "createTodo", "method": "post", "path": "/todos"},
        "response": {"status": 201, "data": {"id": "t0"}, "headers": {}},
        "plan": {"reversibility": "reversible", "strategy": "delete-created", "confidence": "high"},
        "inverse": {"operationId": "deleteTodo", "method": "delete", "path": "/todos/t0", "params": {"todoId": "t0"}, "pathTemplate": "/todos/{todoId}"},
        "status": "undone", "undone": True,
    }
    e2 = {
        "seq": 2, "session": "s1", "at": "2026-01-01T00:00:01Z", "operationId": "updateTodo",
        "request": {"operationId": "updateTodo", "method": "patch", "path": "/todos/t1", "params": {"todoId": "t1"}},
        "response": {"status": 200, "data": {"id": "t1", "title": "after"}, "headers": {}},
        "plan": {"reversibility": "reversible", "strategy": "restore-snapshot", "confidence": "high"},
        "inverse": {"operationId": "updateTodo", "method": "patch", "path": "/todos/t1", "params": {"todoId": "t1"}, "pathTemplate": "/todos/{todoId}", "body": {"title": "before"}},
        "check": {"pathTemplate": "/todos/{todoId}", "params": {"todoId": "t1"}, "expected": {"title": "after"}},
        "status": "active", "undone": False,
    }
    mock_tr = lambda out: {"status": 200, "data": {"id": "t1", "title": "after"}, "headers": {}}

    # (a) Valid newline-less trailing record
    p_valid = tmp_path / "ro-valid.jsonl"
    raw_valid = json.dumps(e1) + "\n" + json.dumps(e2)  # NO trailing newline
    p_valid.write_text(raw_valid, encoding="utf-8")
    st_valid = FileJournalStore(str(p_valid))
    c_valid = UndoableClient(bundle_path, "http://mock", store=st_valid, transport=mock_tr)
    assert c_valid.plan_undo(2)["ok"] is True
    assert c_valid.plan_undo_all()["ok"] is True
    assert st_valid.prune(dry_run=True)["pruned"] == 1
    assert p_valid.read_text(encoding="utf-8") == raw_valid
    assert not os.path.exists(str(p_valid) + ".lock")

    # (b) Truncated corrupt trailing fragment
    p_trunc = tmp_path / "ro-trunc.jsonl"
    raw_trunc = raw_valid + '\n{"seq":3,"partial'
    p_trunc.write_text(raw_trunc, encoding="utf-8")
    st_trunc = FileJournalStore(str(p_trunc))
    c_trunc = UndoableClient(bundle_path, "http://mock", store=st_trunc, transport=mock_tr)
    assert c_trunc.plan_undo_all()["ok"] is True
    assert st_trunc.prune(dry_run=True)["pruned"] == 1
    assert p_trunc.read_text(encoding="utf-8") == raw_trunc
    assert not os.path.exists(str(p_trunc) + ".lock")

    # (c) 0o444 read-only file inside a 0o555 read-only directory
    ro_dir = tmp_path / "ro-dir-hi6"
    ro_dir.mkdir()
    p_ro = ro_dir / "journal.jsonl"
    p_ro.write_text(raw_valid, encoding="utf-8")
    os.chmod(p_ro, 0o444)
    os.chmod(ro_dir, 0o555)
    try:
        st_ro = FileJournalStore(str(p_ro))
        c_ro = UndoableClient(bundle_path, "http://mock", store=st_ro, transport=mock_tr)
        assert c_ro.plan_undo(2)["ok"] is True
        assert c_ro.plan_undo_all()["ok"] is True
        assert st_ro.prune(dry_run=True)["pruned"] == 1
        assert p_ro.read_text(encoding="utf-8") == raw_valid
        assert not os.path.exists(str(p_ro) + ".lock")
    finally:
        os.chmod(ro_dir, 0o755)
        os.chmod(p_ro, 0o644)

    # P1-5 (HI-7 + ME-10): old TS numeric-key/UTF-16 fingerprint & old Python 10.0 float matched by new Python; formatVersion validation
    uni_bundle = {
        "format": "undogen-bundle/1",
        "operations": [{"id": "chargeCard", "method": "post", "path": "/charge"}],
        "plans": [{"operationId": "chargeCard", "reversibility": "irreversible", "strategy": "none", "confidence": "high", "inverse": None}],
    }
    # Old TS v1 fingerprint sorted numeric keys ("2" before "10")!
    old_ts_str = '{"body":{"2":"b","10":"a","amount":10},"operationId":"chargeCard","params":{},"query":{}}'
    old_ts_fp = hashlib.sha256(old_ts_str.encode("utf-8")).hexdigest()[:32]
    st_ts_min = MemoryJournalStore()
    st_ts_min.save({
        "seq": 1, "session": "old-ts", "at": "2026-01-01T00:00:00Z", "operationId": "chargeCard",
        "request": {"operationId": "chargeCard", "method": "post", "path": "/charge"},  # minimal journal!
        "response": {"status": 200, "data": None, "headers": {}},
        "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
        "inverse": None, "fingerprint": old_ts_fp, "status": "active", "undone": False,
    })
    c_ts_min = UndoableClient(uni_bundle, "http://mock", store=st_ts_min, allow_irreversible=True)
    with pytest.raises(ReplayBlockedError):
        c_ts_min.call("chargeCard", body={"10": "a", "2": "b", "amount": 10})

    # Old Python float 10.0 minimal fingerprint matched when new Python passes int 10!
    old_py_fp = hashlib.sha256(b'{"body":{"amount":10.0},"operationId":"chargeCard","params":{},"query":{}}').hexdigest()[:32]
    st_py_min = MemoryJournalStore()
    st_py_min.save({
        "seq": 1, "session": "old-py", "at": "2026-01-01T00:00:00Z", "operationId": "chargeCard",
        "request": {"operationId": "chargeCard", "method": "post", "path": "/charge"},
        "response": {"status": 200, "data": None, "headers": {}},
        "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
        "inverse": None, "fingerprint": old_py_fp, "status": "active", "undone": False,
    })
    c_py_min = UndoableClient(uni_bundle, "http://mock", store=st_py_min, allow_irreversible=True)
    with pytest.raises(ReplayBlockedError):
        c_py_min.call("chargeCard", body={"amount": 10})

    # ME-10: unsupported future formatVersion rejected cleanly; v1 journal upgrades to formatVersion 2 on prune
    p_v99 = tmp_path / "v99.jsonl"
    p_v99.write_text(json.dumps({"$undogenMeta": True, "formatVersion": 99, "maxSeq": 5}) + "\n", encoding="utf-8")
    with pytest.raises(UndogenError, match="Unsupported journal formatVersion 99"):
        FileJournalStore(str(p_v99)).load()

    p_v1 = tmp_path / "v1-upgrade.jsonl"
    p_v1.write_text(json.dumps({**e1, "seq": 4}) + "\n", encoding="utf-8")
    FileJournalStore(str(p_v1)).prune()
    assert json.loads(p_v1.read_text(encoding="utf-8").strip()) == {"$undogenMeta": True, "formatVersion": 2, "maxSeq": 4}

    # ME-4 + ME-5: independent planner uncertainty, collision-free markers, and diff-mode HTTP 500 rejection
    s_def = MemoryJournalStore()
    s_def.save({**e2, "seq": 1, "check": {"pathTemplate": "/todos/{todoId}", "params": {"todoId": "t1"}, "expected": {"title": "cur"}}})
    s_def.save({
        "seq": 2, "session": "s1", "at": "2026-01-01T00:00:02Z", "operationId": "deleteTodo",
        "request": {"operationId": "deleteTodo", "method": "delete", "path": "/todos/t1", "params": {"todoId": "t1"}},
        "response": {"status": 204, "data": None, "headers": {}},
        "plan": {"reversibility": "compensable", "strategy": "recreate-from-snapshot", "confidence": "high"},
        "inverse": {"operationId": "createTodo", "method": "post", "path": "/todos", "body": {"title": "cur"}},
        "identity": {"param": "todoId", "responseField": "id", "originalId": "t1"},
        "status": "active", "undone": False,
    })
    p_def = UndoableClient(bundle_path, "http://mock", store=s_def, transport=lambda out: {"status": 200, "data": {"id": "t1", "title": "cur"}, "headers": {}}).plan_undo_all()
    assert p_def["steps"][1]["status"] == "deferred" and p_def["steps"][1]["willRun"] is False

    # ME-5: collision-free user objects containing $undogenAbsent / $undogenSha256 + diff-mode HTTP 500 rejection
    patch_bundle = {
        "format": "undogen-bundle/1",
        "operations": [
            {"id": "getDoc", "method": "get", "path": "/docs/{id}"},
            {"id": "patchDoc", "method": "patch", "path": "/docs/{id}", "requestContentType": "application/json-patch+json"},
        ],
        "plans": [{
            "operationId": "patchDoc", "reversibility": "reversible", "strategy": "restore-snapshot", "confidence": "high",
            "capture": {"operationId": "getDoc", "method": "get", "path": "/docs/{id}", "bindings": {"id": {"from": "params", "key": "id"}}},
            "inverse": {"operationId": "patchDoc", "method": "patch", "path": "/docs/{id}", "bindings": {"id": {"from": "params", "key": "id"}}, "body": {"from": "before-json-patch"}},
            "check": {"operationId": "getDoc", "method": "get", "path": "/docs/{id}", "bindings": {"id": {"from": "params", "key": "id"}}},
        }],
    }
    doc_state = {"id": "d1", "exactAbsent": {"$undogenAbsent": True}, "exactHash": {"$undogenSha256": "abc"}, "temp": "gone"}
    fail_500 = {"on": False}
    def doc_tr(out):
        if out.method == "GET":
            if fail_500["on"]:
                return {"status": 500, "data": {"err": "boom"}, "headers": {}}
            return {"status": 200, "data": dict(doc_state), "headers": {}}
        for op in json.loads(out.body):
            k = op["path"].lstrip("/")
            if op["op"] == "remove":
                doc_state.pop(k, None)
            else:
                doc_state[k] = op["value"]
        return {"status": 200, "data": dict(doc_state), "headers": {}}

    p_me5 = str(tmp_path / "me5.jsonl")
    c_m1 = UndoableClient(patch_bundle, "http://mock", store=FileJournalStore(p_me5), transport=doc_tr)
    c_m1.call("patchDoc", params={"id": "d1"}, body=[
        {"op": "replace", "path": "/exactAbsent", "value": {"$undogenAbsent": True}},
        {"op": "replace", "path": "/exactHash", "value": {"$undogenSha256": "abc"}},
        {"op": "remove", "path": "/temp"},
    ])
    c_m2 = UndoableClient(patch_bundle, "http://mock", store=FileJournalStore(p_me5), transport=doc_tr, retries=0)
    fail_500["on"] = True
    with pytest.raises(UndoError):
        c_m2.undo(1)
    fail_500["on"] = False
    del doc_state["exactAbsent"]
    with pytest.raises(ConflictError, match="exactAbsent"):
        c_m2.undo(1)
    doc_state["exactAbsent"] = {"$undogenAbsent": True}
    c_m2.undo(1)
    assert doc_state["temp"] == "gone"

    # P1-8 (HI-9) + Low (malformed journal record & ASCII safe-int CLI validation)
    c1, c2, c3, c4 = "PY_PATH_CANARY_1", "PY_QUERY_CANARY_2", "PY_PW_CANARY_3", "PY_ACTUAL_PW_4"
    sec_entry = {
        "seq": 1, "session": "s1", "at": "2026-01-01T00:00:00Z", "operationId": "updateCred",
        "request": {
            "operationId": "updateCred", "method": "patch",
            "path": f"/users/1/tokens/{c1}?api_key={c2}", "pathTemplate": "/users/{id}/tokens/{api_token}",
            "params": {"id": "1", "api_token": c1}, "query": {"api_key": c2}, "body": {"password": c3},
        },
        "response": {"status": 200, "data": {}, "headers": {}},
        "plan": {"reversibility": "reversible", "strategy": "restore-snapshot", "confidence": "high"},
        "inverse": {
            "operationId": "updateCred", "method": "patch",
            "path": f"/users/1/tokens/{c1}?api_key={c2}", "pathTemplate": "/users/{id}/tokens/{api_token}",
            "params": {"id": "1", "api_token": c1}, "query": {"api_key": c2}, "body": {"password": c3},
        },
        "check": {"pathTemplate": "/users/{id}/tokens/{api_token}", "params": {"id": "1", "api_token": c1}, "expected": {"password": c3}},
        "status": "active", "undone": False,
    }
    p_sec = str(tmp_path / "py-hi9.jsonl")
    FileJournalStore(p_sec).save(sec_entry)
    desc = json.dumps(describe_entry(sec_entry))
    assert c1 not in desc and c2 not in desc
    plan_sec = json.dumps(
        UndoableClient(bundle_path, "http://mock", store=FileJournalStore(p_sec), transport=lambda out: {"status": 200, "data": {"password": c4}, "headers": {}}).plan_undo(1)
    )
    for c in (c1, c2, c3, c4):
        assert c not in plan_sec

    env = {"PYTHONPATH": str(ROOT / "python")}
    j_red = subprocess.run([sys.executable, "-m", "undogen", "journal", "--journal", p_sec, "--json", "--redact"], capture_output=True, text=True, env=env)
    assert j_red.returncode == 0
    for c in (c1, c2, c3):
        assert c not in j_red.stdout

    # Malformed syntactically valid {"seq": 1} record -> exits 2 cleanly with NO KeyError traceback!
    p_bad = tmp_path / "malformed-entry.jsonl"
    p_bad.write_text('{"seq": 1}\n', encoding="utf-8")
    bad_j = subprocess.run([sys.executable, "-m", "undogen", "journal", "--journal", str(p_bad)], capture_output=True, text=True, env=env)
    assert bad_j.returncode == 2 and "Traceback" not in bad_j.stderr and "error:" in bad_j.stderr

    # Non-ASCII digits & out-of-range safe int rejected cleanly with exit 2!
    for bad_num in ("٣", "9007199254740992", "0", "-1"):
        r_num = subprocess.run(
            [sys.executable, "-m", "undogen", "undo", bundle_path, "--base-url", "http://127.0.0.1:1", "--journal", p_sec, "--seq", bad_num],
            capture_output=True, text=True, env=env,
        )
        assert r_num.returncode == 2 and "Traceback" not in r_num.stderr

    # P3-L2: malformed field types (int operationId / int status) exit 2 cleanly with NO AttributeError traceback!
    p_bad_types = tmp_path / "malformed-field-types.jsonl"
    p_bad_types.write_text(
        json.dumps({
            "seq": 1, "status": 200, "operationId": 999, "at": "2026-01-01T00:00:00Z",
            "request": {"method": "post", "path": "/todos"},
            "plan": {"reversibility": "reversible", "strategy": "delete-created"},
        }) + "\n",
        encoding="utf-8",
    )
    bad_t = subprocess.run([sys.executable, "-m", "undogen", "journal", "--journal", str(p_bad_types)], capture_output=True, text=True, env=env)
    assert bad_t.returncode == 2 and "Traceback" not in bad_t.stderr and "error:" in bad_t.stderr

    # P3-M8: incompatible Python CLI flag combinations rejected with exit 2
    bad_u_json = subprocess.run(
        [sys.executable, "-m", "undogen", "undo", bundle_path, "--base-url", "http://127.0.0.1:1", "--journal", p_sec, "--json"],
        capture_output=True, text=True, env=env,
    )
    assert bad_u_json.returncode == 2 and "--json on undo requires --dry-run" in bad_u_json.stderr

    # Pass 3 Python regressions (P3-H1, P3-H6, P3-M2, P3-M3, P3-M4, P3-M7)
    from undogen import ReplayBlockedError
    from undogen.redact import redact_journal_entry

    # P3-H1: stripped legacy minimal entry exceeding exact enumeration (>6 integral slots) fails CLOSED into ReplayBlockedError!
    p_amb = str(tmp_path / "py-p3-h1-amb.jsonl")
    amb_fp = hashlib.sha256(b'{"body":{"a":1,"b":2,"c":3,"d":4,"e":5,"f":6,"g":7},"operationId":"sendReminder","params":{"todoId":"t1"},"query":{}}').hexdigest()[:32]
    with open(p_amb, "w", encoding="utf-8") as f:
        f.write(json.dumps({
            "seq": 1, "session": "old", "at": "2026-01-01T00:00:00Z", "operationId": "sendReminder",
            "request": {"operationId": "sendReminder", "method": "post", "path": "/todos/t1/remind", "params": {"todoId": "t1"}, "query": None, "body": None},
            "response": {"status": 200, "data": None, "headers": {}},
            "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
            "inverse": None, "fingerprint": "0" * 32, "status": "active", "undone": False,
        }) + "\n")
    _ = amb_fp
    c_amb = UndoableClient(bundle_path, "http://mock", store=FileJournalStore(p_amb), allow_irreversible=True, transport=lambda out: {"status": 202, "data": {}, "headers": {}})
    with pytest.raises(ReplayBlockedError):
        c_amb.call("sendReminder", params={"todoId": "t1"}, body={"a": 1, "b": 2, "c": 3, "d": 4, "e": 5, "f": 6, "g": 7})

    # P3-H6: dry-run transport failure on secret path param redacts secret AND redact_journal_entry redacts derived created + idMap!
    secret_tok = "PY_P3_H6_SECRET_TOKEN_XYZ"
    sec_err = {
        **sec_entry,
        "request": {**sec_entry["request"], "path": f"/tokens/{secret_tok}", "pathTemplate": "/tokens/{api_token}", "params": {"api_token": secret_tok}},
        "check": {"pathTemplate": "/tokens/{api_token}", "params": {"api_token": secret_tok}, "expected": {"active": True}},
        "created": {"param": "api_token", "value": secret_tok},
        "idMap": {"api_token": {secret_tok: "PY_NEW_SECRET_ABC"}},
    }
    mem_sec = MemoryJournalStore()
    mem_sec.save(sec_err)
    def fail_sec_tr(out):
        raise ConnectionError(f"failed connecting to https://mock/tokens/{secret_tok}?api_key=INLINE_PY_999")
    c_sec_err = UndoableClient(bundle_path, "http://mock", store=mem_sec, retries=0, transport=fail_sec_tr)
    err_plan_json = json.dumps(c_sec_err.plan_undo(1))
    assert secret_tok not in err_plan_json and "INLINE_PY_999" not in err_plan_json
    red_derived = json.dumps(redact_journal_entry(sec_err))
    assert secret_tok not in red_derived and "PY_NEW_SECRET_ABC" not in red_derived

    # Over-redaction guard: short session label ("run") and nested keys under secret parents ("host", "user")
    # must NOT mangle undoError free text, while real secret values & idMap secrets are still scrubbed.
    clean_err_entry = {
        **sec_entry,
        "seq": 2,
        "session": "run",
        "request": {
            **sec_entry["request"],
            "body": {"credentials": {"host": "db.internal", "user": "svc", "secret": "PY_REAL_PW_789"}},
        },
        "idMap": {"api_token": {"PY_OLD_ID_456": "PY_NEW_ID_789"}},
        "undoError": "run failed talking to host as user with PY_REAL_PW_789 and PY_OLD_ID_456",
    }
    red_clean = redact_journal_entry(clean_err_entry)
    assert red_clean["undoError"] == "run failed talking to host as user with ‹hidden› and ‹hidden›"

    # P3-M2: diff-mode 500 never matches stored "(status)": 500 AND post-write 500 never records {"(status)": 500}
    m2_mem = MemoryJournalStore()
    m2_mem.save({
        **sec_entry,
        "seq": 1,
        "inverse": {"operationId": "unarchiveTodo", "method": "post", "path": "/todos/t1/unarchive", "pathTemplate": "/todos/{todoId}/unarchive", "params": {"todoId": "t1"}},
        "check": {"pathTemplate": "/todos/{todoId}", "params": {"todoId": "t1"}, "expected": {"(status)": 500}, "mode": "diff"},
    })
    c_m2 = UndoableClient(bundle_path, "http://mock", store=m2_mem, retries=0, transport=lambda out: {"status": 500, "data": {}, "headers": {}})
    m2_plan = c_m2.plan_undo(1)
    assert m2_plan["ok"] is False and "HTTP 500" in (m2_plan["steps"][0].get("reason") or "")
    with pytest.raises(UndoError, match="HTTP 500"):
        c_m2.undo(1)

    # P3-M3: nested marker-shaped user object round-trips literally
    nested_state = {"id": "t1", "preferences": {"metadata": {"$undogenSha256": "abc"}}}
    def m3_tr(out):
        if out.method == "GET":
            return {"status": 200, "data": dict(nested_state), "headers": {}}
        if out.method == "PATCH":
            nested_state.update(json.loads(out.body.decode("utf-8")))
            return {"status": 200, "data": dict(nested_state), "headers": {}}
        return {"status": 200, "data": {}, "headers": {}}
    c_m3 = UndoableClient(bundle_path, "http://mock", transport=m3_tr)
    c_m3.call("updateTodo", params={"todoId": "t1"}, body={"preferences": {"metadata": {"$undogenSha256": "abc"}}})
    assert c_m3.plan_undo(1)["ok"] is True
    nested_state["preferences"] = {"metadata": {"$undogenSha256": "DRIFTED"}}
    assert c_m3.plan_undo(1)["ok"] is False

    # P3-M4: earlier planned POST /todos/t1/unarchive defers later GET /todos/t1 even when pre-overlay GET matches!
    m4_mem = MemoryJournalStore()
    m4_mem.save({
        **sec_entry,
        "seq": 1,
        "operationId": "updateTodo",
        "inverse": {"operationId": "updateTodo", "method": "patch", "path": "/todos/t1", "pathTemplate": "/todos/{todoId}", "params": {"todoId": "t1"}, "body": {"title": "orig"}},
        "check": {"pathTemplate": "/todos/{todoId}", "params": {"todoId": "t1"}, "expected": {"title": "new"}},
    })
    m4_mem.save({
        **sec_entry,
        "seq": 2,
        "operationId": "archiveTodo",
        "inverse": {"operationId": "unarchiveTodo", "method": "post", "path": "/todos/t1/unarchive", "pathTemplate": "/todos/{todoId}/unarchive", "params": {"todoId": "t1"}},
        "check": {"pathTemplate": "/todos/{todoId}", "params": {"todoId": "t1"}, "expected": {"archived": True}, "mode": "diff"},
    })
    c_m4 = UndoableClient(bundle_path, "http://mock", store=m4_mem, transport=lambda out: {"status": 200, "data": {"id": "t1", "title": "new", "archived": True}, "headers": {}})
    m4_plan = c_m4.plan_undo_all()
    assert m4_plan["ok"] is False
    assert m4_plan["steps"][0]["seq"] == 2 and m4_plan["steps"][0]["status"] == "ready"
    assert m4_plan["steps"][1]["seq"] == 1 and m4_plan["steps"][1]["status"] == "deferred"

    # P3-M7: direct FileJournalStore.save() rejects future formatVersion WITHOUT mutating newline-less file, and rejects 0/-1/None!
    p_fut = tmp_path / "py-p3-m7-future.jsonl"
    raw_fut = json.dumps({"$undogenMeta": True, "formatVersion": 99, "maxSeq": 5})  # NO trailing newline
    p_fut.write_text(raw_fut, encoding="utf-8")
    with pytest.raises(UndogenError, match="Unsupported journal formatVersion"):
        FileJournalStore(str(p_fut)).save({"seq": 6})
    assert p_fut.read_text(encoding="utf-8") == raw_fut
    for bad_ver in (0, -1, None, "2"):
        p_bv = tmp_path / f"py-p3-m7-bad-{bad_ver}.jsonl"
        p_bv.write_text(json.dumps({"$undogenMeta": True, "formatVersion": bad_ver, "maxSeq": 1}) + "\n", encoding="utf-8")
        with pytest.raises(UndogenError, match="Unsupported journal formatVersion"):
            FileJournalStore(str(p_bv)).load()
        with pytest.raises(UndogenError, match="Unsupported journal formatVersion"):
            FileJournalStore(str(p_bv)).save({"seq": 2})
