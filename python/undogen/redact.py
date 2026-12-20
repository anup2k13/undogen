"""Centralized, cycle-safe secret redaction for Python runtime, tools, and CLI diagnostics."""

from __future__ import annotations

import re
import urllib.parse
from typing import Any, Dict, List, Mapping, Optional

SECRET_KEY_RE = re.compile(
    r"token|secret|password|passwd|api[-_]?key|authorization|cookie|session|credential|private[-_]?key",
    re.IGNORECASE,
)

_SECRET_AUTH_RE = re.compile(r"\b(Bearer|Basic|Token)\s+[^\s'\",;)}\]]+", re.IGNORECASE)
_SECRET_KV_RE = re.compile(
    r"(\"?(?:[^\"'\s:=]*(?:token|secret|password|passwd|api[-_]?key|authorization|cookie|session|credential|private[-_]?key)[^\"'\s:=]*)\"?\s*[:=]\s*)(?:\"[^\"]*\"|'[^']*'|[^\s,;)}\]]+)",
    re.IGNORECASE,
)
_URL_WITH_QUERY_RE = re.compile(r"https?://[^\s'\"<>)}\]]+|/[^\s'\"<>)}\]]*\?[^\s'\"<>)}\]]+")


def redact_secrets(value: Any, hidden: bool = False, seen: Optional[set] = None) -> Any:
    """Deep-copy ``value``, replacing leaf values under secret-looking keys and derived ``{param, value}`` / ``{field, expected, actual}`` structures with ``'‹hidden›'``."""
    if seen is None:
        seen = set()
    if hidden:
        if value is None:
            return None
        if not isinstance(value, (dict, list, tuple)):
            return "‹hidden›"
        if id(value) in seen:
            return "‹circular›"
        seen.add(id(value))
        try:
            if isinstance(value, (list, tuple)):
                return [redact_secrets(v, True, seen) for v in value]
            return {k: redact_secrets(v, True, seen) for k, v in value.items()}
        finally:
            seen.discard(id(value))
    if not isinstance(value, (dict, list, tuple)):
        return value
    if id(value) in seen:
        return "[Circular]"
    seen.add(id(value))
    try:
        if isinstance(value, (list, tuple)):
            return [redact_secrets(v, False, seen) for v in value]
        secret_param = isinstance(value.get("param"), str) and bool(SECRET_KEY_RE.search(value["param"]))
        secret_field = isinstance(value.get("field"), str) and is_secret_field_path(value["field"])
        out = {}
        for k, v in value.items():
            ks = str(k)
            hide_child = (
                bool(SECRET_KEY_RE.search(ks))
                or (secret_param and ks in ("value", "oldValue", "newValue", "expected", "actual"))
                or (secret_field and ks in ("expected", "actual", "value"))
            )
            out[k] = redact_secrets(v, hide_child, seen)
        return out
    finally:
        seen.discard(id(value))


def _is_journal_envelope(rec: Mapping[str, Any]) -> bool:
    seq = rec.get("seq")
    if isinstance(seq, int) and not isinstance(seq, bool):
        if isinstance(rec.get("operationId"), str) or isinstance(rec.get("tool"), str) or isinstance(rec.get("status"), str):
            return True
    pid = rec.get("pid")
    if isinstance(rec.get("attemptId"), str) and isinstance(pid, int) and not isinstance(pid, bool):
        return True
    return False


def _add_secret_scalar(value: Any, out: set) -> None:
    if isinstance(value, (str, int, float)) and not isinstance(value, bool):
        s = str(value)
        if len(s) >= 3:
            out.add(s)
            enc = urllib.parse.quote(s, safe="")
            if enc != s:
                out.add(enc)


def collect_secret_strings(value: Any, hidden: bool = False, seen: Optional[set] = None, out: Optional[set] = None) -> set:
    if seen is None:
        seen = set()
    if out is None:
        out = set()
    if value is None:
        return out
    if hidden:
        if isinstance(value, (str, int, float)) and not isinstance(value, bool):
            _add_secret_scalar(value, out)
            return out
        if not isinstance(value, (dict, list, tuple)) or id(value) in seen:
            return out
        seen.add(id(value))
        try:
            if isinstance(value, (list, tuple)):
                for item in value:
                    collect_secret_strings(item, True, seen, out)
            else:
                for v in value.values():
                    collect_secret_strings(v, True, seen, out)
        finally:
            seen.discard(id(value))
        return out
    if not isinstance(value, (dict, list, tuple)) or id(value) in seen:
        return out
    seen.add(id(value))
    try:
        if isinstance(value, (list, tuple)):
            for item in value:
                collect_secret_strings(item, False, seen, out)
            return out
        envelope = _is_journal_envelope(value)
        secret_param = isinstance(value.get("param"), str) and bool(SECRET_KEY_RE.search(value["param"]))
        secret_field = isinstance(value.get("field"), str) and is_secret_field_path(value["field"])
        for k, v in value.items():
            ks = str(k)
            if ks == "session" and envelope:
                continue
            if ks == "idMap" and isinstance(v, dict):
                for param, mapping in v.items():
                    if SECRET_KEY_RE.search(str(param)) and isinstance(mapping, dict):
                        for old_id, new_id in mapping.items():
                            _add_secret_scalar(str(old_id), out)
                            collect_secret_strings(new_id, True, seen, out)
                continue
            child_hidden = (
                bool(SECRET_KEY_RE.search(ks))
                or (secret_param and ks in ("value", "oldValue", "newValue", "expected", "actual"))
                or (secret_field and ks in ("expected", "actual", "value"))
            )
            collect_secret_strings(v, child_hidden, seen, out)
    finally:
        seen.discard(id(value))
    return out


def redact_free_text(text: str, secret_values: Optional[Any] = None) -> str:
    out = _URL_WITH_QUERY_RE.sub(lambda m: redact_query_string(m.group(0)), text)
    out = _SECRET_AUTH_RE.sub(r"\1 ‹hidden›", out)
    out = _SECRET_KV_RE.sub(r"\1‹hidden›", out)
    if secret_values:
        for s in sorted({str(x) for x in secret_values if len(str(x)) >= 3}, key=len, reverse=True):
            out = out.replace(s, "‹hidden›")
    return out


def is_secret_field_path(field_path: str) -> bool:
    parts = [p for p in re.split(r"[.\[\]]+", field_path.lstrip("$")) if p]
    return any(SECRET_KEY_RE.search(p) for p in parts)


def redact_field_value(field_path: str, value: Any) -> Any:
    return redact_secrets(value, is_secret_field_path(field_path))


def redact_conflicts(conflicts: List[dict]) -> List[dict]:
    out = []
    for c in conflicts:
        hidden = is_secret_field_path(str(c.get("field", "")))
        out.append({
            **c,
            "expected": redact_secrets(c.get("expected"), hidden),
            "actual": redact_secrets(c.get("actual"), hidden),
        })
    return out


def redact_query_string(url_or_path: str) -> str:
    if "?" not in url_or_path:
        return url_or_path
    base, query_part = url_or_path.split("?", 1)
    masked = []
    for pair in query_part.split("&"):
        if not pair or "=" not in pair:
            masked.append(pair)
            continue
        raw_key, _ = pair.split("=", 1)
        decoded_key = urllib.parse.unquote(raw_key)
        if SECRET_KEY_RE.search(decoded_key):
            masked.append(f"{raw_key}=‹hidden›")
        else:
            masked.append(pair)
    return f"{base}?{'&'.join(masked)}"


def redact_url_for_display(
    path_template: str,
    params: Optional[Mapping[str, Any]] = None,
    query: Optional[Mapping[str, Any]] = None,
) -> str:
    def _sub(match: re.Match) -> str:
        name = match.group(1)
        if not params or params.get(name) is None:
            return "{" + name + "}"
        if SECRET_KEY_RE.search(name):
            return "‹hidden›"
        return urllib.parse.quote(str(params[name]), safe="")

    path = re.sub(r"\{([^}]+)\}", _sub, path_template)
    if not query:
        return path
    qs_parts = []
    for k, v in query.items():
        if v is None:
            continue
        enc_k = urllib.parse.quote(str(k), safe="")
        if SECRET_KEY_RE.search(str(k)):
            qs_parts.append(f"{enc_k}=‹hidden›")
        else:
            qs_parts.append(f"{enc_k}={urllib.parse.quote(str(v), safe='')}")
    if not qs_parts:
        return path
    sep = "&" if "?" in path else "?"
    return f"{path}{sep}{'&'.join(qs_parts)}"


def redact_path_for_display(
    concrete_path: str,
    path_template: Optional[str] = None,
    params: Optional[Mapping[str, Any]] = None,
    query: Optional[Mapping[str, Any]] = None,
) -> str:
    if path_template:
        return redact_url_for_display(path_template, params, query)
    base = redact_query_string(concrete_path)
    if not query:
        return base
    qs_parts = []
    for k, v in query.items():
        if v is None:
            continue
        enc_k = urllib.parse.quote(str(k), safe="")
        if SECRET_KEY_RE.search(str(k)):
            qs_parts.append(f"{enc_k}=‹hidden›")
        else:
            qs_parts.append(f"{enc_k}={urllib.parse.quote(str(v), safe='')}")
    if not qs_parts:
        return base
    sep = "&" if "?" in base else "?"
    return f"{base}{sep}{'&'.join(qs_parts)}"


def redact_request_for_display(req: dict) -> dict:
    out = redact_secrets(req)
    if isinstance(req.get("path"), str):
        out["path"] = redact_path_for_display(
            req["path"],
            req.get("pathTemplate"),
            req.get("params") if isinstance(req.get("params"), Mapping) else None,
        )
    return out


def redact_journal_entry(entry: dict) -> dict:
    known_secrets = collect_secret_strings(entry)
    out = redact_secrets(entry)
    if isinstance(entry.get("request"), dict):
        out["request"] = redact_request_for_display(entry["request"])
    if isinstance(entry.get("inverse"), dict):
        inv = entry["inverse"]
        out["inverse"] = redact_request_for_display(inv) if isinstance(inv.get("path"), str) else redact_secrets(inv)
    if isinstance(entry.get("check"), dict):
        out["check"] = redact_secrets(entry["check"])
    if isinstance(entry.get("idMap"), dict):
        out["idMap"] = {
            param: ("‹hidden›" if SECRET_KEY_RE.search(str(param)) else redact_secrets(mapping))
            for param, mapping in entry["idMap"].items()
        }
    for field in ("undoError", "inverseError"):
        if isinstance(out.get(field), str):
            out[field] = redact_free_text(out[field], known_secrets)
    if isinstance(out.get("undoWarnings"), list):
        out["undoWarnings"] = [redact_free_text(w, known_secrets) if isinstance(w, str) else w for w in out["undoWarnings"]]
    return out


def redact_undo_plan(plan: dict) -> dict:
    steps = []
    for step in plan.get("steps", []):
        secrets = collect_secret_strings(step)
        copy = redact_secrets(step)
        if isinstance(step.get("conflicts"), list):
            copy["conflicts"] = redact_conflicts(step["conflicts"])
        if isinstance(step.get("inverse"), dict):
            copy["inverse"] = redact_request_for_display(step["inverse"])
        if isinstance(copy.get("reason"), str):
            copy["reason"] = redact_free_text(copy["reason"], secrets)
        if isinstance(copy.get("warnings"), list):
            copy["warnings"] = [redact_free_text(w, secrets) if isinstance(w, str) else w for w in copy["warnings"]]
        steps.append(copy)
    return {**plan, "steps": steps}
