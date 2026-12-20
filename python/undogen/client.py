"""A Python runtime for undogen: journal every write with the request that undoes it.

It reads the bundle written by ``undogen compile spec.yaml -o undogen.json`` (the
operations and compiled undo plans), so the compiling and verifying stays in one
place and Python agents get the same behaviour as the TypeScript client:

- irreversible and unknown calls are blocked unless approved
- identical irreversible calls are refused a second time (replays)
- before undoing, the state the call produced is re-read; if someone else
  changed it, the undo stops with ConflictError instead of overwriting them
- undo requests carry an Idempotency-Key and If-Match when the API sends ETags
- resources re-created by undo get new ids, which later undos follow
- undoing a create that later writes depend on raises DependencyError (or cascades)
"""

from __future__ import annotations

import atexit
import contextlib
import copy
from decimal import Decimal
import errno
import hashlib
import http.client
import inspect
import json
import math
import os
import re
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import weakref
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Union

from .redact import (
    SECRET_KEY_RE as _SECRET_KEY_RE,
    collect_secret_strings as _collect_secret_strings,
    redact_conflicts as _redact_conflicts,
    redact_free_text as _redact_free_text,
    redact_path_for_display as _redact_path_for_display,
    redact_query_string as _redact_query_string,
    redact_request_for_display as _redact_request_for_display,
    redact_secrets as _redact_secrets,
)

Scalar = Union[str, int, float]


class UndogenError(Exception):
    """Base class for undogen errors."""


class IrreversibleOperationError(UndogenError):
    def __init__(self, operation_id: str, plan: dict):
        reasons = "; ".join(plan.get("reasons") or []) or "no inverse"
        super().__init__(
            f"Refusing to run {operation_id}: it is {plan['reversibility']} ({reasons}). "
            "Pass allow_irreversible to approve it explicitly."
        )
        self.operation_id = operation_id
        self.plan = plan


class ReplayBlockedError(IrreversibleOperationError):
    def __init__(self, operation_id: str, plan: dict, previous: dict):
        super().__init__(operation_id, plan)
        self.previous = previous
        if previous.get("outcome") == "unknown":
            earlier = f"may already have run (#{previous['seq']} at {previous['at']} didn't finish)"
        elif previous.get("outcome") == "pending":
            earlier = f"was started as #{previous['seq']} at {previous['at']} with no result recorded yet (still running, or its process stopped)"
        else:
            earlier = f"already ran as #{previous['seq']} at {previous['at']}"
        self.args = (
            f"Refusing to repeat {operation_id}: an identical irreversible call {earlier}. "
            "Approve it with an allow_irreversible function (it receives replay_of) or set allow_replays.",
        )


class ReplayInProgressError(IrreversibleOperationError):
    """An irreversible call identical to one that hasn't finished yet (retried after a timeout, or sent twice in parallel)."""

    def __init__(self, operation_id: str, plan: dict, started_at: str):
        super().__init__(operation_id, plan)
        self.started_at = started_at
        self.args = (
            f"Refusing to repeat {operation_id}: an identical irreversible call started at {started_at} and hasn't "
            "finished yet. Approve it with an allow_irreversible function that takes in_progress, or set allow_replays.",
        )


class RequestCutOffError(UndogenError):
    """An irreversible or unknown request that didn't finish: journaled as ``entry`` (outcome unknown)."""

    def __init__(self, entry: dict, cause: BaseException):
        super().__init__(
            f"{cause}. {entry['operationId']} may or may not have happened: undogen journaled it as #{entry['seq']}, "
            "so repeating it needs approval again. Check whether it happened before retrying."
        )
        self.entry = entry
        self.cause = cause


class JournalLockedError(UndogenError):
    """A journal file stayed locked longer than the store waits (a hung writer, or a lock left on another host)."""

    def __init__(self, path: str, holder: Optional[dict], waited: float):
        who = f"by process {holder.get('pid')} on {holder.get('host')} (since {holder.get('at')}) " if holder else ""
        super().__init__(
            f"The journal {path} has been locked {who}for over {int(waited * 1000)}ms. Writers hold it only for a "
            f"moment, so it is probably left over: if no process is writing to the journal, delete {path}.lock."
        )
        self.path = path
        self.holder = holder


def _format_provisional_id_map(id_map: Optional[Dict[str, Dict[str, Any]]]) -> str:
    if not id_map:
        return ""
    parts: List[str] = []
    for param, mapping in id_map.items():
        if not isinstance(mapping, dict) or not mapping:
            continue
        if _SECRET_KEY_RE.search(str(param)):
            parts.append(f"{param}: ‹hidden›")
        else:
            pairs = [f"{old_id}->{new_id}" for old_id, new_id in mapping.items()]
            parts.append(f"{param}: {', '.join(pairs)}")
    return f"; recreated resource IDs from this attempt (not persisted): {'; '.join(parts)}" if parts else ""


class UndoError(UndogenError):
    def __init__(
        self,
        message: str,
        entry: dict,
        response: Optional[dict] = None,
        provisional_id_map: Optional[Dict[str, Dict[str, Any]]] = None,
    ):
        super().__init__(message)
        self.entry = entry
        self.response = response
        self.provisional_id_map = copy.deepcopy(provisional_id_map) if provisional_id_map else None


class ConflictError(UndoError):
    """The state an entry produced was changed by someone else; undoing would overwrite their change."""

    def __init__(self, entry: dict, conflicts: List[dict], response: Optional[dict] = None, suffix: str = ""):
        safe_conflicts = _redact_conflicts(conflicts)
        what = "; ".join(f"{c['field']}: expected {json.dumps(c['expected'])}, found {json.dumps(c['actual'])}" for c in safe_conflicts)
        super().__init__(
            f"Undo of #{entry['seq']} ({entry['operationId']}) refused: the state it wrote has changed since ({what}). "
            "Pass force=True to overwrite anyway." + suffix,
            entry,
            response,
        )
        self.conflicts = safe_conflicts


class DependencyError(UndoError):
    def __init__(
        self,
        entry: dict,
        dependents: List[dict],
        others: Union[List[dict], bool, None] = None,
        cascade_refused: bool = False,
        other_sessions: bool = False,  # the earlier name of cascade_refused
    ):
        # Also accepts the earlier (entry, dependents, other_sessions: bool) form.
        if isinstance(others, bool):
            cascade_refused, others = cascade_refused or others, None
        cascade_refused = cascade_refused or other_sessions
        def names(ds: List[dict], with_session: bool) -> str:
            return ", ".join(f"#{d['seq']} {d['operationId']}" + (f" (session {d.get('session')})" if with_session else "") for d in ds)

        head = f"Undo of #{entry['seq']} ({entry['operationId']}) would orphan later writes"
        if cascade_refused:
            message = f"{head} from other sessions: {names(dependents, True)}. Cascade doesn't touch other sessions: undo those sessions' writes first."
        elif others:
            message = f"{head} that use it: {names(dependents, False)}. Undo those first. (A cascade would stop at writes from other sessions: {names(others, True)}.)"
        else:
            message = f"{head} that use it: {names(dependents, False)}. Undo those first, or pass cascade=True."
        super().__init__(message, entry)
        self.dependents = dependents


_META_KEY = "$undogenMeta"
JOURNAL_FORMAT_VERSION = 2
ABSENT_SENTINEL = "$undogenAbsent"
_MARKER_KEY = "$undogenMarker"
_MAX_REAP_GENERATIONS = 8

# Unique per-interpreter token so unknown same-PID owners (e.g. subinterpreters or external records) are treated conservatively.
_RUNTIME_INSTANCE_ID = uuid.uuid4().hex

# In-process sets of active pending-call and undo attemptIds so same-PID liveness checks stay accurate.
_live_pending_attempts: set = set()
_live_undo_attempts: set = set()
_attempts_lock = threading.Lock()


def _is_meta_record(entry: Any) -> bool:
    return isinstance(entry, dict) and entry.get(_META_KEY) is True


def _validate_meta_version(meta: dict) -> None:
    if "formatVersion" not in meta:
        return
    ver = meta["formatVersion"]
    if isinstance(ver, bool) or not isinstance(ver, int) or ver < 1 or ver > JOURNAL_FORMAT_VERSION:
        raise UndogenError(
            f"Unsupported journal formatVersion {ver!r} (this undogen supports versions 1..{JOURNAL_FORMAT_VERSION}); "
            "upgrade undogen before reading or modifying this journal"
        )


def _is_owner_alive(owner: dict, live_set: Optional[set] = None) -> bool:
    cur_host = socket.gethostname()
    if owner.get("host") != cur_host:
        return True  # remote host: cannot verify, treat conservatively as live
    pid = owner.get("pid")
    if pid == os.getpid():
        # Only trust our in-process set when the owner explicitly belongs to this interpreter instance;
        # unknown same-PID records are treated conservatively as live.
        if owner.get("runtimeId") == _RUNTIME_INSTANCE_ID:
            attempt_id = owner.get("attemptId")
            if attempt_id and live_set is not None:
                with _attempts_lock:
                    return attempt_id in live_set
            return True
        return True
    return _alive(pid)


def live_entries(versions: List[dict]) -> List[dict]:
    """Latest version of each entry, in seq order; ``void`` entries are calls that never happened."""
    by_seq: Dict[int, dict] = {}
    for e in versions:
        if _is_meta_record(e):
            continue
        by_seq[e["seq"]] = e
    return [by_seq[k] for k in sorted(by_seq) if by_seq[k].get("outcome") != "void"]


class _MemoryCursor:
    __slots__ = ("index", "gen")

    def __init__(self, index: int = 0, gen: int = 0) -> None:
        self.index = index
        self.gen = gen


class MemoryJournalStore:
    """In-memory journal store with the same atomic update/cursor semantics as ``FileJournalStore``."""

    def __init__(self) -> None:
        self._versions: List[dict] = []
        self._high_water_seq = 0
        self._rewrite_gen = 0
        self._lock = threading.RLock()
        self._default_cursor = _MemoryCursor()
        self._cursors: "weakref.WeakKeyDictionary[Any, _MemoryCursor]" = weakref.WeakKeyDictionary()

    @property
    def high_water_seq(self) -> int:
        with self._lock:
            return self._high_water_seq

    def _cursor_for(self, consumer: Any = None) -> _MemoryCursor:
        if consumer is None:
            return self._default_cursor
        cur = self._cursors.get(consumer)
        if cur is None:
            cur = _MemoryCursor(0, self._rewrite_gen)
            self._cursors[consumer] = cur
        return cur

    def load(self) -> List[dict]:
        with self._lock:
            return [copy.deepcopy(e) for e in live_entries(self._versions)]

    def load_for(self, consumer: Any = None) -> tuple:
        with self._lock:
            cur = self._cursor_for(consumer)
            cur.index = len(self._versions)
            cur.gen = self._rewrite_gen
            return [copy.deepcopy(e) for e in live_entries(self._versions)], self._high_water_seq

    def save(self, entry: dict) -> None:
        with self._lock:
            if isinstance(entry.get("seq"), int):
                self._high_water_seq = max(self._high_water_seq, entry["seq"])
            self._versions.append(copy.deepcopy(entry))

    def update(self, fn: Callable[..., Any]) -> Any:
        return self._update_cursor(self._default_cursor, fn)

    def update_for(self, consumer: Any, fn: Callable[..., Any]) -> Any:
        with self._lock:
            cursor = self._cursor_for(consumer)
            return self._update_cursor(cursor, fn)

    def _update_cursor(self, cursor: _MemoryCursor, fn: Callable[..., Any]) -> Any:
        with self._lock:
            full = cursor.gen != self._rewrite_gen or cursor.index > len(self._versions)
            start = 0 if full else cursor.index
            newer = [copy.deepcopy(e) for e in self._versions[start:]]
            cursor.index = len(self._versions)
            cursor.gen = self._rewrite_gen

            def append(entry: dict) -> None:
                if isinstance(entry.get("seq"), int):
                    self._high_water_seq = max(self._high_water_seq, entry["seq"])
                self._versions.append(copy.deepcopy(entry))

            meta = {"full": full, "highWaterSeq": self._high_water_seq}
            if _accepts_positional_or_kw(fn, 3, "meta"):
                return fn(newer, append, meta)
            return fn(newer, append)

    def resolve(self, seq: int, resolution: str, *, note: Optional[str] = None, force: bool = False) -> dict:
        with self._lock:
            updated = _apply_resolution(self._versions, seq, resolution, note=note, force=force)
            self._high_water_seq = max(self._high_water_seq, seq)
            self._versions.append(copy.deepcopy(updated))
            return copy.deepcopy(updated)

    def prune(
        self,
        *,
        older_than_seconds: Optional[float] = None,
        keep_last: Optional[int] = None,
        include_irreversible: bool = False,
        dry_run: bool = False,
        now: Optional[float] = None,
    ) -> dict:
        _validate_prune_args(older_than_seconds=older_than_seconds, keep_last=keep_last)
        with self._lock:
            kept, result, max_seq = _compute_prune(
                self._versions,
                older_than_seconds=older_than_seconds,
                keep_last=keep_last,
                include_irreversible=include_irreversible,
                now=now,
            )
            if not dry_run:
                self._high_water_seq = max(self._high_water_seq, max_seq)
                self._versions = [copy.deepcopy(e) for e in kept]
                self._rewrite_gen += 1
            return result


# Journal lock files this process holds right now (removed if it exits mid-write).
_held_locks: Dict[str, str] = {}
_exit_hook_installed = False
# One writer at a time per journal file within this process (the lock file covers other processes).
_file_locks: Dict[str, threading.Lock] = {}
_file_locks_guard = threading.Lock()


def _unlink_if_matches(path: str, expected: str) -> bool:
    """Read and close ``path`` BEFORE unlinking so cleanup works on Windows too."""
    try:
        with open(path, encoding="utf-8") as f:
            content = f.read()
    except OSError:
        return False
    if content != expected:
        return False
    try:
        os.unlink(path)
        return True
    except OSError:
        return False


def _release_held_locks() -> None:
    for lock_path, mine in list(_held_locks.items()):
        _unlink_if_matches(lock_path, mine)
    _held_locks.clear()


def _alive(pid: Any) -> bool:
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return True  # can't tell: treat as held
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        process_query_limited_information = 0x1000
        still_active = 259
        error_invalid_parameter = 87
        if hasattr(ctypes, "WinDLL"):
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            get_last_error = ctypes.get_last_error
        else:
            kernel32 = ctypes.windll.kernel32
            kernel32.GetLastError.restype = wintypes.DWORD
            get_last_error = kernel32.GetLastError
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel32.GetExitCodeProcess.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        handle = kernel32.OpenProcess(process_query_limited_information, False, pid)
        if not handle:
            # Only ERROR_INVALID_PARAMETER (87) proves the PID does not exist; treat access-denied and
            # unexpected OS errors conservatively as alive so we never evict a live lock owner.
            return get_last_error() != error_invalid_parameter
        try:
            code = wintypes.DWORD()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return True
            return code.value == still_active
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return True  # exists, owned by someone else
    return True


_LOCK_STALE_GRACE_SECONDS = 1.0
_REAP_STALE_SECONDS = 5.0
_LINK_FALLBACK_ERRNOS = tuple(
    e
    for e in (
        getattr(errno, "EXDEV", None),
        getattr(errno, "EPERM", None),
        getattr(errno, "ENOSYS", None),
        getattr(errno, "ENOTSUP", None),
        getattr(errno, "EOPNOTSUPP", None),
    )
    if e is not None
)


def _parse_lock_holder(raw: str) -> Optional[dict]:
    try:
        holder = json.loads(raw)
    except ValueError:
        return None
    if (
        isinstance(holder, dict)
        and isinstance(holder.get("pid"), int)
        and not isinstance(holder.get("pid"), bool)
        and isinstance(holder.get("host"), str)
        and isinstance(holder.get("at"), str)
    ):
        return holder
    return None


def _lock_staleness(raw: str, age: float, host: str):
    holder = _parse_lock_holder(raw)
    if holder is not None:
        # Never evict a live process (including another thread/worker sharing this PID).
        return holder["host"] == host and not _alive(holder["pid"]), holder
    # Give empty or unparseable lock files a grace window so a concurrent fallback O_CREAT|O_EXCL write isn't reaped mid-write.
    return age > _LOCK_STALE_GRACE_SECONDS, None


def _try_acquire_lock_file(lock_path: str, mine: str) -> bool:
    tmp = f"{lock_path}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    use_fallback = False
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(mine)
        try:
            os.link(tmp, lock_path)
            return True
        except FileExistsError:
            return False
        except OSError as err:
            if err.errno in _LINK_FALLBACK_ERRNOS:
                use_fallback = True
            else:
                raise
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass
    if not use_fallback:
        return False
    try:
        fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return False
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(mine)
    # Revalidate ownership after fallback write so a slow fallback writer cannot proceed after being reaped.
    try:
        with open(lock_path, encoding="utf-8") as f:
            return f.read() == mine
    except OSError:
        return False


def _reap_stale_lock(lock_path: str, expected_raw: str, host: str, pid: int) -> bool:
    """Serialize stale-lock removal using monotonic per-stale-lock generation files (``<lock>.reap.<hash>.<gen>``).

    Contenders never unlink-and-recreate a dead reaper file in place; instead they atomically race to create the
    next generation ``<gen + 1>``. Only the sole winner of the newest generation cleans up ``lock_path`` and dead
    predecessors after re-verifying ``lock_path`` still matches ``expected_raw``.
    """
    legacy_reap_path = lock_path + ".reap"
    dead_legacy_raw: Optional[str] = None
    try:
        with open(legacy_reap_path, encoding="utf-8") as f:
            legacy_raw = f.read()
        legacy_age = time.time() - os.stat(legacy_reap_path).st_mtime
        legacy_holder = _parse_lock_holder(legacy_raw)
        if legacy_holder is not None:
            legacy_stale = legacy_holder["host"] == host and not _alive(legacy_holder["pid"])
        else:
            legacy_stale = legacy_age > _REAP_STALE_SECONDS
        if not legacy_stale:
            return False
        dead_legacy_raw = legacy_raw
    except FileNotFoundError:
        pass
    except OSError:
        return False

    stale_tag = hashlib.sha256(expected_raw.encode("utf-8")).hexdigest()[:16]
    reap_mine = json.dumps({"pid": pid, "host": host, "at": _now(), "nonce": uuid.uuid4().hex[:8]}, separators=(",", ":"))
    dead_predecessors: List[tuple] = []
    my_reap_path: Optional[str] = None

    for gen in range(_MAX_REAP_GENERATIONS):
        candidate = f"{lock_path}.reap.{stale_tag}.{gen}"
        if _try_acquire_lock_file(candidate, reap_mine):
            my_reap_path = candidate
            break
        try:
            with open(candidate, encoding="utf-8") as f:
                reap_raw = f.read()
            reap_age = time.time() - os.stat(candidate).st_mtime
        except FileNotFoundError:
            return False
        except OSError:
            return False
        reap_holder = _parse_lock_holder(reap_raw)
        if reap_holder is not None:
            reap_stale = reap_holder["host"] == host and not _alive(reap_holder["pid"])
        else:
            reap_stale = reap_age > _REAP_STALE_SECONDS
        if not reap_stale:
            return False
        dead_predecessors.append((candidate, reap_raw))

    if my_reap_path is None:
        return False

    try:
        try:
            with open(lock_path, encoding="utf-8") as f:
                current_raw = f.read()
            current_age = time.time() - os.stat(lock_path).st_mtime
        except FileNotFoundError:
            return True
        except OSError:
            return False
        if current_raw != expected_raw:
            return False
        stale, _ = _lock_staleness(current_raw, current_age, host)
        if not stale:
            return False
        try:
            os.unlink(lock_path)
        except FileNotFoundError:
            pass
        return True
    finally:
        for dead_path, dead_raw in dead_predecessors:
            _unlink_if_matches(dead_path, dead_raw)
        if dead_legacy_raw is not None:
            _unlink_if_matches(legacy_reap_path, dead_legacy_raw)
        _unlink_if_matches(my_reap_path, reap_mine)


def _read_exact(f, length: int) -> bytes:
    """Read exactly ``length`` bytes from ``f``, handling short reads explicitly."""
    if length <= 0:
        return b""
    chunks: List[bytes] = []
    remaining = length
    while remaining > 0:
        part = f.read(remaining)
        if not part:
            got = length - remaining
            raise OSError(f"Unexpected short read on journal file (expected {length} bytes, got {got})")
        chunks.append(part)
        remaining -= len(part)
    return b"".join(chunks) if len(chunks) > 1 else chunks[0]


def _find_last_newline(f, size: int) -> int:
    chunk_size = 65536
    pos = size
    while pos > 0:
        start = max(0, pos - chunk_size)
        f.seek(start)
        chunk = _read_exact(f, pos - start)
        idx = chunk.rfind(b"\n")
        if idx >= 0:
            return start + idx
        pos = start
    return -1


def _origin(url: str):
    parsed = urllib.parse.urlparse(url)
    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower()
    port = parsed.port
    if port is None:
        port = 443 if scheme == "https" else 80 if scheme == "http" else None
    return (scheme, host, port)


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        if _origin(req.full_url) != _origin(new_req.full_url):
            for hdr_map in (new_req.headers, new_req.unredirected_hdrs):
                for k in [k for k in hdr_map if k.lower() in ("authorization", "cookie", "proxy-authorization")]:
                    hdr_map.pop(k, None)
        return new_req


_URL_OPENER = urllib.request.build_opener(_SafeRedirectHandler)


class _StoreCursor:
    __slots__ = ("offset", "inode", "gen")

    def __init__(self, offset: int = 0, inode: Optional[int] = None, gen: int = 0) -> None:
        self.offset = offset
        self.inode = inode
        self.gen = gen


class FileJournalStore:
    """JSON Lines, compatible with the TypeScript FileJournalStore and ``undogen undo --journal``.

    Several processes (Python or TypeScript) can write to it at once: every write holds ``<journal>.lock`` for a
    moment, and new entries are numbered after everyone else's.
    """

    def __init__(self, path: str, lock_timeout: float = 10.0) -> None:
        self.path = path
        self.lock_timeout = lock_timeout
        self._default_cursor = _StoreCursor()
        self._validated_cursor = _StoreCursor()
        self._cursors: "weakref.WeakKeyDictionary[Any, _StoreCursor]" = weakref.WeakKeyDictionary()
        self._cursors_lock = threading.Lock()
        self._rewrite_gen = 0
        self._high_water_seq = 0

    @property
    def lock_path(self) -> str:
        return self.path + ".lock"

    @property
    def high_water_seq(self) -> int:
        return self._high_water_seq

    def _cursor_for(self, consumer: Any = None) -> _StoreCursor:
        if consumer is None:
            return self._default_cursor
        with self._cursors_lock:
            cur = self._cursors.get(consumer)
            if cur is None:
                cur = _StoreCursor(0, None, self._rewrite_gen)
                self._cursors[consumer] = cur
            return cur

    def load(self) -> List[dict]:
        entries, _, _, _ = self._read(0, cursor=None, include_trailing_valid=True)
        return live_entries(entries)

    def load_for(self, consumer: Any = None) -> tuple:
        cursor = self._cursor_for(consumer)
        entries, _, high_water, _ = self._read(0, cursor=cursor, include_trailing_valid=True)
        return live_entries(entries), high_water

    def _validate_file_format(self) -> None:
        """Strictly read-only check of all ``$undogenMeta`` records (including newline-less trailing objects)
        before a writer repairs or modifies the journal file."""
        self._read(self._validated_cursor.offset, cursor=self._validated_cursor, include_trailing_valid=True)

    def save(self, entry: dict) -> None:
        if _is_meta_record(entry):
            _validate_meta_version(entry)
        with self._exclusive():
            self._validate_file_format()
            self._repair_trailing_line()
            self._append(entry)

    def update(self, fn: Callable[..., Any]) -> Any:
        """Run ``fn(newer, append[, meta])`` as the journal's only writer: ``newer`` holds what other writers saved
        since this store last read (every version, voided ones too), ``append`` saves in the same turn."""
        return self._update_cursor(self._default_cursor, fn)

    def update_for(self, consumer: Any, fn: Callable[..., Any]) -> Any:
        """Per-consumer ``update`` so multiple clients sharing one store instance keep independent read cursors."""
        return self._update_cursor(self._cursor_for(consumer), fn)

    def _update_cursor(self, cursor: _StoreCursor, fn: Callable[..., Any]) -> Any:
        with self._exclusive():
            # Validate formatVersion BEFORE repairing or mutating the file so writers never alter a future-format journal.
            self._validate_file_format()
            # Repair any valid newline-less trailing JSON (or truncate corrupt tail) BEFORE reading for replay/seq checks.
            self._repair_trailing_line()
            entries, full, high_water, _ = self._read(cursor.offset, cursor=cursor, include_trailing_valid=False)
            meta = {"full": full, "highWaterSeq": high_water}
            if _accepts_positional_or_kw(fn, 3, "meta"):
                return fn(entries, self._append, meta)
            return fn(entries, self._append)

    def compact(self) -> dict:
        """Rewrite the file with only the latest version of each entry, dropping calls that never happened. Atomic
        (temp file + rename) and safe while others write: it holds the lock, and other stores read the new file again."""
        with self._exclusive():
            self._validate_file_format()
            self._repair_trailing_line()
            versions, _, high_water, exists = self._read(0, cursor=None, include_trailing_valid=False)
            if not exists:
                return {"before": 0, "after": 0}
            entries = live_entries(versions)
            self._rewrite_atomic(entries, high_water)
            return {"before": len(versions), "after": len(entries)}

    def resolve(self, seq: int, resolution: str, *, note: Optional[str] = None, force: bool = False) -> dict:
        """Reconcile an unresolved ``pending`` or ``unknown`` entry as ``confirmed``, ``void``, or ``undone``.

        Works on both HTTP entries and ``undogen wrap`` tool entries.
        """
        with self._exclusive():
            self._validate_file_format()
            self._repair_trailing_line()
            versions, _, _, _ = self._read(0, cursor=None, include_trailing_valid=False)
            updated = _apply_resolution(versions, seq, resolution, note=note, force=force)
            self._append(updated)
            return copy.deepcopy(updated)

    def prune(
        self,
        *,
        older_than_seconds: Optional[float] = None,
        keep_last: Optional[int] = None,
        include_irreversible: bool = False,
        dry_run: bool = False,
        now: Optional[float] = None,
    ) -> dict:
        """Safely prune eligible settled entries while preserving unresolved and active undoable entries."""
        _validate_prune_args(older_than_seconds=older_than_seconds, keep_last=keep_last)
        if dry_run:
            # Strictly read-only preview: never acquire locks, create directories, or repair/mutate the journal file.
            versions, _, _, exists = self._read(0, cursor=None, include_trailing_valid=True)
            if not exists:
                return {"before": 0, "after": 0, "pruned": 0, "kept": 0, "protected": 0, "prunedSeqs": []}
            _, result, _ = _compute_prune(
                versions,
                older_than_seconds=older_than_seconds,
                keep_last=keep_last,
                include_irreversible=include_irreversible,
                now=now,
            )
            return result
        with self._exclusive():
            self._validate_file_format()
            self._repair_trailing_line()
            versions, _, high_water, exists = self._read(0, cursor=None, include_trailing_valid=False)
            if not exists:
                return {"before": 0, "after": 0, "pruned": 0, "kept": 0, "protected": 0, "prunedSeqs": []}
            kept, result, max_seq = _compute_prune(
                versions,
                older_than_seconds=older_than_seconds,
                keep_last=keep_last,
                include_irreversible=include_irreversible,
                now=now,
            )
            next_high = max(high_water, max_seq)
            if result["pruned"] > 0 or len(kept) != len(versions):
                self._rewrite_atomic(kept, next_high)
            return result

    def _rewrite_atomic(self, entries: List[dict], high_water_seq: int = 0) -> None:
        max_kept = max((e["seq"] for e in entries), default=0)
        lines: List[str] = []
        if high_water_seq > max_kept:
            lines.append(
                json.dumps(
                    {_META_KEY: True, "formatVersion": JOURNAL_FORMAT_VERSION, "maxSeq": high_water_seq},
                    separators=(",", ":"),
                )
                + "\n"
            )
        lines.extend(json.dumps(e, separators=(",", ":")) + "\n" for e in entries)
        tmp = f"{self.path}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.writelines(lines)
            os.replace(tmp, self.path)
            self._rewrite_gen += 1
            self._high_water_seq = max(self._high_water_seq, high_water_seq)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    # -- internals --

    def _read(self, start: int, *, cursor: Optional[_StoreCursor] = None, include_trailing_valid: bool = False):
        """Read entries from ``start`` (or from 0 when replaced). When ``include_trailing_valid`` is True (read-only
        ``load()``), also observe a complete valid JSON object at EOF without a newline without modifying the file."""
        try:
            f = open(self.path, "rb")
        except FileNotFoundError:
            if cursor is not None:
                cursor.offset, cursor.inode, cursor.gen = 0, None, self._rewrite_gen
            return [], True, self._high_water_seq, False
        with f:
            st = os.fstat(f.fileno())
            replaced = cursor is not None and (
                cursor.inode is None or st.st_ino != cursor.inode or st.st_size < start or cursor.gen != self._rewrite_gen
            )
            read_from = 0 if replaced else start
            f.seek(read_from)
            data = f.read()
        end = data.rfind(b"\n") + 1
        entries: List[dict] = []
        high_water = self._high_water_seq
        for line in data[:end].decode("utf-8").split("\n"):
            if not line.strip():
                continue
            parsed = json.loads(line)
            if _is_meta_record(parsed):
                _validate_meta_version(parsed)
                if isinstance(parsed.get("maxSeq"), int) and not isinstance(parsed.get("maxSeq"), bool):
                    high_water = max(high_water, parsed["maxSeq"])
                continue
            if isinstance(parsed, dict) and isinstance(parsed.get("seq"), int):
                high_water = max(high_water, parsed["seq"])
            entries.append(parsed)
        if include_trailing_valid and end < len(data):
            parsed_tail = None
            tail_valid = False
            try:
                tail_text = data[end:].decode("utf-8").strip()
                if tail_text:
                    parsed_tail = json.loads(tail_text)
                    if isinstance(parsed_tail, dict):
                        tail_valid = True
            except (UnicodeDecodeError, ValueError):
                tail_valid = False
            if tail_valid:
                if _is_meta_record(parsed_tail):
                    _validate_meta_version(parsed_tail)
                    if isinstance(parsed_tail.get("maxSeq"), int) and not isinstance(parsed_tail.get("maxSeq"), bool):
                        high_water = max(high_water, parsed_tail["maxSeq"])
                else:
                    if isinstance(parsed_tail.get("seq"), int):
                        high_water = max(high_water, parsed_tail["seq"])
                    entries.append(parsed_tail)
        self._high_water_seq = max(self._high_water_seq, high_water)
        if cursor is not None:
            # Advance only past newline-terminated lines so an unrepaired trailing record seen on load_for()
            # is repaired and cleanly synchronized on the next exclusive turn.
            cursor.offset = read_from + end
            cursor.inode = st.st_ino
            cursor.gen = self._rewrite_gen
        return entries, read_from == 0, self._high_water_seq, True

    def _repair_trailing_line(self) -> None:
        """Must run under ``_exclusive()``. Terminate valid newline-less trailing JSON object with ``\\n``, or truncate corrupt tail.

        Decoding/parsing is strictly separated from filesystem mutations so I/O failures (e.g. ENOSPC)
        propagate without truncating a validated trailing record.
        """
        try:
            f = open(self.path, "r+b")
        except FileNotFoundError:
            return
        with f:
            size = os.fstat(f.fileno()).st_size
            if size == 0:
                return
            f.seek(size - 1)
            last = _read_exact(f, 1)
            if last == b"\n":
                return
            last_nl = _find_last_newline(f, size)
            tail_start = last_nl + 1
            tail_len = size - tail_start
            f.seek(tail_start)
            tail_bytes = _read_exact(f, tail_len)
            is_valid_object = False
            try:
                tail = tail_bytes.decode("utf-8")
                if tail.strip():
                    parsed = json.loads(tail)
                    if isinstance(parsed, dict):
                        is_valid_object = True
            except (UnicodeDecodeError, ValueError):
                is_valid_object = False
            if is_valid_object:
                f.seek(size)
                written = f.write(b"\n")
                if written != 1:
                    raise OSError("Unexpected short write while terminating journal tail")
                f.flush()
                return
            f.truncate(tail_start)

    def _append(self, entry: dict) -> None:
        if isinstance(entry.get("seq"), int):
            self._high_water_seq = max(self._high_water_seq, entry["seq"])
        # Entries hold request and response bodies: create the file readable by its owner only.
        fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry, separators=(",", ":")) + "\n")

    @contextlib.contextmanager
    def _exclusive(self):
        """The journal's only writer: first in this process, then across processes through the lock file."""
        key = os.path.abspath(self.path)
        with _file_locks_guard:
            local = _file_locks.setdefault(key, threading.Lock())
        with local:
            directory = os.path.dirname(self.path)
            if directory:
                os.makedirs(directory, exist_ok=True)
            mine = self._lock()
            try:
                yield
            finally:
                _held_locks.pop(self.lock_path, None)
                _unlink_if_matches(self.lock_path, mine)

    def _try_acquire_lock(self, mine: str) -> bool:
        return _try_acquire_lock_file(self.lock_path, mine)

    def _lock(self) -> str:
        global _exit_hook_installed
        host = socket.gethostname()
        pid = os.getpid()
        mine = json.dumps({"pid": pid, "host": host, "at": _now(), "nonce": uuid.uuid4().hex[:8]}, separators=(",", ":"))
        started = time.monotonic()
        wait = 0.002
        while True:
            if self._try_acquire_lock(mine):
                _held_locks[self.lock_path] = mine
                if not _exit_hook_installed:
                    _exit_hook_installed = True
                    atexit.register(_release_held_locks)
                return mine
            raw, age = "", 0.0
            try:
                with open(self.lock_path, encoding="utf-8") as f:
                    raw = f.read()
                age = time.time() - os.stat(self.lock_path).st_mtime
            except FileNotFoundError:
                continue
            except OSError:
                pass
            stale, holder = _lock_staleness(raw, age, host)
            if stale and _reap_stale_lock(self.lock_path, raw, host, pid):
                continue
            if time.monotonic() - started > self.lock_timeout:
                raise JournalLockedError(self.path, holder, self.lock_timeout)
            time.sleep(wait)
            wait = min(wait * 2, 0.05)


@dataclass
class OutgoingRequest:
    method: str
    url: str
    headers: Dict[str, str]
    body: Optional[bytes]
    timeout: Optional[float] = None


@dataclass
class Bundle:
    """Operations and compiled plans, from ``undogen compile``."""

    operations: Dict[str, dict]
    plans: Dict[str, dict]
    spec: dict = field(default_factory=dict)

    @classmethod
    def load(cls, path: str) -> "Bundle":
        with open(path, encoding="utf-8") as f:
            return cls.from_dict(json.load(f))

    @classmethod
    def from_dict(cls, data: Any) -> "Bundle":
        if not isinstance(data, dict) or not str(data.get("format", "")).startswith("undogen-bundle/"):
            raise ValueError("Not an undogen bundle: run `undogen compile spec.yaml -o undogen.json`")
        ops = data.get("operations")
        plans = data.get("plans")
        if not isinstance(ops, list) or not isinstance(plans, list):
            raise ValueError("Invalid undogen bundle: 'operations' and 'plans' must be lists")
        try:
            operations = {o["id"]: o for o in ops}
            plan_map = {p["operationId"]: p for p in plans}
        except (KeyError, TypeError) as err:
            raise ValueError(f"Invalid undogen bundle structure: missing required field {err}") from err
        return cls(
            operations=operations,
            plans=plan_map,
            spec=data.get("spec") if isinstance(data.get("spec"), dict) else {},
        )


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _stable(v: Any) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"))


def _js_number(f: float) -> str:
    """A number as JavaScript's Number.prototype.toString writes it (both runtimes use the shortest round-trip digits)."""
    if f != f:
        return "NaN"
    if f in (float("inf"), float("-inf")):
        return "Infinity" if f > 0 else "-Infinity"
    if f == 0:
        return "0"
    t = Decimal(repr(abs(f))).as_tuple()
    raw = "".join(str(d) for d in t.digits)
    digits = raw.rstrip("0") or "0"
    k = len(digits)
    n = k + int(t.exponent) + (len(raw) - len(digits))  # value = 0.<digits> * 10**n
    sign = "-" if f < 0 else ""
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * (-n) + digits
    e = n - 1
    mantissa = digits if k == 1 else digits[0] + "." + digits[1:]
    return f"{sign}{mantissa}e{'+' if e > 0 else '-'}{abs(e)}"


def _js_str(v: Any) -> str:
    """str() as JavaScript's String() would write it, so hashes and id maps agree across runtimes (12345.0 -> "12345")."""
    if isinstance(v, bool):
        return "true" if v else "false"
    if v is None:
        return "null"
    if isinstance(v, float):
        return _js_number(v)
    # Integers stay exact (JavaScript would round those above 2**53; exact ids matter more than matching that).
    return str(v)


def _id_forms(v: Any) -> List[str]:
    """
    The spellings of an id that journals may hold, all checked when matching: the JavaScript form and the str() form
    earlier Python versions wrote. Integers above 2**53 stay exact (the TypeScript runtime rounds them, so
    dependencies on such ids aren't seen across runtimes). Values too large to write at all have none.
    """
    forms: List[str] = []
    try:
        forms.append(_js_str(v))
        if isinstance(v, float):
            forms.append(str(v))
    except (ValueError, OverflowError):
        pass  # e.g. an integer over Python's 4300-digit str() limit
    return list(dict.fromkeys(forms))


def _ts_rounded(v: Any) -> Optional[str]:
    """How the TypeScript runtime spells an integer above 2**53 (as the nearest double). Only a fallback for reading
    keys it wrote: neighbouring ids share it, so it is never used to match or written."""
    if isinstance(v, int) and not isinstance(v, bool) and abs(v) > 2**53:
        try:
            return _js_number(float(v))
        except OverflowError:
            return None
    return None


def _id_like(v: str) -> bool:
    """A value that looks like an identifier rather than a word: 8+ characters with a digit, dash or underscore."""
    return len(v) >= 8 and any(c in "0123456789-_" for c in v)


def _ref_hash(value: str, salt: str) -> str:
    return hashlib.sha256(f"{salt}\u0000{value}".encode()).hexdigest()[:32]


def _body_refs(body: Any, salt: str) -> Optional[List[str]]:
    """Hashes of the id-like values (4+ characters) in a body: enough for dependency checks without the body."""
    out: Dict[str, None] = {}

    def walk(v: Any, depth: int) -> None:
        if depth > 3 or v is None or isinstance(v, bool):
            return
        if isinstance(v, (str, int, float)):
            for form in _id_forms(v):
                if len(form) >= 4:
                    out[_ref_hash(form, salt)] = None
        elif isinstance(v, list):
            for x in v:
                walk(x, depth + 1)
        elif isinstance(v, dict):
            for x in v.values():
                walk(x, depth + 1)

    walk(body, 0)
    return list(out) or None


def _body_mentions(body: Any, ids: set, depth: int = 0) -> bool:
    if depth > 3 or body is None or isinstance(body, bool):
        return False
    if isinstance(body, (str, int, float)):
        return any(f in ids for f in _id_forms(body))
    if isinstance(body, list):
        return any(_body_mentions(x, ids, depth + 1) for x in body)
    if isinstance(body, dict):
        return any(_body_mentions(x, ids, depth + 1) for x in body.values())
    return False


def get_path(obj: Any, dotted: str) -> Any:
    cur = obj
    for key in dotted.split("."):
        if cur is None:
            return None
        if isinstance(cur, dict):
            cur = cur.get(key)
        elif isinstance(cur, list) and key.isdigit():
            cur = cur[int(key)] if int(key) < len(cur) else None
        else:
            return None
    return cur


def fill_path(path: str, params: Dict[str, Any]) -> str:
    out = []
    i = 0
    while i < len(path):
        if path[i] == "{":
            j = path.index("}", i)
            name = path[i + 1 : j]
            if params.get(name) is None:
                raise UndogenError(f'Missing path parameter "{name}" for {path}')
            value = str(params[name])
            # "." and ".." would be collapsed by URL normalization (in proxies and servers), reaching another route.
            if value in ("", ".", ".."):
                raise UndogenError(f'Path parameter "{name}" for {path} must not be {repr(value) if value else "empty"}')
            out.append(urllib.parse.quote(value, safe=""))
            i = j + 1
        else:
            out.append(path[i])
            i += 1
    return "".join(out)


class UndoableClient:
    """Calls an API by operationId and journals every write with its inverse."""

    def __init__(
        self,
        bundle: Union[Bundle, str, dict],
        base_url: str,
        *,
        headers: Union[Dict[str, str], Callable[[], Dict[str, str]], None] = None,
        before_request: Optional[Callable[[OutgoingRequest], None]] = None,
        allow_irreversible: Union[bool, Callable[..., bool]] = False,
        allow_replays: bool = False,
        store: Any = None,
        session: Optional[str] = None,
        check_conflicts: bool = True,
        idempotency_header: Union[str, bool] = "Idempotency-Key",
        retries: int = 2,
        retry_delay: float = 0.25,
        timeout: float = 30.0,
        journal_detail: str = "full",
        transport: Optional[Callable[[OutgoingRequest], dict]] = None,
    ) -> None:
        if isinstance(bundle, str):
            bundle = Bundle.load(bundle)
        elif isinstance(bundle, dict):
            bundle = Bundle.from_dict(bundle)
        self.bundle = bundle
        self.base_url = base_url.rstrip("/")
        self.headers = headers
        self.before_request = before_request
        self.allow_irreversible = allow_irreversible
        self.allow_replays = allow_replays
        self.store = store or MemoryJournalStore()
        self.session = session or uuid.uuid4().hex[:8]
        self.check_conflicts = check_conflicts
        self.idempotency_header = idempotency_header
        self.retries = retries
        self.retry_delay = retry_delay
        self.timeout = timeout
        self.journal_detail = journal_detail
        self.transport = transport
        self.journal: List[dict] = []
        self._id_map: Dict[str, Dict[str, Scalar]] = {}
        # Irreversible and unknown calls not finished yet (awaiting approval or running), by fingerprint.
        self._in_flight: Dict[str, List[dict]] = {}
        self._in_flight_lock = threading.Lock()
        # Numbering and the in-memory journal, when several threads write through this client.
        # Strict lock acquisition order across the runtime: _journal_lock -> FileJournalStore._file_locks -> _undoing_lock.
        self._journal_lock = threading.RLock()
        # Authoritative state of this instance's own in-flight pending entries (kept out of `self.journal` while pending).
        self._own_pending: Dict[int, Any] = {}
        self._own_pending_attempts: Dict[int, str] = {}
        # Entries currently being undone by this client, guarded against concurrent undo(seq).
        self._undoing: set = set()
        self._undoing_lock = threading.Lock()
        load_for = getattr(self.store, "load_for", None)
        if callable(load_for):
            loaded_raw, high_water = load_for(self)
            loaded = live_entries(loaded_raw)
        else:
            loaded = live_entries(self.store.load())
            high_water = getattr(self.store, "high_water_seq", 0) or 0
        if any(e.get("kind") == "tool" for e in loaded):
            raise UndogenError("This journal was written by `undogen wrap` (tool calls, not HTTP requests); undo it with `undogen wrap --journal <file> --undo ... -- <server command>`")
        for entry in loaded:
            self.journal.append(entry)
            for param, mapping in (entry.get("idMap") or {}).items():
                for old, new in mapping.items():
                    self._id_map.setdefault(param, {})[old] = new
        self._seq = max(high_water, max((e["seq"] for e in self.journal), default=0))

    # -- public API ---------------------------------------------------------

    def plan_for(self, operation_id: str) -> Optional[dict]:
        return self.bundle.plans.get(operation_id)

    def call(
        self,
        operation_id: str,
        params: Optional[Dict[str, Scalar]] = None,
        body: Any = None,
        query: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        *,
        approved: bool = False,
    ) -> dict:
        """Call an operation. Writes are journaled; the result has ``status``, ``data``, ``headers`` and ``entry``.

        ``approved=True`` satisfies the irreversible approval gate only (e.g. when a human approved this call
        through the agent framework's own approval step). It does NOT bypass replay protection when
        ``allow_replays`` is ``False``: identical earlier or in-progress calls still raise ``ReplayBlockedError``
        or ``ReplayInProgressError`` unless ``allow_replays=True`` or a callable ``allow_irreversible`` gate
        explicitly approves the replay.
        """
        op = self.bundle.operations.get(operation_id)
        if op is None:
            raise UndogenError(f"Unknown operation: {operation_id}")
        params = dict(params or {})
        query = dict(query or {})

        if op["method"] == "get":
            return self.request("get", fill_path(op["path"], params), query=query, headers=headers)

        plan = self.bundle.plans.get(operation_id)
        if plan is None:
            raise UndogenError(f"No undo plan for {operation_id}")
        if plan["reversibility"] not in ("irreversible", "unknown"):
            return self._perform(op, plan, operation_id, params, query, body, headers, None)

        gate = self.allow_irreversible
        if not approved and not callable(gate) and not gate:
            raise IrreversibleOperationError(operation_id, plan)

        # Same JSON as the TypeScript runtime (sorted keys, raw UTF-8), so replays are recognised across runtimes.
        fingerprint = _fingerprint_of(operation_id, params, query, body)
        legacy_fps, legacy_ambiguous = _legacy_fingerprints_info(operation_id, params, query, body)
        candidate_fps = {fingerprint, *legacy_fps}
        # Registered before approval, so two identical calls waiting on a human see each other.
        mark = {"at": _now()}
        with self._in_flight_lock:
            running = self._in_flight.get(fingerprint, [])
            in_progress = {"at": running[0]["at"]} if running else None
            self._in_flight[fingerprint] = running + [mark]
        attempt_id = uuid.uuid4().hex
        pending_owner = {
            "attemptId": attempt_id,
            "pid": os.getpid(),
            "host": socket.gethostname(),
            "session": self.session,
            "runtimeId": _RUNTIME_INSTANCE_ID,
        }
        with _attempts_lock:
            _live_pending_attempts.add(attempt_id)
        slot: Dict[str, Any] = {"pending": None, "sent": False, "settled": False, "attemptId": attempt_id}
        try:
            # Look for an earlier identical call and journal this one as pending in the same turn, before asking anyone:
            # another process making the same call at the same moment then sees it, and a crash mid-call leaves a trace.
            def claim(append):
                matches = [
                    e
                    for e in self.journal
                    if self._matches_fingerprint(
                        e,
                        fingerprint,
                        candidate_fps,
                        ambiguous=legacy_ambiguous,
                        operation_id=operation_id,
                        params=params,
                        query=query,
                    )
                ]
                # Explicitly prioritize live pending entries, then uncertain outcomes, then completed history.
                earlier = (
                    next((e for e in matches if e.get("outcome") == "pending"), None)
                    or next((e for e in matches if e.get("outcome") == "unknown"), None)
                    or (matches[0] if matches else None)
                )
                next_seq = self._seq + 1
                pending_entry = self._unfinished_entry(
                    op, plan, operation_id, params, query, body, fingerprint, next_seq, "pending",
                    "it was started but no result was recorded (still running, or its process stopped)",
                    pending_owner=pending_owner,
                )
                append(pending_entry)
                self._seq = next_seq
                slot["pending"] = pending_entry
                self._own_pending[next_seq] = copy.deepcopy(pending_entry)
                self._own_pending_attempts[next_seq] = attempt_id
                return earlier

            replay_of = self._exclusive(claim)
            call_input = {"params": params, "query": query, "body": body}
            if not approved:
                if callable(gate):
                    if _accepts(gate, "in_progress"):
                        ok = gate(op, plan, call_input, replay_of, in_progress=in_progress)
                    elif in_progress:
                        # This approval function can't be told the same call is still running: don't run it twice unasked.
                        raise ReplayInProgressError(operation_id, plan, in_progress["at"])
                    else:
                        ok = gate(op, plan, call_input, replay_of)
                else:
                    ok = bool(gate)
                if not ok:
                    raise IrreversibleOperationError(operation_id, plan)
                if not callable(gate) and not self.allow_replays:
                    if in_progress:
                        raise ReplayInProgressError(operation_id, plan, in_progress["at"])
                    if replay_of:
                        raise ReplayBlockedError(operation_id, plan, replay_of)
            elif not self.allow_replays and (replay_of or in_progress):
                if callable(gate):
                    if _accepts(gate, "in_progress"):
                        ok = gate(op, plan, call_input, replay_of, in_progress=in_progress)
                    elif in_progress:
                        raise ReplayInProgressError(operation_id, plan, in_progress["at"])
                    else:
                        ok = gate(op, plan, call_input, replay_of)
                    if not ok:
                        if in_progress:
                            raise ReplayInProgressError(operation_id, plan, in_progress["at"])
                        raise ReplayBlockedError(operation_id, plan, replay_of)
                else:
                    if in_progress:
                        raise ReplayInProgressError(operation_id, plan, in_progress["at"])
                    raise ReplayBlockedError(operation_id, plan, replay_of)
            # Fast-fail before capture/prep hooks if our pending entry was already resolved during approval.
            self._check_pending_owned(slot)
            return self._perform(op, plan, operation_id, params, query, body, headers, fingerprint, slot)
        except BaseException as err:
            if slot["pending"] and not slot["settled"]:
                # Sent, then something failed: it may have happened. Never sent (refused, or a read before it failed): void.
                if slot["sent"]:
                    self._record_unfinished(slot, f"the call did not finish ({err})")
                else:
                    self._void_pending(slot)
            raise
        finally:
            with _attempts_lock:
                _live_pending_attempts.discard(attempt_id)
            pending_entry = slot.get("pending")
            if pending_entry is not None:
                with self._journal_lock:
                    self._own_pending.pop(pending_entry["seq"], None)
                    self._own_pending_attempts.pop(pending_entry["seq"], None)
            # By now a call that happened (or may have) is journaled; one that failed or was refused left nothing to repeat.
            with self._in_flight_lock:
                rest = [m for m in self._in_flight.get(fingerprint, []) if m is not mark]
                if rest:
                    self._in_flight[fingerprint] = rest
                else:
                    self._in_flight.pop(fingerprint, None)

    def _matches_fingerprint(
        self,
        entry: dict,
        canonical_fp: str,
        candidate_fps: set,
        *,
        ambiguous: bool = False,
        operation_id: Optional[str] = None,
        params: Optional[Dict[str, Any]] = None,
        query: Optional[Dict[str, Any]] = None,
    ) -> bool:
        fp = entry.get("fingerprint")
        if fp is None:
            return False
        if fp in candidate_fps:
            return True
        # Re-canonicalize full pre-v2 entries from stored request data (handles cross-runtime float/UTF-16/numeric-key upgrades).
        req = entry.get("request")
        if entry.get("fingerprintVersion") != 2 and isinstance(req, dict):
            req_params = req.get("params") or {}
            req_query = req.get("query") or {}
            req_body = req.get("body")
            bodyless = {
                _fingerprint_of(entry.get("operationId", ""), req_params, req_query, None),
                *_legacy_fingerprints(entry.get("operationId", ""), req_params, req_query, None),
            }
            if req_body is not None:
                derived = _fingerprint_of(entry.get("operationId", ""), req_params, req_query, req_body)
                if derived == canonical_fp:
                    return True
            elif fp in bodyless:
                derived = _fingerprint_of(entry.get("operationId", ""), req_params, req_query, None)
                if derived == canonical_fp:
                    return True
            elif (
                ambiguous
                and operation_id is not None
                and entry.get("operationId") == operation_id
                and _stable_js(req_params) == _stable_js(params or {})
                and _stable_js(req_query) == _stable_js(query or {})
            ):
                # Stripped legacy minimal entry (body removed so canonical re-derivation is impossible) AND the current
                # payload exceeds exact legacy enumeration: fail closed into replay approval rather than silently duplicating.
                return True
        return False

    def _perform(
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
    ) -> dict:
        """Make an approved write and journal it with its inverse."""
        sources: Dict[str, Any] = {"params": params, "query": query, "request": body}
        before: Any = None
        captured = False
        children = None
        if plan.get("capture"):
            cap = plan["capture"]
            snap = self.request("get", self._resolve_path(cap, sources), query=self._resolve_query(cap, sources))
            if snap["status"] in (404, 410):
                before = None
            elif snap["status"] < 300:
                before = snap["data"] if snap["data"] is not None else {}
            else:
                raise UndogenError(f"Capture before {operation_id} failed: HTTP {snap['status']}")
            captured = True
            if before is not None and plan.get("children"):
                children = self._capture_children(plan["children"], params)

        # Paired actions and toggles: read the state first, so we know what the call changed.
        diff_before = None
        if plan.get("checkMode") and plan.get("check") and self.check_conflicts:
            try:
                diff_before = self.request("get", self._resolve_path(plan["check"], sources), query=self._resolve_query(plan["check"], sources))
            except UndogenError:
                diff_before = None

        path = fill_path(op["path"], params)
        safe_op_path = _redact_path_for_display(path, op["path"], params)
        before_send = (lambda: self._begin_sending(slot)) if slot else None
        try:
            response = self.request(
                op["method"],
                path,
                query=query,
                headers=headers,
                body=body,
                content_type=op.get("requestContentType"),
                before_send=before_send,
                safe_path=safe_op_path,
            )
        except (UndogenError, OSError) as err:
            # If ownership was revoked before a retry (`slot["settled"]`), do NOT overwrite operator resolution or wrap as cut-off.
            if slot and slot["sent"] and not slot["settled"]:
                raise RequestCutOffError(self._record_unfinished(slot, f"the request did not finish ({err})"), err) from err
            raise
        if slot and response["status"] in (502, 504):
            # A gateway gave up waiting for the API, which may still have acted: guard it like a request that didn't finish.
            entry = self._record_unfinished(slot, f"the request did not finish (HTTP {response['status']} from a gateway)", response)
            return {**response, "entry": entry}
        if response["status"] >= 400:
            # Nothing happened, nothing to undo.
            if slot:
                self._void_pending(slot)
            return response

        sources.update({"response": response["data"], "responseHeaders": response["headers"], "before": before})
        template = plan.get("inverseIfMissing") if captured and before is None and plan.get("inverseIfMissing") else plan.get("inverse")
        inverse = None
        inverse_error = None
        if template:
            try:
                inverse = self._resolve_request(template, sources)
            except UndogenError as err:
                inverse_error = str(err)
        elif plan["strategy"] != "no-side-effects":
            inverse_error = "No inverse for this operation"

        entry: Dict[str, Any] = {
            "seq": slot["pending"]["seq"] if slot else 0,  # numbered below, as it is journaled
            "entryId": slot["pending"].get("entryId") if slot and slot.get("pending") else uuid.uuid4().hex,
            "session": self.session,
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
        if inverse and plan.get("check") and diff_before is not None and _is_meaningful_diff_status(diff_before["status"]):
            try:
                after = self.request("get", self._resolve_path(plan["check"], sources), query=self._resolve_query(plan["check"], sources))
                if _is_meaningful_diff_status(after["status"]):
                    changed = _changed_state(diff_before, after)
                    if changed:
                        entry["check"] = {
                            "pathTemplate": plan["check"]["path"],
                            "params": self._resolve_params(plan["check"], sources),
                            "query": self._resolve_query(plan["check"], sources),
                            "expected": changed,
                            "mode": "diff",
                        }
                    elif plan.get("checkMode") == "diff-exact":
                        entry["noop"] = True
            except UndogenError:
                pass
        elif inverse and plan.get("check") and not plan.get("checkMode") and self.check_conflicts:
            try:
                only_echoed = inverse["method"] == "delete" or plan["strategy"] == "soft-delete"
                expected = _expected_state(body, response["data"], only_echoed)
                entry["check"] = {
                    "pathTemplate": plan["check"]["path"],
                    "params": self._resolve_params(plan["check"], sources),
                    "query": self._resolve_query(plan["check"], sources),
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
        saved_entry: Optional[dict] = entry
        if slot:
            # Replaces the pending entry written before the call ONLY if ownership was not manually resolved while in flight.
            saved_entry = self._settle_slot(slot, entry)
        else:

            def number(append):
                next_seq = self._seq + 1
                entry["seq"] = next_seq
                append(entry)
                self._seq = next_seq
                self._insert(entry)

            self._exclusive(number)
        return {**response, "entry": saved_entry}

    def dependents_of(self, entry: dict) -> List[dict]:
        created = entry.get("created")
        if not created or created.get("value") is None:
            return []
        param, value = created["param"], created["value"]
        ids = {*_id_forms(value), *_id_forms(self.remap_id(param, value))}
        # In the body too (POST /comments {todoId}), but only for ids that can't be mistaken for small numbers;
        # a name the caller chose only when it looks like an id (PROJ-8f3a2c), not a word ("test", "prod").
        body_ids = {i for i in ids if (_id_like(i) if created.get("chosen") else len(i) >= 4)}
        out = []
        for e in self.journal:
            if (
                e["seq"] <= entry["seq"]
                or e["status"] == "undone"
                or e["plan"]["strategy"] == "no-side-effects"
                or e.get("inverse") is None
            ):
                continue
            param_val = (e["request"].get("params") or {}).get(param)
            if (
                (param_val is not None and any(f in ids for f in _id_forms(param_val)))
                or (body_ids and _body_mentions(e["request"].get("body"), body_ids))
                or (body_ids and any(_ref_hash(i, e.get("session", "")) in (e["request"].get("bodyRefs") or []) for i in body_ids))
            ):
                out.append(e)
        return out

    def all_dependents_of(self, entry: dict) -> List[dict]:
        """Every later entry that depends on this one, directly or through others (what a cascade would undo)."""
        seen: Dict[int, dict] = {}
        queue = list(self.dependents_of(entry))
        while queue:
            d = queue.pop(0)
            if d["seq"] in seen:
                continue
            seen[d["seq"]] = d
            queue.extend(self.dependents_of(d))
        return sorted(seen.values(), key=lambda e: e["seq"])

    def _claim_undo(
        self,
        entry: Union[dict, int, None],
        *,
        force: bool,
        cascade: bool,
        cascade_within: Optional[str],
        dependents_checked: bool,
    ):
        """Atomically verify latest state, check dependents/inverse, and persist a cross-process undo claim."""
        if not dependents_checked:
            self.refresh()
        if isinstance(entry, bool):
            raise ValueError("seq must be an integer, not bool")
        with self._journal_lock:
            if isinstance(entry, int):
                requested_seq: Optional[int] = entry
            elif entry is None:
                mine = any(e.get("session") == self.session for e in self.journal)
                default_target = next(
                    (e for e in reversed(self.journal) if e["status"] != "undone" and (not mine or e.get("session") == self.session)),
                    None,
                )
                requested_seq = default_target["seq"] if default_target is not None else None
            else:
                requested_seq = entry["seq"]
        if requested_seq is None:
            raise UndogenError("Nothing to undo")

        attempt_id = uuid.uuid4().hex
        claim = {
            "attemptId": attempt_id,
            "session": self.session,
            "pid": os.getpid(),
            "host": socket.gethostname(),
            "at": _now(),
            "runtimeId": _RUNTIME_INSTANCE_ID,
        }

        def do_claim(append):
            latest = next((e for e in self.journal if e["seq"] == requested_seq), None)
            if latest is None:
                raise UndogenError(f"No journal entry #{requested_seq}")
            if isinstance(entry, dict) and not _matches_entry_identity(latest, entry):
                raise UndoError(f"Stale entry reference for #{requested_seq} (entry was replaced or pruned)", latest)
            if latest["status"] == "undone":
                raise UndoError(f"Entry #{latest['seq']} is already undone", latest)
            with self._undoing_lock:
                if latest["seq"] in self._undoing:
                    raise UndoError(f"Entry #{latest['seq']} is already being undone", latest)
            existing_claim = latest.get("undoClaim")
            if existing_claim:
                if _is_owner_alive(existing_claim, _live_undo_attempts):
                    raise UndoError(f"Entry #{latest['seq']} is already being undone", latest)
                if not force:
                    raise UndoError(
                        f"Entry #{latest['seq']} ({latest['operationId']}) has an interrupted undo attempt from pid {existing_claim.get('pid')} on {existing_claim.get('host')}; verify upstream state and retry with force=True",
                        latest,
                    )
            # Always revalidate session scope on EVERY claim (top-level and recursive) because newer
            # cross-session dependents may have been merged since the top-level graph traversal.
            if cascade_within is not None and dependents_checked and latest.get("session") != cascade_within:
                raise DependencyError(latest, [latest], cascade_refused=True)
            dependents = self.dependents_of(latest)
            if dependents:
                others = (
                    [d for d in self.all_dependents_of(latest) if d.get("session") != cascade_within]
                    if cascade_within is not None
                    else []
                )
                if not cascade:
                    raise DependencyError(latest, dependents, others=others)
                if others:
                    raise DependencyError(latest, others, cascade_refused=True)
            if not latest.get("inverse") and latest["plan"]["strategy"] != "no-side-effects" and not latest.get("noop"):
                failed_copy = copy.deepcopy(latest)
                failed_copy["status"] = "failed"
                failed_copy["undoError"] = f"cannot be undone: {latest.get('inverseError')}"
                append(failed_copy)
                self._insert(failed_copy)
                raise UndoError(f"Entry #{failed_copy['seq']} ({failed_copy['operationId']}) cannot be undone: {failed_copy.get('inverseError')}", failed_copy)
            claimed_copy = copy.deepcopy(latest)
            claimed_copy["undoClaim"] = claim
            with self._undoing_lock:
                self._undoing.add(claimed_copy["seq"])
            with _attempts_lock:
                _live_undo_attempts.add(attempt_id)
            try:
                append(claimed_copy)
            except BaseException:
                with _attempts_lock:
                    _live_undo_attempts.discard(attempt_id)
                with self._undoing_lock:
                    self._undoing.discard(claimed_copy["seq"])
                raise
            self._insert(claimed_copy)
            # Return an isolated working copy so authoritative merges never conflict with in-flight mutations.
            return copy.deepcopy(claimed_copy), dependents, attempt_id, claim

        try:
            return self._exclusive(do_claim)
        except BaseException:
            # If persistence failed mid-append, reload authoritative state best-effort without masking the error.
            try:
                self.refresh()
            except Exception:
                pass
            raise

    def _begin_undo_sending(
        self,
        target: dict,
        claim: dict,
        *,
        cascade_within: Optional[str],
        check_deps: bool,
        on_claim_lost: Optional[Callable[[], None]] = None,
    ) -> None:
        """Authoritative pre-send ownership & dependency transition immediately before dispatching an inverse
        (and before every retry and child restoration POST)."""
        attempt_id = claim["attemptId"]

        def transition(append):
            existing = next((e for e in self.journal if e["seq"] == target["seq"]), None)
            if (
                existing is None
                or not _matches_entry_identity(existing, target)
                or existing.get("status") == "undone"
                or not existing.get("undoClaim")
                or existing["undoClaim"].get("attemptId") != attempt_id
            ):
                if on_claim_lost is not None:
                    on_claim_lost()
                self._rebuild_id_map()
                provisional = copy.deepcopy(target["idMap"]) if target.get("idMap") else None
                raise UndoError(
                    f"Undo of #{target['seq']} ({target['operationId']}) lost claim ownership before sending (entry was resolved, pruned, or superseded)"
                    + _format_provisional_id_map(provisional),
                    existing or target,
                    provisional_id_map=provisional,
                )
            if check_deps:
                latest_deps = self.dependents_of(existing)
                if latest_deps:
                    others = (
                        [d for d in self.all_dependents_of(existing) if d.get("session") != cascade_within]
                        if cascade_within is not None
                        else []
                    )
                    if others:
                        raise DependencyError(existing, others, [], cascade_refused=True)
                    raise DependencyError(existing, latest_deps, others)
            if not existing["undoClaim"].get("sent"):
                sending_copy = copy.deepcopy(existing)
                sending_copy["undoClaim"] = {**sending_copy["undoClaim"], "sent": True}
                append(sending_copy)
                self._insert(sending_copy)

        self._exclusive(transition)

    def _settle_undo(self, candidate: dict, attempt_id: str, *, require_owned: bool = True) -> bool:
        """Authoritative compare-and-set settlement for an undo attempt.

        Requires the current store record to exist, match identity, not be undone, and still hold
        ``undoClaim['attemptId'] == attempt_id``. Never overwrites resolved, pruned, or superseded entries.
        """
        applied = [False]
        authoritative: List[Optional[dict]] = [None]

        def settle(append):
            existing = next((e for e in self.journal if e["seq"] == candidate["seq"]), None)
            authoritative[0] = existing
            if (
                existing is None
                or not _matches_entry_identity(existing, candidate)
                or existing.get("status") == "undone"
                or not existing.get("undoClaim")
                or existing["undoClaim"].get("attemptId") != attempt_id
            ):
                self._rebuild_id_map()
                return
            to_save = copy.deepcopy(candidate)
            append(to_save)
            self._insert(to_save)
            applied[0] = True

        self._exclusive(settle)
        if not applied[0] and require_owned:
            provisional = copy.deepcopy(candidate["idMap"]) if candidate.get("idMap") else None
            raise UndoError(
                f"Undo of #{candidate['seq']} ({candidate['operationId']}) lost claim ownership before settlement (entry was resolved, pruned, or superseded)"
                + _format_provisional_id_map(provisional),
                authoritative[0] or candidate,
                provisional_id_map=provisional,
            )
        return applied[0]

    def _release_undo_claim(self, target: dict, attempt_id: str, claim: dict, sent: bool, err: BaseException) -> None:
        recovery = copy.deepcopy(target)
        recovery["undone"] = False
        if sent:
            recovery["status"] = "failed"
            recovery["undoError"] = f"undo did not finish ({err})"
            recovery["undoClaim"] = {**claim, "sent": True}
            try:
                self._settle_undo(recovery, attempt_id, require_owned=False)
            except Exception:
                pass
        else:
            if recovery.get("status") == "undone":
                recovery["status"] = "active"
            recovery.pop("undoClaim", None)
            try:
                self._settle_undo(recovery, attempt_id, require_owned=False)
            except Exception:
                pass

    def undo(
        self,
        entry: Union[dict, int, None] = None,
        *,
        force: bool = False,
        cascade: bool = False,
        cascade_within: Optional[str] = None,
        _dependents_checked: bool = False,
    ) -> dict:
        """Undo one entry (or seq). Default: this session's most recent entry not yet undone (the journal's, if this
        client wrote nothing: opened to undo an earlier run)."""
        target, dependents, attempt_id, claim = self._claim_undo(
            entry,
            force=force,
            cascade=cascade,
            cascade_within=cascade_within,
            dependents_checked=_dependents_checked,
        )
        undo_sent = False
        settled_undo = False
        claim_lost = False
        try:
            # Undo what depends on this entry first: its own conflict check then compares against the state those writes
            # were undone to (a create edited later in the same session is cascaded back, not refused as changed). An error
            # after that leaves the dependents undone; every such error says which.
            cascaded: List[dict] = []
            pending_deps = list(dependents)
            while pending_deps:
                for d in reversed(pending_deps):
                    cur_dep = next((e for e in self.journal if e["seq"] == d["seq"]), None)
                    if cur_dep is not None and cur_dep["status"] != "undone":
                        self.undo(cur_dep, force=force, cascade=True, cascade_within=cascade_within, _dependents_checked=True)
                    after_dep = next((e for e in self.journal if e["seq"] == d["seq"]), None)
                    if after_dep is not None and after_dep["status"] == "undone" and not any(x["seq"] == after_dep["seq"] for x in cascaded):
                        cascaded.append(after_dep)
                self.refresh()
                pending_deps = self.dependents_of(target)
                if pending_deps:
                    others = [d for d in self.all_dependents_of(target) if d.get("session") != cascade_within] if cascade_within is not None else []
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
                res = self._finish(target, {"status": 204, "data": None, "headers": {}}, attempt_id)
                settled_undo = True
                return res
            if target.get("noop"):
                target.setdefault("undoWarnings", []).append("the call changed nothing, so there was nothing to undo")
                res = self._finish(target, {"status": 204, "data": None, "headers": {}}, attempt_id)
                settled_undo = True
                return res
            if not target.get("inverse"):
                target["status"] = "failed"
                target["undoError"] = f"cannot be undone: {target.get('inverseError')}"
                target.pop("undoClaim", None)
                self._settle_undo(target, attempt_id, require_owned=False)
                settled_undo = True
                raise UndoError(f"Entry #{target['seq']} ({target['operationId']}) cannot be undone: {target.get('inverseError')}", target)

            inverse = self._remap_request(target["inverse"])
            headers: Dict[str, str] = {}
            check = target.get("check")
            if check and not force and self.check_conflicts:
                remapped_check_params = self._remap_params(check["params"])
                check_path = fill_path(check["pathTemplate"], remapped_check_params)
                safe_check_path = _redact_path_for_display(check_path, check["pathTemplate"], remapped_check_params)
                current = self.request("get", check_path, query=check.get("query"), safe_path=safe_check_path)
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
                        return self._conflict(target, conflicts, current, cascaded, attempt_id)
                else:
                    if current["status"] in (404, 410):
                        if inverse["method"] == "delete":
                            target.setdefault("undoWarnings", []).append("the resource was already gone")
                            res = self._finish(target, current, attempt_id)
                            settled_undo = True
                            return res
                        settled_undo = True
                        return self._conflict(target, [{"field": "(resource)", "expected": "exists", "actual": f"HTTP {current['status']}"}], current, cascaded, attempt_id)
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
                        return self._conflict(target, conflicts, current, cascaded, attempt_id)
                etag = current["headers"].get("etag")  # read after the cascade, so it covers the inverse request
                # If-Match uses strong comparison: a weak W/ validator would always fail with 412.
                if etag and not etag.startswith("W/") and check_path == inverse["path"]:
                    headers["if-match"] = etag

            if self.idempotency_header:
                headers[str(self.idempotency_header)] = f"undogen-{target['session']}-{target['seq']}-undo"
            target["undoAttempts"] = target.get("undoAttempts", 0) + 1
            safe_inv_path = _redact_path_for_display(inverse["path"], inverse.get("pathTemplate"), inverse.get("params"))

            def on_claim_lost():
                nonlocal claim_lost
                claim_lost = True

            def before_inverse_send(check_deps: bool):
                nonlocal undo_sent
                self._begin_undo_sending(
                    target,
                    claim,
                    cascade_within=cascade_within,
                    check_deps=check_deps,
                    on_claim_lost=on_claim_lost,
                )
                undo_sent = True

            res = self.request(
                inverse["method"],
                inverse["path"],
                query=inverse.get("query"),
                body=inverse.get("body"),
                content_type=inverse.get("contentType"),
                headers=headers,
                # A POST retried after a timeout/5xx could create the resource twice if the API ignores the key.
                idempotent=inverse["method"] != "post",
                before_send=lambda: before_inverse_send(True),
                safe_path=safe_inv_path,
            )
            target["undoResponse"] = res
            if res["status"] == 412:
                settled_undo = True
                return self._conflict(target, [{"field": "(etag)", "expected": headers.get("if-match"), "actual": "changed"}], res, cascaded, attempt_id)
            if res["status"] >= 400 and not (inverse["method"] == "delete" and res["status"] in (404, 410)):
                target["status"] = "failed"
                if inverse["method"] == "post" and res["status"] in (502, 504):
                    target["undoError"] = (
                        f"{inverse['method'].upper()} {safe_inv_path} -> HTTP {res['status']} "
                        "(gateway error after send; upstream state is uncertain)"
                    )
                    target["undoClaim"] = {**claim, "sent": True}
                    self._settle_undo(target, attempt_id, require_owned=False)
                    settled_undo = True
                    raise UndoError(
                        f"Undo of #{target['seq']} ({target['operationId']}) failed: {target['undoError']}"
                        + (f".{also_undone}" if also_undone else ""),
                        target,
                        res,
                    )
                target["undoError"] = f"{inverse['method'].upper()} {safe_inv_path} -> HTTP {res['status']}"
                target.pop("undoClaim", None)
                self._settle_undo(target, attempt_id, require_owned=False)
                settled_undo = True
                raise UndoError(
                    f"Undo of #{target['seq']} ({target['operationId']}) failed: {target['undoError']}" + (f".{also_undone}" if also_undone else ""), target, res
                )

            identity = target.get("identity")
            if identity and inverse["method"] == "post":
                old = (target["request"].get("params") or {}).get(identity["param"])
                new = get_path(res["data"], identity["responseKey"])
                if new is None:
                    new = get_path(res["data"], "id")
                if old is not None and new is not None:
                    self._record_id(target, identity["param"], old, new)
            if target.get("children"):
                self._restore_children(target, before_send=lambda: before_inverse_send(False))
            finished = self._finish(target, res, attempt_id)
            settled_undo = True
            return finished
        except BaseException as err:
            if not settled_undo and not claim_lost:
                self._release_undo_claim(target, attempt_id, claim, undo_sent, err)
            raise
        finally:
            with _attempts_lock:
                _live_undo_attempts.discard(attempt_id)
            with self._undoing_lock:
                self._undoing.discard(target["seq"])

    def checkpoint(self) -> int:
        """Mark the current point in the journal; undo_to(checkpoint) rolls back everything done since."""
        self.refresh()
        return self._seq

    def undo_to(self, checkpoint: int, *, force: bool = False, session: Optional[str] = None) -> dict:
        """Undo every entry made after `checkpoint`, newest first. Always scoped to this session unless `session` is passed."""
        self.refresh()
        if session is None:
            session = self.session
        return self.undo_all(force=force, after=checkpoint, session=session)

    def undo_all(self, *, force: bool = False, cascade: bool = False, after: Optional[int] = None, session: Optional[str] = None) -> dict:
        """Undo everything (or everything after a checkpoint, or one session's writes), newest first.
        Continues past failures and reports them."""
        self.refresh()
        undone, failed = [], []
        for seq in [e["seq"] for e in reversed(list(self.journal))]:
            entry = next((e for e in self.journal if e["seq"] == seq), None)
            if entry is None or entry["status"] == "undone":
                continue
            if after is not None and entry["seq"] <= after:
                continue
            if session is not None and entry.get("session") != session:
                continue
            try:
                # Rolling back one session never cascades into another session's writes.
                self.undo(entry, force=force, cascade=cascade, cascade_within=session)
                undone.append(next((e for e in self.journal if e["seq"] == seq), entry))
            except UndogenError as err:
                failed.append({"entry": next((e for e in self.journal if e["seq"] == seq), entry), "error": err})
        return {"undone": undone, "failed": failed}

    def resolve(self, seq: int, resolution: str, *, note: Optional[str] = None, force: bool = False) -> dict:
        """Reconcile an unresolved ``pending`` or ``unknown`` entry via the store and refresh ``self.journal``."""
        with self._journal_lock:
            if _accepts(self.store.resolve, "force"):
                updated = self.store.resolve(seq, resolution, note=note, force=force)
            else:
                updated = self.store.resolve(seq, resolution, note=note)
            self.refresh()
            if not callable(getattr(self.store, "update", None)) and not callable(getattr(self.store, "update_for", None)):
                self._merge([updated])
            return updated

    def plan_undo(
        self,
        entry_or_seq: Union[dict, int, None] = None,
        *,
        force: bool = False,
        cascade: bool = False,
        check_conflicts: bool = True,
    ) -> dict:
        """Dry-run undo for one entry (or the default latest entry). Strictly read-only: only GET requests, never mutates the journal."""
        self._refresh_readonly()
        target = self._resolve_plan_target(entry_or_seq)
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
        get_cache: Dict[Any, dict] = {}
        steps: List[dict] = []

        self._plan_target_steps(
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

    def plan_undo_all(
        self,
        *,
        force: bool = False,
        cascade: bool = False,
        after: Optional[int] = None,
        session: Optional[str] = None,
        check_conflicts: bool = True,
    ) -> dict:
        """Dry-run undo for all matching entries, newest first. Strictly read-only: only GET requests, never mutates the journal."""
        self._refresh_readonly()
        candidates = [
            e
            for e in reversed(list(self.journal))
            if e["status"] != "undone"
            and (after is None or e["seq"] > after)
            and (session is None or e.get("session") == session)
        ]
        planned_seqs: set = set()
        emitted_seqs: set = set()
        overlays: List[dict] = []
        get_cache: Dict[Any, dict] = {}
        steps: List[dict] = []

        for entry in candidates:
            if entry["seq"] in emitted_seqs:
                continue
            self._plan_target_steps(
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

    def _resolve_plan_target(self, entry_or_seq: Union[dict, int, None]) -> Optional[dict]:
        if isinstance(entry_or_seq, bool):
            raise ValueError("seq must be an integer, not bool")
        if isinstance(entry_or_seq, int):
            return next((e for e in self.journal if e["seq"] == entry_or_seq), None)
        if entry_or_seq is None:
            mine = any(e.get("session") == self.session for e in self.journal)
            return next(
                (e for e in reversed(self.journal) if e["status"] != "undone" and (not mine or e.get("session") == self.session)),
                None,
            )
        return next((e for e in self.journal if e["seq"] == entry_or_seq["seq"]), None)

    def _build_plan_step_base(self, target: dict, is_cascade: bool = False) -> dict:
        step: Dict[str, Any] = {
            "seq": target["seq"],
            "operationId": target["operationId"],
            "status": "ready",
            "willRun": False,
            "inverse": None,
        }
        if target.get("session") is not None:
            step["session"] = target["session"]
        if is_cascade:
            step["cascade"] = True
        return step

    def _plan_precheck(self, target: dict, is_cascade: bool = False, force: bool = False) -> Optional[dict]:
        """Return a terminal plan step for already-undone/cut-off/noop/no-inverse entries, else None."""
        if target["status"] == "undone":
            step = self._build_plan_step_base(target, is_cascade)
            step["status"] = "already-undone"
            step["reason"] = f"Entry #{target['seq']} is already undone"
            return step
        claim = target.get("undoClaim")
        if claim:
            if _is_owner_alive(claim, _live_undo_attempts):
                step = self._build_plan_step_base(target, is_cascade)
                step["status"] = "cut-off"
                step["inverse"] = _redact_request_for_display(copy.deepcopy(self._remap_request(target["inverse"]))) if target.get("inverse") else None
                step["reason"] = f"Entry #{target['seq']} is currently being undone (pid {claim.get('pid')} on {claim.get('host')})"
                return step
            if not force:
                step = self._build_plan_step_base(target, is_cascade)
                step["status"] = "cut-off"
                step["inverse"] = _redact_request_for_display(copy.deepcopy(self._remap_request(target["inverse"]))) if target.get("inverse") else None
                step["reason"] = f"Entry #{target['seq']} has an interrupted undo attempt from pid {claim.get('pid')} on {claim.get('host')}; verify state or pass --force"
                return step
        if target.get("outcome") in ("pending", "unknown"):
            step = self._build_plan_step_base(target, is_cascade)
            step["status"] = "cut-off"
            step["reason"] = target.get("inverseError") or f"Entry #{target['seq']} has outcome {target.get('outcome')}; resolve it before undoing"
            return step
        if target.get("noop") or target["plan"]["strategy"] == "no-side-effects":
            step = self._build_plan_step_base(target, is_cascade)
            step["status"] = "noop"
            if target.get("noop"):
                step["warnings"] = ["the call changed nothing, so there was nothing to undo"]
            return step
        if not target.get("inverse"):
            step = self._build_plan_step_base(target, is_cascade)
            step["status"] = "no-inverse"
            step["reason"] = f"cannot be undone: {target.get('inverseError') or 'No inverse for this operation'}"
            return step
        return None

    def _plan_finalize_with_check(
        self,
        target: dict,
        step: dict,
        inverse: dict,
        current: Optional[dict],
        fetch_error: Optional[str],
        *,
        force: bool,
        overlays: List[dict],
        check_path: Optional[str],
        check_key: Any,
        remapped_check_params: Optional[Dict[str, Scalar]] = None,
    ) -> dict:
        check = target.get("check")
        entry_secrets = _collect_secret_strings(target)
        if check and fetch_error is not None:
            safe_fetch_err = _redact_free_text(fetch_error, entry_secrets)
            if not force:
                step["status"] = "conflict"
                step["willRun"] = False
                step["reason"] = f"could not read current state: {safe_fetch_err}"
                return step
            step["status"] = "ready"
            step["willRun"] = True
            step["warnings"] = [f"--force skips conflict check (could not read current state: {safe_fetch_err})"]
            return step
        if check and check_path is not None:
            assert current is not None
            safe_check_path = _redact_path_for_display(check_path, check.get("pathTemplate"), remapped_check_params)
            check_query_key = _stable_js(check.get("query") or None)
            norm_check_path = check_path.rstrip("/")
            matching_sims: List[tuple] = []
            indirect_uncertain: List[int] = []
            for ov in overlays:
                inv = ov["inverse"]
                same_path = inv["path"] == check_path
                same_query = _stable_js(inv.get("query") or None) == check_query_key
                if same_path and same_query:
                    matching_sims.append((ov["seq"], inv))
                    continue
                if same_path and not same_query:
                    indirect_uncertain.append(ov["seq"])
                    continue
                norm_sim_path = inv["path"].rstrip("/")
                is_prefix = bool(norm_sim_path) and check_path.startswith(norm_sim_path + "/")
                same_checked = ov.get("checkPath") is not None and ov.get("checkPath") == check_path
                sub_tail = (
                    norm_sim_path[len(norm_check_path) + 1 :]
                    if norm_check_path and norm_sim_path.startswith(norm_check_path + "/")
                    else ""
                )
                is_action_on_check = bool(sub_tail) and "/" not in sub_tail
                id_param = ov.get("identityParam")
                id_old = ov.get("identityOldValue")
                recreates_id = (
                    str(inv.get("method", "")).lower() == "post"
                    and id_param is not None
                    and remapped_check_params is not None
                    and remapped_check_params.get(id_param) is not None
                    and (id_old is None or str(id_old) == str(remapped_check_params[id_param]))
                )
                if (
                    same_checked
                    or is_action_on_check
                    or recreates_id
                    or (str(inv.get("method", "")).lower() in ("post", "delete") and is_prefix)
                ):
                    indirect_uncertain.append(ov["seq"])

            sim, unsimulatable = _apply_plan_overlays(current, matching_sims)
            uncertain_seqs = list(dict.fromkeys([*unsimulatable, *indirect_uncertain]))
            conflicts: List[dict] = []
            already_gone = False
            if check.get("mode") == "diff":
                expects_status = "(status)" in check["expected"]
                if not _is_meaningful_diff_status(sim["status"]) or (not expects_status and sim["status"] >= 300):
                    if uncertain_seqs:
                        refs = ", ".join(f"#{s}" for s in uncertain_seqs)
                        warn = f"conflict check deferred: earlier planned step(s) {refs} affect {safe_check_path} with a non-simulatable inverse or unresolved ID remapping"
                        if not force:
                            step["status"] = "deferred"
                            step["willRun"] = False
                            step["reason"] = warn
                            step["warnings"] = [warn]
                            return step
                        step["status"] = "ready"
                        step["willRun"] = True
                        step["warnings"] = [warn, "--force skips deferred conflict check"]
                        return step
                    if not force:
                        step["status"] = "conflict"
                        step["willRun"] = False
                        step["reason"] = f"could not read current state (GET {safe_check_path} -> HTTP {sim['status']})"
                        return step
                    step["status"] = "ready"
                    step["willRun"] = True
                    step["warnings"] = [f"--force skips conflict check (could not read current state: GET {safe_check_path} -> HTTP {sim['status']})"]
                    return step
                conflicts = _compare(check["expected"], _state_of(sim), "", target["session"])
            elif sim["status"] in (404, 410):
                if inverse["method"] == "delete":
                    already_gone = True
                else:
                    conflicts = [{"field": "(resource)", "expected": "exists", "actual": f"HTTP {sim['status']}"}]
            elif sim["status"] >= 300:
                if not uncertain_seqs:
                    if not force:
                        step["status"] = "conflict"
                        step["willRun"] = False
                        step["reason"] = f"could not read current state (GET {safe_check_path} -> HTTP {sim['status']})"
                        return step
                    step["status"] = "ready"
                    step["willRun"] = True
                    step["warnings"] = [f"--force skips conflict check (could not read current state: GET {safe_check_path} -> HTTP {sim['status']})"]
                    return step
            else:
                conflicts = _compare(check["expected"], sim["data"], "", target["session"])

            safe_conflicts = _redact_conflicts(conflicts) if conflicts else []
            if uncertain_seqs:
                refs = ", ".join(f"#{s}" for s in uncertain_seqs)
                warn = f"conflict check deferred: earlier planned step(s) {refs} affect {safe_check_path} with a non-simulatable inverse or unresolved ID remapping"
                if safe_conflicts:
                    step["conflicts"] = safe_conflicts
                if not force:
                    step["status"] = "deferred"
                    step["willRun"] = False
                    step["reason"] = warn
                    step["warnings"] = [warn]
                    return step
                step["status"] = "ready"
                step["willRun"] = True
                step["warnings"] = [
                    warn,
                    f"--force would overwrite {len(safe_conflicts)} conflict(s)" if safe_conflicts else "--force skips deferred conflict check",
                ]
                return step

            if already_gone:
                if not force:
                    step["status"] = "noop"
                    step["willRun"] = False
                    step["warnings"] = ["the resource was already gone"]
                    return step
                step["status"] = "ready"
                step["willRun"] = True
                step["warnings"] = ["--force skips conflict check (resource appears already gone)"]
                return step

            if safe_conflicts:
                step["conflicts"] = safe_conflicts
                if not force:
                    step["status"] = "conflict"
                    step["willRun"] = False
                    what = "; ".join(f"{c['field']}: expected {json.dumps(c['expected'])}, found {json.dumps(c['actual'])}" for c in safe_conflicts)
                    step["reason"] = f"the state it wrote has changed since ({what})"
                    return step
                step["status"] = "ready"
                step["willRun"] = True
                step["warnings"] = [f"--force would overwrite {len(safe_conflicts)} conflict(s)"]
                return step
        step["status"] = "ready"
        step["willRun"] = True
        return step

    def _plan_record_outcome(self, step: dict, inverse: Optional[dict], planned_seqs: set, overlays: List[dict], target: Optional[dict] = None) -> None:
        if step["status"] in ("ready", "noop", "already-undone"):
            planned_seqs.add(step["seq"])
        if step["willRun"] and inverse is not None:
            identity = (target or {}).get("identity") or {}
            id_param = identity.get("param")
            id_old = ((target or {}).get("request") or {}).get("params", {}).get(id_param) if id_param else None
            ov_check_path = None
            t_check = (target or {}).get("check")
            if isinstance(t_check, dict) and t_check.get("pathTemplate"):
                try:
                    ov_check_path = fill_path(t_check["pathTemplate"], self._remap_params(t_check.get("params") or {}))
                except UndogenError:
                    ov_check_path = None
            overlays.append({
                "seq": step["seq"],
                "inverse": inverse,
                "identityParam": id_param,
                "identityOldValue": id_old,
                "checkPath": ov_check_path,
            })

    def _plan_target_steps(
        self,
        target: dict,
        *,
        force: bool,
        cascade: bool,
        check_conflicts: bool,
        planned_seqs: set,
        emitted_seqs: set,
        overlays: List[dict],
        get_cache: Dict[Any, dict],
        steps: List[dict],
        cascade_within: Optional[str],
        is_cascade: bool,
    ) -> None:
        if target["seq"] in emitted_seqs:
            return
        pre = self._plan_precheck(target, is_cascade=is_cascade, force=force)
        if pre is not None:
            emitted_seqs.add(target["seq"])
            steps.append(pre)
            self._plan_record_outcome(pre, None, planned_seqs, overlays, target)
            return

        inverse = copy.deepcopy(self._remap_request(target["inverse"]))
        display_inverse = _redact_request_for_display(inverse)
        all_deps = [d for d in self.all_dependents_of(target) if d["seq"] not in planned_seqs]
        if all_deps:
            if not cascade:
                step = self._build_plan_step_base(target, is_cascade)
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
                    step = self._build_plan_step_base(target, is_cascade)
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
                    self._plan_target_steps(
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
                step = self._build_plan_step_base(target, is_cascade)
                step["status"] = "blocked-by-dependents"
                step["inverse"] = display_inverse
                step["dependents"] = [{"seq": d["seq"], "operationId": d["operationId"], "session": d.get("session", "")} for d in remaining]
                names = ", ".join(f"#{d['seq']} {d['operationId']}" for d in remaining)
                step["reason"] = f"blocked because dependent write(s) cannot be undone: {names}."
                emitted_seqs.add(target["seq"])
                steps.append(step)
                return

        step = self._build_plan_step_base(target, is_cascade)
        step["inverse"] = display_inverse
        check = target.get("check")
        current = None
        fetch_error = None
        check_path = None
        check_key = None
        remapped_check_params = None
        if check and check_conflicts and self.check_conflicts:
            entry_secrets = _collect_secret_strings(target)
            safe_check_path: Optional[str] = None
            try:
                remapped_check_params = self._remap_params(check["params"])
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
                        current = self.request("get", check_path, query=check.get("query"), safe_path=safe_check_path)
                        get_cache[check_key] = ("ok", current)
                    except UndogenError as err:
                        fetch_error = _redact_free_text(str(err), entry_secrets)
                        get_cache[check_key] = ("err", fetch_error)
        step = self._plan_finalize_with_check(
            target, step, inverse, current, fetch_error,
            force=force, overlays=overlays, check_path=check_path, check_key=check_key,
            remapped_check_params=remapped_check_params,
        )
        emitted_seqs.add(target["seq"])
        steps.append(step)
        self._plan_record_outcome(step, inverse, planned_seqs, overlays, target)

    def remap_id(self, param: str, value: Scalar, extra: Optional[Dict[str, Dict[str, Scalar]]] = None) -> Scalar:
        cur = value
        for _ in range(32):
            known_extra = (extra or {}).get(param, {})
            known = self._id_map.get(param, {})
            nxt = next((known_extra[f] for f in _id_forms(cur) if f in known_extra), None)
            if nxt is None:
                # Journals written before ids were keyed JavaScript-style used str(): look both up.
                nxt = next((known[f] for f in _id_forms(cur) if f in known), None)
            rounded = _ts_rounded(cur)
            if nxt is None and rounded is not None:
                if rounded in known_extra:
                    nxt = known_extra[rounded]
                elif rounded in known:
                    nxt = known[rounded]  # written by the TypeScript runtime, which only has the rounded spelling
            if nxt is None:
                return cur
            cur = nxt
        return cur

    def request(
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
        before_send: Optional[Callable[[], None]] = None,
        on_send: Optional[Callable[[], None]] = None,
    ) -> dict:
        """Low-level request, not journaled. Retries 429s, and timeouts/5xx when safe to repeat."""
        url = self.base_url + path
        if query:
            url += "?" + urllib.parse.urlencode({k: _query_value(v) for k, v in query.items()})
        base = self.headers() if callable(self.headers) else (self.headers or {})
        # Configured headers (credentials) always win over per-call ones, whatever their case.
        merged: Dict[str, Any] = {}
        for layer in ({"accept": "application/json"}, headers or {}, base):
            for k, v in layer.items():
                merged[k.lower()] = (k, v)
        all_headers = dict(merged.values())
        data, ct = _encode_body(body, content_type)
        if ct:
            all_headers["content-type"] = ct
        out = OutgoingRequest(method.upper(), url, all_headers, data, timeout=self.timeout)
        if self.before_request:
            self.before_request(out)
        can_retry = idempotent if idempotent is not None else method.lower() in ("get", "put", "delete")
        display_path = safe_path or _redact_query_string(path)
        attempt = 0
        notified_send = False
        while True:
            if before_send:
                before_send()
            if not notified_send:
                notified_send = True
                if on_send:
                    on_send()
            if self.transport is not None:
                try:
                    res = self.transport(out)
                except (TimeoutError, socket.timeout, ConnectionError, OSError, http.client.HTTPException, ssl.SSLError, UndogenError) as err:
                    if can_retry and attempt < self.retries:
                        time.sleep(self.retry_delay * 2**attempt)
                        attempt += 1
                        continue
                    if isinstance(err, UndogenError):
                        raise
                    raise UndogenError(f"{out.method} {display_path} failed: {_redact_free_text(str(err))}") from err
                status, res_data, hdrs = _validate_transport_response(res)
                rate_limited = status == 429 or (status == 403 and "retry-after" in hdrs)
                transient = rate_limited or (status in (502, 503, 504) and can_retry)
                if transient and attempt < self.retries:
                    ra = _retry_after(hdrs.get("retry-after"))
                    time.sleep(self.retry_delay * 2**attempt if ra is None else ra)
                    attempt += 1
                    continue
                return {"status": status, "data": res_data, "headers": hdrs}
            req = urllib.request.Request(out.url, data=out.body, headers=out.headers, method=out.method)
            try:
                with _URL_OPENER.open(req, timeout=self.timeout) as resp:
                    return _result(resp.status, resp.read(), dict(resp.headers.items()))
            except urllib.error.HTTPError as err:
                status = err.code
                try:
                    raw = err.read()
                except (http.client.HTTPException, ssl.SSLError, TimeoutError, socket.timeout, ConnectionError) as read_err:
                    raise UndogenError(f"{out.method} {display_path} failed: {_redact_free_text(str(read_err))}") from read_err
                hdrs = dict(err.headers.items()) if err.headers else {}
                # 429, or a 403 that says when to retry (GitHub's secondary rate limits), means "slow down".
                rate_limited = status == 429 or (status == 403 and any(k.lower() == "retry-after" for k in hdrs))
                transient = rate_limited or (status in (502, 503, 504) and can_retry)
                if transient and attempt < self.retries:
                    lower = {k.lower(): v for k, v in hdrs.items()}
                    ra = _retry_after(lower.get("retry-after"))
                    time.sleep(self.retry_delay * 2**attempt if ra is None else ra)
                    attempt += 1
                    continue
                return _result(status, raw, hdrs)
            except (urllib.error.URLError, TimeoutError, socket.timeout, ConnectionError, http.client.HTTPException, ssl.SSLError) as err:
                if can_retry and attempt < self.retries:
                    time.sleep(self.retry_delay * 2**attempt)
                    attempt += 1
                    continue
                raise UndogenError(f"{out.method} {display_path} failed: {_redact_free_text(str(err))}") from err

    # -- internals ------------------------------------------------------------

    def _unfinished_entry(self, op, plan, operation_id, params, query, body, fingerprint, seq, outcome, why, *, pending_owner: Optional[dict] = None) -> dict:
        """The journal entry of an irreversible or unknown call with no normal result (yet)."""
        try:
            path = fill_path(op["path"], params)
        except UndogenError:
            path = op["path"]
        entry = {
            "seq": seq,
            "entryId": uuid.uuid4().hex,
            "session": self.session,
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
            "response": {"status": 0, "data": None, "headers": {}},  # 0: no response arrived
            "plan": {k: plan[k] for k in ("reversibility", "strategy", "confidence")},
            "inverse": None,
            "inverseError": f"{why}, so whether it happened is unknown",
            "fingerprint": fingerprint,
            "fingerprintVersion": 2,
            "outcome": outcome,
            "status": "active",
            "undone": False,
        }
        if pending_owner is not None:
            entry["pendingOwner"] = pending_owner
        return entry

    def _authoritative_pending(self, seq: int) -> Optional[dict]:
        """Return the authoritative latest state of a pending entry under ``_exclusive()``."""
        if not callable(getattr(self.store, "update", None)) and not callable(getattr(self.store, "update_for", None)):
            return next((e for e in live_entries(self.store.load()) if e["seq"] == seq), None)
        own = self._own_pending.get(seq)
        if own == "void":
            return None
        if isinstance(own, dict):
            return own
        return next((e for e in self.journal if e["seq"] == seq), None)

    def _is_pending_owned_by(self, current: Optional[dict], slot: dict) -> bool:
        pending = slot.get("pending")
        attempt_id = slot.get("attemptId")
        return bool(
            current is not None
            and pending is not None
            and _matches_entry_identity(current, pending)
            and current.get("outcome") == "pending"
            and (current.get("pendingOwner") or {}).get("attemptId") == attempt_id
            and not current.get("resolution")
        )

    def _check_pending_owned(self, slot: dict) -> None:
        """Fast check after approval (before capture/hooks) that our pending claim is still owned by us."""
        pending = slot.get("pending")
        if not pending:
            return
        seq = pending["seq"]

        def check(_append):
            current = self._authoritative_pending(seq)
            if not self._is_pending_owned_by(current, slot):
                slot["settled"] = True
                res_as = (current.get("resolution") or {}).get("as") if current else None
                detail = f" ({res_as})" if res_as else ""
                raise UndoError(
                    f"Refusing to send #{seq} ({pending['operationId']}): its pending entry was manually resolved{detail} before sending",
                    current or pending,
                )

        self._exclusive(check)

    def _begin_sending(self, slot: dict) -> None:
        """Persist the explicit ``pending -> sending`` transition immediately before transmission (and revalidate
        authoritative ownership before EVERY retry attempt)."""
        pending = slot.get("pending")
        if not pending:
            return
        seq = pending["seq"]

        def transition(append):
            current = self._authoritative_pending(seq)
            if not self._is_pending_owned_by(current, slot):
                slot["settled"] = True
                res_as = (current.get("resolution") or {}).get("as") if current else None
                detail = f" ({res_as})" if res_as else ""
                raise UndoError(
                    f"Refusing to send #{seq} ({pending['operationId']}): its pending entry was manually resolved{detail} before sending",
                    current or pending,
                )
            assert current is not None
            if not (current.get("pendingOwner") or {}).get("sending"):
                sending_entry = copy.deepcopy(current)
                sending_entry["pendingOwner"] = {**sending_entry["pendingOwner"], "sending": True, "sendingAt": _now()}
                append(sending_entry)
                self._own_pending[seq] = sending_entry
                slot["pending"] = sending_entry
            else:
                slot["pending"] = current
            slot["sent"] = True

        self._exclusive(transition)

    def _verify_pending_claim(self, slot: dict) -> None:
        """Alias kept for async_client compatibility: fast-check ownership before prep hooks."""
        self._check_pending_owned(slot)

    def _settle_slot(self, slot: dict, entry: dict) -> Optional[dict]:
        """Conditionally settle a pending slot ONLY when this attempt still owns the pending record."""
        saved_holder: List[Optional[dict]] = [entry]
        seq = entry["seq"]

        def settle(append):
            current = self._authoritative_pending(seq)
            if not self._is_pending_owned_by(current, slot):
                # Entry was manually resolved (void, confirmed, or undone) or superseded while in flight:
                # strictly preserve the operator's decision without appending a stale overwrite.
                slot["settled"] = True
                saved_holder[0] = current
                return
            to_save = copy.deepcopy(entry)
            to_save.pop("pendingOwner", None)
            append(to_save)
            self._own_pending.pop(seq, None)
            self._own_pending_attempts.pop(seq, None)
            self._insert(to_save)
            slot["settled"] = True
            saved_holder[0] = to_save

        self._exclusive(settle)
        return saved_holder[0]

    def _attach_check_if_active(self, seq: int, entry_id: Optional[str], *, check: Optional[dict] = None, noop: bool = False) -> None:
        """Conditionally attach a post-write diff check or noop flag only if the entry is still active and unclaimed."""
        def attach(append):
            latest = next((e for e in self.journal if e["seq"] == seq), None)
            if latest is None:
                return
            if entry_id and latest.get("entryId") and latest["entryId"] != entry_id:
                return
            if latest.get("status") != "active" or latest.get("undoClaim") or latest.get("resolution"):
                return
            updated = copy.deepcopy(latest)
            if check is not None:
                updated["check"] = check
            if noop:
                updated["noop"] = True
            append(updated)
            self._insert(updated)

        self._exclusive(attach)

    def _record_unfinished(self, slot: dict, why: str, response: Optional[dict] = None) -> dict:
        """The call was sent but didn't finish: it may or may not have happened. Replaces its pending entry if still owned."""
        entry = {**slot["pending"], "at": _now(), "outcome": "unknown", "inverseError": f"{why}, so whether it happened is unknown"}
        entry.pop("pendingOwner", None)
        if response is not None:
            entry["response"] = response
        return self._settle_slot(slot, entry) or entry

    def _insert(self, entry: dict) -> None:
        """Add or replace an entry in seq order (syncing in place after commit when entryId matches)."""
        with self._journal_lock:
            replaced = False
            for idx, existing in enumerate(self.journal):
                if existing["seq"] == entry["seq"]:
                    if not existing.get("entryId") or not entry.get("entryId") or existing["entryId"] == entry["entryId"]:
                        existing.clear()
                        existing.update(entry)
                    else:
                        self.journal[idx] = entry
                    replaced = True
                    break
            if not replaced:
                i = len(self.journal)
                while i > 0 and self.journal[i - 1]["seq"] > entry["seq"]:
                    i -= 1
                self.journal.insert(i, entry)
            for param, mapping in (entry.get("idMap") or {}).items():
                for old, new in mapping.items():
                    self._id_map.setdefault(param, {})[old] = new

    def _rebuild_id_map(self) -> None:
        """Rebuild ``self._id_map`` strictly from committed journal entries (drops any superseded/pruned entries)."""
        with self._journal_lock:
            self._id_map.clear()
            for entry in self.journal:
                for param, mapping in (entry.get("idMap") or {}).items():
                    for old, new in mapping.items():
                        self._id_map.setdefault(param, {})[old] = new

    def _refresh_readonly(self) -> None:
        """Strictly read-only sync for dry-run previews (never opens files for write, locks, or repairs)."""
        with self._journal_lock:
            entries = live_entries(self.store.load())
            self._merge(entries, {"full": True, "highWaterSeq": getattr(self.store, "high_water_seq", 0) or 0})

    def refresh(self) -> None:
        """Bring in what other writers of the journal added since it was last read."""
        update_for = getattr(self.store, "update_for", None)
        update = getattr(self.store, "update", None)
        # Always acquire _journal_lock BEFORE store locks to keep lock acquisition order consistent everywhere.
        with self._journal_lock:
            if callable(update_for):
                update_for(self, lambda newer, append, meta=None: self._merge(newer, meta))
            elif callable(update):
                update(lambda newer, append, meta=None: self._merge(newer, meta))
            else:
                entries = live_entries(self.store.load())
                self._merge(entries, {"full": True, "highWaterSeq": getattr(self.store, "high_water_seq", 0) or 0})

    def _exclusive(self, fn: Callable[[Callable[[dict], None]], Any]) -> Any:
        """Run ``fn(append)`` as the journal's only writer, after merging what other writers added."""
        update_for = getattr(self.store, "update_for", None)
        update = getattr(self.store, "update", None)
        with self._journal_lock:
            if callable(update_for):

                def turn(newer, append, meta=None):
                    self._merge(newer, meta)
                    return fn(lambda e: append(self._stored(e)))

                return update_for(self, turn)
            if not callable(update):
                return fn(lambda e: self.store.save(self._stored(e)))

            def turn_plain(newer, append, meta=None):
                self._merge(newer, meta)
                return fn(lambda e: append(self._stored(e)))

            return update(turn_plain)

    def _merge(self, newer: List[dict], meta: Optional[dict] = None) -> None:
        """Merge latest versions from the store (including external updates to this session's entries and active
        undo claims). Because in-progress undos work on isolated copies, ``self.journal`` stays authoritative."""
        with self._journal_lock:
            if meta and isinstance(meta.get("highWaterSeq"), int):
                self._seq = max(self._seq, meta["highWaterSeq"])
            latest: Dict[int, dict] = {}
            for e in newer:
                if _is_meta_record(e):
                    continue
                self._seq = max(self._seq, e["seq"])
                if e.get("kind") == "tool":
                    continue
                latest[e["seq"]] = e
            if meta and meta.get("full"):
                for seq in list(self._own_pending_attempts.keys()):
                    if seq not in latest or latest[seq].get("outcome") == "void":
                        self._own_pending[seq] = "void"
                self.journal[:] = [
                    cur
                    for cur in self.journal
                    if cur["seq"] in latest and latest[cur["seq"]].get("outcome") != "void"
                ]
            added = False
            for e in latest.values():
                own_attempt = self._own_pending_attempts.get(e["seq"])
                if own_attempt is not None:
                    if e.get("outcome") == "void":
                        self._own_pending[e["seq"]] = "void"
                        self.journal[:] = [x for x in self.journal if x["seq"] != e["seq"]]
                        continue
                    if (
                        e.get("outcome") == "pending"
                        and (e.get("pendingOwner") or {}).get("attemptId") == own_attempt
                        and not e.get("resolution")
                    ):
                        self._own_pending[e["seq"]] = e
                        continue
                    # Externally resolved (confirmed/undone) or superseded: record in both own_pending and journal!
                    self._own_pending[e["seq"]] = e
                i = next((k for k, x in enumerate(self.journal) if x["seq"] == e["seq"]), None)
                if e.get("outcome") == "void":
                    if i is not None:
                        del self.journal[i]
                    continue
                if i is not None:
                    existing = self.journal[i]
                    if existing.get("session") == self.session and _stable_js(self._stored(existing)) == _stable_js(e):
                        continue
                    self._insert(e)
                else:
                    self.journal.append(e)
                    added = True
                for param, mapping in (e.get("idMap") or {}).items():
                    for old, new in mapping.items():
                        self._id_map.setdefault(param, {})[old] = new
            if added:
                self.journal.sort(key=lambda x: x["seq"])
            if meta and meta.get("full"):
                self._rebuild_id_map()

    def _persist(self, entry: dict) -> None:
        with self._journal_lock:
            self.store.save(self._stored(entry))

    def _void_pending(self, pending_or_slot: dict) -> None:
        """Persist a pending entry as void ONLY if this attempt still owns it, without clobbering manual resolution."""
        if "pending" in pending_or_slot and isinstance(pending_or_slot.get("pending"), dict):
            slot = pending_or_slot
            pending = slot["pending"]
        else:
            pending = pending_or_slot
            slot = {"pending": pending, "attemptId": (pending.get("pendingOwner") or {}).get("attemptId"), "settled": False}
        seq = pending["seq"]

        def do_void(append):
            current = self._authoritative_pending(seq)
            if not self._is_pending_owned_by(current, slot):
                slot["settled"] = True
                return
            assert current is not None
            voided = {**copy.deepcopy(current), "outcome": "void"}
            voided.pop("pendingOwner", None)
            append(voided)
            self._own_pending.pop(seq, None)
            self._own_pending_attempts.pop(seq, None)
            self.journal[:] = [e for e in self.journal if e["seq"] != seq]
            slot["settled"] = True

        self._exclusive(do_void)

    def _stored(self, entry: dict) -> dict:
        """What the store keeps: all of it, or with journal_detail='minimal' only what undo needs."""
        if self.journal_detail != "minimal":
            return entry
        slim = {**entry, "request": {**entry["request"], "body": None}, "response": {"status": entry["response"]["status"], "data": None, "headers": {}}}
        refs = _body_refs(entry["request"].get("body"), entry["session"])
        if refs:
            slim["request"]["bodyRefs"] = refs
        elif entry["request"].get("bodyRefs"):
            slim["request"]["bodyRefs"] = entry["request"]["bodyRefs"]
        if entry.get("check"):
            state = None if entry["check"].get("mode") == "diff" else entry["response"].get("data")
            slim["check"] = {**entry["check"], "expected": _hash_values(entry["check"]["expected"], entry["session"], state)}
        slim.pop("before", None)
        if entry.get("undoResponse"):
            slim["undoResponse"] = {"status": entry["undoResponse"]["status"], "data": None, "headers": {}}
        return slim

    def _finish(self, target: dict, res: dict, attempt_id: Optional[str] = None) -> dict:
        finished = copy.deepcopy(target)
        finished["status"] = "undone"
        finished["undone"] = True
        finished.pop("undoError", None)
        finished.pop("undoClaim", None)
        if attempt_id is not None:
            self._settle_undo(finished, attempt_id, require_owned=True)
        else:
            self._persist(finished)
            self._insert(finished)
        return res

    def _conflict(self, target: dict, conflicts: List[dict], res: dict, cascaded: Optional[List[dict]] = None, attempt_id: Optional[str] = None):
        target["status"] = "conflict"
        target["undoError"] = "state changed since the call"
        target.pop("undoClaim", None)
        if attempt_id is not None:
            self._settle_undo(target, attempt_id, require_owned=False)
        else:
            self._persist(target)
            self._insert(target)
        note = ", ".join(f"#{d['seq']} {d['operationId']}" for d in cascaded or [])
        raise ConflictError(target, conflicts, res, f" The writes that depended on it were already undone: {note}." if note else "")

    def _record_id(self, entry: dict, param: str, old: Scalar, new: Scalar) -> None:
        """Record a provisional ID mapping on the working entry; published globally only after settlement CAS commits."""
        for form in _id_forms(old):  # every exact spelling
            entry.setdefault("idMap", {}).setdefault(param, {})[form] = new

    def _remap_params(self, params: Dict[str, Scalar], extra: Optional[Dict[str, Dict[str, Scalar]]] = None) -> Dict[str, Scalar]:
        return {k: self.remap_id(k, v, extra) for k, v in params.items()}

    def _remap_request(self, req: dict, extra: Optional[Dict[str, Dict[str, Scalar]]] = None) -> dict:
        if not req.get("pathTemplate") or req.get("params") is None:
            return req
        params = self._remap_params(req["params"], extra)
        return {**req, "params": params, "path": fill_path(req["pathTemplate"], params)}

    def _capture_children(self, plans: List[dict], params: Dict[str, Scalar]) -> List[dict]:
        out = []
        for child in plans:
            try:
                path = fill_path(child["list"]["path"], params)
            except UndogenError:
                continue
            res = self.request("get", path)
            if res["status"] >= 300 or not isinstance(res["data"], list):
                continue
            group: Dict[str, Any] = {"plan": child, "params": dict(params), "items": res["data"]}
            if child.get("children"):
                nested = []
                for item in res["data"]:
                    cid = get_path(item, child["idKey"])
                    nested.append([] if cid is None else self._capture_children(child["children"], {**params, child["param"]: cid}))
                group["itemChildren"] = nested
            out.append(group)
        return out

    def _restore_children(
        self,
        target: dict,
        groups: Optional[List[dict]] = None,
        *,
        before_send: Optional[Callable[[], None]] = None,
    ) -> None:
        for group in target.get("children") or [] if groups is None else groups:
            params = self._remap_params(group["params"], target.get("idMap"))
            create = group["plan"]["create"]
            for index, item in enumerate(group["items"]):
                fields = create["body"]["fields"]
                body = item if fields == "*" else {k: item[k] for k in fields if isinstance(item, dict) and k in item}
                op = self.bundle.operations.get(create["operationId"], {})
                path = fill_path(create["path"], params)
                safe_path = _redact_path_for_display(path, create["path"], params)
                res = self.request(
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
                    self._record_id(target, group["plan"]["param"], old, new)
                nested = (group.get("itemChildren") or [None] * len(group["items"]))[index]
                if nested:
                    self._restore_children(target, nested, before_send=before_send)

    def _lookup(self, ref: dict, sources: dict) -> Any:
        return _lookup(ref, sources)

    def _resolve_params(self, template: dict, sources: dict) -> Dict[str, Scalar]:
        out = {}
        for name, ref in template["bindings"].items():
            v = self._lookup(ref, sources)
            if v is None:
                key = f".{ref['key']}" if ref.get("key") else ""
                raise UndogenError(f"Cannot resolve {{{name}}} from {ref['from']}{key}")
            out[name] = v
        return out

    def _resolve_path(self, template: dict, sources: dict) -> str:
        return fill_path(template["path"], self._resolve_params(template, sources))

    def _resolve_query(self, template: dict, sources: dict) -> Optional[Dict[str, Any]]:
        if not template.get("query"):
            return None
        out = {}
        for name, ref in template["query"].items():
            v = self._lookup(ref, sources)
            if v is not None:
                out[name] = v
        return out or None

    def _resolve_request(self, template: dict, sources: dict) -> dict:
        params = self._resolve_params(template, sources)
        op = self.bundle.operations.get(template["operationId"], {})
        return {
            "operationId": template["operationId"],
            "method": template["method"],
            "path": fill_path(template["path"], params),
            "pathTemplate": template["path"],
            "params": params,
            "query": self._resolve_query(template, sources),
            "body": _resolve_body(template.get("body"), sources),
            "contentType": op.get("requestContentType"),
        }


def _loose_key(k: str) -> str:
    return k.lower().replace("_", "").replace("-", "").replace(" ", "")


def loose_get(obj: Any, key: str):
    """(found, value), tolerating case/separator differences (FriendlyName vs friendly_name)."""
    if not isinstance(obj, dict):
        return False, None
    if key in obj:
        return True, obj[key]
    want = _loose_key(key)
    for k, v in obj.items():
        if _loose_key(k) == want:
            return True, v
    return False, None


def _lookup(ref: dict, sources: dict) -> Any:
    if ref["from"] == "location":
        loc = (sources.get("responseHeaders") or {}).get("location")
        if not loc:
            return None
        last = [s for s in urllib.parse.urlparse(loc).path.split("/") if s]
        return urllib.parse.unquote(last[-1]) if last else None
    return get_path(sources.get(ref["from"]), ref["key"])


def _resolve_body(body: Optional[dict], sources: dict) -> Any:
    if not body:
        return None
    kind = body["from"]
    if kind == "request":
        req = sources.get("request")
        fields = body.get("fields")
        if fields is not None and isinstance(req, dict):
            return {k: req[k] for k in fields if k in req}
        return req
    if kind == "literal":
        return body.get("value")
    if kind == "fields":
        out = {}
        for k, ref in body["fields"].items():
            v = _lookup(ref, sources)
            if v is not None:
                out[k] = v
        return out
    before = sources.get("before")
    if before is None:
        raise UndogenError("No captured state to restore from")
    if kind == "before":
        fields = body["fields"]
        return before if fields == "*" else {k: before[k] for k in fields if isinstance(before, dict) and k in before}
    if kind == "before-request-keys":
        return _restore_sent(sources.get("request"), before, bool(body.get("nullMissing")))
    if kind == "before-json-patch":
        return invert_json_patch(sources.get("request"), before)
    raise UndogenError(f"Unknown body template {kind}")


def json_patch_members(patch: Any) -> Optional[List[str]]:
    """Top-level members an RFC 6902 patch touches (targets, and the sources of move)."""
    if not isinstance(patch, list) or not all(isinstance(o, dict) and isinstance(o.get("op"), str) and isinstance(o.get("path"), str) for o in patch):
        return None
    out: List[str] = []
    for o in patch:
        paths = [o["path"]] + ([o["from"]] if o["op"] == "move" and isinstance(o.get("from"), str) else [])
        for p in paths:
            member = "" if p == "" else (p.split("/") + [""])[1].replace("~1", "/").replace("~0", "~")
            if member not in out:
                out.append(member)
    return out


def invert_json_patch(patch: Any, before: Any) -> List[dict]:
    members = json_patch_members(patch)
    if members is None:
        raise UndogenError("The request body is not a JSON Patch")
    if "" in members:
        return [{"op": "replace", "path": "", "value": before}]
    prior = before if isinstance(before, dict) else {}
    esc = lambda m: m.replace("~", "~0").replace("/", "~1")  # noqa: E731
    return [{"op": "add", "path": f"/{esc(m)}", "value": prior[m]} if m in prior else {"op": "remove", "path": f"/{esc(m)}"} for m in members]


ENVELOPE_NAMES = {"data", "attributes"}
ENVELOPE_SIBLINGS = {"meta", "links", "included", "jsonapi", "errors"}


def _envelope_keys(body: dict, state: Any) -> set:
    """Keys of `body` that wrap the resource (JSON:API data/attributes, or a single key holding the whole
    representation, like Asana's {"data": {...}}), as opposed to fields such as {"settings": {...}}."""
    out = set()
    if not isinstance(state, dict):
        return out
    for k, v in body.items():
        found, inner = loose_get(state, k)
        if not isinstance(v, dict) or not isinstance(inner, dict):
            continue
        wraps_all = len(body) == 1 and all(loose_get({x: 0}, k)[0] or x in ENVELOPE_SIBLINGS for x in state)
        if k in ENVELOPE_NAMES or wraps_all:
            out.add(k)
    return out


def _restore_sent(request: Any, before: Any, null_missing: bool) -> dict:
    """The previous values of exactly the fields `request` sent, following envelopes into nested objects."""
    out: Dict[str, Any] = {}
    if not isinstance(request, dict):
        return out
    nested = _envelope_keys(request, before)
    for k, v in request.items():
        found, value = loose_get(before, k)
        if k in nested:
            out[k] = _restore_sent(v, value, null_missing)
        elif found:
            out[k] = value
        elif null_missing:
            out[k] = None  # merge patch: null removes the key the call added
    return out


def _validate_transport_response(res: Any):
    """Validate custom ``transport(request)`` response contract: Mapping with int ``status``, optional ``data`` and Mapping ``headers``."""
    if not isinstance(res, Mapping):
        raise UndogenError(f"Custom transport must return a mapping with 'status' (got {type(res).__name__})")
    status = res.get("status")
    if isinstance(status, bool) or not isinstance(status, int) or status < 100 or status > 599:
        raise UndogenError(f"Custom transport response 'status' must be an integer HTTP status code (got {status!r})")
    raw_headers = res.get("headers")
    if raw_headers is not None and not isinstance(raw_headers, Mapping):
        raise UndogenError(f"Custom transport response 'headers' must be a mapping or None (got {type(raw_headers).__name__})")
    hdrs = {str(k).lower(): str(v) for k, v in (raw_headers or {}).items()}
    return status, res.get("data"), hdrs


def _is_literal_envelope(v: Any) -> bool:
    return isinstance(v, dict) and len(v) == 2 and v.get(_MARKER_KEY) == "literal" and "value" in v


def _is_absent_sentinel(v: Any) -> bool:
    if not isinstance(v, dict):
        return False
    if len(v) == 1 and v.get(_MARKER_KEY) == "absent":
        return True
    # Backward compatibility with legacy exact single-key { "$undogenAbsent": True } journals.
    return len(v) == 1 and v.get(ABSENT_SENTINEL) is True


def _get_hash_sentinel(v: Any) -> Optional[str]:
    if not isinstance(v, dict):
        return None
    if len(v) == 2 and v.get(_MARKER_KEY) == "sha256" and isinstance(v.get("hash"), str):
        return v["hash"]
    # Backward compatibility with legacy exact single-key { "$undogenSha256": "<hex>" } journals.
    if len(v) == 1 and isinstance(v.get(HASHED), str):
        return v[HASHED]
    return None


def _has_reserved_marker_anywhere(v: Any) -> bool:
    if isinstance(v, list):
        return any(_has_reserved_marker_anywhere(x) for x in v)
    if not isinstance(v, dict):
        return False
    if _MARKER_KEY in v or ABSENT_SENTINEL in v or HASHED in v:
        return True
    return any(_has_reserved_marker_anywhere(x) for x in v.values())


def _escape_expected_value(v: Any) -> Any:
    if _has_reserved_marker_anywhere(v):
        return {_MARKER_KEY: "literal", "value": v}
    return v


def _expected_state_with_missing(request: Any, response: Any, only_echoed: bool) -> Any:
    """Backward-compatible helper returning ``(expected, missing_keys)`` with explicit absence markers."""
    expected = _expected_state(request, response, only_echoed)
    missing = {k for k, v in expected.items() if _is_absent_sentinel(v)}
    return expected, missing


def _expected_state(request: Any, response: Any, only_echoed: bool) -> dict:
    patched = json_patch_members(request)
    if patched is not None and isinstance(response, dict):
        return {m: (_escape_expected_value(response[m]) if m in response else {ABSENT_SENTINEL: True}) for m in patched if m}
    if not isinstance(request, dict):
        return {}
    res = response if isinstance(response, dict) else None
    nested = _envelope_keys(request, res)
    out = {}
    for k, v in request.items():
        found, value = loose_get(res, k)
        if k in nested:
            inner = _expected_state(v, value, only_echoed)
            if inner:
                out[k] = inner
        elif found:
            out[k] = _escape_expected_value(value)
        elif not only_echoed:
            out[k] = _escape_expected_value(v)
    return out


VOLATILE_FIELDS = {
    "createdAt", "updatedAt", "created_at", "updated_at", "modifiedAt", "modified_at",
    "lastModified", "last_modified", "etag", "ETag",
}


def _is_meaningful_diff_status(status: int) -> bool:
    """Only 2xx and intentional resource-absence statuses (404/410) represent meaningful resource state in diff mode."""
    return (200 <= status < 300) or status in (404, 410)


def _state_of(res: dict) -> dict:
    data = res["data"] if isinstance(res.get("data"), dict) and res["status"] < 300 else {}
    return {"(status)": res["status"], **data}


def _changed_state_with_missing(before: dict, after: dict):
    """Backward-compatible helper returning ``(changed, missing_keys)`` with explicit absence markers."""
    changed = _changed_state(before, after)
    missing = {k for k, v in changed.items() if _is_absent_sentinel(v)}
    return changed, missing


def _changed_state(before: dict, after: dict) -> dict:
    """The fields that differ between two reads, with collision-free absence markers and escaped user objects."""
    if not _is_meaningful_diff_status(before["status"]) or not _is_meaningful_diff_status(after["status"]):
        return {}
    if before["status"] != after["status"]:
        return {"(status)": after["status"]}
    a, b = _state_of(before), _state_of(after)
    changed = {}
    for k in {*a, *b} - VOLATILE_FIELDS:
        in_a, in_b = k in a, k in b
        if in_a != in_b or _stable_js(a.get(k)) != _stable_js(b.get(k)):
            changed[k] = _escape_expected_value(b[k]) if in_b else {ABSENT_SENTINEL: True}
    return changed


HASHED = "$undogenSha256"


def _accepts(fn: Callable[..., Any], name: str) -> bool:
    """Whether a callable takes the keyword argument ``name`` (or any keyword)."""
    try:
        params = inspect.signature(fn).parameters.values()
    except (TypeError, ValueError):
        return False
    return any(p.name == name or p.kind is inspect.Parameter.VAR_KEYWORD for p in params)


def _accepts_positional_or_kw(fn: Callable[..., Any], count: int, name: str) -> bool:
    try:
        params = list(inspect.signature(fn).parameters.values())
    except (TypeError, ValueError):
        return False
    pos = sum(1 for p in params if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD))
    has_varpos = any(p.kind is inspect.Parameter.VAR_POSITIONAL for p in params)
    return has_varpos or pos >= count or any(p.name == name or p.kind is inspect.Parameter.VAR_KEYWORD for p in params)


def _matches_entry_identity(current: dict, ref: dict) -> bool:
    if ref.get("entryId") and current.get("entryId") and ref["entryId"] != current["entryId"]:
        return False
    if ref.get("session") and current.get("session") and ref["session"] != current["session"]:
        return False
    if ref.get("operationId") and current.get("operationId") and ref["operationId"] != current["operationId"]:
        return False
    if ref.get("at") and current.get("at") and ref["at"] != current["at"]:
        return False
    return True


def _fingerprint_of(operation_id: str, params: Dict[str, Any], query: Dict[str, Any], body: Any) -> str:
    payload = {"operationId": operation_id, "params": params, "query": query, "body": body}
    return hashlib.sha256(_stable_js(payload).encode()).hexdigest()[:32]


def _is_js_array_index(key: str) -> Optional[int]:
    if not key:
        return None
    if key == "0":
        return 0
    if key[0] < "1" or key[0] > "9" or not key.isdigit():
        return None
    n = int(key)
    return n if 0 <= n < 4294967295 else None


def _utf16_sort_key(s: str) -> bytes:
    return s.encode("utf-16-be", errors="surrogatepass")


def _legacy_ts_stringify(v: Any) -> str:
    """Match pre-0.3.0 TypeScript ``Object.fromEntries(entries.sort(a < b))`` JSON key order
    (canonical uint32 array-index keys first in ascending numeric order, then UTF-16 code-unit order)."""
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if v != v or v in (float("inf"), float("-inf")):
            return "null"
        return _js_number(v)
    if isinstance(v, str):
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list):
        return "[" + ",".join(_legacy_ts_stringify(x) for x in v) + "]"
    if isinstance(v, dict):
        indices = []
        others = []
        for k, val in v.items():
            ks = str(k)
            idx = _is_js_array_index(ks)
            if idx is not None:
                indices.append((idx, ks, val))
            else:
                others.append((ks, val))
        indices.sort(key=lambda item: item[0])
        others.sort(key=lambda item: _utf16_sort_key(item[0]))
        ordered = [(ks, val) for _, ks, val in indices] + others
        return "{" + ",".join(json.dumps(ks, ensure_ascii=False) + ":" + _legacy_ts_stringify(val) for ks, val in ordered) + "}"
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


_MAX_LEGACY_INT_SLOTS = 6


def _inspect_legacy_numbers(v: Any) -> tuple:
    int_slots = 0
    unsafe_range = False

    def walk(x: Any) -> None:
        nonlocal int_slots, unsafe_range
        if isinstance(x, bool) or x is None:
            return
        if isinstance(x, int):
            if abs(x) > 9007199254740991:
                unsafe_range = True
            int_slots += 1
            return
        if isinstance(x, float):
            if math.isfinite(x):
                if abs(x) > 9007199254740991:
                    unsafe_range = True
                if x.is_integer():
                    int_slots += 1
            return
        if isinstance(x, list):
            for item in x:
                walk(item)
            return
        if isinstance(x, dict):
            for _, val in sorted(x.items(), key=lambda kv: str(kv[0])):
                walk(val)

    walk(v)
    return int_slots, unsafe_range


def _apply_int_float_mask(v: Any, float_mask: int, all_float: bool, slot_ref: List[int]) -> Any:
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, int) or (isinstance(v, float) and math.isfinite(v) and v.is_integer()):
        bit = slot_ref[0]
        slot_ref[0] += 1
        as_float = all_float or (bit < 30 and ((float_mask >> bit) & 1) == 1)
        return float(v) if as_float else int(v)
    if isinstance(v, list):
        return [_apply_int_float_mask(x, float_mask, all_float, slot_ref) for x in v]
    if isinstance(v, dict):
        return {k: _apply_int_float_mask(val, float_mask, all_float, slot_ref) for k, val in sorted(v.items(), key=lambda kv: str(kv[0]))}
    return v


def _legacy_fingerprints_info(operation_id: str, params: Dict[str, Any], query: Dict[str, Any], body: Any) -> tuple:
    """Return ``(fingerprints, ambiguous)`` for pre-0.3.0 Python/TS legacy journals.

    Enumerates mixed int/float combinations up to ``_MAX_LEGACY_INT_SLOTS``; sets ``ambiguous=True`` when
    a payload exceeds that bound so callers fail closed on body-stripped legacy minimal entries.
    """
    payload = {"operationId": operation_id, "params": params, "query": query, "body": body}
    int_slots, unsafe_range = _inspect_legacy_numbers(payload)
    out = set()

    def _add(obj: Any, ensure_ascii: bool) -> None:
        try:
            raw = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=ensure_ascii)
            out.add(hashlib.sha256(raw.encode()).hexdigest()[:32])
        except TypeError:
            pass

    ambiguous = unsafe_range or int_slots > _MAX_LEGACY_INT_SLOTS
    if not ambiguous:
        combos = 1 << int_slots
        for mask in range(combos):
            variant = _apply_int_float_mask(payload, mask, False, [0])
            _add(variant, False)
            if int_slots <= 4 or mask == 0 or mask == combos - 1:
                _add(variant, True)
    else:
        for all_float in (False, True):
            variant = _apply_int_float_mask(payload, 0, all_float, [0])
            _add(variant, False)
            _add(variant, True)
    try:
        out.add(hashlib.sha256(_legacy_ts_stringify(payload).encode()).hexdigest()[:32])
    except TypeError:
        pass
    return list(out), ambiguous


def _legacy_fingerprints(operation_id: str, params: Dict[str, Any], query: Dict[str, Any], body: Any) -> List[str]:
    fps, _ = _legacy_fingerprints_info(operation_id, params, query, body)
    return fps


def _stable_js(v: Any) -> str:
    """JSON like the TypeScript stableStringify (sorted keys, no spaces, JS number formatting), so hashes match across runtimes."""
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if v != v or v in (float("inf"), float("-inf")):
            return "null"
        return _js_number(v)
    if isinstance(v, str):
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list):
        return "[" + ",".join(_stable_js(x) for x in v) + "]"
    if isinstance(v, dict):
        items = sorted(v.items(), key=lambda kv: str(kv[0]))
        return "{" + ",".join(json.dumps(str(k), ensure_ascii=False) + ":" + _stable_js(val) for k, val in items) + "}"
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _created_binding(template: dict) -> Optional[str]:
    """The parameter naming the resource a create made (same rule as TypeScript's createdBinding)."""
    params = re.findall(r"\{([^}]+)\}", template["path"])
    ref = template["bindings"].get(params[-1]) if params else None
    if ref and ref["from"] in ("response", "request", "location"):
        return params[-1]
    for name, r in template["bindings"].items():
        if r["from"] in ("response", "location"):
            return name
    return None


def _hash_values(expected: dict, salt: str, state: Any = None, missing: Optional[set] = None) -> dict:
    nested = _envelope_keys(expected, state)
    cur = state if isinstance(state, dict) else None
    out = {}
    for k, v in expected.items():
        if _get_hash_sentinel(v) is not None:
            out[k] = v  # already hashed (an entry saved again)
        elif _is_literal_envelope(v):
            out[k] = {HASHED: hashlib.sha256((salt + _stable_js(v["value"])).encode()).hexdigest()}
        elif _is_absent_sentinel(v):
            out[k] = {HASHED: hashlib.sha256((salt + "undefined").encode()).hexdigest()}
        elif k in nested or _contains_hash(v):
            inner_state = loose_get(cur, k)[1] if cur is not None else None
            out[k] = _hash_values(v, salt, inner_state)
        else:
            out[k] = {HASHED: hashlib.sha256((salt + _stable_js(v)).encode()).hexdigest()}
    if missing:
        for k in missing:
            if k not in out:
                out[k] = {HASHED: hashlib.sha256((salt + "undefined").encode()).hexdigest()}
    return out


def _contains_hash(v: Any) -> bool:
    if not isinstance(v, dict) or _is_literal_envelope(v):
        return False
    return _get_hash_sentinel(v) is not None or any(_contains_hash(x) for x in v.values())


def _compare(expected: dict, current: Any, prefix: str = "", salt: str = "") -> List[dict]:
    cur = current if isinstance(current, dict) else {}
    nested = _envelope_keys(expected, cur)
    out = []
    for k, v in expected.items():
        found, actual = loose_get(cur, k)
        if _is_literal_envelope(v):
            unwrapped = v["value"]
            if not found or _stable_js(actual) != _stable_js(unwrapped):
                out.append({"field": prefix + k, "expected": unwrapped, "actual": actual})
            continue
        stored_hash = _get_hash_sentinel(v)
        if stored_hash is not None:
            candidate = _stable_js(actual) if found else "undefined"
            if hashlib.sha256((salt + candidate).encode()).hexdigest() != stored_hash:
                out.append({"field": prefix + k, "expected": "(hidden: journal_detail is minimal)", "actual": actual})
        elif _is_absent_sentinel(v):
            if found:
                out.append({"field": prefix + k, "expected": "(absent)", "actual": actual})
        elif k in nested or _contains_hash(v):
            out.extend(_compare(v, actual, f"{prefix}{k}.", salt))
        elif not found or _stable_js(actual) != _stable_js(v):
            out.append({"field": prefix + k, "expected": v, "actual": actual})
    return out


def _query_value(v: Any) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    return str(v)


def _encode_body(body: Any, content_type: Optional[str]):
    if body is None:
        return None, None
    ct = content_type or "application/json"
    if "x-www-form-urlencoded" in ct:
        pairs = []
        for k, v in (body or {}).items():
            for item in v if isinstance(v, list) else [v]:
                if item is not None:
                    pairs.append((k, json.dumps(item) if isinstance(item, (dict, list)) else _query_value(item)))
        return urllib.parse.urlencode(pairs).encode(), "application/x-www-form-urlencoded"
    if "multipart/form-data" in ct:
        return _multipart(body or {})
    if ct.startswith("text/"):
        return str(body).encode(), ct
    return json.dumps(body).encode(), ct if "json" in ct else "application/json"


def _multipart(fields: dict):
    """Encode a multipart/form-data body. Values may be scalars, dicts/lists (sent as JSON), bytes,
    or (filename, bytes[, content_type]) tuples for files."""
    boundary = "undogen-" + uuid.uuid4().hex
    out = bytearray()
    for name, value in fields.items():
        for item in value if isinstance(value, list) and not isinstance(value, (bytes, bytearray)) else [value]:
            if item is None:
                continue
            out += f"--{boundary}\r\n".encode()
            if isinstance(item, tuple):
                filename, data = item[0], item[1]
                ctype = item[2] if len(item) > 2 else "application/octet-stream"
                out += f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\nContent-Type: {ctype}\r\n\r\n'.encode()
                out += data if isinstance(data, (bytes, bytearray)) else str(data).encode()
            elif isinstance(item, (bytes, bytearray)):
                out += f'Content-Disposition: form-data; name="{name}"; filename="{name}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode()
                out += item
            else:
                text = json.dumps(item) if isinstance(item, (dict, list)) else _query_value(item)
                out += f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode() + text.encode()
            out += b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return bytes(out), f"multipart/form-data; boundary={boundary}"


def _result(status: int, raw: bytes, headers: Dict[str, str]) -> dict:
    text = raw.decode("utf-8", errors="replace") if raw else ""
    data: Any = None
    if text:
        try:
            data = json.loads(text)
        except ValueError:
            data = text
    return {"status": status, "data": data, "headers": {k.lower(): v for k, v in headers.items()}}


def _retry_after(value: Optional[str]) -> Optional[float]:
    """Seconds to wait from a Retry-After header: a number of seconds or an HTTP date, capped at 60."""
    if not value:
        return None
    try:
        return min(max(float(value), 0.0), 60.0)
    except ValueError:
        pass
    try:
        from email.utils import parsedate_to_datetime

        when = parsedate_to_datetime(value)
        return min(max((when - datetime.now(when.tzinfo or timezone.utc)).total_seconds(), 0.0), 60.0)
    except (TypeError, ValueError):
        return None


_DURATION_RE = re.compile(r"^([0-9]+(?:\.[0-9]+)?)(s|m|h|d|w)$", re.IGNORECASE)
_DURATION_UNITS = {"s": 1.0, "m": 60.0, "h": 3600.0, "d": 86400.0, "w": 604800.0}
_RESOLUTION_KINDS = ("confirmed", "void", "undone")
_BLOCKED_PLAN_STATUSES = ("conflict", "deferred", "blocked-by-dependents", "no-inverse", "cut-off", "missing")


def parse_duration_seconds(text: str) -> float:
    """Parse a positive duration like ``30s``, ``15m``, ``24h``, ``7d``, or ``2w`` into seconds."""
    if not isinstance(text, str):
        raise ValueError(f"Invalid duration {text!r}: expected <number><s|m|h|d|w>")
    m = _DURATION_RE.match(text.strip())
    if not m:
        raise ValueError(f"Invalid duration {text!r}: expected <number><s|m|h|d|w> (e.g. 30m, 24h, 7d)")
    value = float(m.group(1))
    seconds = value * _DURATION_UNITS[m.group(2).lower()]
    if not math.isfinite(seconds) or seconds <= 0:
        raise ValueError(f"Invalid duration {text!r}: must be greater than zero")
    return seconds


def _parse_iso_timestamp(value: Any) -> Optional[float]:
    if not isinstance(value, str) or not value:
        return None
    text = value[:-1] + "+00:00" if value.endswith(("Z", "z")) else value
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _apply_resolution(versions: List[dict], seq: int, resolution: str, *, note: Optional[str] = None, force: bool = False) -> dict:
    if isinstance(seq, bool) or not isinstance(seq, int) or seq < 1:
        raise ValueError("seq must be a positive integer")
    if resolution not in _RESOLUTION_KINDS:
        raise ValueError(f"Invalid resolution {resolution!r}: expected one of {', '.join(_RESOLUTION_KINDS)}")
    by_seq: Dict[int, dict] = {}
    for e in versions:
        if not _is_meta_record(e):
            by_seq[e["seq"]] = e
    if seq not in by_seq:
        raise UndoError(f"No journal entry #{seq}", {"seq": seq})
    entry = copy.deepcopy(by_seq[seq])
    has_interrupted_undo = bool(entry.get("undoClaim")) and entry.get("status") != "undone"
    if (entry.get("outcome") not in ("pending", "unknown") and not has_interrupted_undo) or entry.get("status") == "undone":
        raise UndoError(
            f"Entry #{seq} is not unresolved (status={entry.get('status')}, outcome={entry.get('outcome')})",
            entry,
        )
    if has_interrupted_undo and entry.get("outcome") not in ("pending", "unknown"):
        if resolution == "void":
            raise UndoError(f"Entry #{seq} has an interrupted undo attempt (not an unresolved forward call); resolve as 'confirmed' or 'undone'", entry)
        if not force and _is_owner_alive(entry["undoClaim"], _live_undo_attempts):
            claim = entry["undoClaim"]
            raise UndoError(
                f"Entry #{seq} is currently being undone (pid {claim.get('pid')} on {claim.get('host')}); wait for it to finish or pass force=True",
                entry,
            )
    if not force and entry.get("outcome") == "pending" and entry.get("pendingOwner") and _is_owner_alive(entry["pendingOwner"], _live_pending_attempts):
        owner = entry["pendingOwner"]
        raise UndoError(
            f"Entry #{seq} is currently in progress (pid {owner.get('pid')} on {owner.get('host')}); wait for it to finish or pass force=True",
            entry,
        )
    meta: Dict[str, Any] = {"as": resolution, "at": _now()}
    if note:
        meta["note"] = note
    entry.pop("pendingOwner", None)
    entry.pop("undoClaim", None)
    if resolution == "confirmed":
        entry.pop("outcome", None)
        entry.pop("undoError", None)
        entry["status"] = "active"
        entry["undone"] = False
        entry["resolution"] = meta
        if entry.get("inverse") is None:
            why = f"confirmed as having run ({note})" if note else "confirmed as having run"
            entry["inverseError"] = f"{why}; no inverse was recorded"
    elif resolution == "void":
        entry["outcome"] = "void"
        entry["resolution"] = meta
    else:  # "undone"
        entry.pop("outcome", None)
        entry["status"] = "undone"
        entry["undone"] = True
        entry["resolution"] = meta
        entry.pop("undoError", None)
    return entry


def _validate_prune_args(*, older_than_seconds: Optional[float], keep_last: Optional[int]) -> None:
    if older_than_seconds is not None and (
        isinstance(older_than_seconds, bool)
        or not isinstance(older_than_seconds, (int, float))
        or not math.isfinite(older_than_seconds)
        or older_than_seconds <= 0
    ):
        raise ValueError("older_than_seconds must be a finite positive number")
    if keep_last is not None and (isinstance(keep_last, bool) or not isinstance(keep_last, int) or keep_last < 0):
        raise ValueError("keep_last must be a non-negative integer")


def _has_non_empty_id_map(entry: dict) -> bool:
    id_map = entry.get("idMap")
    if not isinstance(id_map, dict):
        return False
    return any(isinstance(m, dict) and len(m) > 0 for m in id_map.values())


def _is_prunable(entry: dict, include_irreversible: bool) -> bool:
    if entry.get("outcome") in ("pending", "unknown") or entry.get("undoClaim"):
        return False
    if _has_non_empty_id_map(entry):
        return False
    if entry.get("status") != "undone" and entry.get("inverse") is not None:
        return False
    if entry.get("status") == "undone" and not entry.get("fingerprint"):
        return True
    if include_irreversible:
        if entry.get("status") == "undone":
            return True
        reversibility = (entry.get("plan") or {}).get("reversibility") or entry.get("reversibility")
        if entry.get("inverse") is None and reversibility in ("irreversible", "unknown"):
            return True
    return False


def _compute_prune(
    versions: List[dict],
    *,
    older_than_seconds: Optional[float] = None,
    keep_last: Optional[int] = None,
    include_irreversible: bool = False,
    now: Optional[float] = None,
):
    max_seq = 0
    non_meta = 0
    for e in versions:
        if _is_meta_record(e):
            if isinstance(e.get("maxSeq"), int):
                max_seq = max(max_seq, e["maxSeq"])
        else:
            non_meta += 1
            if isinstance(e.get("seq"), int):
                max_seq = max(max_seq, e["seq"])
    live = live_entries(versions)
    now_ts = time.time() if now is None else now
    eligible = [e for e in live if _is_prunable(e, include_irreversible)]
    protected_count = len(live) - len(eligible)
    keep_recent_seqs = set()
    if keep_last is not None:
        keep_recent_seqs = {e["seq"] for e in (eligible[-keep_last:] if keep_last > 0 else [])}
    pruned_seqs: List[int] = []
    pruned_set: set = set()
    for e in eligible:
        if e["seq"] in keep_recent_seqs:
            continue
        if older_than_seconds is not None:
            ts = _parse_iso_timestamp(e.get("at"))
            if ts is None or (now_ts - ts) < older_than_seconds:
                continue
        pruned_seqs.append(e["seq"])
        pruned_set.add(e["seq"])
    kept = [e for e in live if e["seq"] not in pruned_set]
    return kept, {
        "before": non_meta,
        "after": len(kept),
        "pruned": len(pruned_seqs),
        "kept": len(kept),
        "protected": protected_count,
        "prunedSeqs": pruned_seqs,
    }, max_seq


def _summarize_plan(steps: List[dict]) -> dict:
    ready = sum(1 for s in steps if s["status"] == "ready")
    noop = sum(1 for s in steps if s["status"] == "noop")
    blocked = sum(1 for s in steps if s["status"] in _BLOCKED_PLAN_STATUSES)
    return {"steps": steps, "ok": blocked == 0, "ready": ready, "noop": noop, "blocked": blocked}


def _apply_merge_patch(target: Any, patch: Any) -> Any:
    """RFC 7396 JSON Merge Patch recursive overlay using exact JSON member names and non-object whole-document replacement."""
    if not isinstance(patch, dict):
        return copy.deepcopy(patch)
    out = dict(target) if isinstance(target, dict) else {}
    for k, v in patch.items():
        if v is None:
            out.pop(k, None)
        elif isinstance(v, dict):
            out[k] = _apply_merge_patch(out.get(k), v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def _apply_loose_patch(base: dict, patch: dict, *, allow_nested_envelope: bool = True) -> dict:
    """Apply a patch dict onto ``base`` using loose key matching and nested envelope traversal."""
    out = dict(base)
    nested = _envelope_keys(patch, out) if allow_nested_envelope else set()
    for k, v in patch.items():
        want = _loose_key(k)
        existing_key = next((x for x in out if _loose_key(x) == want), None)
        if k in nested and existing_key is not None and isinstance(out[existing_key], dict) and isinstance(v, dict):
            out[existing_key] = _apply_loose_patch(out[existing_key], v, allow_nested_envelope=True)
        else:
            if existing_key is not None and existing_key != k:
                del out[existing_key]
            out[k] = copy.deepcopy(v)
    return out


def _apply_plan_overlays(fetched: dict, overlays: List[Any]):
    """Simulate earlier planned ``willRun`` inverse requests on a fetched GET response."""
    if not overlays:
        return fetched, []
    sim = {"status": fetched["status"], "data": copy.deepcopy(fetched.get("data")), "headers": dict(fetched.get("headers") or {})}
    unsimulatable: List[int] = []
    for seq, inv in overlays:
        method = str(inv.get("method", "")).lower()
        has_body = "body" in inv
        body = inv.get("body")
        ct = str(inv.get("contentType") or "")
        if method == "patch" and "merge-patch" in ct.lower() and has_body:
            sim["data"] = _apply_merge_patch(sim["data"], body)
        elif method == "patch" and isinstance(body, dict) and isinstance(sim["data"], dict):
            sim["data"] = _apply_loose_patch(sim["data"], body, allow_nested_envelope=True)
        elif method == "put" and isinstance(body, dict):
            if sim["status"] in (404, 410):
                sim["status"] = 200
            sim["data"] = copy.deepcopy(body)
        elif method == "delete":
            sim["status"] = 404
            sim["data"] = None
        else:
            unsimulatable.append(seq)
    return sim, unsimulatable
