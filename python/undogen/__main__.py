"""Inspect and roll back journals from Python, without Node:

    python -m undogen journal --journal .undogen/journal.jsonl [--session ID]
    python -m undogen undo undogen.json --base-url https://api.example.com --journal .undogen/journal.jsonl [--seq N | --after N | --all | --session ID] [--force] [--cascade]
    python -m undogen journal --journal .undogen/journal.jsonl --compact

The bundle comes from `undogen compile spec.yaml -o undogen.json`. Journals written by either runtime work.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import List, Optional

from .client import FileJournalStore, UndoableClient, UndogenError
from .tools import describe_entry


def _headers(values: Optional[List[str]]) -> dict:
    out = {}
    for h in values or []:
        name, sep, value = h.partition(":")
        if not sep or not name.strip():
            raise SystemExit(f'Bad --header "{h}", expected "name: value"')
        out[name.strip()] = value.strip()
    return out


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m undogen", description="Inspect and roll back undogen journals.")
    sub = parser.add_subparsers(dest="command", required=True)

    j = sub.add_parser("journal", help="show a journal")
    j.add_argument("--journal", required=True)
    j.add_argument("--json", action="store_true")
    j.add_argument("--session", help="show only this session (one agent run)")
    j.add_argument("--compact", action="store_true", help="rewrite it with the latest version of each entry")

    u = sub.add_parser("undo", help="undo entries of a journal")
    u.add_argument("bundle", help="undogen.json from `undogen compile`")
    u.add_argument("--base-url", required=True)
    u.add_argument("--journal", required=True)
    u.add_argument("--header", action="append", help='"name: value" (repeatable)')
    which = u.add_mutually_exclusive_group()
    which.add_argument("--seq", type=int, help="undo this entry (default: the most recent one)")
    which.add_argument("--after", type=int, help="undo everything after this entry (a checkpoint)")
    which.add_argument("--all", action="store_true", help="undo everything, newest first")
    which.add_argument("--session", help="undo everything this session (one agent run) did, newest first")
    u.add_argument("--force", action="store_true", help="undo even if someone changed the data since")
    u.add_argument("--cascade", action="store_true", help="undo dependent entries first")

    args = parser.parse_args(argv)
    if getattr(args, "session", None) is not None and not args.session.strip():
        print("error: --session needs a session id (see journal)", file=sys.stderr)
        return 2
    if args.command == "journal" and args.compact and args.session is not None:
        print("error: --compact rewrites the whole journal: it takes no --session", file=sys.stderr)
        return 2
    store = FileJournalStore(args.journal)

    if args.command == "journal":
        if args.compact:
            r = store.compact()
            print(f"  {args.journal}: {r['before']} lines -> {r['after']} entries")
            return 0
        entries = [e for e in store.load() if args.session is None or e.get("session") == args.session]
        if any(e.get("kind") == "tool" for e in entries):
            print("error: this journal was written by `undogen wrap`; show it with `npx undogen journal --journal <file>`", file=sys.stderr)
            return 2
        if args.json:
            print(json.dumps(entries, indent=2))
            return 0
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
                print(f"  session {session}  {e['at'].replace('T', ' ')[:16]} UTC · {n} write{'' if n == 1 else 's'}")
            d = describe_entry(e)
            # A call that didn't finish may or may not have happened: say so instead of "active".
            # 'cut off': sent, didn't finish. 'no result': started, nothing recorded since (still running, or its process stopped).
            cut_off = e.get("outcome") in ("unknown", "pending") and e["status"] != "undone"
            status = ("no result" if e.get("outcome") == "pending" else "cut off") if cut_off else d["status"]
            print(f"  #{str(d['seq']).ljust(4)} {status.ljust(9)} {d['operationId'].ljust(28)} {d['request'].ljust(40)} ↺ {d['undo'] or '(none)'}")
            if cut_off:
                print(f"        {e['inverseError']}")
            elif e.get("undoError"):
                print(f"        {e['undoError']}")
        return 0

    if not os.path.exists(args.journal):
        print(f"error: no journal at {args.journal}", file=sys.stderr)
        return 2
    try:
        client = UndoableClient(args.bundle, args.base_url, store=store, headers=_headers(args.header))
    except UndogenError as err:
        print(f"error: {err}", file=sys.stderr)
        return 2
    if args.all or args.after is not None or args.session is not None:
        if args.session is not None and not any(e.get("session") == args.session for e in client.journal):
            print(f"error: no entries for session {args.session} in {args.journal} (see journal)", file=sys.stderr)
            return 2
        result = client.undo_all(force=args.force, cascade=args.cascade, after=args.after, session=args.session)
        if not result["undone"] and not result["failed"]:
            print("  nothing to undo")
        for e in result["undone"]:
            print(f"  ↺ #{e['seq']} {e['operationId']}  {describe_entry(e)['undo']}")
        for f in result["failed"]:
            print(f"  ✗ #{f['entry']['seq']} {f['entry']['operationId']}: {f['error']}")
        return 1 if result["failed"] else 0
    try:
        target = args.seq if args.seq is not None else next((e for e in reversed(client.journal) if e["status"] != "undone"), None)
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


if __name__ == "__main__":
    sys.exit(main())
