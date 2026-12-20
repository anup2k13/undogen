"""Async stdlib-only runtime for undogen: non-blocking journaled, undoable API calls.

Supports ``async def`` and synchronous callbacks for ``allow_irreversible``,
``headers``, ``before_request``, and an optional async or sync ``transport``
callable. Synchronous callbacks, filesystem journal locks, and default
``urllib`` requests run in worker threads via ``asyncio.to_thread`` so the event
loop is never blocked, and journal file locks are never held while awaiting
user callbacks or approval prompts.
"""

from __future__ import annotations

import asyncio
import copy
import http.client
import inspect
import os
import socket
import ssl
import threading
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Awaitable, Callable, Dict, List, Optional, Union

from .client import (
    Bundle,
    ConflictError,
    DependencyError,
    IrreversibleOperationError,
    OutgoingRequest,
    ReplayBlockedError,
    ReplayInProgressError,
    RequestCutOffError,
    Scalar,
    UndoableClient,
    UndoError,
    UndogenError,
    _RUNTIME_INSTANCE_ID,
    _URL_OPENER,
    _accepts,
    _attempts_lock,
    _changed_state,
    _compare,
    _created_binding,
    _encode_body,
    _expected_state,
    _fingerprint_of,
    _is_meaningful_diff_status,
    _legacy_fingerprints,
    _legacy_fingerprints_info,
    _live_pending_attempts,
    _live_undo_attempts,
    _now,
    _query_value,
    _result,
    _retry_after,
    _stable_js,
    _state_of,
    _summarize_plan,
    _validate_transport_response,
    fill_path,
    get_path,
)
from .redact import (
    collect_secret_strings as _collect_secret_strings,
    redact_free_text as _redact_free_text,
    redact_path_for_display as _redact_path_for_display,
    redact_query_string as _redact_query_string,
    redact_request_for_display as _redact_request_for_display,
)

AsyncOrSync = Callable[..., Any]


def _is_async_callable(fn: Any) -> bool:
    if inspect.iscoroutinefunction(fn):
        return True
    call = getattr(fn, "__call__", None)
    return call is not None and not inspect.isfunction(fn) and inspect.iscoroutinefunction(call)


async def _invoke_callback(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Invoke an async or sync callback without blocking the event loop."""
    if _is_async_callable(fn):
        return await fn(*args, **kwargs)
    value = await asyncio.to_thread(fn, *args, **kwargs)
    if inspect.isawaitable(value):
        return await value
    return value


async def _await_shielded(task: asyncio.Task, on_cancel: Optional[Callable[[], None]] = None) -> tuple:
    """Wait for ``task`` to reach a terminal state even if the awaiting caller is cancelled.

    Returns ``(result, caller_cancelled)``. If ``task`` itself was cancelled, propagates
    ``asyncio.CancelledError`` immediately without spinning. If the caller was cancelled and
    ``task`` fails with an exception, retrieves the task's exception and raises
    ``asyncio.CancelledError`` chained from it so Python 3.11+ ``asyncio.timeout`` /
    ``TaskGroup`` cancellation accounting stays intact.
    """
    caller_cancelled = False
    while True:
        if task.done():
            if task.cancelled():
                raise asyncio.CancelledError
            exc = task.exception()
            if exc is not None:
                if caller_cancelled:
                    raise asyncio.CancelledError from exc
                raise exc
            return task.result(), caller_cancelled
        try:
            result = await asyncio.shield(task)
            return result, caller_cancelled
        except asyncio.CancelledError:
            if on_cancel is not None and not caller_cancelled:
                on_cancel()
            if task.done():
                if task.cancelled():
                    raise asyncio.CancelledError
                exc = task.exception()
                if exc is not None:
                    raise asyncio.CancelledError from exc
                return task.result(), True
            caller_cancelled = True
        except BaseException as exc:
            if caller_cancelled:
                raise asyncio.CancelledError from exc
            raise


async def _await_uninterruptible(task: asyncio.Task) -> Any:
    """Wait for ``task`` to finish even if the caller is cancelled, then propagate CancelledError."""
    result, caller_cancelled = await _await_shielded(task)
    if caller_cancelled:
        raise asyncio.CancelledError
    return result


def _urllib_send(req: urllib.request.Request, display_path: str, method: str, timeout: float):
    try:
        with _URL_OPENER.open(req, timeout=timeout) as resp:
            return ("ok", resp.status, resp.read(), dict(resp.headers.items()))
    except urllib.error.HTTPError as err:
        try:
            raw = err.read()
        except (http.client.HTTPException, ssl.SSLError, TimeoutError, socket.timeout, ConnectionError) as read_err:
            raise UndogenError(f"{method} {display_path} failed: {_redact_free_text(str(read_err))}") from read_err
        hdrs = dict(err.headers.items()) if err.headers else {}
        return ("http_error", err.code, raw, hdrs)


class AsyncUndoableClient:
    """Async counterpart to :class:`UndoableClient` (stdlib-only, Python >=3.9)."""

    def __init__(
        self,
        bundle: Union[Bundle, str, dict],
        base_url: str,
        *,
        headers: Union[Dict[str, str], Callable[[], Union[Dict[str, str], Awaitable[Dict[str, str]]]], None] = None,
        before_request: Optional[Callable[[OutgoingRequest], Union[None, Awaitable[None]]]] = None,
        allow_irreversible: Union[bool, Callable[..., Union[bool, Awaitable[bool]]]] = False,
        allow_replays: bool = False,
        store: Any = None,
        session: Optional[str] = None,
        check_conflicts: bool = True,
        idempotency_header: Union[str, bool] = "Idempotency-Key",
        retries: int = 2,
        retry_delay: float = 0.25,
        timeout: float = 30.0,
        journal_detail: str = "full",
        transport: Optional[Callable[[OutgoingRequest], Union[dict, Awaitable[dict]]]] = None,
    ) -> None:
        self._sync = UndoableClient(
            bundle,
            base_url,
            headers=None,
            before_request=None,
            allow_irreversible=False,
            allow_replays=allow_replays,
            store=store,
            session=session,
            check_conflicts=check_conflicts,
            idempotency_header=idempotency_header,
            retries=retries,
            retry_delay=retry_delay,
            timeout=timeout,
            journal_detail=journal_detail,
            transport=None,
        )
        self._headers = headers
        self._before_request = before_request
        self._allow_irreversible = allow_irreversible
        self._transport = transport

    @classmethod
    async def open(
        cls,
        bundle: Union[Bundle, str, dict],
        base_url: str,
        **kwargs: Any,
    ) -> "AsyncUndoableClient":
        """Non-blocking async constructor (loads bundle and existing file-backed journal in a worker thread)."""
        return await asyncio.to_thread(cls, bundle, base_url, **kwargs)

    @property
    def journal(self) -> List[dict]:
        return self._sync.journal

    @property
    def session(self) -> str:
        return self._sync.session

    @property
    def bundle(self) -> Bundle:
        return self._sync.bundle

    @property
    def base_url(self) -> str:
        return self._sync.base_url

    @property
    def store(self) -> Any:
        return self._sync.store

    async def __aenter__(self) -> "AsyncUndoableClient":
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.close()

    async def close(self) -> None:
        """Close the client (no-op for stdlib urllib transport; safe to call repeatedly)."""
        return None

    def plan_for(self, operation_id: str) -> Optional[dict]:
        return self._sync.plan_for(operation_id)

    def remap_id(self, param: str, value: Scalar) -> Scalar:
        return self._sync.remap_id(param, value)

    async def refresh(self) -> None:
        """Bring in updates saved to the store by other writers."""
        await asyncio.to_thread(self._sync.refresh)

    async def checkpoint(self) -> int:
        """Mark the current point in the journal; ``await undo_to(checkpoint)`` rolls back writes done since."""
        await self.refresh()
        return self._sync._seq

    async def resolve(self, seq: int, resolution: str, *, note: Optional[str] = None, force: bool = False) -> dict:
        """Reconcile an unresolved ``pending`` or ``unknown`` entry via the store and refresh ``self.journal``."""
        return await asyncio.to_thread(self._sync.resolve, seq, resolution, note=note, force=force)

    async def prune(
        self,
        *,
        older_than_seconds: Optional[float] = None,
        keep_last: Optional[int] = None,
        include_irreversible: bool = False,
        dry_run: bool = False,
        now: Optional[float] = None,
    ) -> dict:
        """Offload ``store.prune(...)`` to a worker thread and refresh this client's in-memory view when not dry-run."""
        result = await asyncio.to_thread(
            self._sync.store.prune,
            older_than_seconds=older_than_seconds,
            keep_last=keep_last,
            include_irreversible=include_irreversible,
            dry_run=dry_run,
            now=now,
        )
        if not dry_run:
            await asyncio.to_thread(self._sync._refresh_readonly)
        return result

    async def call(
        self,
        operation_id: str,
        params: Optional[Dict[str, Scalar]] = None,
        body: Any = None,
        query: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        *,
        approved: bool = False,
    ) -> dict:
        """Call an operation asynchronously and journal every write with its inverse."""
        op = self._sync.bundle.operations.get(operation_id)
        if op is None:
            raise UndogenError(f"Unknown operation: {operation_id}")
        params = dict(params or {})
        query = dict(query or {})

        if op["method"] == "get":
            return await self.request("get", fill_path(op["path"], params), query=query, headers=headers)

        plan = self._sync.bundle.plans.get(operation_id)
        if plan is None:
            raise UndogenError(f"No undo plan for {operation_id}")
        if plan["reversibility"] not in ("irreversible", "unknown"):
            return await self._perform(op, plan, operation_id, params, query, body, headers, None)

        gate = self._allow_irreversible
        if not approved and not callable(gate) and not gate:
            raise IrreversibleOperationError(operation_id, plan)

        fingerprint = _fingerprint_of(operation_id, params, query, body)
        legacy_fps, legacy_ambiguous = _legacy_fingerprints_info(operation_id, params, query, body)
        candidate_fps = {fingerprint, *legacy_fps}
        mark = {"at": _now()}
        with self._sync._in_flight_lock:
            running = self._sync._in_flight.get(fingerprint, [])
            in_progress = {"at": running[0]["at"]} if running else None
            self._sync._in_flight[fingerprint] = running + [mark]

        attempt_id = uuid.uuid4().hex
        pending_owner = {
            "attemptId": attempt_id,
            "pid": os.getpid(),
            "host": socket.gethostname(),
            "session": self._sync.session,
            "runtimeId": _RUNTIME_INSTANCE_ID,
        }
        with _attempts_lock:
            _live_pending_attempts.add(attempt_id)

        slot: Dict[str, Any] = {"pending": None, "sent": False, "settled": False, "cancelled": False, "attemptId": attempt_id}
        slot_lock = threading.Lock()

        def claim(append):
            with slot_lock:
                if slot["cancelled"]:
                    return None
            matches = [
                e
                for e in self._sync.journal
                if self._sync._matches_fingerprint(
                    e,
                    fingerprint,
                    candidate_fps,
                    ambiguous=legacy_ambiguous,
                    operation_id=operation_id,
                    params=params,
                    query=query,
                )
            ]
            earlier = (
                next((e for e in matches if e.get("outcome") == "pending"), None)
                or next((e for e in matches if e.get("outcome") == "unknown"), None)
                or (matches[0] if matches else None)
            )
            next_seq = self._sync._seq + 1
            pending = self._sync._unfinished_entry(
                op,
                plan,
                operation_id,
                params,
                query,
                body,
                fingerprint,
                next_seq,
                "pending",
                "it was started but no result was recorded (still running, or its process stopped)",
                pending_owner=pending_owner,
            )
            with slot_lock:
                if slot["cancelled"]:
                    return earlier
            append(pending)
            self._sync._seq = next_seq
            with slot_lock:
                slot["pending"] = pending
            self._sync._own_pending[next_seq] = copy.deepcopy(pending)
            self._sync._own_pending_attempts[next_seq] = attempt_id
            return earlier

        def mark_claim_cancelled() -> None:
            with slot_lock:
                slot["cancelled"] = True

        try:
            # Shield forward claim acquisition from its very first await so cancellation during `append(pending)`
            # waits for the worker to reach a terminal state and then cleanly voids any acquired unsent claim.
            claim_task = asyncio.create_task(asyncio.to_thread(self._sync._exclusive, claim))
            replay_of, cancelled_during_claim = await _await_shielded(claim_task, on_cancel=mark_claim_cancelled)
            if cancelled_during_claim:
                raise asyncio.CancelledError

            call_input = {"params": params, "query": query, "body": body}
            if not approved:
                if callable(gate):
                    if _accepts(gate, "in_progress"):
                        ok = await _invoke_callback(gate, op, plan, call_input, replay_of, in_progress=in_progress)
                    elif in_progress:
                        raise ReplayInProgressError(operation_id, plan, in_progress["at"])
                    else:
                        ok = await _invoke_callback(gate, op, plan, call_input, replay_of)
                else:
                    ok = bool(gate)
                if not ok:
                    raise IrreversibleOperationError(operation_id, plan)
                if not callable(gate) and not self._sync.allow_replays:
                    if in_progress:
                        raise ReplayInProgressError(operation_id, plan, in_progress["at"])
                    if replay_of:
                        raise ReplayBlockedError(operation_id, plan, replay_of)
            elif not self._sync.allow_replays and (replay_of or in_progress):
                if callable(gate):
                    if _accepts(gate, "in_progress"):
                        ok = await _invoke_callback(gate, op, plan, call_input, replay_of, in_progress=in_progress)
                    elif in_progress:
                        raise ReplayInProgressError(operation_id, plan, in_progress["at"])
                    else:
                        ok = await _invoke_callback(gate, op, plan, call_input, replay_of)
                    if not ok:
                        if in_progress:
                            raise ReplayInProgressError(operation_id, plan, in_progress["at"])
                        raise ReplayBlockedError(operation_id, plan, replay_of)
                else:
                    if in_progress:
                        raise ReplayInProgressError(operation_id, plan, in_progress["at"])
                    raise ReplayBlockedError(operation_id, plan, replay_of)

            # Fast-fail before capture/prep hooks if our pending claim was already resolved during approval.
            verify_task = asyncio.create_task(asyncio.to_thread(self._sync._check_pending_owned, slot))
            await _await_uninterruptible(verify_task)
            return await self._perform(op, plan, operation_id, params, query, body, headers, fingerprint, slot, slot_lock)
        except BaseException as err:
            with slot_lock:
                pending = slot["pending"]
                settled = slot["settled"]
                sent = slot["sent"]
            if pending and not settled:
                if sent:
                    def finish_unfinished():
                        with slot_lock:
                            if slot["settled"]:
                                return
                            self._sync._record_unfinished(slot, f"the call did not finish ({err})")

                    t = asyncio.create_task(asyncio.to_thread(finish_unfinished))
                    try:
                        await _await_uninterruptible(t)
                    except asyncio.CancelledError:
                        pass
                else:
                    def finish_void():
                        with slot_lock:
                            if slot["settled"]:
                                return
                            self._sync._void_pending(slot)

                    t = asyncio.create_task(asyncio.to_thread(finish_void))
                    try:
                        await _await_uninterruptible(t)
                    except asyncio.CancelledError:
                        pass
            raise
        finally:
            with _attempts_lock:
                _live_pending_attempts.discard(attempt_id)
            with slot_lock:
                pending_ref = slot.get("pending")
            if pending_ref is not None:
                with self._sync._journal_lock:
                    self._sync._own_pending.pop(pending_ref["seq"], None)
                    self._sync._own_pending_attempts.pop(pending_ref["seq"], None)
            with self._sync._in_flight_lock:
                rest = [m for m in self._sync._in_flight.get(fingerprint, []) if m is not mark]
                if rest:
                    self._sync._in_flight[fingerprint] = rest
                else:
                    self._sync._in_flight.pop(fingerprint, None)

    async def _perform(
        self,
        op: dict,
        plan: dict,
        operation_id: str,
        params: Dict[str, Scalar],
        query: Dict[str, Any],
        body: Any,
        headers: Optional[Dict[str, str]],
        fingerprint: Optional[str],
        slot: Optional[Dict[str, Any]] = None,
        slot_lock: Optional[threading.Lock] = None,
    ) -> dict:
        sources: Dict[str, Any] = {"params": params, "query": query, "request": body}
        before: Any = None
        captured = False
        children = None
        if plan.get("capture"):
            cap = plan["capture"]
            snap = await self.request("get", self._sync._resolve_path(cap, sources), query=self._sync._resolve_query(cap, sources))
            if snap["status"] in (404, 410):
                before = None
            elif snap["status"] < 300:
                before = snap["data"] if snap["data"] is not None else {}
            else:
                raise UndogenError(f"Capture before {operation_id} failed: HTTP {snap['status']}")
            captured = True
            if before is not None and plan.get("children"):
                children = await self._capture_children(plan["children"], params)

        diff_before = None
        if plan.get("checkMode") and plan.get("check") and self._sync.check_conflicts:
            try:
                diff_before = await self.request(
                    "get",
                    self._sync._resolve_path(plan["check"], sources),
                    query=self._sync._resolve_query(plan["check"], sources),
                )
            except UndogenError:
                diff_before = None

        path = fill_path(op["path"], params)
        safe_op_path = _redact_path_for_display(path, op["path"], params)

        async def begin_sending() -> None:
            if slot is None:
                return

            def _do_begin() -> None:
                if slot_lock is not None:
                    with slot_lock:
                        self._sync._begin_sending(slot)
                else:
                    self._sync._begin_sending(slot)

            t = asyncio.create_task(asyncio.to_thread(_do_begin))
            await _await_uninterruptible(t)

        cancelled_after_send = False
        cancel_box = [False]
        try:
            response = await self.request(
                op["method"],
                path,
                query=query,
                headers=headers,
                body=body,
                content_type=op.get("requestContentType"),
                before_send=begin_sending if slot is not None else None,
                safe_path=safe_op_path,
                await_threaded_on_cancel=True,
                _cancel_flag_out=cancel_box,
            )
            cancelled_after_send = cancel_box[0]
        except (UndogenError, OSError) as err:
            if slot and slot["sent"] and not slot["settled"]:
                t = asyncio.create_task(
                    asyncio.to_thread(self._sync._record_unfinished, slot, f"the request did not finish ({err})")
                )
                entry = await _await_uninterruptible(t)
                raise RequestCutOffError(entry, err) from err
            raise

        if slot and response["status"] in (502, 504):
            t = asyncio.create_task(
                asyncio.to_thread(
                    self._sync._record_unfinished,
                    slot,
                    f"the request did not finish (HTTP {response['status']} from a gateway)",
                    response,
                )
            )
            entry = await _await_uninterruptible(t)
            if cancelled_after_send:
                raise asyncio.CancelledError
            return {**response, "entry": entry}
        if response["status"] >= 400:
            if slot:
                def void_4xx():
                    if slot_lock is not None:
                        with slot_lock:
                            if not slot["settled"]:
                                self._sync._void_pending(slot)
                    else:
                        self._sync._void_pending(slot)

                t = asyncio.create_task(asyncio.to_thread(void_4xx))
                await _await_uninterruptible(t)
            if cancelled_after_send:
                raise asyncio.CancelledError
            return response

        sources.update({"response": response["data"], "responseHeaders": response["headers"], "before": before})
        template = plan.get("inverseIfMissing") if captured and before is None and plan.get("inverseIfMissing") else plan.get("inverse")
        inverse = None
        inverse_error = None
        if template:
            try:
                inverse = self._sync._resolve_request(template, sources)
            except UndogenError as err:
                inverse_error = str(err)
        elif plan["strategy"] != "no-side-effects":
            inverse_error = "No inverse for this operation"

        entry: Dict[str, Any] = {
            "seq": slot["pending"]["seq"] if slot else 0,
            "entryId": slot["pending"].get("entryId") if slot and slot.get("pending") else uuid.uuid4().hex,
            "session": self._sync.session,
            "at": _now(),
            "operationId": operation_id,
            "request": {
                "operationId": operation_id,
                "method": op["method"],
                "path": path,
                "pathTemplate": op["path"],
                "params": params,
                "query": query or None,
                "body": body,
                "contentType": op.get("requestContentType"),
            },
            "response": response,
            "plan": {k: plan[k] for k in ("reversibility", "strategy", "confidence")},
            "inverse": inverse,
            "status": "active",
            "undone": False,
        }
        if captured:
            entry["before"] = before
        if children:
            entry["children"] = children
        if inverse_error:
            entry["inverseError"] = inverse_error
        if fingerprint:
            entry["fingerprint"] = fingerprint
            entry["fingerprintVersion"] = 2
        if plan.get("identity"):
            entry["identity"] = plan["identity"]

        if inverse and plan.get("check") and not plan.get("checkMode") and self._sync.check_conflicts:
            try:
                only_echoed = inverse["method"] == "delete" or plan["strategy"] == "soft-delete"
                expected = _expected_state(body, response["data"], only_echoed)
                entry["check"] = {
                    "pathTemplate": plan["check"]["path"],
                    "params": self._sync._resolve_params(plan["check"], sources),
                    "query": self._sync._resolve_query(plan["check"], sources),
                    "expected": expected,
                }
            except UndogenError:
                pass

        if inverse and template and (inverse["method"] == "delete" or plan["strategy"] == "soft-delete"):
            created_by = _created_binding(template)
            if created_by and inverse["params"].get(created_by) is not None:
                entry["created"] = {"param": created_by, "value": inverse["params"][created_by]}
                if template["bindings"][created_by]["from"] == "request":
                    entry["created"]["chosen"] = True

        # Persist the completed write and its resolved inverse BEFORE optional post-write GET work
        # (paired actions / toggles), so cancellation during the post-write GET never drops the write.
        saved_entry: Optional[dict] = entry
        if slot:
            def commit_slot() -> Optional[dict]:
                if slot_lock is not None:
                    with slot_lock:
                        return self._sync._settle_slot(slot, entry)
                return self._sync._settle_slot(slot, entry)

            commit_task = asyncio.create_task(asyncio.to_thread(commit_slot))
            saved_entry, post_commit_cancel = await _await_shielded(commit_task)
            cancelled_after_send = cancelled_after_send or post_commit_cancel
        else:
            def commit_new() -> dict:
                def number(append):
                    next_seq = self._sync._seq + 1
                    entry["seq"] = next_seq
                    append(entry)
                    self._sync._seq = next_seq
                    self._sync._insert(entry)

                self._sync._exclusive(number)
                return entry

            commit_task = asyncio.create_task(asyncio.to_thread(commit_new))
            saved_entry, post_commit_cancel = await _await_shielded(commit_task)
            cancelled_after_send = cancelled_after_send or post_commit_cancel

        if cancelled_after_send:
            raise asyncio.CancelledError

        if saved_entry is not None and inverse and plan.get("check") and diff_before is not None and _is_meaningful_diff_status(diff_before["status"]):
            try:
                after = await self.request(
                    "get",
                    self._sync._resolve_path(plan["check"], sources),
                    query=self._sync._resolve_query(plan["check"], sources),
                )
                if _is_meaningful_diff_status(after["status"]):
                    changed = _changed_state(diff_before, after)
                    check_obj = None
                    is_noop = False
                    if changed:
                        check_obj = {
                            "pathTemplate": plan["check"]["path"],
                            "params": self._sync._resolve_params(plan["check"], sources),
                            "query": self._sync._resolve_query(plan["check"], sources),
                            "expected": changed,
                            "mode": "diff",
                        }
                    elif plan.get("checkMode") == "diff-exact":
                        is_noop = True
                    if check_obj is not None or is_noop:
                        attach_task = asyncio.create_task(
                            asyncio.to_thread(
                                self._sync._attach_check_if_active,
                                saved_entry["seq"],
                                saved_entry.get("entryId"),
                                check=check_obj,
                                noop=is_noop,
                            )
                        )
                        await _await_uninterruptible(attach_task)
            except UndogenError:
                pass

        return {**response, "entry": saved_entry}

    async def undo(
        self,
        entry: Union[dict, int, None] = None,
        *,
        force: bool = False,
        cascade: bool = False,
        cascade_within: Optional[str] = None,
        _dependents_checked: bool = False,
    ) -> dict:
        """Undo one entry (or seq) asynchronously with persistent cross-process undo claim."""
        claim_task = asyncio.create_task(
            asyncio.to_thread(
                self._sync._claim_undo,
                entry,
                force=force,
                cascade=cascade,
                cascade_within=cascade_within,
                dependents_checked=_dependents_checked,
            )
        )
        try:
            target, dependents, attempt_id, claim = await _await_uninterruptible(claim_task)
        except asyncio.CancelledError:
            # If claim_task succeeded before cancellation propagated, release its claim immediately.
            if claim_task.done() and not claim_task.cancelled() and claim_task.exception() is None:
                t_res, _, aid, cl = claim_task.result()
                try:
                    await _await_uninterruptible(
                        asyncio.create_task(
                            asyncio.to_thread(self._sync._release_undo_claim, t_res, aid, cl, False, asyncio.CancelledError())
                        )
                    )
                except BaseException:
                    pass
                finally:
                    with _attempts_lock:
                        _live_undo_attempts.discard(aid)
                    with self._sync._undoing_lock:
                        self._sync._undoing.discard(t_res["seq"])
            raise

        undo_sent = False
        settled_undo = False
        claim_lost = False
        try:
            cascaded: List[dict] = []
            pending_deps = list(dependents)
            while pending_deps:
                for d in reversed(pending_deps):
                    cur_dep = next((e for e in self._sync.journal if e["seq"] == d["seq"]), None)
                    if cur_dep is not None and cur_dep["status"] != "undone":
                        await self.undo(cur_dep, force=force, cascade=True, cascade_within=cascade_within, _dependents_checked=True)
                    after_dep = next((e for e in self._sync.journal if e["seq"] == d["seq"]), None)
                    if after_dep is not None and after_dep["status"] == "undone" and not any(x["seq"] == after_dep["seq"] for x in cascaded):
                        cascaded.append(after_dep)
                await self.refresh()
                pending_deps = self._sync.dependents_of(target)
                if pending_deps:
                    others = [d for d in self._sync.all_dependents_of(target) if d.get("session") != cascade_within] if cascade_within is not None else []
                    if not cascade:
                        raise DependencyError(target, pending_deps, others)
                    if others:
                        raise DependencyError(target, others, [], cascade_refused=True)
            also_undone = (
                " The writes that depended on it were already undone: " + ", ".join(f"#{d['seq']} {d['operationId']}" for d in cascaded) + "."
                if cascaded
                else ""
            )

            if not target.get("inverse") and target["plan"]["strategy"] == "no-side-effects":
                res = await _await_uninterruptible(
                    asyncio.create_task(asyncio.to_thread(self._sync._finish, target, {"status": 204, "data": None, "headers": {}}, attempt_id))
                )
                settled_undo = True
                return res
            if target.get("noop"):
                target.setdefault("undoWarnings", []).append("the call changed nothing, so there was nothing to undo")
                res = await _await_uninterruptible(
                    asyncio.create_task(asyncio.to_thread(self._sync._finish, target, {"status": 204, "data": None, "headers": {}}, attempt_id))
                )
                settled_undo = True
                return res
            if not target.get("inverse"):
                target["status"] = "failed"
                target["undoError"] = f"cannot be undone: {target.get('inverseError')}"
                target.pop("undoClaim", None)
                await _await_uninterruptible(
                    asyncio.create_task(asyncio.to_thread(self._sync._settle_undo, target, attempt_id, require_owned=False))
                )
                settled_undo = True
                raise UndoError(f"Entry #{target['seq']} ({target['operationId']}) cannot be undone: {target.get('inverseError')}", target)

            inverse = self._sync._remap_request(target["inverse"])
            headers: Dict[str, str] = {}
            check = target.get("check")
            if check and not force and self._sync.check_conflicts:
                remapped_check_params = self._sync._remap_params(check["params"])
                check_path = fill_path(check["pathTemplate"], remapped_check_params)
                safe_check_path = _redact_path_for_display(check_path, check["pathTemplate"], remapped_check_params)
                current = await self.request("get", check_path, query=check.get("query"), safe_path=safe_check_path)
                if check.get("mode") == "diff":
                    expects_status = "(status)" in check["expected"]
                    if not _is_meaningful_diff_status(current["status"]) or (not expects_status and current["status"] >= 300):
                        raise UndoError(
                            f"Undo of #{target['seq']}: could not read current state (GET {safe_check_path} -> HTTP {current['status']})"
                            + (f".{also_undone}" if also_undone else ""),
                            target,
                            current,
                        )
                    conflicts = _compare(check["expected"], _state_of(current), "", target["session"])
                    if conflicts:
                        settled_undo = True
                        return await self._conflict(target, conflicts, current, cascaded, attempt_id)
                else:
                    if current["status"] in (404, 410):
                        if inverse["method"] == "delete":
                            target.setdefault("undoWarnings", []).append("the resource was already gone")
                            res = await _await_uninterruptible(
                                asyncio.create_task(asyncio.to_thread(self._sync._finish, target, current, attempt_id))
                            )
                            settled_undo = True
                            return res
                        settled_undo = True
                        return await self._conflict(
                            target,
                            [{"field": "(resource)", "expected": "exists", "actual": f"HTTP {current['status']}"}],
                            current,
                            cascaded,
                            attempt_id,
                        )
                    if current["status"] >= 300:
                        raise UndoError(
                            f"Undo of #{target['seq']}: could not read current state (GET {safe_check_path} -> HTTP {current['status']})"
                            + (f".{also_undone}" if also_undone else ""),
                            target,
                            current,
                        )
                    conflicts = _compare(check["expected"], current["data"], "", target["session"])
                    if conflicts:
                        settled_undo = True
                        return await self._conflict(target, conflicts, current, cascaded, attempt_id)
                etag = current["headers"].get("etag")
                if etag and not etag.startswith("W/") and check_path == inverse["path"]:
                    headers["if-match"] = etag

            if self._sync.idempotency_header:
                headers[str(self._sync.idempotency_header)] = f"undogen-{target['session']}-{target['seq']}-undo"
            target["undoAttempts"] = target.get("undoAttempts", 0) + 1
            safe_inv_path = _redact_path_for_display(inverse["path"], inverse.get("pathTemplate"), inverse.get("params"))

            def on_claim_lost() -> None:
                nonlocal claim_lost
                claim_lost = True

            async def before_inverse_send(check_deps: bool) -> None:
                nonlocal undo_sent
                t = asyncio.create_task(
                    asyncio.to_thread(
                        self._sync._begin_undo_sending,
                        target,
                        claim,
                        cascade_within=cascade_within,
                        check_deps=check_deps,
                        on_claim_lost=on_claim_lost,
                    )
                )
                await _await_uninterruptible(t)
                undo_sent = True

            cancel_box = [False]
            res = await self.request(
                inverse["method"],
                inverse["path"],
                query=inverse.get("query"),
                body=inverse.get("body"),
                content_type=inverse.get("contentType"),
                headers=headers,
                idempotent=inverse["method"] != "post",
                before_send=lambda: before_inverse_send(True),
                safe_path=safe_inv_path,
                await_threaded_on_cancel=True,
                _cancel_flag_out=cancel_box,
            )
            cancelled_after_send = cancel_box[0]
            target["undoResponse"] = res
            if res["status"] == 412:
                settled_undo = True
                return await self._conflict(
                    target,
                    [{"field": "(etag)", "expected": headers.get("if-match"), "actual": "changed"}],
                    res,
                    cascaded,
                    attempt_id,
                )
            if res["status"] >= 400 and not (inverse["method"] == "delete" and res["status"] in (404, 410)):
                target["status"] = "failed"
                if inverse["method"] == "post" and res["status"] in (502, 504):
                    target["undoError"] = (
                        f"{inverse['method'].upper()} {safe_inv_path} -> HTTP {res['status']} "
                        "(gateway error after send; upstream state is uncertain)"
                    )
                    target["undoClaim"] = {**claim, "sent": True}
                    await _await_uninterruptible(
                        asyncio.create_task(asyncio.to_thread(self._sync._settle_undo, target, attempt_id, require_owned=False))
                    )
                    settled_undo = True
                    if cancelled_after_send:
                        raise asyncio.CancelledError
                    raise UndoError(
                        f"Undo of #{target['seq']} ({target['operationId']}) failed: {target['undoError']}"
                        + (f".{also_undone}" if also_undone else ""),
                        target,
                        res,
                    )
                target["undoError"] = f"{inverse['method'].upper()} {safe_inv_path} -> HTTP {res['status']}"
                target.pop("undoClaim", None)
                await _await_uninterruptible(
                    asyncio.create_task(asyncio.to_thread(self._sync._settle_undo, target, attempt_id, require_owned=False))
                )
                settled_undo = True
                if cancelled_after_send:
                    raise asyncio.CancelledError
                raise UndoError(
                    f"Undo of #{target['seq']} ({target['operationId']}) failed: {target['undoError']}" + (f".{also_undone}" if also_undone else ""),
                    target,
                    res,
                )

            identity = target.get("identity")
            if identity and inverse["method"] == "post":
                old = (target["request"].get("params") or {}).get(identity["param"])
                new = get_path(res["data"], identity["responseKey"])
                if new is None:
                    new = get_path(res["data"], "id")
                if old is not None and new is not None:
                    self._sync._record_id(target, identity["param"], old, new)

            # Never mark an entry `undone` when required child restoration was skipped due to cancellation:
            # persist an interrupted partial restoration (keeping `idMap` and an interrupted claim) instead.
            if target.get("children") and cancelled_after_send:
                target["status"] = "failed"
                target["undone"] = False
                target["undoError"] = "undo interrupted after recreating parent; captured children were not restored"
                target["undoClaim"] = {**claim, "sent": True, "parentRecreated": True, "childrenPending": True}
                await _await_uninterruptible(
                    asyncio.create_task(asyncio.to_thread(self._sync._settle_undo, target, attempt_id, require_owned=False))
                )
                settled_undo = True
                raise asyncio.CancelledError

            if target.get("children"):
                await self._restore_children(target, before_send=lambda: before_inverse_send(False))
            fin_res = await _await_uninterruptible(
                asyncio.create_task(asyncio.to_thread(self._sync._finish, target, res, attempt_id))
            )
            settled_undo = True
            if cancelled_after_send:
                raise asyncio.CancelledError
            return fin_res
        except BaseException as err:
            if not settled_undo and not claim_lost:
                t = asyncio.create_task(
                    asyncio.to_thread(self._sync._release_undo_claim, target, attempt_id, claim, undo_sent, err)
                )
                try:
                    await _await_uninterruptible(t)
                except asyncio.CancelledError:
                    pass
            raise
        finally:
            with _attempts_lock:
                _live_undo_attempts.discard(attempt_id)
            with self._sync._undoing_lock:
                self._sync._undoing.discard(target["seq"])

    async def _conflict(
        self,
        target: dict,
        conflicts: List[dict],
        res: dict,
        cascaded: Optional[List[dict]] = None,
        attempt_id: Optional[str] = None,
    ):
        target["status"] = "conflict"
        target["undoError"] = "state changed since the call"
        target.pop("undoClaim", None)
        if attempt_id is not None:
            await _await_uninterruptible(
                asyncio.create_task(asyncio.to_thread(self._sync._settle_undo, target, attempt_id, require_owned=False))
            )
        else:
            await _await_uninterruptible(asyncio.create_task(asyncio.to_thread(self._sync._persist, target)))
            self._sync._insert(target)
        note = ", ".join(f"#{d['seq']} {d['operationId']}" for d in cascaded or [])
        raise ConflictError(target, conflicts, res, f" The writes that depended on it were already undone: {note}." if note else "")

    async def undo_to(self, checkpoint: int, *, force: bool = False, session: Optional[str] = None) -> dict:
        """Undo every entry made after ``checkpoint``, newest first. Always scoped to this session unless ``session`` is passed."""
        await self.refresh()
        if session is None:
            session = self._sync.session
        return await self.undo_all(force=force, after=checkpoint, session=session)

    async def undo_all(
        self,
        *,
        force: bool = False,
        cascade: bool = False,
        after: Optional[int] = None,
        session: Optional[str] = None,
    ) -> dict:
        """Undo everything (or everything after a checkpoint, or one session's writes), newest first."""
        await self.refresh()
        undone, failed = [], []
        for seq in [e["seq"] for e in reversed(list(self._sync.journal))]:
            entry = next((e for e in self._sync.journal if e["seq"] == seq), None)
            if entry is None or entry["status"] == "undone":
                continue
            if after is not None and entry["seq"] <= after:
                continue
            if session is not None and entry.get("session") != session:
                continue
            try:
                await self.undo(entry, force=force, cascade=cascade, cascade_within=session)
                undone.append(next((e for e in self._sync.journal if e["seq"] == seq), entry))
            except UndogenError as err:
                failed.append({"entry": next((e for e in self._sync.journal if e["seq"] == seq), entry), "error": err})
        return {"undone": undone, "failed": failed}

    async def plan_undo(
        self,
        entry_or_seq: Union[dict, int, None] = None,
        *,
        force: bool = False,
        cascade: bool = False,
        check_conflicts: bool = True,
    ) -> dict:
        """Strictly read-only dry-run undo for one entry (or the default latest entry)."""
        await asyncio.to_thread(self._sync._refresh_readonly)
        target = self._sync._resolve_plan_target(entry_or_seq)
        if target is None:
            if entry_or_seq is None:
                return _summarize_plan([])
            missing_seq = entry_or_seq if isinstance(entry_or_seq, int) else entry_or_seq["seq"]
            missing_op = "" if isinstance(entry_or_seq, int) else entry_or_seq.get("operationId", "")
            return _summarize_plan([
                {
                    "seq": missing_seq,
                    "operationId": missing_op,
                    "status": "missing",
                    "willRun": False,
                    "inverse": None,
                    "reason": f"No journal entry #{missing_seq}",
                }
            ])

        planned_seqs: set = set()
        emitted_seqs: set = set()
        overlays: List[dict] = []
        get_cache: Dict[Any, Any] = {}
        steps: List[dict] = []
        await self._plan_target_steps(
            target,
            force=force,
            cascade=cascade,
            check_conflicts=check_conflicts,
            planned_seqs=planned_seqs,
            emitted_seqs=emitted_seqs,
            overlays=overlays,
            get_cache=get_cache,
            steps=steps,
            cascade_within=None,
            is_cascade=False,
        )
        return _summarize_plan(steps)

    async def plan_undo_all(
        self,
        *,
        force: bool = False,
        cascade: bool = False,
        after: Optional[int] = None,
        session: Optional[str] = None,
        check_conflicts: bool = True,
    ) -> dict:
        """Strictly read-only dry-run undo for all matching entries, newest first."""
        await asyncio.to_thread(self._sync._refresh_readonly)
        candidates = [
            e
            for e in reversed(list(self._sync.journal))
            if e["status"] != "undone"
            and (after is None or e["seq"] > after)
            and (session is None or e.get("session") == session)
        ]
        planned_seqs: set = set()
        emitted_seqs: set = set()
        overlays: List[dict] = []
        get_cache: Dict[Any, Any] = {}
        steps: List[dict] = []
        for entry in candidates:
            if entry["seq"] in emitted_seqs:
                continue
            await self._plan_target_steps(
                entry,
                force=force,
                cascade=cascade,
                check_conflicts=check_conflicts,
                planned_seqs=planned_seqs,
                emitted_seqs=emitted_seqs,
                overlays=overlays,
                get_cache=get_cache,
                steps=steps,
                cascade_within=session,
                is_cascade=False,
            )
        return _summarize_plan(steps)

    async def _plan_target_steps(
        self,
        target: dict,
        *,
        force: bool,
        cascade: bool,
        check_conflicts: bool,
        planned_seqs: set,
        emitted_seqs: set,
        overlays: List[dict],
        get_cache: Dict[Any, Any],
        steps: List[dict],
        cascade_within: Optional[str],
        is_cascade: bool,
    ) -> None:
        if target["seq"] in emitted_seqs:
            return
        pre = self._sync._plan_precheck(target, is_cascade=is_cascade, force=force)
        if pre is not None:
            emitted_seqs.add(target["seq"])
            steps.append(pre)
            self._sync._plan_record_outcome(pre, None, planned_seqs, overlays, target)
            return

        inverse = copy.deepcopy(self._sync._remap_request(target["inverse"]))
        display_inverse = _redact_request_for_display(inverse)
        all_deps = [d for d in self._sync.all_dependents_of(target) if d["seq"] not in planned_seqs]
        if all_deps:
            if not cascade:
                step = self._sync._build_plan_step_base(target, is_cascade)
                step["status"] = "blocked-by-dependents"
                step["inverse"] = display_inverse
                step["dependents"] = [{"seq": d["seq"], "operationId": d["operationId"], "session": d.get("session", "")} for d in all_deps]
                names = ", ".join(f"#{d['seq']} {d['operationId']}" for d in all_deps)
                step["reason"] = f"would orphan later writes: {names}. Undo those first, or pass cascade=True."
                emitted_seqs.add(target["seq"])
                steps.append(step)
                return
            if cascade_within is not None:
                others = [d for d in all_deps if d.get("session") != cascade_within]
                if others:
                    step = self._sync._build_plan_step_base(target, is_cascade)
                    step["status"] = "blocked-by-dependents"
                    step["inverse"] = display_inverse
                    step["dependents"] = [{"seq": d["seq"], "operationId": d["operationId"], "session": d.get("session", "")} for d in others]
                    names = ", ".join(f"#{d['seq']} {d['operationId']} (session {d.get('session')})" for d in others)
                    step["reason"] = f"would orphan later writes from other sessions: {names}. Undo those sessions' writes first."
                    emitted_seqs.add(target["seq"])
                    steps.append(step)
                    return
            for dep in reversed(all_deps):
                if dep["seq"] not in emitted_seqs and dep["seq"] not in planned_seqs:
                    await self._plan_target_steps(
                        dep,
                        force=force,
                        cascade=True,
                        check_conflicts=check_conflicts,
                        planned_seqs=planned_seqs,
                        emitted_seqs=emitted_seqs,
                        overlays=overlays,
                        get_cache=get_cache,
                        steps=steps,
                        cascade_within=cascade_within,
                        is_cascade=True,
                    )
            remaining = [d for d in all_deps if d["seq"] not in planned_seqs]
            if remaining:
                step = self._sync._build_plan_step_base(target, is_cascade)
                step["status"] = "blocked-by-dependents"
                step["inverse"] = display_inverse
                step["dependents"] = [{"seq": d["seq"], "operationId": d["operationId"], "session": d.get("session", "")} for d in remaining]
                names = ", ".join(f"#{d['seq']} {d['operationId']}" for d in remaining)
                step["reason"] = f"blocked because dependent write(s) cannot be undone: {names}."
                emitted_seqs.add(target["seq"])
                steps.append(step)
                return

        step = self._sync._build_plan_step_base(target, is_cascade)
        step["inverse"] = display_inverse
        check = target.get("check")
        current = None
        fetch_error = None
        check_path = None
        check_key = None
        remapped_check_params = None
        if check and check_conflicts and self._sync.check_conflicts:
            entry_secrets = _collect_secret_strings(target)
            safe_check_path: Optional[str] = None
            try:
                remapped_check_params = self._sync._remap_params(check["params"])
                check_path = fill_path(check["pathTemplate"], remapped_check_params)
                safe_check_path = _redact_path_for_display(check_path, check.get("pathTemplate"), remapped_check_params)
                check_key = (check_path, _stable_js(check.get("query") or None))
            except UndogenError as err:
                fetch_error = _redact_free_text(str(err), entry_secrets)
            if fetch_error is None and check_key is not None:
                if check_key in get_cache:
                    cached = get_cache[check_key]
                    if cached[0] == "ok":
                        current = cached[1]
                    else:
                        fetch_error = cached[1]
                else:
                    try:
                        current = await self.request("get", check_path, query=check.get("query"), safe_path=safe_check_path)
                        get_cache[check_key] = ("ok", current)
                    except UndogenError as err:
                        fetch_error = _redact_free_text(str(err), entry_secrets)
                        get_cache[check_key] = ("err", fetch_error)
        step = self._sync._plan_finalize_with_check(
            target,
            step,
            inverse,
            current,
            fetch_error,
            force=force,
            overlays=overlays,
            check_path=check_path,
            check_key=check_key,
            remapped_check_params=remapped_check_params,
        )
        emitted_seqs.add(target["seq"])
        steps.append(step)
        self._sync._plan_record_outcome(step, inverse, planned_seqs, overlays, target)

    async def request(
        self,
        method: str,
        path: str,
        *,
        query: Optional[Dict[str, Any]] = None,
        body: Any = None,
        headers: Optional[Dict[str, str]] = None,
        content_type: Optional[str] = None,
        idempotent: Optional[bool] = None,
        safe_path: Optional[str] = None,
        before_send: Optional[Callable[[], Any]] = None,
        on_send: Optional[Callable[[], None]] = None,
        await_threaded_on_cancel: bool = False,
        _cancel_flag_out: Optional[List[bool]] = None,
    ) -> dict:
        """Low-level async request, not journaled. Supports async and sync headers, before_request, and transport.

        Cancellation semantics:
        - Default ``urllib`` and synchronous custom transports run in a worker thread; when ``await_threaded_on_cancel``
          is enabled, caller cancellation waits for the already-started thread to finish (via ``_await_shielded``) so
          completed writes are never lost, then propagates ``CancelledError``.
        - Asynchronous custom transports receive standard cooperative asyncio cancellation; for write-ahead calls
          (``before_send``) and undos, transmission is recorded beforehand so cancellation after send persists
          ``outcome="unknown"`` or an interrupted ``undoClaim``.
        """
        url = self._sync.base_url + path
        if query:
            url += "?" + urllib.parse.urlencode({k: _query_value(v) for k, v in query.items()})
        base = await _invoke_callback(self._headers) if callable(self._headers) else (self._headers or {})
        merged: Dict[str, Any] = {}
        for layer in ({"accept": "application/json"}, headers or {}, base):
            for k, v in layer.items():
                merged[k.lower()] = (k, v)
        all_headers = dict(merged.values())
        data, ct = _encode_body(body, content_type)
        if ct:
            all_headers["content-type"] = ct
        out = OutgoingRequest(method.upper(), url, all_headers, data, timeout=self._sync.timeout)
        if self._before_request:
            await _invoke_callback(self._before_request, out)
        can_retry = idempotent if idempotent is not None else method.lower() in ("get", "put", "delete")
        display_path = safe_path or _redact_query_string(path)
        attempt = 0
        notified_send = False
        while True:
            if before_send:
                await _invoke_callback(before_send)
            if not notified_send:
                notified_send = True
                if on_send:
                    on_send()
            if self._transport is not None:
                is_async_tr = _is_async_callable(self._transport)
                try:
                    if is_async_tr:
                        res = await self._transport(out)
                    else:
                        worker = asyncio.create_task(asyncio.to_thread(self._transport, out))
                        if await_threaded_on_cancel:
                            res, was_cancelled = await _await_shielded(worker)
                            if was_cancelled and _cancel_flag_out is not None:
                                _cancel_flag_out[0] = True
                        else:
                            res = await worker
                        if inspect.isawaitable(res):
                            res = await res
                except (TimeoutError, socket.timeout, ConnectionError, OSError, http.client.HTTPException, ssl.SSLError, UndogenError) as err:
                    if _cancel_flag_out and _cancel_flag_out[0]:
                        raise asyncio.CancelledError from err
                    if can_retry and attempt < self._sync.retries:
                        await asyncio.sleep(self._sync.retry_delay * 2**attempt)
                        attempt += 1
                        continue
                    if isinstance(err, UndogenError):
                        raise
                    raise UndogenError(f"{out.method} {display_path} failed: {_redact_free_text(str(err))}") from err
                status, res_data, hdrs = _validate_transport_response(res)
                rate_limited = status == 429 or (status == 403 and "retry-after" in hdrs)
                transient = rate_limited or (status in (502, 503, 504) and can_retry)
                if transient and attempt < self._sync.retries and not (_cancel_flag_out and _cancel_flag_out[0]):
                    ra = _retry_after(hdrs.get("retry-after"))
                    await asyncio.sleep(self._sync.retry_delay * 2**attempt if ra is None else ra)
                    attempt += 1
                    continue
                return {"status": status, "data": res_data, "headers": hdrs}

            req = urllib.request.Request(out.url, data=out.body, headers=out.headers, method=out.method)
            try:
                worker = asyncio.create_task(asyncio.to_thread(_urllib_send, req, display_path, out.method, self._sync.timeout))
                if await_threaded_on_cancel:
                    (kind, status, raw, raw_hdrs), was_cancelled = await _await_shielded(worker)
                    if was_cancelled and _cancel_flag_out is not None:
                        _cancel_flag_out[0] = True
                else:
                    kind, status, raw, raw_hdrs = await worker
            except (urllib.error.URLError, TimeoutError, socket.timeout, ConnectionError, http.client.HTTPException, ssl.SSLError) as err:
                if _cancel_flag_out and _cancel_flag_out[0]:
                    raise asyncio.CancelledError from err
                if can_retry and attempt < self._sync.retries:
                    await asyncio.sleep(self._sync.retry_delay * 2**attempt)
                    attempt += 1
                    continue
                raise UndogenError(f"{out.method} {display_path} failed: {_redact_free_text(str(err))}") from err
            if kind == "ok":
                return _result(status, raw, raw_hdrs)
            rate_limited = status == 429 or (status == 403 and any(k.lower() == "retry-after" for k in raw_hdrs))
            transient = rate_limited or (status in (502, 503, 504) and can_retry)
            if transient and attempt < self._sync.retries and not (_cancel_flag_out and _cancel_flag_out[0]):
                lower = {k.lower(): v for k, v in raw_hdrs.items()}
                ra = _retry_after(lower.get("retry-after"))
                await asyncio.sleep(self._sync.retry_delay * 2**attempt if ra is None else ra)
                attempt += 1
                continue
            return _result(status, raw, raw_hdrs)

    async def _capture_children(self, plans: List[dict], params: Dict[str, Scalar]) -> List[dict]:
        out = []
        for child in plans:
            try:
                path = fill_path(child["list"]["path"], params)
            except UndogenError:
                continue
            res = await self.request("get", path)
            if res["status"] >= 300 or not isinstance(res["data"], list):
                continue
            group: Dict[str, Any] = {"plan": child, "params": dict(params), "items": res["data"]}
            if child.get("children"):
                nested = []
                for item in res["data"]:
                    cid = get_path(item, child["idKey"])
                    nested.append([] if cid is None else await self._capture_children(child["children"], {**params, child["param"]: cid}))
                group["itemChildren"] = nested
            out.append(group)
        return out

    async def _restore_children(
        self,
        target: dict,
        groups: Optional[List[dict]] = None,
        *,
        before_send: Optional[Callable[[], Any]] = None,
    ) -> None:
        for group in target.get("children") or [] if groups is None else groups:
            params = self._sync._remap_params(group["params"], target.get("idMap"))
            create = group["plan"]["create"]
            for index, item in enumerate(group["items"]):
                fields = create["body"]["fields"]
                body = item if fields == "*" else {k: item[k] for k in fields if isinstance(item, dict) and k in item}
                op = self._sync.bundle.operations.get(create["operationId"], {})
                path = fill_path(create["path"], params)
                safe_path = _redact_path_for_display(path, create["path"], params)
                res = await self.request(
                    "post",
                    path,
                    body=body,
                    content_type=op.get("requestContentType"),
                    idempotent=False,
                    before_send=before_send,
                    safe_path=safe_path,
                )
                if res["status"] >= 300:
                    target.setdefault("undoWarnings", []).append(f"re-creating a child with {create['operationId']} failed: HTTP {res['status']}")
                    continue
                old, new = get_path(item, group["plan"]["idKey"]), get_path(res["data"], group["plan"]["idKey"])
                if old is not None and new is not None:
                    self._sync._record_id(target, group["plan"]["param"], old, new)
                nested = (group.get("itemChildren") or [None] * len(group["items"]))[index]
                if nested:
                    await self._restore_children(target, nested, before_send=before_send)
