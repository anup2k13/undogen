#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { analyze } from './analyze.js';
import { annotate, toArazzo, toBundle } from './export.js';
import { initFiles, mergeKeepingExisting } from './init.js';
import { learn } from './learn.js';
import { redactConflicts, redactJournalEntry, redactUndoPlan } from './redact.js';
import { analysisToHtml, c, formatAnalysis, formatResultLine, formatSummary, maskSecrets, redactReport, redactResult, toBadge, toHtml, toJUnit, toMarkdown, toSarif } from './report.js';
import { FileJournalStore, parseDurationMs, UndoableClient, UndoError, type ResolutionKind, type UndoPlan } from './runtime.js';
import { loadSpec } from './spec.js';
import { describeEntry } from './tools.js';
import type { ApiSpec, Declaration } from './types.js';
import type { ToolEntry } from './wrap/session.js';
import { DEFAULT_IGNORED_FIELDS, verify, type Fixtures, type VerifyReport } from './verify.js';
import { VERSION } from './version.js';

const HELP = `
${c.bold('undogen')} ${VERSION} — compile undo operations from an OpenAPI spec, then prove they work.

${c.bold('Usage')}
  undogen analyze  <spec> [--json | --html <file>] Derive an inverse for every write operation (no network)
  undogen verify   <spec> --base-url <url>         Run each operation and its inverse on a sandbox, diff the state
  undogen mcp      <spec> --base-url <url>         Serve the API as MCP tools with journaling and undo tools
  undogen wrap     [--journal <file>] -- <cmd...>  Put undo in front of another MCP server (experimental; --analyze, --undo)
                   or --url <https://…> [--header "authorization: Bearer …"] for one reached over HTTP;
                   --verify <fixtures.json> proves each undo against a sandbox server
  undogen undo     <spec> --base-url <url> --journal <file> [--seq n | --all | --session id] [--dry-run] [--json]
  undogen journal  --journal <file> [--session id] [--json]  Show a persisted journal (--compact, --resolve, --prune)
  undogen learn    <spec> --base-url <url> --out <overrides.json>   Find id bindings for unknown creates by experiment
  undogen init     <spec> [--from-report report.json]               Write starter overrides.json and fixtures.json
  undogen annotate <spec> [-o <file>]              Write x-undogen declarations and OpenAPI links into the spec
  undogen arazzo   <spec> [-o <file>]              Export undo workflows as an Arazzo 1.0 document
  undogen compile  <spec> [-o <file>]              Export operations + plans as JSON (for the Python client)
  undogen types    <spec> [-o <file>]              TypeScript interfaces for typed<Operations>(client)
  undogen diff     <old-spec> <new-spec>           Compare reversibility between two versions of an API
  undogen lint     <spec>                          What to change in the API so more of it can be undone

  <spec> is an OpenAPI 3.x or Swagger 2.0 file (JSON or YAML) or URL. External $refs are followed.

${c.bold('Common options')}
  --overrides <file>     JSON map of operationId -> declaration, for specs you don't control
  --restore-children     When undoing a delete re-creates a resource, re-create its child collections too
  --header <k:v>         Extra request header (repeatable), e.g. "authorization: Bearer $TOKEN"
  --only <id,id*,...>    Only these operationIds (a trailing * matches a prefix)
  --trust-refs           Let a spec loaded from a URL follow $refs to other hosts and local files
                         (by default only its own origin: their contents can end up in requests)

${c.bold('verify')}
  --fixtures <file>      Per-operation params, bodies, prepare steps, skips
  --ignore <a,b,...>     Extra fields that may legitimately differ (default: timestamps, etags)
  --report <dir>         Write report.json, report.md, report.html and badge.json to <dir>
  --junit <file>         Write JUnit XML          --sarif <file>   Write SARIF 2.1.0 (code scanning)
  --redact               Mask every value in written reports (secret-looking keys are always masked)
  --strict               Exit 1 on inconclusive results too
  --scoped-only          Only snapshot routes scoped to created resources (for shared sandboxes)
  --check-conflicts      Also prove that undo refuses to overwrite a concurrent change (doubles the requests)
  --keep                 Keep the resources verify created (default: delete them afterwards)
  --no-seed              Don't seed child resources (disables cascade detection)
  --concurrency <n>      Parallel GETs per snapshot (default 4)
  --max-pages <n>        Pages to follow (Link rel=next) for list routes (default 5)

${c.bold('mcp')}
  --journal <file>       Persist the journal (undo after restarts; blocks replays of irreversible calls)
  --irreversible <mode>  ask (default: ask the human via MCP elicitation), allow, or deny
  --no-reads             Don't expose GET operations as tools
  --tags <a,b>           Only operations with these OpenAPI tags
  --compact              Three tools (search, describe, call) instead of one per operation, for large APIs

${c.bold('diff')}
  --markdown             Print a Markdown summary (for pull request comments)
  --fail-on <what>       Exit 1 on: regressed (default), gated (also new irreversible/unknown writes), any, never

${c.bold('lint')}
  --fail-on <level>      Exit 1 on: error (default), warning, never
  --all                  List every operation per rule (default: the first 5)

${c.bold('undo')}
  --seq <n>              Undo this entry (default: the most recent one)    --all   Undo everything, newest first
  --after <n>            Undo everything after entry n (a checkpoint), newest first
  --session <id>         undo: everything one session (one agent run) did; journal: show only that session
  --force                Undo even if someone changed the data since       --cascade   Undo dependent entries first
  --dry-run              Preview the undo plan without making any writes (supports --json)

${c.bold('journal')}
  --compact              Rewrite the journal smaller (latest version of each entry, dropping voided calls)
  --resolve <seq>        Reconcile an unresolved pending/unknown entry with --as <confirmed|void|undone> [--note "..."]
  --prune                Safely remove eligible settled entries (--older-than <dur>, --keep-last <n>, --include-irreversible, --dry-run)

Exit codes: 0 ok, 1 an inverse failed verification (or an undo failed), 2 usage or setup error.
`;

const OPTIONS = {
  json: { type: 'boolean' },
  'base-url': { type: 'string' },
  url: { type: 'string' },
  overrides: { type: 'string' },
  fixtures: { type: 'string' },
  ignore: { type: 'string' },
  only: { type: 'string' },
  header: { type: 'string', multiple: true },
  report: { type: 'string' },
  junit: { type: 'string' },
  sarif: { type: 'string' },
  redact: { type: 'boolean' },
  strict: { type: 'boolean' },
  'scoped-only': { type: 'boolean' },
  'check-conflicts': { type: 'boolean' },
  keep: { type: 'boolean' },
  'no-seed': { type: 'boolean' },
  concurrency: { type: 'string' },
  'max-pages': { type: 'string' },
  'restore-children': { type: 'boolean' },
  journal: { type: 'string' },
  irreversible: { type: 'string' },
  'no-reads': { type: 'boolean' },
  tags: { type: 'string' },
  seq: { type: 'string' },
  after: { type: 'string' },
  session: { type: 'string' },
  analyze: { type: 'boolean' },
  undo: { type: 'boolean' },
  verify: { type: 'string' },
  all: { type: 'boolean' },
  force: { type: 'boolean' },
  cascade: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  resolve: { type: 'string' },
  as: { type: 'string' },
  note: { type: 'string' },
  prune: { type: 'boolean' },
  'older-than': { type: 'string' },
  'keep-last': { type: 'string' },
  'include-irreversible': { type: 'boolean' },
  out: { type: 'string', short: 'o' },
  'from-report': { type: 'string' },
  'fixtures-out': { type: 'string' },
  'overrides-out': { type: 'string' },
  'no-links': { type: 'boolean' },
  overwrite: { type: 'boolean' },
  'trust-refs': { type: 'boolean' },
  compact: { type: 'boolean' },
  markdown: { type: 'boolean' },
  html: { type: 'string' },
  'fail-on': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

class UsageError extends Error {}

const readJson = async <T>(file: string): Promise<T> => JSON.parse(await readFile(file, 'utf8')) as T;
const list = (s: string | undefined) => s?.split(',').map((x) => x.trim()).filter(Boolean);

function headersOf(values: Values): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const h of values.header ?? []) {
    const i = h.indexOf(':');
    if (i < 1) throw new UsageError(`Bad --header "${h}", expected "name: value"`);
    headers[h.slice(0, i).trim()] = h.slice(i + 1).trim();
  }
  return headers;
}

function printWarnings(spec: ApiSpec) {
  if (!spec.warnings.length) return;
  console.error(c.yellow(`  ⚠ ${spec.warnings.length} spec warning(s):`));
  for (const w of spec.warnings.slice(0, 5)) console.error(c.dim(`    ${w}`));
  if (spec.warnings.length > 5) console.error(c.dim(`    … ${spec.warnings.length - 5} more (see analyze --json)`));
}

function printDiff(d: import('./diff.js').AnalysisDiff) {
  const s = d.summary;
  console.log(`\n${c.bold('undogen diff')}  ${c.dim('·')}  ${d.from.title} ${c.dim(d.from.version)} → ${c.dim(d.to.version)}\n`);
  const arrow = (x: { reversibility: string; inverse?: string }) => `${x.reversibility}${x.inverse ? c.dim(` (${x.inverse})`) : ''}`;
  for (const ch of d.changed) {
    const icon = ch.kind === 'regressed' ? c.red('▼') : ch.kind === 'improved' ? c.green('▲') : c.yellow('~');
    console.log(`  ${icon} ${ch.operationId.padEnd(32)} ${ch.method.padEnd(7)}${ch.path}`);
    console.log(`      ${arrow(ch.from)}  →  ${arrow(ch.to)}`);
    if (ch.kind !== 'improved') console.log(c.dim(`      ${ch.reason}`));
  }
  for (const p of d.added) {
    const gated = p.reversibility === 'irreversible' || p.reversibility === 'unknown';
    console.log(`  ${gated ? c.magenta('+') : c.green('+')} ${p.operationId.padEnd(32)} ${p.method.toUpperCase().padEnd(7)}${p.path}  ${c.dim(p.reversibility)}`);
  }
  for (const p of d.removed) console.log(c.dim(`  - ${p.operationId.padEnd(32)} ${p.method.toUpperCase().padEnd(7)}${p.path}`));
  if (!d.changed.length && !d.added.length && !d.removed.length) console.log(c.dim('  No changes to write operations.'));
  console.log(
    `\n  ${c.red(`${s.regressed} regressed`)} · ${c.green(`${s.improved} improved`)} · ${c.yellow(`${s.inverseChanged} inverse changed`)} · ${s.added} added (${s.addedGated} gated) · ${s.removed} removed\n`,
  );
}

async function write(file: string, text: string) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

function positiveInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) throw new UsageError(`${flag} must be a whole number of at least 1`);
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) throw new UsageError(`${flag} is out of range`);
  return n;
}

function nonNegativeInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^(?:0|[1-9][0-9]*)$/.test(trimmed)) throw new UsageError(`${flag} must be a whole number of at least 0`);
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) throw new UsageError(`${flag} is out of range`);
  return n;
}

function formatUndoPlan(plan: UndoPlan): void {
  const safePlan = redactUndoPlan(plan);
  if (!safePlan.steps.length) {
    console.log('  nothing to undo');
    return;
  }
  for (const step of safePlan.steps) {
    const icon =
      step.status === 'ready'
        ? c.green('↺')
        : step.status === 'noop' || step.status === 'already-undone'
          ? c.dim('–')
          : c.red('✗');
    const tag = step.cascade ? c.dim(' [cascade]') : '';
    const op = step.operationId || '(missing)';
    const detail = step.inverse
      ? `${step.inverse.method.toUpperCase()} ${step.inverse.path}`
      : step.reason ?? '';
    console.log(`  ${icon} #${String(step.seq).padEnd(4)} ${step.status.padEnd(22)} ${op}${tag}${detail ? `  ${detail}` : ''}`);
    if (step.inverse && step.reason) console.log(c.dim(`        ${step.reason}`));
    for (const conflict of redactConflicts(step.conflicts ?? [])) {
      console.log(c.dim(`        conflict ${conflict.field}: expected ${JSON.stringify(conflict.expected)}, found ${JSON.stringify(conflict.actual)}`));
    }
    if (step.dependents?.length) {
      console.log(c.dim(`        dependents: ${step.dependents.map((d) => `#${d.seq} ${d.operationId} (session ${d.session})`).join(', ')}`));
    }
    for (const w of step.warnings ?? []) console.log(c.yellow(`        ⚠ ${w}`));
  }
  console.log(`\n  dry run: ${safePlan.ready} ready · ${safePlan.noop} noop · ${safePlan.blocked} blocked`);
}

/** Command-specific allowlist so incompatible flags are rejected with exit 2 instead of silently falling through. */
const COMMAND_ALLOWED_FLAGS: Record<string, ReadonlySet<string>> = {
  analyze: new Set(['json', 'html', 'overrides', 'restore-children', 'trust-refs']),
  verify: new Set([
    'base-url', 'overrides', 'fixtures', 'ignore', 'only', 'header', 'report', 'junit', 'sarif', 'redact',
    'strict', 'scoped-only', 'check-conflicts', 'keep', 'no-seed', 'concurrency', 'max-pages', 'restore-children', 'trust-refs',
  ]),
  mcp: new Set([
    'base-url', 'overrides', 'only', 'header', 'restore-children', 'journal', 'irreversible', 'no-reads', 'tags', 'compact', 'trust-refs',
  ]),
  wrap: new Set([
    'url', 'header', 'journal', 'overrides', 'irreversible', 'analyze', 'json', 'undo', 'verify',
    'all', 'seq', 'after', 'session', 'force', 'cascade',
  ]),
  undo: new Set([
    'base-url', 'overrides', 'header', 'restore-children', 'journal', 'seq', 'after', 'session', 'all',
    'force', 'cascade', 'dry-run', 'json', 'redact', 'trust-refs',
  ]),
  journal: new Set([
    'journal', 'session', 'json', 'compact', 'resolve', 'as', 'note', 'force', 'prune',
    'older-than', 'keep-last', 'include-irreversible', 'dry-run', 'redact',
  ]),
  learn: new Set(['base-url', 'overrides', 'fixtures', 'only', 'header', 'out', 'restore-children', 'trust-refs']),
  init: new Set(['overrides', 'from-report', 'fixtures-out', 'overrides-out', 'restore-children', 'trust-refs']),
  annotate: new Set(['overrides', 'out', 'no-links', 'overwrite', 'restore-children', 'trust-refs']),
  arazzo: new Set(['overrides', 'out', 'restore-children', 'trust-refs']),
  compile: new Set(['overrides', 'out', 'restore-children', 'trust-refs']),
  types: new Set(['overrides', 'out', 'restore-children', 'trust-refs']),
  diff: new Set(['overrides', 'restore-children', 'trust-refs', 'json', 'markdown', 'fail-on']),
  lint: new Set(['overrides', 'restore-children', 'trust-refs', 'json', 'fail-on', 'all']),
};

function validateCommandFlags(command: string, values: Values): void {
  const allowed = COMMAND_ALLOWED_FLAGS[command];
  if (!allowed) return;
  for (const [key, val] of Object.entries(values)) {
    if (key === 'help' || key === 'version' || val === undefined) continue;
    if (Array.isArray(val) && val.length === 0) continue;
    if (key === 'dry-run' && !allowed.has(key)) {
      throw new UsageError(
        command === 'wrap'
          ? '--dry-run is not supported for wrap (no upstream calls were made)'
          : `--dry-run is only supported for \`undogen undo\` and \`undogen journal --prune\` (not \`${command}\`)`,
      );
    }
    if (!allowed.has(key)) {
      throw new UsageError(`--${key} is not supported for \`undogen ${command}\``);
    }
  }
}

function needBaseUrl(values: Values): string {
  const url = values['base-url'];
  if (!url) throw new UsageError('this command needs --base-url (use a sandbox: undogen creates and deletes data)');
  return url;
}

async function main(argv: string[]) {
  // `wrap` passes everything after `--` to the server it starts, untouched; for other commands `--` keeps its usual meaning.
  const dashes = argv.indexOf('--');
  const own = dashes === -1 ? argv : argv.slice(0, dashes);
  const wrapping = parseArgs({ args: own, allowPositionals: true, options: OPTIONS }).positionals[0] === 'wrap';
  const { values, positionals } = parseArgs({ args: wrapping ? own : argv, allowPositionals: true, options: OPTIONS });
  if (values.version) return console.log(VERSION);
  const [command, specPath] = positionals;
  if (values.url && !wrapping) throw new UsageError('--url is only for wrap (did you mean --base-url?)');
  if (wrapping && !values.help) {
    validateCommandFlags('wrap', values);
    if (positionals.length > 1) throw new UsageError(`wrap takes the server's command after --, e.g. undogen wrap -- ${positionals.slice(1).join(' ')}`);
    const { runWrap, WrapUsageError } = await import('./wrap/cli.js');
    try {
      process.exitCode = await runWrap({ ...values, dryRun: values['dry-run'], headers: headersOf(values) }, dashes === -1 ? [] : argv.slice(dashes + 1));
    } catch (err) {
      if (err instanceof WrapUsageError) throw new UsageError(err.message);
      throw err;
    }
    return;
  }
  if (values.help || !command) {
    console.log(HELP);
    return process.exit(command || values.help ? 0 : 2);
  }
  validateCommandFlags(command, values);

  if (values.session !== undefined && !values.session.trim()) throw new UsageError('--session needs a session id (see undogen journal)');
  if (command === 'journal') {
    if (!values.journal) throw new UsageError('journal needs --journal <file>');
    if (values.as !== undefined && values.resolve === undefined) throw new UsageError('--as requires --resolve <seq>');
    if (values.note !== undefined && values.resolve === undefined) throw new UsageError('--note requires --resolve <seq>');
    if (values.force && values.resolve === undefined) throw new UsageError('--force on journal requires --resolve <seq>');
    if (values.redact && !values.json) throw new UsageError('--redact on journal requires --json');
    if (
      values['older-than'] !== undefined ||
      values['keep-last'] !== undefined ||
      values['include-irreversible']
    ) {
      if (!values.prune) throw new UsageError('--older-than, --keep-last, and --include-irreversible require --prune');
    }
    if (values['dry-run'] && !values.prune) throw new UsageError('--dry-run on journal requires --prune');

    if (values.resolve !== undefined) {
      if (values.compact || values.prune || values.session !== undefined) {
        throw new UsageError('--resolve cannot be combined with --compact, --prune, or --session');
      }
      const seq = positiveInt(values.resolve, '--resolve')!;
      const as = values.as;
      if (!as || !['confirmed', 'void', 'undone'].includes(as)) {
        throw new UsageError('--resolve requires --as <confirmed|void|undone>');
      }
      if (!existsSync(values.journal)) throw new UsageError(`No journal at ${values.journal}`);
      const store = new FileJournalStore(values.journal);
      try {
        const entry = await store.resolve(seq, as as ResolutionKind, { note: values.note, force: values.force });
        if (values.json) {
          const out = values.redact ? redactJournalEntry(entry as unknown as Record<string, unknown>) : entry;
          console.log(JSON.stringify(out, null, 2));
        } else {
          console.log(`  #${entry.seq} resolved as ${as}${values.note ? ` (${values.note})` : ''}`);
        }
      } catch (err) {
        if (err instanceof UndoError) {
          console.error(c.red(`  ✗ ${err.message}`));
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      return;
    }

    if (values.prune) {
      if (values.compact || values.session !== undefined) {
        throw new UsageError('--prune cannot be combined with --compact, --resolve, or --session');
      }
      let olderThanMs: number | undefined;
      if (values['older-than'] !== undefined) {
        try {
          olderThanMs = parseDurationMs(values['older-than']);
        } catch (err) {
          throw new UsageError((err as Error).message);
        }
      }
      const keepLast = nonNegativeInt(values['keep-last'], '--keep-last');
      if (!existsSync(values.journal)) throw new UsageError(`No journal at ${values.journal}`);
      const result = await new FileJournalStore(values.journal).prune({
        olderThanMs,
        keepLast,
        includeIrreversible: values['include-irreversible'],
        dryRun: values['dry-run'],
      });
      if (values.json) console.log(JSON.stringify(result, null, 2));
      else {
        const verb = values['dry-run'] ? 'dry run — would prune' : 'pruned';
        console.log(`  ${values.journal}: ${verb} ${result.pruned} (${result.before} lines -> ${result.after} kept, ${result.protected} protected)`);
      }
      return;
    }

    if (values.compact && values.session !== undefined) throw new UsageError('--compact rewrites the whole journal: it takes no --session');
    if (values.compact && values.json) throw new UsageError('--compact cannot be combined with --json');
    if (values.compact) {
      const { before, after } = await new FileJournalStore(values.journal).compact();
      return console.log(`  ${values.journal}: ${before} lines -> ${after} entries`);
    }
    const all = await new FileJournalStore(values.journal).load();
    const filtered = values.session !== undefined ? all.filter((e) => e.session === values.session) : all;
    // One group per session (one agent run), in the order sessions started, so `undo --session` has something to point at.
    const order = [...new Set(filtered.map((e) => e.session))];
    const entries = order.flatMap((s) => filtered.filter((e) => e.session === s));
    const isTool = (e: unknown): e is ToolEntry => (e as { kind?: string }).kind === 'tool';
    if (values.json) {
      const out = values.redact ? filtered.map((e) => redactJournalEntry(e as unknown as Record<string, unknown>)) : filtered;
      return console.log(JSON.stringify(out, null, 2)); // in seq order, as python -m undogen prints it
    }
    if (!entries.length) return console.log(values.session !== undefined ? `  (no entries for session ${values.session})` : '  (empty journal)');
    let session: string | undefined;
    for (const e of entries) {
      if (e.session !== session) {
        session = e.session;
        const n = entries.filter((x) => x.session === session).length;
        console.log(c.bold(`  session ${session}`) + c.dim(`  ${e.at.replace('T', ' ').slice(0, 16)} UTC · ${n} write${n === 1 ? '' : 's'}`));
      }
      // A call that didn't finish may or may not have happened: say so instead of "active".
      // 'cut off': sent, didn't finish. 'no result': started, nothing recorded since (still running, or its process stopped).
      const cutOff = (e.outcome === 'unknown' || e.outcome === 'pending') && e.status !== 'undone';
      const color = e.status === 'undone' ? c.dim : e.status === 'active' && !cutOff ? (s: string) => s : c.red;
      const status = (cutOff ? (e.outcome === 'pending' ? 'no result' : 'cut off') : e.status).padEnd(9);
      if (isTool(e)) {
        // Written by `undogen wrap`: a tool call and the tool call that undoes it.
        const undo = e.inverse ? `${e.inverse.tool} ${JSON.stringify(maskSecrets(e.inverse.arguments))}` : `(none${e.inverseError && !cutOff ? `: ${e.inverseError}` : ''})`;
        console.log(color(`  #${String(e.seq).padEnd(4)} ${status} ${e.tool.padEnd(28)} ${JSON.stringify(maskSecrets(e.arguments)).slice(0, 40).padEnd(40)} ↺ ${undo}`));
      } else {
        const d = describeEntry(e);
        console.log(color(`  #${String(d.seq).padEnd(4)} ${status} ${d.operationId.padEnd(28)} ${d.request.padEnd(40)} ↺ ${d.undo ?? '(none)'}`));
      }
      // For a cut-off call, the reason it can't be undone is the same as why it is cut off: say it once.
      if (cutOff) console.log(c.dim(`        ${e.inverseError}`));
      else if (e.undoError) console.log(c.dim(`        ${e.undoError}`));
    }
    return;
  }

  if (command === 'diff') {
    const [, oldPath, newPath] = positionals;
    if (!oldPath || !newPath) throw new UsageError('diff needs <old-spec> <new-spec>');
    const failOn = values['fail-on'] ?? 'regressed';
    if (!['regressed', 'gated', 'any', 'never'].includes(failOn)) throw new UsageError('--fail-on must be regressed, gated, any or never');
    const overridesFor = values.overrides ? await readJson<Record<string, Declaration>>(values.overrides) : undefined;
    const analyzeLenient = (spec: ApiSpec) => {
      // An overrides file written for one version may mention operations the other lacks.
      const ids = new Set(spec.operations.map((o) => o.id));
      const own = overridesFor && Object.fromEntries(Object.entries(overridesFor).filter(([id]) => ids.has(id)));
      return analyze(spec, { overrides: own, restoreChildren: values['restore-children'] });
    };
    const { diffAnalyses, diffToMarkdown } = await import('./diff.js');
    const load = { trustRefs: values['trust-refs'] };
    const d = diffAnalyses(analyzeLenient(await loadSpec(oldPath, load)), analyzeLenient(await loadSpec(newPath, load)));
    if (values.json) console.log(JSON.stringify(d, null, 2));
    else if (values.markdown) console.log(diffToMarkdown(d));
    else printDiff(d);
    const s = d.summary;
    const fail =
      failOn === 'regressed' ? s.regressed > 0 :
      failOn === 'gated' ? s.regressed + s.addedGated > 0 :
      failOn === 'any' ? s.regressed + s.improved + s.inverseChanged + s.added + s.removed > 0 : false;
    if (fail) process.exitCode = 1;
    return;
  }

  if (command === 'undo') {
    if (values.json && !values['dry-run']) throw new UsageError('--json on undo requires --dry-run');
    if (values.redact && !values['dry-run']) throw new UsageError('--redact on undo requires --dry-run');
    if ([values.seq !== undefined, !!values.all, values.after !== undefined, values.session !== undefined].filter(Boolean).length > 1) {
      throw new UsageError('use one of --seq, --all, --after and --session');
    }
    positiveInt(values.seq, '--seq');
    nonNegativeInt(values.after, '--after');
    if (!values.journal) throw new UsageError('undo needs --journal <file> (written by `undogen mcp --journal` or FileJournalStore)');
    if (!existsSync(values.journal)) throw new UsageError(`No journal at ${values.journal}`);
  }

  if (!specPath) throw new UsageError(`${command} needs a <spec>. Try --help.`);
  const spec = await loadSpec(specPath, { trustRefs: values['trust-refs'] });
  const overrides = values.overrides ? await readJson<Record<string, Declaration>>(values.overrides) : undefined;
  const analysis = analyze(spec, { overrides, restoreChildren: values['restore-children'] });
  const headers = headersOf(values);
  const only = list(values.only);

  switch (command) {
    case 'analyze': {
      if (values.json) return console.log(JSON.stringify(analysis, null, 2));
      if (values.html) {
        await write(values.html, analysisToHtml(analysis));
        return console.log(`  ${analysis.plans.length} plans written to ${values.html}`);
      }
      console.log(formatAnalysis(analysis));
      printWarnings(spec);
      return;
    }

    case 'verify': {
      const baseUrl = needBaseUrl(values);
      const fixtures: Fixtures = values.fixtures ? await readJson(values.fixtures) : {};
      const matches = (id: string) => !only || only.some((p) => (p.endsWith('*') ? id.startsWith(p.slice(0, -1)) : id === p));
      const ops = spec.operations.filter((o) => o.method !== 'get' && matches(o.id));
      const idW = Math.max(12, ...ops.map((o) => o.id.length)) + 2;
      const pathW = Math.max(10, ...ops.map((o) => o.path.length)) + 2;

      console.log(`\n${c.bold('undogen verify')}  ${c.dim('·')}  ${spec.title} ${c.dim(spec.version)}  ${c.dim('·')}  ${baseUrl}\n`);
      printWarnings(spec);
      const raw = await verify({
        spec,
        baseUrl,
        plans: analysis.plans,
        fixtures,
        headers,
        seedChildren: !values['no-seed'],
        cleanup: !values.keep,
        scopedOnly: values['scoped-only'],
        checkConflicts: values['check-conflicts'],
        concurrency: positiveInt(values.concurrency, '--concurrency'),
        maxPages: positiveInt(values['max-pages'], '--max-pages'),
        ignoreFields: [...DEFAULT_IGNORED_FIELDS, ...(list(values.ignore) ?? [])],
        only: ops.map((o) => o.id),
        onResult: (r) => console.log(formatResultLine(redactResult(r, { all: values.redact }), idW, pathW)),
      });
      const report = redactReport(raw, { all: values.redact });
      console.log(formatSummary(report));

      if (values.report) {
        await mkdir(values.report, { recursive: true });
        await writeFile(join(values.report, 'report.json'), JSON.stringify(report, null, 2));
        await writeFile(join(values.report, 'report.md'), toMarkdown(report));
        await writeFile(join(values.report, 'badge.json'), JSON.stringify(toBadge(report)));
        await writeFile(join(values.report, 'report.html'), toHtml(report));
        console.log(c.dim(`  Reports written to ${values.report}/`));
      }
      if (values.junit) {
        await write(values.junit, toJUnit(report, { strict: values.strict }));
        console.log(c.dim(`  JUnit written to ${values.junit}`));
      }
      if (values.sarif) {
        const local = !/^https?:/i.test(specPath);
        const specText = local ? await readFile(specPath, 'utf8') : undefined;
        const uri = local ? relative(process.cwd(), specPath).split('\\').join('/') : specPath;
        await write(values.sarif, JSON.stringify(toSarif(report, uri, specText), null, 2));
        console.log(c.dim(`  SARIF written to ${values.sarif}`));
      }
      if (values.report || values.junit || values.sarif) console.log('');
      if (report.summary.failed > 0 || report.summary.error > 0 || (values.strict && report.summary.inconclusive > 0)) process.exitCode = 1;
      return;
    }

    case 'mcp': {
      const { createMcpServer } = await import('./mcp.js');
      const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
      const mode = values.irreversible ?? 'ask';
      if (!['ask', 'allow', 'deny'].includes(mode)) throw new UsageError('--irreversible must be ask, allow or deny');
      const { server } = await createMcpServer({
        spec,
        baseUrl: needBaseUrl(values),
        plans: analysis.plans,
        headers,
        store: values.journal ? new FileJournalStore(values.journal) : undefined,
        only,
        includeReads: !values['no-reads'],
        tags: list(values.tags),
        compact: values.compact,
        irreversible: mode as 'ask' | 'allow' | 'deny',
      });
      await server.connect(new StdioServerTransport());
      console.error(`undogen mcp: serving ${spec.title} ${spec.version} (${spec.operations.length} operations) over stdio`);
      return;
    }

    case 'undo': {
      if (!values.journal) throw new UsageError('undo needs --journal <file> (written by `undogen mcp --journal` or FileJournalStore)');
      if (!existsSync(values.journal)) throw new UsageError(`No journal at ${values.journal}`);
      const client = await UndoableClient.open({ spec, baseUrl: needBaseUrl(values), plans: analysis.plans, headers, store: new FileJournalStore(values.journal) });
      const opts = { force: values.force, cascade: values.cascade };
      if ([values.seq !== undefined, !!values.all, values.after !== undefined, values.session !== undefined].filter(Boolean).length > 1) {
        throw new UsageError('use one of --seq, --all, --after and --session');
      }
      if (values.all || values.after !== undefined || values.session !== undefined) {
        const after = nonNegativeInt(values.after, '--after');
        if (values.session && !client.journal.some((e) => e.session === values.session)) {
          throw new UsageError(`No entries for session ${values.session} in ${values.journal} (see undogen journal)`);
        }
        if (values['dry-run']) {
          const plan = await client.planUndoAll({ ...opts, after, session: values.session });
          const outPlan = redactUndoPlan(plan);
          if (values.json) console.log(JSON.stringify(outPlan, null, 2));
          else formatUndoPlan(outPlan);
          if (!plan.ok) process.exitCode = 1;
          return;
        }
        const { undone, failed } = await client.undoAll({ ...opts, after, session: values.session });
        if (!undone.length && !failed.length) console.log('  nothing to undo');
        for (const e of undone) console.log(c.green(`  ↺ #${e.seq} ${e.operationId}  ${describeEntry(e).undo}`));
        for (const f of failed) console.log(c.red(`  ✗ #${f.entry.seq} ${f.entry.operationId}: ${f.error.message}`));
        if (failed.length) process.exitCode = 1;
        return;
      }
      const seq = positiveInt(values.seq, '--seq');
      if (values['dry-run']) {
        const plan = await client.planUndo(seq, opts);
        const outPlan = redactUndoPlan(plan);
        if (values.json) console.log(JSON.stringify(outPlan, null, 2));
        else formatUndoPlan(outPlan);
        if (!plan.ok) process.exitCode = 1;
        return;
      }
      try {
        // Resolve the target first, the way undo() does, so we report the entry that was undone.
        const target = seq !== undefined ? client.journal.find((x) => x.seq === seq) : [...client.journal].reverse().find((x) => x.status !== 'undone');
        if (!target) {
          console.log(seq !== undefined ? c.red(`  ✗ No journal entry #${seq}`) : '  nothing to undo');
          if (seq !== undefined) process.exitCode = 1;
          return;
        }
        await client.undo(target, opts);
        console.log(c.green(`  ↺ #${target.seq} ${target.operationId}  ${describeEntry(target).undo}`));
      } catch (err) {
        console.log(c.red(`  ✗ ${(err as Error).message}`));
        process.exitCode = 1;
      }
      return;
    }

    case 'learn': {
      const out = values.out ?? values.overrides ?? 'overrides.json';
      const fixtures: Fixtures = values.fixtures ? await readJson(values.fixtures) : {};
      console.log(`\n${c.bold('undogen learn')}  ${c.dim('·')}  ${spec.title}  ${c.dim('·')}  ${needBaseUrl(values)}\n`);
      const { learned, attempts } = await learn({
        spec,
        baseUrl: needBaseUrl(values),
        plans: analysis.plans,
        fixtures,
        headers,
        only,
        onAttempt: (a) => {
          const icon = a.outcome === 'learned' ? c.green('✓') : a.outcome === 'error' ? c.yellow('!') : c.dim('–');
          console.log(`  ${icon} ${a.operationId.padEnd(32)} ${a.outcome === 'learned' ? a.detail : c.dim(a.detail)}`);
        },
      });
      if (!attempts.length) console.log(c.dim('  Nothing to learn: no unknown creates with a suspected inverse.'));
      const n = Object.keys(learned).length;
      if (n) {
        const existing = existsSync(out) ? await readJson<Record<string, Declaration>>(out) : {};
        await write(out, JSON.stringify({ ...existing, ...learned }, null, 2) + '\n');
        console.log(`\n  Learned ${n} binding(s) into ${out}. Prove them: undogen verify ${specPath} --overrides ${out} --base-url …\n`);
      } else console.log('');
      return;
    }

    case 'init': {
      const report = values['from-report'] ? await readJson<VerifyReport>(values['from-report']) : undefined;
      const { overrides: o, fixtures: f } = initFiles(spec, analysis, report);
      const oFile = values['overrides-out'] ?? 'overrides.json';
      const fFile = values['fixtures-out'] ?? 'fixtures.json';
      for (const [file, generated, label] of [[oFile, o, 'overrides'], [fFile, f, 'fixtures']] as const) {
        const existing = existsSync(file) ? await readJson<Record<string, object>>(file) : {};
        const merged = mergeKeepingExisting(generated as Record<string, object>, existing);
        const added = Object.keys(generated).filter((k) => !(k in existing)).length;
        await write(file, JSON.stringify(merged, null, 2) + '\n');
        console.log(`  ${file}: ${added} new ${label} entr${added === 1 ? 'y' : 'ies'}${Object.keys(existing).length ? ` (kept ${Object.keys(existing).length} existing)` : ''}`);
      }
      console.log(c.dim('  Keys starting with "_" are notes; undogen ignores them.'));
      return;
    }

    case 'annotate': {
      if (/^https?:/i.test(specPath)) throw new UsageError('annotate needs a local spec file');
      const text = annotate(await readFile(specPath, 'utf8'), analysis, { links: !values['no-links'], overwrite: values.overwrite });
      if (values.out) {
        await write(values.out, text);
        console.error(`  Annotated spec written to ${values.out}`);
      } else process.stdout.write(text);
      return;
    }

    case 'arazzo': {
      const text = toArazzo(spec, analysis, /^https?:/i.test(specPath) ? specPath : `./${relative(values.out ? dirname(values.out) : process.cwd(), specPath).split('\\').join('/')}`);
      if (values.out) await write(values.out, text);
      else process.stdout.write(text);
      return;
    }

    case 'lint': {
      const { lint } = await import('./lint.js');
      const findings = lint(spec, analysis);
      const failOn = values['fail-on'] ?? 'error';
      if (!['error', 'warning', 'never'].includes(failOn)) throw new UsageError('--fail-on must be error, warning or never');
      if (values.json) console.log(JSON.stringify(findings, null, 2));
      else {
        console.log(`\n${c.bold('undogen lint')}  ${c.dim('·')}  ${spec.title} ${c.dim(spec.version)}\n`);
        const groups = new Map<string, typeof findings>();
        for (const f of findings) groups.set(f.rule, [...(groups.get(f.rule) ?? []), f]);
        const color = { error: c.red, warning: c.yellow, info: c.dim };
        for (const [rule, list] of groups) {
          const first = list[0]!;
          console.log(`  ${color[first.severity](`${first.severity.padEnd(7)} ${rule}`)}  ${c.dim(`(${list.length})`)}`);
          for (const f of values.all ? list : list.slice(0, 5)) {
            console.log(`    ${f.operationId.padEnd(36)} ${f.method.padEnd(7)}${f.path}`);
            console.log(c.dim(`      → ${f.fix}`));
          }
          if (!values.all && list.length > 5) console.log(c.dim(`    … ${list.length - 5} more (--all)`));
          console.log('');
        }
        const n = (s: string) => findings.filter((f) => f.severity === s).length;
        console.log(`  ${c.red(`${n('error')} errors`)} · ${c.yellow(`${n('warning')} warnings`)} · ${c.dim(`${n('info')} info`)}\n`);
      }
      const errors = findings.filter((f) => f.severity === 'error').length;
      const warnings = findings.filter((f) => f.severity === 'warning').length;
      if ((failOn === 'error' && errors) || (failOn === 'warning' && errors + warnings)) process.exitCode = 1;
      return;
    }

    case 'types': {
      const { generateTypes } = await import('./typegen.js');
      const text = generateTypes(spec);
      if (values.out) await write(values.out, text);
      else process.stdout.write(text);
      return;
    }

    case 'compile': {
      const text = JSON.stringify(toBundle(spec, analysis, VERSION), null, 2) + '\n';
      if (values.out) await write(values.out, text);
      else process.stdout.write(text);
      return;
    }

    default:
      throw new UsageError(`Unknown command "${command}". Try --help.`);
  }
}

// `undogen lint | head` closes stdout early: stop quietly instead of crashing with EPIPE.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

main(process.argv.slice(2)).catch((err) => {
  console.error(c.red(`error: ${(err as Error).message}`));
  process.exit(2);
});
