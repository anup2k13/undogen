"""Tests for AsyncUndoableClient (stdlib-only) and sync custom transport support."""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import threading
from pathlib import Path

import pytest

from undogen import (
    AsyncUndoableClient,
    DependencyError,
    FileJournalStore,
    IrreversibleOperationError,
    MemoryJournalStore,
    ReplayBlockedError,
    ReplayInProgressError,
    UndoableClient,
)

from .conftest import ROOT, get, todo_server


def test_sync_client_custom_transport(bundle_path):
    calls = []

    def fake_transport(out):
        calls.append((out.method, out.url, out.headers))
        if out.method == "POST":
            return {"status": 201, "data": {"id": "t99", "title": "via transport"}, "headers": {}}
        if out.method == "GET":
            return {"status": 200, "data": {"id": "t99", "title": "via transport"}, "headers": {"ETag": '"v1"'}}
        if out.method == "DELETE":
            assert out.headers.get("if-match") == '"v1"'
            return {"status": 204, "data": None, "headers": {}}
        raise AssertionError(out.method)

    c = UndoableClient(bundle_path, "http://unreachable.invalid", transport=fake_transport)
    created = c.call("createTodo", body={"title": "via transport"})
    assert created["data"]["id"] == "t99"
    plan = c.plan_undo()
    assert plan["ok"] is True and plan["ready"] == 1
    c.undo()
    assert [m for m, _, _ in calls] == ["POST", "GET", "GET", "DELETE"]


def test_async_crud_undo_plan_checkpoint_and_resolve(bundle_path, tmp_path):
    async def run():
        with todo_server() as url:
            jpath = str(tmp_path / "async.jsonl")
            store = FileJournalStore(jpath)
            async with AsyncUndoableClient(bundle_path, url, store=store, allow_irreversible=True) as client:
                t1 = (await client.call("createTodo", body={"title": "alpha"}))["data"]["id"]
                cp = await client.checkpoint()
                await client.call("updateTodo", params={"todoId": t1}, body={"title": "beta"})
                await client.call("updateTodo", params={"todoId": t1}, body={"title": "gamma"})

                plan = await client.plan_undo_all(after=cp)
                assert plan["ok"] is True and plan["ready"] == 2
                assert [s["seq"] for s in plan["steps"]] == [3, 2]

                await client.undo_to(cp)
                assert get(f"{url}/todos/{t1}")[1]["title"] == "alpha"

                # Resolve an unresolved entry through async client
                store.save({
                    "seq": 9, "session": client.session, "at": "2026-01-01T00:00:00Z", "operationId": "sendReminder",
                    "request": {"operationId": "sendReminder", "method": "post", "path": f"/todos/{t1}/remind", "params": {"todoId": t1}},
                    "response": {"status": 0, "data": None, "headers": {}},
                    "plan": {"reversibility": "irreversible", "strategy": "none", "confidence": "high"},
                    "inverse": None, "inverseError": "cut off", "fingerprint": "fp-a",
                    "outcome": "unknown", "status": "active", "undone": False,
                })
                resolved = await client.resolve(9, "void", note="did not run")
                assert resolved["outcome"] == "void"
                assert all(e["seq"] != 9 for e in client.journal)

                await client.undo_all()
                assert get(f"{url}/todos/{t1}")[0] == 404

    asyncio.run(run())


def test_async_custom_transport_headers_and_before_request(bundle_path):
    async def run():
        seen = []

        async def headers():
            await asyncio.sleep(0.001)
            return {"Authorization": "Bearer async-tok"}

        async def before_request(out):
            await asyncio.sleep(0.001)
            out.headers["X-Trace"] = "trace-1"

        async def transport(out):
            await asyncio.sleep(0.001)
            seen.append((out.method, out.url, dict(out.headers)))
            if out.method == "POST":
                body = json.loads(out.body)
                return {"status": 201, "data": {"id": "t1", **body}, "headers": {}}
            if out.method == "GET":
                return {"status": 200, "data": {"id": "t1", "title": "custom"}, "headers": {}}
            return {"status": 204, "data": None, "headers": {}}

        async with AsyncUndoableClient(
            bundle_path,
            "http://unreachable.invalid",
            headers=headers,
            before_request=before_request,
            transport=transport,
        ) as client:
            res = await client.call("createTodo", body={"title": "custom"})
            assert res["data"]["id"] == "t1"
            await client.undo()

        assert [m for m, _, _ in seen] == ["POST", "GET", "DELETE"]
        assert seen[0][2]["Authorization"] == "Bearer async-tok"
        assert seen[0][2]["X-Trace"] == "trace-1"

    asyncio.run(run())


def test_async_allow_irreversible_approve_deny_replay_and_cancel(bundle_path, tmp_path):
    async def run():
        # 1. Approve, replay blocked, deny
        jpath = str(tmp_path / "gate.jsonl")
        store = FileJournalStore(jpath)
        calls = []

        async def transport(out):
            calls.append(out.method)
            return {"status": 200, "data": {"sent": True}, "headers": {}}

        decision = {"ok": True}

        async def gate(op, plan, call_input, replay_of):
            await asyncio.sleep(0.005)
            return decision["ok"]

        client = AsyncUndoableClient(bundle_path, "http://unreachable.invalid", store=store, allow_irreversible=gate, transport=transport)
        res = await client.call("sendReminder", params={"todoId": "t1"})
        assert res["status"] == 200 and calls == ["POST"]

        # Replay blocked even with approved=True
        decision["ok"] = False
        with pytest.raises(ReplayBlockedError):
            await client.call("sendReminder", params={"todoId": "t1"}, approved=True)
        assert calls == ["POST"]

        # Denied new irreversible call voids pending entry
        with pytest.raises(IrreversibleOperationError):
            await client.call("sendReminder", params={"todoId": "t2"})
        assert all(e.get("outcome") != "pending" for e in store.load())

        # 2. Concurrent in-progress detection while first call awaits approval
        started = asyncio.Event()
        release = asyncio.Event()
        jpath2 = str(tmp_path / "inprog.jsonl")
        store2 = FileJournalStore(jpath2)

        gate_calls = {"n": 0}

        async def slow_gate(op, plan, call_input, replay_of):
            gate_calls["n"] += 1
            if gate_calls["n"] == 1:
                started.set()
                await release.wait()
            return True

        c2 = AsyncUndoableClient(bundle_path, "http://unreachable.invalid", store=store2, allow_irreversible=slow_gate, transport=transport)
        t_first = asyncio.create_task(c2.call("sendReminder", params={"todoId": "t9"}))
        await asyncio.wait_for(started.wait(), timeout=5.0)
        with pytest.raises(ReplayInProgressError):
            await asyncio.wait_for(c2.call("sendReminder", params={"todoId": "t9"}), timeout=5.0)
        release.set()
        await asyncio.wait_for(t_first, timeout=5.0)
        assert gate_calls["n"] == 1

        # 3. CancelledError while awaiting allow_irreversible MUST void pending entry (NOT mark unknown!)
        jpath3 = str(tmp_path / "cancel.jsonl")
        store3 = FileJournalStore(jpath3)
        entered = asyncio.Event()
        calls3 = []

        async def hanging_gate(op, plan, call_input, replay_of):
            entered.set()
            await asyncio.sleep(60)
            return True

        async def transport3(out):
            calls3.append(out.method)
            return {"status": 200, "data": {}, "headers": {}}

        c3 = AsyncUndoableClient(bundle_path, "http://unreachable.invalid", store=store3, allow_irreversible=hanging_gate, transport=transport3)
        task = asyncio.create_task(c3.call("sendReminder", params={"todoId": "t-cancel"}))
        await entered.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert calls3 == []
        assert store3.load() == []  # voided cleanly!
        raw_lines = [json.loads(line) for line in open(jpath3, encoding="utf-8") if line.strip()]
        assert raw_lines[-1]["outcome"] == "void"

        # 4. CancelledError AFTER request sent marks outcome="unknown"
        jpath4 = str(tmp_path / "cancel_sent.jsonl")
        store4 = FileJournalStore(jpath4)
        sent_ev = asyncio.Event()

        async def hanging_transport(out):
            sent_ev.set()
            await asyncio.sleep(60)
            return {"status": 200, "data": {}, "headers": {}}

        c4 = AsyncUndoableClient(bundle_path, "http://unreachable.invalid", store=store4, allow_irreversible=True, transport=hanging_transport)
        task4 = asyncio.create_task(c4.call("sendReminder", params={"todoId": "t-sent"}))
        await sent_ev.wait()
        task4.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task4
        loaded4 = store4.load()
        assert len(loaded4) == 1 and loaded4[0]["outcome"] == "unknown"

        # 5. Failure in async before_request voids pending entry cleanly
        mem5 = MemoryJournalStore()

        async def bad_before(out):
            raise RuntimeError("boom before send")

        c5 = AsyncUndoableClient(bundle_path, "http://unreachable.invalid", store=mem5, allow_irreversible=True, before_request=bad_before, transport=transport3)
        with pytest.raises(RuntimeError, match="boom before send"):
            await c5.call("sendReminder", params={"todoId": "t-before"})
        assert mem5.load() == []

    asyncio.run(run())


def test_async_gather_concurrent_calls(bundle_path, tmp_path):
    async def run():
        with todo_server() as url:
            store = FileJournalStore(str(tmp_path / "gather.jsonl"))
            async with AsyncUndoableClient(bundle_path, url, store=store) as client:
                results = await asyncio.gather(
                    *(client.call("createTodo", body={"title": f"item-{i}"}) for i in range(6))
                )
                assert len(results) == 6
                assert len(client.journal) == 6
                assert len({e["seq"] for e in client.journal}) == 6
                undone = await client.undo_all()
                assert len(undone["undone"]) == 6 and not undone["failed"]

    asyncio.run(run())


def test_async_m4_sync_transport_offloaded_and_h9_cancel_threaded_write(bundle_path, tmp_path):
    import threading
    import time

    async def run():
        # M4: AsyncUndoableClient.open() + blocking sync transport does not stall the event loop
        entered = threading.Event()
        release = threading.Event()
        ticks = {"n": 0}

        def blocking_transport(out):
            entered.set()
            assert release.wait(5)
            return {"status": 201, "data": {"id": "t-sync", "title": "ok"}, "headers": {}}

        async def ticker():
            while not release.is_set():
                ticks["n"] += 1
                await asyncio.sleep(0.005)

        client = await AsyncUndoableClient.open(bundle_path, "http://unreachable.invalid", transport=blocking_transport)
        t_tick = asyncio.create_task(ticker())
        t_call = asyncio.create_task(client.call("createTodo", body={"title": "ok"}))
        while not entered.is_set():
            await asyncio.sleep(0.005)
        await asyncio.sleep(0.03)
        assert ticks["n"] >= 2, "Synchronous transport blocked the asyncio event loop!"
        release.set()
        res = await t_call
        await t_tick
        assert res["data"]["id"] == "t-sync"

        # H9: cancelling during a real threaded write still journals the completed write (never dropped!)
        jpath = str(tmp_path / "cancel-threaded.jsonl")
        store = FileJournalStore(jpath)
        w_entered = threading.Event()
        w_release = threading.Event()

        def slow_write(out):
            w_entered.set()
            assert w_release.wait(5)
            return {"status": 201, "data": {"id": "t-done", "title": "persisted"}, "headers": {}}

        c2 = await AsyncUndoableClient.open(bundle_path, "http://unreachable.invalid", store=store, transport=slow_write)
        task = asyncio.create_task(c2.call("createTodo", body={"title": "persisted"}))
        while not w_entered.is_set():
            await asyncio.sleep(0.005)
        task.cancel()
        await asyncio.sleep(0.01)
        w_release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        loaded = store.load()
        assert len(loaded) == 1 and loaded[0]["status"] == "active" and loaded[0]["response"]["data"]["id"] == "t-done"

    asyncio.run(run())


def test_async_p0_p1_cancellation_ownership_and_prune(bundle_path, children_bundle_path, tmp_path):
    import threading
    from undogen import UndoError, UndogenError

    async def run():
        # P0-7 (HI-1): Cancel paired action (archiveTodo) during post-write GET -> write & inverse survive restart!
        j_hi1 = str(tmp_path / "hi1-paired.jsonl")
        store_hi1 = FileJournalStore(j_hi1)
        get_count = {"n": 0}
        post_get_entered = asyncio.Event()

        async def paired_transport(out):
            if out.method == "GET":
                get_count["n"] += 1
                if get_count["n"] == 1:
                    return {"status": 200, "data": {"id": "t1", "archived": False}, "headers": {}}
                post_get_entered.set()
                await asyncio.sleep(60)
            return {"status": 200, "data": {"id": "t1", "archived": True}, "headers": {}}

        c_hi1 = await AsyncUndoableClient.open(bundle_path, "http://unreachable.invalid", store=store_hi1, transport=paired_transport)
        task_hi1 = asyncio.create_task(c_hi1.call("archiveTodo", params={"todoId": "t1"}))
        await asyncio.wait_for(post_get_entered.wait(), timeout=5.0)
        task_hi1.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task_hi1
        # Restarted client sees the completed write AND its inverse (unarchiveTodo)!
        reloaded_hi1 = FileJournalStore(j_hi1).load()
        assert len(reloaded_hi1) == 1
        assert reloaded_hi1[0]["status"] == "active"
        assert reloaded_hi1[0]["inverse"]["operationId"] == "unarchiveTodo"

        # P0-8 (HI-2): Cancel threaded parent recreation with captured children -> status=='failed', undone==False, idMap preserved, childrenPending==True!
        j_hi2 = str(tmp_path / "hi2-children.jsonl")
        store_hi2 = FileJournalStore(j_hi2)
        with todo_server() as url:
            setup_c = UndoableClient(children_bundle_path, url, store=store_hi2)
            tid = setup_c.call("createTodo", body={"title": "parent-with-child"})["data"]["id"]
            setup_c.call("createComment", params={"todoId": tid}, body={"text": "c1"})
            setup_c.call("deleteTodo", params={"todoId": tid})

        recreate_in = threading.Event()
        recreate_rel = threading.Event()
        child_posts = {"n": 0}

        def threaded_recreate(out):
            if out.method == "POST" and out.url.endswith("/todos"):
                recreate_in.set()
                assert recreate_rel.wait(5)
                return {"status": 201, "data": {"id": "recreated-99", "title": "parent-with-child"}, "headers": {}}
            if out.method == "POST" and "/comments" in out.url:
                child_posts["n"] += 1
                return {"status": 201, "data": {"id": "c-new"}, "headers": {}}
            return {"status": 200, "data": {}, "headers": {}}

        c_hi2 = await AsyncUndoableClient.open(children_bundle_path, "http://unreachable.invalid", store=FileJournalStore(j_hi2), transport=threaded_recreate)
        task_hi2 = asyncio.create_task(c_hi2.undo(3))
        while not recreate_in.is_set():
            await asyncio.sleep(0.005)
        task_hi2.cancel()
        await asyncio.sleep(0.01)
        recreate_rel.set()
        with pytest.raises(asyncio.CancelledError):
            await task_hi2
        entry3 = next(e for e in FileJournalStore(j_hi2).load() if e["seq"] == 3)
        assert entry3["status"] == "failed"
        assert entry3["undone"] is False
        assert entry3["idMap"]["todoId"][tid] == "recreated-99"
        assert entry3["undoClaim"]["sent"] is True
        assert entry3["undoClaim"]["parentRecreated"] is True
        assert entry3["undoClaim"]["childrenPending"] is True
        assert child_posts["n"] == 0

        # P1-1 (HI-3): Independent parent-enforced subprocess watchdog verifies zero event-loop hang on cancelled shielded tasks & sync transport!
        watchdog_code = (
            "import asyncio\n"
            "from undogen import AsyncUndoableClient\n"
            "from undogen.async_client import _await_shielded, _await_uninterruptible\n"
            "async def main():\n"
            "    t1 = asyncio.create_task(asyncio.sleep(60))\n"
            "    t1.cancel()\n"
            "    try:\n"
            "        await _await_shielded(t1)\n"
            "        raise AssertionError('expected CancelledError for t1')\n"
            "    except asyncio.CancelledError:\n"
            "        pass\n"
            "    t2 = asyncio.create_task(asyncio.sleep(60))\n"
            "    t2.cancel()\n"
            "    try:\n"
            "        await _await_uninterruptible(t2)\n"
            "        raise AssertionError('expected CancelledError for t2')\n"
            "    except asyncio.CancelledError:\n"
            "        pass\n"
            "    def sync_raises_cancel(out):\n"
            "        raise asyncio.CancelledError('transport cancelled')\n"
            f"    c = await AsyncUndoableClient.open({bundle_path!r}, 'http://unreachable.invalid', transport=sync_raises_cancel)\n"
            "    try:\n"
            "        await c.call('createTodo', body={'title': 'cancel-sync'})\n"
            "        raise AssertionError('expected CancelledError for sync transport')\n"
            "    except asyncio.CancelledError:\n"
            "        pass\n"
            "asyncio.run(main())\n"
        )
        wd_proc = subprocess.run(
            [sys.executable, "-c", watchdog_code],
            env={**os.environ, "PYTHONPATH": str(ROOT / "python")},
            capture_output=True,
            text=True,
            timeout=10.0,
        )
        assert wd_proc.returncode == 0, wd_proc.stderr

        # P0-3 & P0-4 (CR-3 async): force-void during async headers/before_request blocks send; resolution during in-flight survives late outcomes
        for hook in ("headers", "before_request"):
            j_v = str(tmp_path / f"async-void-{hook}.jsonl")
            st_v = FileJournalStore(j_v)
            entered_v = asyncio.Event()
            release_v = asyncio.Event()
            sent_v = {"n": 0}

            async def hook_fn(*args):
                entered_v.set()
                await release_v.wait()
                return {"x-h": "1"} if hook == "headers" else None

            async def tr_v(out):
                sent_v["n"] += 1
                return {"status": 202, "data": {}, "headers": {}}

            cv = await AsyncUndoableClient.open(
                bundle_path, "http://unreachable.invalid", store=st_v, allow_irreversible=True,
                headers=hook_fn if hook == "headers" else None,
                before_request=hook_fn if hook == "before_request" else None,
                transport=tr_v,
            )
            tv = asyncio.create_task(cv.call("sendReminder", params={"todoId": f"t-{hook}"}))
            await asyncio.wait_for(entered_v.wait(), timeout=5.0)
            st_v.resolve(1, "void", force=True)
            release_v.set()
            with pytest.raises(UndoError, match="manually resolved before sending"):
                await asyncio.wait_for(tv, timeout=5.0)
            assert sent_v["n"] == 0
            assert st_v.load() == []

        for res_as in ("void", "confirmed", "undone"):
            for delivery in ("success", "failure", "error"):
                j_r = str(tmp_path / f"async-res-{res_as}-{delivery}.jsonl")
                st_r = FileJournalStore(j_r)
                in_tr = asyncio.Event()
                rel_tr = asyncio.Event()

                async def tr_r(out, d=delivery):
                    in_tr.set()
                    await rel_tr.wait()
                    if d == "success":
                        return {"status": 202, "data": {"ok": True}, "headers": {}}
                    if d == "failure":
                        return {"status": 400, "data": {"err": "bad"}, "headers": {}}
                    raise ConnectionError("dropped")

                cr = await AsyncUndoableClient.open(bundle_path, "http://unreachable.invalid", store=st_r, allow_irreversible=True, retries=0, transport=tr_r)
                tr_task = asyncio.create_task(cr.call("sendReminder", params={"todoId": f"t-{res_as}-{delivery}"}))
                await asyncio.wait_for(in_tr.wait(), timeout=5.0)
                assert st_r.load()[0]["pendingOwner"]["sending"] is True
                st_r.resolve(1, res_as, force=True)
                rel_tr.set()
                if delivery == "error":
                    with pytest.raises(Exception):
                        await asyncio.wait_for(tr_task, timeout=5.0)
                else:
                    await asyncio.wait_for(tr_task, timeout=5.0)
                loaded_r = st_r.load()
                if res_as == "void":
                    assert loaded_r == []
                else:
                    assert len(loaded_r) == 1
                    assert loaded_r[0]["resolution"]["as"] == res_as
                    assert loaded_r[0]["status"] == ("undone" if res_as == "undone" else "active")

        # P1-3 (HI-5 async): inverse POST HTTP 504 retains sent undoClaim and blocks non-force retry
        j_504 = str(tmp_path / "async-504.jsonl")
        with todo_server() as url:
            w504 = UndoableClient(bundle_path, url, store=FileJournalStore(j_504))
            tid504 = w504.call("createTodo", body={"title": "async-504"})["data"]["id"]
            w504.call("deleteTodo", params={"todoId": tid504})
        posts_504 = {"n": 0}

        async def tr_504(out):
            if out.method == "POST":
                posts_504["n"] += 1
                return {"status": 504, "data": {"error": "timeout"}, "headers": {}}
            return {"status": 200, "data": {}, "headers": {}}

        c504 = await AsyncUndoableClient.open(bundle_path, "http://unreachable.invalid", store=FileJournalStore(j_504), transport=tr_504, retries=0)
        with pytest.raises(UndoError):
            await c504.undo(2)
        assert posts_504["n"] == 1
        assert FileJournalStore(j_504).load()[1]["undoClaim"]["sent"] is True
        with pytest.raises(UndoError, match="interrupted"):
            await c504.undo(2)
        assert posts_504["n"] == 1

        # Low: AsyncUndoableClient.prune() + malformed custom transport contract validation
        j_pr = str(tmp_path / "async-prune.jsonl")
        with todo_server() as url:
            async with AsyncUndoableClient(bundle_path, url, store=FileJournalStore(j_pr)) as cpr:
                await cpr.call("createTodo", body={"title": "p1"})
                await cpr.undo(1)
                dry = await cpr.prune(dry_run=True)
                assert dry["pruned"] == 1 and len(FileJournalStore(j_pr).load()) == 1
                real = await cpr.prune()
                assert real["pruned"] == 1 and FileJournalStore(j_pr).load() == []

        c_bad_tr = await AsyncUndoableClient.open(bundle_path, "http://unreachable.invalid", transport=lambda out: "not-a-mapping")
        with pytest.raises(UndogenError, match="mapping"):
            await c_bad_tr.call("listTodos")

        # P3-L3: OutgoingRequest exposes out.timeout matching client timeout
        seen_timeouts = []
        async def tr_timeout(out):
            seen_timeouts.append(out.timeout)
            return {"status": 200, "data": [], "headers": {}}
        c_to = await AsyncUndoableClient.open(bundle_path, "http://unreachable.invalid", timeout=12.5, transport=tr_timeout)
        await c_to.call("listTodos")
        assert seen_timeouts == [12.5]

        # P3-C1 (async): revoked forward claim during 429 retry backoff MUST NOT send retry!
        j_c1 = str(tmp_path / "async-p3-c1-retry-void.jsonl")
        st_c1 = FileJournalStore(j_c1)
        attempts_c1 = {"n": 0}
        async def tr_c1(out):
            attempts_c1["n"] += 1
            if attempts_c1["n"] == 1:
                loop = asyncio.get_running_loop()
                loop.call_later(0.02, lambda: FileJournalStore(j_c1).resolve(1, "void", force=True))
                return {"status": 429, "data": {}, "headers": {}}
            return {"status": 202, "data": {"ok": True}, "headers": {}}
        c_c1 = await AsyncUndoableClient.open(
            bundle_path, "http://unreachable.invalid", store=st_c1, allow_irreversible=True,
            retries=2, retry_delay=0.08, transport=tr_c1,
        )
        with pytest.raises(UndoError, match="manually resolved before sending"):
            await c_c1.call("sendReminder", params={"todoId": "t-retry"})
        assert attempts_c1["n"] == 1
        assert FileJournalStore(j_c1).load() == []

        # P3-C2 (async): superseded undo paused in async before_request MUST NOT send its compensating POST!
        j_c2 = str(tmp_path / "async-p3-c2-undo-presend.jsonl")
        with todo_server() as url:
            w_c2 = UndoableClient(bundle_path, url, store=FileJournalStore(j_c2))
            tid_c2 = w_c2.call("createTodo", body={"title": "ac2"})["data"]["id"]
            w_c2.call("deleteTodo", params={"todoId": tid_c2})
        a_paused, a_resume = asyncio.Event(), asyncio.Event()
        a_posts = {"n": 0}
        async def hook_c2(out):
            if out.method == "POST":
                a_paused.set()
                await a_resume.wait()
        async def tr_a_c2(out):
            if out.method == "POST":
                a_posts["n"] += 1
            return {"status": 201, "data": {"id": "a-new"}, "headers": {}}
        ca_c2 = await AsyncUndoableClient.open(
            bundle_path, "http://unreachable.invalid", store=FileJournalStore(j_c2),
            before_request=hook_c2, transport=tr_a_c2,
        )
        ta_c2 = asyncio.create_task(ca_c2.undo(2))
        await asyncio.wait_for(a_paused.wait(), timeout=5.0)
        FileJournalStore(j_c2).resolve(2, "confirmed", force=True)
        b_posts = {"n": 0}
        async def tr_b_c2(out):
            if out.method == "POST":
                b_posts["n"] += 1
            return {"status": 201, "data": {"id": "b-new"}, "headers": {}}
        cb_c2 = await AsyncUndoableClient.open(bundle_path, "http://unreachable.invalid", store=FileJournalStore(j_c2), transport=tr_b_c2)
        await cb_c2.undo(2)
        assert b_posts["n"] == 1
        a_resume.set()
        with pytest.raises(UndoError, match="lost claim ownership before sending"):
            await asyncio.wait_for(ta_c2, timeout=5.0)
        assert a_posts["n"] == 0

        # P3-H2 (async): barrier-controlled cancellation DURING append(pending) cleanly voids unsent pending entry!
        from undogen.client import _live_pending_attempts
        j_h2 = str(tmp_path / "async-p3-h2-claim-cancel.jsonl")
        in_append = threading.Event()
        rel_append = threading.Event()

        class BarrierClaimStore(FileJournalStore):
            def update_for(self, consumer, fn):
                def wrapped(newer, append, meta):
                    def slow_append(entry):
                        if entry.get("outcome") == "pending":
                            in_append.set()
                            assert rel_append.wait(10)
                        return append(entry)
                    return fn(newer, slow_append, meta)
                return super().update_for(consumer, wrapped)

        c_h2 = await AsyncUndoableClient.open(
            bundle_path, "http://unreachable.invalid", store=BarrierClaimStore(j_h2), allow_irreversible=True,
            transport=lambda out: {"status": 202, "data": {}, "headers": {}},
        )
        t_h2 = asyncio.create_task(c_h2.call("sendReminder", params={"todoId": "t-h2"}))
        await asyncio.to_thread(in_append.wait, 5.0)
        t_h2.cancel()
        await asyncio.sleep(0.02)
        rel_append.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(t_h2, timeout=5.0)
        assert FileJournalStore(j_h2).load() == []
        assert len(_live_pending_attempts) == 0

        # P3-H3 (async): stale compensating undo CAS loss MUST NOT pollute client idMap!
        j_h3 = str(tmp_path / "async-p3-h3-idmap.jsonl")
        with todo_server() as url:
            w_h3 = UndoableClient(bundle_path, url, store=FileJournalStore(j_h3))
            old_h3 = w_h3.call("createTodo", body={"title": "ah3"})["data"]["id"]
            w_h3.call("deleteTodo", params={"todoId": old_h3})
        h3_in, h3_rel = asyncio.Event(), asyncio.Event()
        async def tr_stale_h3(out):
            if out.method == "POST":
                h3_in.set()
                await h3_rel.wait()
                return {"status": 201, "data": {"id": "ASYNC_STALE_GHOST"}, "headers": {}}
            return {"status": 200, "data": {}, "headers": {}}
        c_stale_h3 = await AsyncUndoableClient.open(bundle_path, "http://unreachable.invalid", store=FileJournalStore(j_h3), transport=tr_stale_h3)
        t_stale_h3 = asyncio.create_task(c_stale_h3.undo(2))
        await asyncio.wait_for(h3_in.wait(), timeout=5.0)
        FileJournalStore(j_h3).resolve(2, "confirmed", force=True)
        c_win_h3 = await AsyncUndoableClient.open(
            bundle_path, "http://unreachable.invalid", store=FileJournalStore(j_h3),
            transport=lambda out: {"status": 201, "data": {"id": "ASYNC_WINNER_ID"}, "headers": {}},
        )
        await c_win_h3.undo(2)
        h3_rel.set()
        with pytest.raises(UndoError, match=r"lost claim ownership.*ASYNC_STALE_GHOST") as exc_h3:
            await asyncio.wait_for(t_stale_h3, timeout=5.0)
        assert exc_h3.value.provisional_id_map == {"todoId": {old_h3: "ASYNC_STALE_GHOST"}}

        # Pass 4 nit: _await_shielded preserves CancelledError (not inner RuntimeError) when caller is cancelled
        # and the shielded task subsequently fails, keeping Python 3.11+ asyncio.timeout/TaskGroup accounting intact.
        from undogen.async_client import _await_shielded
        started_fail = asyncio.Event()
        rel_fail = asyncio.Event()

        async def failing_inner():
            started_fail.set()
            await rel_fail.wait()
            raise RuntimeError("inner failure after caller cancel")

        inner_task = asyncio.create_task(failing_inner())
        await started_fail.wait()
        caught_shield = {}

        async def run_shielded():
            try:
                return await _await_shielded(inner_task)
            except asyncio.CancelledError as exc:
                caught_shield["exc"] = exc
                raise

        outer_task = asyncio.create_task(run_shielded())
        await asyncio.sleep(0)
        outer_task.cancel()
        await asyncio.sleep(0)
        rel_fail.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(outer_task, timeout=5.0)
        assert isinstance(caught_shield.get("exc"), asyncio.CancelledError)
        assert isinstance(caught_shield["exc"].__cause__, RuntimeError)
        assert inner_task.done() and not inner_task.cancelled()
        assert c_stale_h3._sync.remap_id("todoId", old_h3) == "ASYNC_WINNER_ID"

        # P3-H4 (async): cross-session dependent written right before parent DELETE is refused before send!
        j_h4 = str(tmp_path / "async-p3-h4-presend-dep.jsonl")
        with todo_server() as url:
            a_h4 = UndoableClient(bundle_path, url, store=FileJournalStore(j_h4), session="sess-a")
            b_h4 = UndoableClient(bundle_path, url, store=FileJournalStore(j_h4), session="sess-b")
            p_h4 = a_h4.call("createTodo", body={"title": "parent-h4"})["data"]["id"]
            a_h4.call("createComment", params={"todoId": p_h4}, body={"text": "c-h4"})
            parent_dels = {"n": 0}
            injected_h4 = {"done": False}
            async def hook_h4(out):
                if not injected_h4["done"] and out.method == "DELETE" and out.url.endswith(f"/todos/{p_h4}"):
                    injected_h4["done"] = True
                    b_h4.call("updateTodo", params={"todoId": p_h4}, body={"title": "from-b-h4"})
            def tr_count_h4(out):
                if out.method == "DELETE" and out.url.endswith(f"/todos/{p_h4}"):
                    parent_dels["n"] += 1
                return UndoableClient(bundle_path, url).request(out.method.lower(), out.url[len(url):], body=json.loads(out.body) if out.body else None)
            c_h4 = await AsyncUndoableClient.open(
                bundle_path, url, store=FileJournalStore(j_h4), session="sess-a",
                before_request=hook_h4, transport=tr_count_h4,
            )
            with pytest.raises(DependencyError):
                await c_h4.undo(1, cascade=True, cascade_within="sess-a")
            assert injected_h4["done"] is True
            assert parent_dels["n"] == 0

    asyncio.run(run())
