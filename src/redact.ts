/**
 * Centralized, cycle-safe, `toJSON()`-aware secret redaction for CLI, MCP, reports, and `undogen wrap`.
 */

export const SECRET_KEY =
  /token|secret|password|passwd|api[-_]?key|authorization|cookie|session|credential|private[-_]?key/i;

const SECRET_INLINE_PATTERNS: RegExp[] = [
  // Bearer / Basic / Token authorization schemes
  /\b(Bearer|Basic|Token)\s+[^\s'",;)}\]]+/gi,
  // JSON / key=value / key: value forms where the key looks like a secret
  /("?(?:[^"'\s:=]*(?:token|secret|password|passwd|api[-_]?key|authorization|cookie|session|credential|private[-_]?key)[^"'\s:=]*)"?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;)}\]]+)/gi,
];

/** Deep-copy a value, replacing leaf values under secret-looking keys (including nested objects, arrays, `toJSON()` results, and derived `{ param, value }` / `{ field, expected, actual }` structures) with "‹hidden›". */
export function redactSecrets(value: unknown, hidden = false, seen = new WeakSet<object>()): unknown {
  if (hidden) {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'object') return '‹hidden›';
    if (seen.has(value)) return '‹circular›';
    if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return '‹hidden›';
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.map((v) => redactSecrets(v, true, seen));
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactSecrets(v, true, seen)]));
    } finally {
      seen.delete(value);
    }
  }
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
      return redactSecrets((value as { toJSON: () => unknown }).toJSON(), false, seen);
    }
    if (Array.isArray(value)) return value.map((v) => redactSecrets(v, false, seen));
    const rec = value as Record<string, unknown>;
    const secretParam = typeof rec.param === 'string' && SECRET_KEY.test(rec.param);
    const secretField = typeof rec.field === 'string' && isSecretFieldPath(rec.field);
    return Object.fromEntries(
      Object.entries(rec).map(([k, v]) => {
        const hideChild =
          SECRET_KEY.test(k) ||
          (secretParam && (k === 'value' || k === 'oldValue' || k === 'newValue' || k === 'expected' || k === 'actual')) ||
          (secretField && (k === 'expected' || k === 'actual' || k === 'value'));
        return [k, redactSecrets(v, hideChild, seen)];
      }),
    );
  } finally {
    seen.delete(value);
  }
}

function isJournalEnvelope(rec: Record<string, unknown>): boolean {
  return (
    (typeof rec.seq === 'number' &&
      (typeof rec.operationId === 'string' || typeof rec.tool === 'string' || typeof rec.status === 'string')) ||
    (typeof rec.attemptId === 'string' && typeof rec.pid === 'number')
  );
}

function addSecretScalar(value: unknown, out: Set<string>): void {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const s = String(value);
  if (s.length >= 3) {
    out.add(s);
    const enc = encodeURIComponent(s);
    if (enc !== s) out.add(enc);
  }
}

/** Collect string values stored under secret-looking keys or derived `{ param, value }` / `idMap` fields, for scrubbing free-text diagnostics. */
export function collectSecretStrings(value: unknown, hidden = false, seen = new WeakSet<object>(), out = new Set<string>()): Set<string> {
  if (value === null || value === undefined) return out;
  if (hidden) {
    if (typeof value === 'string' || typeof value === 'number') {
      addSecretScalar(value, out);
      return out;
    }
    if (typeof value !== 'object') return out;
    if (seen.has(value)) return out;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        for (const item of value) collectSecretStrings(item, true, seen, out);
      } else {
        for (const v of Object.values(value)) {
          collectSecretStrings(v, true, seen, out);
        }
      }
    } finally {
      seen.delete(value);
    }
    return out;
  }
  if (typeof value !== 'object') return out;
  if (seen.has(value)) return out;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) collectSecretStrings(item, false, seen, out);
      return out;
    }
    const rec = value as Record<string, unknown>;
    const envelope = isJournalEnvelope(rec);
    const secretParam = typeof rec.param === 'string' && SECRET_KEY.test(rec.param);
    const secretField = typeof rec.field === 'string' && isSecretFieldPath(rec.field);
    for (const [k, v] of Object.entries(rec)) {
      if (k === 'session' && envelope) continue;
      if (k === 'idMap' && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [param, mapping] of Object.entries(v as Record<string, unknown>)) {
          if (SECRET_KEY.test(param) && mapping && typeof mapping === 'object' && !Array.isArray(mapping)) {
            for (const [oldId, newId] of Object.entries(mapping as Record<string, unknown>)) {
              addSecretScalar(oldId, out);
              collectSecretStrings(newId, true, seen, out);
            }
          }
        }
        continue;
      }
      const childHidden =
        SECRET_KEY.test(k) ||
        (secretParam && (k === 'value' || k === 'oldValue' || k === 'newValue' || k === 'expected' || k === 'actual')) ||
        (secretField && (k === 'expected' || k === 'actual' || k === 'value'));
      collectSecretStrings(v, childHidden, seen, out);
    }
  } finally {
    seen.delete(value);
  }
  return out;
}

/** Scrub secret query parameters, inline credentials, and any known secret strings from free-text error/diagnostic strings. */
export function redactFreeText(text: string, secretValues?: Iterable<string>): string {
  let out = text.replace(/https?:\/\/[^\s'"<>)}\]]+|\/[^\s'"<>)}\]]*\?[^\s'"<>)}\]]+/g, (m) => redactQueryString(m));
  out = out.replace(SECRET_INLINE_PATTERNS[0]!, '$1 ‹hidden›');
  out = out.replace(SECRET_INLINE_PATTERNS[1]!, '$1‹hidden›');
  if (secretValues) {
    const sorted = [...new Set(secretValues)].filter((s) => s.length >= 3).sort((a, b) => b.length - a.length);
    for (const s of sorted) {
      out = out.split(s).join('‹hidden›');
    }
  }
  return out;
}

/** Whether any segment of a dotted/JSONPath field name looks like a secret. */
export function isSecretFieldPath(fieldPath: string): boolean {
  return fieldPath
    .replace(/^\$\.?/, '')
    .split(/[.[\]]+/)
    .some((seg) => seg.length > 0 && SECRET_KEY.test(seg));
}

/** Redact a field's value according to its field path (masking leaves if any ancestor segment is secret-looking). */
export function redactFieldValue(fieldPath: string, value: unknown): unknown {
  return redactSecrets(value, isSecretFieldPath(fieldPath));
}

/** Return a copy of conflict records with secret-looking fields masked in both `expected` and `actual`. */
export function redactConflicts<T extends { field: string; expected: unknown; actual: unknown }>(conflicts: T[]): T[] {
  return conflicts.map((c) => ({
    ...c,
    expected: redactFieldValue(c.field, c.expected),
    actual: redactFieldValue(c.field, c.actual),
  }));
}

/** Mask secret-looking parameter values when formatting a concrete URL path or query string for display. */
export function redactUrlForDisplay(
  pathTemplate: string,
  params?: Record<string, unknown>,
  query?: Record<string, unknown>,
): string {
  const path = pathTemplate.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const raw = params?.[name];
    if (raw === undefined || raw === null) return `{${name}}`;
    return SECRET_KEY.test(name) ? '‹hidden›' : encodeURIComponent(String(raw));
  });
  const entries = Object.entries(query ?? {});
  if (!entries.length) return path;
  const qs = entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${SECRET_KEY.test(k) ? '‹hidden›' : encodeURIComponent(String(v))}`)
    .join('&');
  return `${path}${path.includes('?') ? '&' : '?'}${qs}`;
}

/** Mask secret-looking query parameter values in an already-constructed path or URL string. */
export function redactQueryString(urlOrPath: string): string {
  const qIdx = urlOrPath.indexOf('?');
  if (qIdx < 0) return urlOrPath;
  const base = urlOrPath.slice(0, qIdx);
  const queryPart = urlOrPath.slice(qIdx + 1);
  const masked = queryPart
    .split('&')
    .map((pair) => {
      if (!pair) return pair;
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      const rawKey = pair.slice(0, eq);
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey);
      } catch {
        /* keep raw */
      }
      return SECRET_KEY.test(decodedKey) ? `${rawKey}=‹hidden›` : pair;
    })
    .join('&');
  return `${base}?${masked}`;
}

/** Format a concrete path safely for display, masking secret-named path parameters and query parameters. */
export function redactPathForDisplay(
  concretePath: string,
  pathTemplate?: string,
  params?: Record<string, unknown>,
  query?: Record<string, unknown>,
): string {
  if (pathTemplate) {
    return redactUrlForDisplay(pathTemplate, params, query);
  }
  const base = redactQueryString(concretePath);
  const entries = Object.entries(query ?? {});
  if (!entries.length) return base;
  const qs = entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${SECRET_KEY.test(k) ? '‹hidden›' : encodeURIComponent(String(v))}`)
    .join('&');
  return `${base}${base.includes('?') ? '&' : '?'}${qs}`;
}

/** Return a redacted copy of a resolved HTTP request (for CLI, MCP, plans, and journals). */
export function redactRequestForDisplay<
  T extends {
    path?: string;
    pathTemplate?: string;
    params?: Record<string, unknown>;
    query?: Record<string, unknown>;
    body?: unknown;
    headers?: Record<string, string>;
  },
>(req: T): T {
  const out = redactSecrets(req) as T;
  if (typeof req.path === 'string') {
    out.path = redactPathForDisplay(req.path, req.pathTemplate, req.params);
  }
  return out;
}

/** Return a redacted copy of a journal entry (HTTP or wrap tool entry) for diagnostic/CLI output. */
export function redactJournalEntry<T extends Record<string, unknown>>(entry: T): T {
  const knownSecrets = collectSecretStrings(entry);
  const out = redactSecrets(entry) as Record<string, unknown>;
  if (entry.request && typeof entry.request === 'object' && !Array.isArray(entry.request)) {
    out.request = redactRequestForDisplay(entry.request as Record<string, unknown>);
  }
  if (entry.inverse && typeof entry.inverse === 'object' && !Array.isArray(entry.inverse)) {
    const inv = entry.inverse as Record<string, unknown>;
    out.inverse = typeof inv.path === 'string' ? redactRequestForDisplay(inv) : redactSecrets(inv);
  }
  if (entry.check && typeof entry.check === 'object' && !Array.isArray(entry.check)) {
    out.check = redactSecrets(entry.check);
  }
  if (entry.idMap && typeof entry.idMap === 'object' && !Array.isArray(entry.idMap)) {
    const safeIdMap: Record<string, unknown> = {};
    for (const [param, mapping] of Object.entries(entry.idMap as Record<string, unknown>)) {
      safeIdMap[param] = SECRET_KEY.test(param) ? '‹hidden›' : redactSecrets(mapping);
    }
    out.idMap = safeIdMap;
  }
  for (const field of ['undoError', 'inverseError'] as const) {
    if (typeof out[field] === 'string') out[field] = redactFreeText(out[field] as string, knownSecrets);
  }
  if (Array.isArray(out.undoWarnings)) {
    out.undoWarnings = out.undoWarnings.map((w) => (typeof w === 'string' ? redactFreeText(w, knownSecrets) : w));
  }
  return out as T;
}

/** Return a redacted copy of an UndoPlan (masking secret conflicts, inverse paths/params/bodies, and reasons). */
export function redactUndoPlan<
  P extends {
    steps: Array<{
      conflicts?: Array<{ field: string; expected: unknown; actual: unknown }>;
      inverse?: object | null;
      reason?: string;
      warnings?: string[];
    }>;
  },
>(plan: P): P {
  return {
    ...plan,
    steps: plan.steps.map((step) => {
      const secrets = collectSecretStrings(step);
      const copy = redactSecrets(step) as typeof step;
      if (step.conflicts) {
        copy.conflicts = redactConflicts(step.conflicts);
      }
      if (step.inverse && typeof step.inverse === 'object') {
        copy.inverse = redactRequestForDisplay(step.inverse as Record<string, unknown>);
      }
      if (typeof copy.reason === 'string') {
        copy.reason = redactFreeText(copy.reason, secrets);
      }
      if (Array.isArray(copy.warnings)) {
        copy.warnings = copy.warnings.map((w) => redactFreeText(w, secrets));
      }
      return copy;
    }),
  };
}
