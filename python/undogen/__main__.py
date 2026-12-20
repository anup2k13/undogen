"""Inspect and roll back journals from Python, without Node:

    python -m undogen journal --journal .undogen/journal.jsonl [--session ID]
    python -m undogen journal --journal .undogen/journal.jsonl --compact
    python -m undogen journal --journal .undogen/journal.jsonl --resolve N --as confirmed|void|undone [--note TEXT] [--json]
    python -m undogen journal --journal .undogen/journal.jsonl --prune [--older-than DUR] [--keep-last N] [--include-irreversible] [--dry-run] [--json]
    python -m undogen undo undogen.json --base-url https://api.example.com --journal .undogen/journal.jsonl [--seq N | --after N | --all | --session ID] [--force] [--cascade] [--dry-run] [--json]

The bundle comes from `undogen compile spec.yaml -o undogen.json`. Journals written by either runtime work.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from typing import List, Optional

from .client import FileJournalStore, UndoError, UndoableClient, UndogenError, parse_duration_seconds
from .redact import redact_conflicts, redact_journal_entry, redact_path_for_display, redact_undo_plan
from .tools import describe_entry

_CLI_ERRORS = (FileNotFoundError, OSError, json.JSONDecodeError, UnicodeDecodeError, ValueError, KeyError, TypeError, UndogenError)
_MAX_SAFE_INT = 9007199254740991
_POS_INT_RE = re.compile(r"^[1-9][0-9]*$")
_NONNEG_INT_RE = re.compile(r"^(?:0|[1-9][0-9]*)$")


def _parse_ascii_int(value: Optional[str], flag: str, *, allow_zero: bool = False) -> Optional[int]:
    if value is None:
        return None
    trimmed = value.strip()
    pattern = _NONNEG_INT_RE if allow_zero else _POS_INT_RE
    if not pattern.match(trimmed):
        bound = "0" if allow_zero else "1"
        raise ValueError(f"{flag} must be an ASCII whole number of at least {bound}")
    n = int(trimmed)
    if n > _MAX_SAFE_INT:
        raise ValueError(f"{flag} is out of safe integer range")
    return n


def _validate_http_entry_shape(entry: object) -> None:
    if not isinstance(entry, dict):
        raise ValueError("Malformed journal record: expected a JSON object")
    seq = entry.get("seq")
    if isinstance(seq, bool) or not isinstance(seq, int):
        raise ValueError(f"Malformed journal record #{entry.get('seq', '?')}: 'seq' must be an integer")
    for field in ("status", "operationId", "at"):
        val = entry.get(field)
        if not isinstance(val, str):
            raise ValueError(f"Malformed journal record #{seq}: required string field {field!r} is missing or invalid")
    if entry.get("session") is not None and not isinstance(entry.get("session"), str):
        raise ValueError(f"Malformed journal record #{seq}: 'session' must be a string")
    if entry.get("outcome") is not None and not isinstance(entry.get("outcome"), str):
        raise ValueError(f"Malformed journal record #{seq}: 'outcome' must be a string")
    for err_field in ("undoError", "inverseError"):
        if entry.get(err_field) is not None and not isinstance(entry.get(err_field), str):
            raise ValueError(f"Malformed journal record #{seq}: {err_field!r} must be a string")
    req = entry.get("request")
    if (
        not isinstance(req, dict)
        or not isinstance(req.get("method"), str)
        or not isinstance(req.get("path"), str)
        or (req.get("pathTemplate") is not None and not isinstance(req.get("pathTemplate"), str))
        or (req.get("params") is not None and not isinstance(req.get("params"), dict))
    ):
        raise ValueError(f"Malformed journal record #{seq}: invalid 'request' object")
    plan = entry.get("plan")
    if (
        not isinstance(plan, dict)
        or not isinstance(plan.get("reversibility"), str)
        or not isinstance(plan.get("strategy"), str)
    ):
        raise ValueError(f"Malformed journal record #{seq}: invalid 'plan' object")
    inv = entry.get("inverse")
    if inv is not None and (
        not isinstance(inv, dict)
        or not isinstance(inv.get("method"), str)
        or not isinstance(inv.get("path"), str)
        or (inv.get("pathTemplate") is not None and not isinstance(inv.get("pathTemplate"), str))
        or (inv.get("params") is not None and not isinstance(inv.get("params"), dict))
    ):
        raise ValueError(f"Malformed journal record #{seq}: invalid 'inverse' object")


def _headers(values: Optional[List[str]]) -> dict:
    out = {}
    for h in values or []:
        name, sep, value = h.partition(":")
        if not sep or not name.strip():
            raise ValueError(f'Bad --header "{h}", expected "name: value"')
        out[name.strip()] = value.strip()
    return out


def _print_plan(plan: dict) -> None:
    safe_plan = redact_undo_plan(plan)
    steps = safe_plan["steps"]
    if not steps:
        print("  nothing to undo")
        return
    for step in steps:
        inv = step.get("inverse")
        inv_text = (
            f"{inv['method'].upper()} {redact_path_for_display(inv['path'], inv.get('pathTemplate'), inv.get('params'))}"
            if inv
            else "(none)"
        )
        prefix = "  (cascade) " if step.get("cascade") else "  "
        print(f"{prefix}#{str(step['seq']).ljust(4)} {step['status'].ljust(22)} {step['operationId'].ljust(28)} ↺ {inv_text}")
        if step.get("reason"):
            print(f"        {step['reason']}")
        for c in redact_conflicts(step.get("conflicts") or []):
            print(f"        conflict: {c['field']}: expected {json.dumps(c['expected'])}, found {json.dumps(c['actual'])}")
        for d in step.get("dependents") or []:
            sess = f" (session {d['session']})" if d.get("session") else ""
            print(f"        dependent: #{d['seq']} {d['operationId']}{sess}")
        for w in step.get("warnings") or []:
            print(f"        warning: {w}")
    print(f"  summary: {safe_plan['ready']} ready · {safe_plan['noop']} noop · {safe_plan['blocked']} blocked")


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m undogen", description="Inspect and roll back undogen journals.")
    sub = parser.add_subparsers(dest="command", required=True)

    j = sub.add_parser("journal", help="show or maintain a journal")
    j.add_argument("--journal", required=True)
    j.add_argument("--json", action="store_true")
    j.add_argument("--redact", action="store_true", help="mask secret-looking fields in JSON output")
    j.add_argument("--session", help="show only this session (one agent run)")
    j.add_argument("--compact", action="store_true", help="rewrite it with the latest version of each entry")
    j.add_argument("--resolve", type=str, default=None, help="reconcile an unresolved pending/unknown entry by seq")
    j.add_argument("--as", dest="resolve_as", choices=("confirmed", "void", "undone"), default=None, help="resolution for --resolve")
    j.add_argument("--note", default=None, help="optional note for --resolve")
    j.add_argument("--force", action="store_true", help="allow resolving a live in-progress entry (with --resolve)")
    j.add_argument("--prune", action="store_true", help="safely prune eligible settled entries")
    j.add_argument("--older-than", dest="older_than", default=None, help="only prune entries older than this duration (e.g. 24h, 7d)")
    j.add_argument("--keep-last", dest="keep_last", type=str, default=None, help="always keep the newest N eligible entries")
    j.add_argument("--include-irreversible", dest="include_irreversible", action="store_true", help="also prune completed/undone irreversible entries")
    j.add_argument("--dry-run", dest="dry_run", action="store_true", help="preview --prune without modifying the journal")

    u = sub.add_parser("undo", help="undo entries of a journal")
    u.add_argument("bundle", help="undogen.json from `undogen compile`")
    u.add_argument("--base-url", required=True)
    u.add_argument("--journal", required=True)
    u.add_argument("--header", action="append", help='"name: value" (repeatable)')
    which = u.add_mutually_exclusive_group()
    which.add_argument("--seq", type=str, help="undo this entry (default: the most recent one)")
    which.add_argument("--after", type=str, help="undo everything after this entry (a checkpoint)")
    which.add_argument("--all", action="store_true", help="undo everything, newest first")
    which.add_argument("--session", help="undo everything this session (one agent run) did, newest first")
    u.add_argument("--force", action="store_true", help="undo even if someone changed the data since")
    u.add_argument("--cascade", action="store_true", help="undo dependent entries first")
    u.add_argument("--dry-run", dest="dry_run", action="store_true", help="plan the undo without making mutating requests or writing the journal")
    u.add_argument("--json", action="store_true", help="output JSON (with --dry-run)")
    u.add_argument("--redact", action="store_true", help="mask secret-looking fields in output")

    args = parser.parse_args(argv)
    if getattr(args, "session", None) is not None and not args.session.strip():
        print("error: --session needs a session id (see journal)", file=sys.stderr)
        return 2

    store = FileJournalStore(args.journal)

    if args.command == "journal":
        has_prune_opts = (
            args.older_than is not None
            or args.keep_last is not None
            or args.include_irreversible
            or args.dry_run
        )
        resolve_seq: Optional[int] = None
        if args.resolve is not None:
            try:
                resolve_seq = _parse_ascii_int(args.resolve, "--resolve", allow_zero=False)
            except ValueError as err:
                print(f"error: {err}", file=sys.stderr)
                return 2
            if args.resolve_as is None:
                print("error: --resolve requires --as confirmed|void|undone", file=sys.stderr)
                return 2
            if args.compact or args.prune or args.session is not None or has_prune_opts:
                print("error: --resolve cannot be combined with --compact, --prune, --session, or prune flags", file=sys.stderr)
                return 2
        else:
            if args.resolve_as is not None or args.note is not None or args.force:
                print("error: --as, --note, and --force require --resolve", file=sys.stderr)
                return 2
        if args.prune:
            if args.compact or args.session is not None:
                print("error: --prune cannot be combined with --compact or --session", file=sys.stderr)
                return 2
        elif has_prune_opts:
            print("error: --older-than, --keep-last, --include-irreversible, and --dry-run require --prune", file=sys.stderr)
            return 2
        if args.compact and args.session is not None:
            print("error: --compact rewrites the whole journal: it takes no --session", file=sys.stderr)
            return 2
        if args.compact and args.json:
            print("error: --compact cannot be combined with --json", file=sys.stderr)
            return 2
        if args.redact and not args.json:
            print("error: --redact on journal requires --json", file=sys.stderr)
            return 2

        older_than_seconds: Optional[float] = None
        if args.older_than is not None:
            try:
                older_than_seconds = parse_duration_seconds(args.older_than)
            except ValueError as err:
                print(f"error: {err}", file=sys.stderr)
                return 2
        keep_last: Optional[int] = None
        if args.keep_last is not None:
            try:
                keep_last = _parse_ascii_int(args.keep_last, "--keep-last", allow_zero=True)
            except ValueError as err:
                print(f"error: {err}", file=sys.stderr)
                return 2

        if resolve_seq is not None:
            if not os.path.exists(args.journal):
                print(f"error: no journal at {args.journal}", file=sys.stderr)
                return 2
            try:
                updated = store.resolve(resolve_seq, args.resolve_as, note=args.note, force=args.force)
            except UndoError as err:
                print(f"error: {err}", file=sys.stderr)
                return 1
            except _CLI_ERRORS as err:
                print(f"error: {err}", file=sys.stderr)
                return 2
            if args.json:
                out = redact_journal_entry(updated) if args.redact else updated
                print(json.dumps(out, indent=2))
            else:
                name = updated.get("operationId") or updated.get("tool") or ""
                suffix = f" ({args.note})" if args.note else ""
                print(f"  #{updated['seq']} {name} resolved as {args.resolve_as}{suffix}")
            return 0

        if args.prune:
            if not os.path.exists(args.journal):
                print(f"error: no journal at {args.journal}", file=sys.stderr)
                return 2
            try:
                r = store.prune(
                    older_than_seconds=older_than_seconds,
                    keep_last=keep_last,
                    include_irreversible=args.include_irreversible,
                    dry_run=args.dry_run,
                )
            except _CLI_ERRORS as err:
                print(f"error: {err}", file=sys.stderr)
                return 2
            if args.json:
                print(json.dumps(r, indent=2))
            else:
                tag = " (dry run)" if args.dry_run else ""
                print(f"  {args.journal}{tag}: {r['before']} lines -> {r['after']} kept ({r['pruned']} pruned, {r['protected']} protected)")
            return 0

        if args.compact:
            try:
                r = store.compact()
            except _CLI_ERRORS as err:
                print(f"error: {err}", file=sys.stderr)
                return 2
            print(f"  {args.journal}: {r['before']} lines -> {r['after']} entries")
            return 0

        try:
            entries = [e for e in store.load() if args.session is None or e.get("session") == args.session]
            if any(isinstance(e, dict) and e.get("kind") == "tool" for e in entries):
                print("error: this journal was written by `undogen wrap`; show it with `npx undogen journal --journal <file>`", file=sys.stderr)
                return 2
            if args.json:
                out = [redact_journal_entry(e) for e in entries] if args.redact else entries
                print(json.dumps(out, indent=2))
                return 0
            for e in entries:
                _validate_http_entry_shape(e)
            if not entries:
                print(f"  (no entries for session {args.session})" if args.session is not None else "  (empty journal)")
            # One group per session (one agent run), in the order sessions started, so `undo --session` has something to point at.
            order = list(dict.fromkeys(e.get("session") for e in entries))
            entries = [e for s in order for e in entries if e.get("session") == s]
            session = None
            for e in entries:
                if e.get("session") != session:
                    session = e.get("session")
                    n = sum(1 for x in entries if x.get("session") == session)
                    print(f"  session {session}  {str(e['at']).replace('T', ' ')[:16]} UTC · {n} write{'' if n == 1 else 's'}")
                d = describe_entry(e)
                # A call that didn't finish may or may not have happened: say so instead of "active".
                # 'cut off': sent, didn't finish. 'no result': started, nothing recorded since (still running, or its process stopped).
                cut_off = e.get("outcome") in ("unknown", "pending") and e["status"] != "undone"
                status = ("no result" if e.get("outcome") == "pending" else "cut off") if cut_off else d["status"]
                print(f"  #{str(d['seq']).ljust(4)} {status.ljust(9)} {d['operationId'].ljust(28)} {d['request'].ljust(40)} ↺ {d['undo'] or '(none)'}")
                if cut_off:
                    print(f"        {e.get('inverseError') or ''}")
                elif e.get("undoError"):
                    print(f"        {e['undoError']}")
        except _CLI_ERRORS as err:
            print(f"error: {err}", file=sys.stderr)
            return 2
        return 0

    if args.json and not args.dry_run:
        print("error: --json on undo requires --dry-run", file=sys.stderr)
        return 2
    if args.redact and not args.dry_run:
        print("error: --redact on undo requires --dry-run", file=sys.stderr)
        return 2
    try:
        undo_seq = _parse_ascii_int(args.seq, "--seq", allow_zero=False)
        undo_after = _parse_ascii_int(args.after, "--after", allow_zero=True)
    except ValueError as err:
        print(f"error: {err}", file=sys.stderr)
        return 2
    if not os.path.exists(args.journal):
        print(f"error: no journal at {args.journal}", file=sys.stderr)
        return 2
    try:
        client = UndoableClient(args.bundle, args.base_url, store=store, headers=_headers(args.header))
    except _CLI_ERRORS as err:
        print(f"error: {err}", file=sys.stderr)
        return 2

    if args.dry_run:
        if args.all or undo_after is not None or args.session is not None:
            if args.session is not None and not any(e.get("session") == args.session for e in client.journal):
                print(f"error: no entries for session {args.session} in {args.journal} (see journal)", file=sys.stderr)
                return 2
            try:
                plan = client.plan_undo_all(force=args.force, cascade=args.cascade, after=undo_after, session=args.session)
            except _CLI_ERRORS as err:
                print(f"error: {err}", file=sys.stderr)
                return 2
        else:
            try:
                plan = client.plan_undo(undo_seq, force=args.force, cascade=args.cascade)
            except _CLI_ERRORS as err:
                print(f"error: {err}", file=sys.stderr)
                return 2
        safe_plan = redact_undo_plan(plan)
        if args.json:
            print(json.dumps(safe_plan, indent=2))
        else:
            _print_plan(safe_plan)
        return 0 if plan["ok"] else 1

    if args.all or undo_after is not None or args.session is not None:
        if args.session is not None and not any(e.get("session") == args.session for e in client.journal):
            print(f"error: no entries for session {args.session} in {args.journal} (see journal)", file=sys.stderr)
            return 2
        try:
            result = client.undo_all(force=args.force, cascade=args.cascade, after=undo_after, session=args.session)
        except _CLI_ERRORS as err:
            print(f"error: {err}", file=sys.stderr)
            return 2
        if not result["undone"] and not result["failed"]:
            print("  nothing to undo")
        for e in result["undone"]:
            print(f"  ↺ #{e['seq']} {e['operationId']}  {describe_entry(e)['undo']}")
        for f in result["failed"]:
            print(f"  ✗ #{f['entry']['seq']} {f['entry']['operationId']}: {f['error']}")
        return 1 if result["failed"] else 0
    try:
        target = undo_seq if undo_seq is not None else next((e for e in reversed(client.journal) if e["status"] != "undone"), None)
        if target is None:
            print("  nothing to undo")
            return 0
        client.undo(target, force=args.force, cascade=args.cascade)
        e = next(x for x in client.journal if x["seq"] == (target if isinstance(target, int) else target["seq"]))
        print(f"  ↺ #{e['seq']} {e['operationId']}  {describe_entry(e)['undo']}")
        return 0
    except UndogenError as err:
        print(f"  ✗ {err}")
        return 1
    except _CLI_ERRORS as err:
        print(f"error: {err}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
