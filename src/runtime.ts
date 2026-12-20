import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { appendFile, link, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, resolve as absolutePath } from 'node:path';
import { analyze } from './analyze.js';
import { collectSecretStrings, redactConflicts, redactFreeText, redactPathForDisplay, redactQueryString, redactRequestForDisplay, SECRET_KEY } from './redact.js';
import type { ApiSpec, BodyTemplate, ChildPlan, HttpMethod, InversePlan, Operation, RequestTemplate, ValueRef } from './types.js';

const activeRequestSignal = new AsyncLocalStorage<AbortSignal | undefined>();

/** Scope an AbortSignal across async client calls (capture, headers, beforeRequest, retries, and fetch). */
export function withRequestSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return activeRequestSignal.run(signal, fn);
}

type Scalar = string | number;
type QueryValue = string | number | boolean;

export interface CallInput {
  params?: Record<string, Scalar>;
  query?: Record<string, QueryValue>;
  /** Per-call headers (header parameters of the operation). */
  headers?: Record<string, string>;
  body?: unknown;
  /** Optional abort signal cancelling capture, hooks, and upstream HTTP execution. */
  signal?: AbortSignal;
}

export interface HttpResult {
  status: number;
  data: unknown;
  headers: Record<string, string>;
}

export interface ResolvedRequest {
  operationId: string;
  method: HttpMethod;
  /** The concrete path, e.g. /todos/t1. */
  path: string;
  /** The route template, e.g. /todos/{todoId}; lets the path be rebuilt when ids change. */
  pathTemplate?: string;
  params?: Record<string, Scalar>;
  query?: Record<string, QueryValue>;
  body?: unknown;
  contentType?: string;
  /** journalDetail 'minimal': salted hashes of id-like values in the body, for dependency checks without the body. */
  bodyRefs?: string[];
}

/** Children of a deleted resource, captured so the undo can re-create them. */
export interface CapturedChildren {
  plan: ChildPlan;
  params: Record<string, Scalar>;
  items: unknown[];
  /** Grandchildren: itemChildren[i] belongs to items[i]. */
  itemChildren?: CapturedChildren[][];
}

/**
 * - active:   applied, not undone
 * - undone:   the inverse ran successfully
 * - failed:   the inverse could not be built, or the request failed
 * - conflict: someone changed what this entry wrote, so the undo was refused
 */
export type EntryStatus = 'active' | 'undone' | 'failed' | 'conflict';

export interface JournalEntry {
  seq: number;
  /** Identifies the client session that made the call. */
  session: string;
  at: string;
  operationId: string;
  request: ResolvedRequest;
  response: HttpResult;
  /** State captured before the call; `null` means the resource did not exist. */
  before?: unknown;
  children?: CapturedChildren[];
  plan: Pick<InversePlan, 'reversibility' | 'strategy' | 'confidence'>;
  /** The concrete request that undoes this entry, resolved at call time. */
  inverse: ResolvedRequest | null;
  /** Why `inverse` is null, if it is. */
  inverseError?: string;
  /** What the call left behind; re-read before undoing to detect someone else's change. */
  check?: {
    pathTemplate: string;
    params: Record<string, Scalar>;
    query?: Record<string, QueryValue>;
    expected: Record<string, unknown>;
    /** 'diff': `expected` holds the fields the call changed ("(status)" for the HTTP status). */
    mode?: 'diff';
  };
  /** The call changed nothing (e.g. starring an already-starred repo), so undo does nothing. */
  noop?: boolean;
  /** The resource this call created, so later calls that use it are known to depend on it. */
  /** The resource this call created. `chosen`: its id came from the request (a name the caller picked, like "test"). */
  created?: { param: string; value: Scalar; chosen?: boolean };
  identity?: { param: string; responseKey: string };
  /** Fingerprint of irreversible calls, used to refuse accidental replays. */
  fingerprint?: string;
  /** Fingerprint canonicalization version (2 = cross-runtime code-point + JS number canonicalization). */
  fingerprintVersion?: number;
  /**
   * Set for irreversible and unknown calls whose result isn't the normal one:
   * - 'pending': started (written before it was sent), no result recorded yet: still running, or its process stopped
   * - 'unknown': sent, but didn't finish (timed out, connection lost, 502/504 from a gateway): it may or may not have happened
   * - 'void': never happened (refused, failed before it was sent, or the API said no); dropped when the journal is read
   */
  outcome?: 'pending' | 'unknown' | 'void';
  status: EntryStatus;
  /** Same as status === 'undone'; kept for compatibility. */
  undone: boolean;
  undoResponse?: HttpResult;
  undoError?: string;
  undoAttempts?: number;
  undoWarnings?: string[];
  /** Ids that changed when this entry was undone: param -> old id -> new id. */
  idMap?: Record<string, Record<string, Scalar>>;
  /** Manual reconciliation metadata recorded when an unresolved entry is resolved. */
  resolution?: EntryResolution;
  /** Immutable unique id for this entry, preventing stale-object lookup collisions after pruning. */
  entryId?: string;
  /** Owner metadata for an in-flight `pending` entry. */
  pendingOwner?: { attemptId: string; pid: number; host: string; session: string; runtimeId?: string; sending?: boolean; sendingAt?: string };
  /** Persistent cross-process claim for an in-progress (or interrupted) undo attempt. */
  undoClaim?: { attemptId: string; session: string; pid: number; host: string; at: string; runtimeId?: string; sent?: boolean };
}

export type ResolutionKind = 'confirmed' | 'void' | 'undone';

export interface EntryResolution {
  as: ResolutionKind;
  at: string;
  note?: string;
}

export interface PruneOptions {
  /** Only prune eligible entries at least this many milliseconds old (based on `at`). */
  olderThanMs?: number;
  /** Always keep the newest `keepLast` eligible entries (sorted ascending by `seq`). */
  keepLast?: number;
  /** Also allow pruning completed irreversible/unknown entries (and fingerprinted undone entries). */
  includeIrreversible?: boolean;
  /** Compute what would be pruned without modifying the store. */
  dryRun?: boolean;
  /** Override current wall-clock time in ms (for deterministic tests). */
  now?: number;
}

export interface PruneResult {
  before: number;
  after: number;
  pruned: number;
  kept: number;
  protected: number;
  prunedSeqs: number[];
}

const DURATION_UNITS_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** Parse a positive duration string like `30s`, `15m`, `12h`, `7d`, or `4w` into milliseconds. */
export function parseDurationMs(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d|w)$/i.exec(text.trim());
  if (!m) throw new Error(`Invalid duration "${text}" (expected e.g. 30s, 15m, 12h, 7d, 4w)`);
  const value = Number(m[1]);
  const unit = DURATION_UNITS_MS[m[2]!.toLowerCase()]!;
  const ms = value * unit;
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`Invalid duration "${text}": must be greater than 0`);
  return ms;
}

export class IrreversibleOperationError extends Error {
  constructor(public readonly operationId: string, public readonly plan: InversePlan) {
    super(
      `Refusing to run ${operationId}: it is ${plan.reversibility} (${plan.reasons.join('; ') || 'no inverse'}). ` +
        'Pass allowIrreversible to approve it explicitly.',
    );
    this.name = 'IrreversibleOperationError';
  }
}

/** An irreversible call identical to one already made (e.g. an agent restored from a checkpoint retrying it). */
export class ReplayBlockedError extends IrreversibleOperationError {
  constructor(operationId: string, plan: InversePlan, public readonly previous: JournalEntry) {
    super(operationId, plan);
    const earlier =
      previous.outcome === 'unknown'
        ? `may already have run (#${previous.seq} at ${previous.at} didn't finish)`
        : previous.outcome === 'pending'
          ? `was started as #${previous.seq} at ${previous.at} with no result recorded yet (still running, or its process stopped)`
          : `already ran as #${previous.seq} at ${previous.at}`;
    this.message =
      `Refusing to repeat ${operationId}: an identical irreversible call ${earlier}. ` +
      'Approve it explicitly with an allowIrreversible function (it receives { replayOf }) or set allowReplays.';
    this.name = 'ReplayBlockedError';
  }
}

/** An irreversible call identical to one that hasn't finished yet (e.g. retried after a timeout, or sent twice in parallel). */
export class ReplayInProgressError extends IrreversibleOperationError {
  constructor(operationId: string, plan: InversePlan, public readonly startedAt: string) {
    super(operationId, plan);
    this.message =
      `Refusing to repeat ${operationId}: an identical irreversible call started at ${startedAt} and hasn't finished yet. ` +
      'Approve it explicitly with an allowIrreversible function (it receives { inProgress }) or set allowReplays.';
    this.name = 'ReplayInProgressError';
  }
}

/** An irreversible or unknown request that didn't finish: journaled as `entry` (outcome unknown), the original error as `cause`. */
export class RequestCutOffError extends Error {
  constructor(public readonly entry: JournalEntry, public readonly cause: Error) {
    super(`${cause.message}. ${entry.operationId} may or may not have happened: undogen journaled it as #${entry.seq}, so repeating it needs approval again. Check whether it happened before retrying.`);
    this.name = 'RequestCutOffError';
  }
}

function formatProvisionalIdMap(idMap?: Record<string, Record<string, Scalar>>): string {
  if (!idMap) return '';
  const parts: string[] = [];
  for (const [param, mapping] of Object.entries(idMap)) {
    if (!mapping || !Object.keys(mapping).length) continue;
    if (SECRET_KEY.test(param)) {
      parts.push(`${param}: ‹hidden›`);
    } else {
      const pairs = Object.entries(mapping).map(([oldId, newId]) => `${oldId}->${newId}`);
      parts.push(`${param}: ${pairs.join(', ')}`);
    }
  }
  return parts.length ? `; recreated resource IDs from this attempt (not persisted): ${parts.join('; ')}` : '';
}

export class UndoError extends Error {
  /** Provisional ID remappings created by this attempt (e.g. after recreating a parent) if claim ownership was lost before settlement. */
  public readonly provisionalIdMap?: Record<string, Record<string, Scalar>>;
  constructor(
    message: string,
    public readonly entry: JournalEntry,
    public readonly response?: HttpResult,
    provisionalIdMap?: Record<string, Record<string, Scalar>>,
  ) {
    super(message);
    this.name = 'UndoError';
    if (provisionalIdMap && Object.keys(provisionalIdMap).length) {
      this.provisionalIdMap = provisionalIdMap;
    }
  }
}

export interface Conflict {
  field: string;
  expected: unknown;
  actual: unknown;
}

/** The state an entry produced was changed by someone else; undoing would overwrite their change. */
export class ConflictError extends UndoError {
  public readonly conflicts: Conflict[];
  constructor(entry: JournalEntry, conflicts: Conflict[], response?: HttpResult, suffix = '') {
    const safeConflicts = redactConflicts(conflicts);
    const what = safeConflicts.map((c) => `${c.field}: expected ${JSON.stringify(c.expected)}, found ${JSON.stringify(c.actual)}`).join('; ');
    super(
      `Undo of #${entry.seq} (${entry.operationId}) refused: the state it wrote has changed since (${what}). ` +
        'Pass { force: true } to overwrite anyway.' +
        suffix,
      entry,
      response,
    );
    this.conflicts = safeConflicts;
    this.name = 'ConflictError';
  }
}

/** Later entries use what this entry created; undo them first (or pass { cascade: true }). */
export class DependencyError extends UndoError {
  /**
   * `dependents`: the direct dependents, or with `cascadeRefused` the other sessions' writes a cascade would reach.
   * `otherSessions` (without cascade): writes from other sessions further down, which a cascade would also stop at.
   */
  constructor(entry: JournalEntry, public readonly dependents: JournalEntry[], otherSessionsOrRefused: JournalEntry[] | boolean = [], cascadeRefused = false) {
    // Also accepts the earlier (entry, dependents, otherSessions: boolean) form.
    const otherSessions = Array.isArray(otherSessionsOrRefused) ? otherSessionsOrRefused : [];
    if (otherSessionsOrRefused === true) cascadeRefused = true;
    const list = (ds: JournalEntry[], withSession: boolean) => ds.map((d) => `#${d.seq} ${d.operationId}${withSession ? ` (session ${d.session})` : ''}`).join(', ');
    super(
      cascadeRefused
        ? `Undo of #${entry.seq} (${entry.operationId}) would orphan later writes from other sessions: ${list(dependents, true)}. ` +
            "Cascade doesn't touch other sessions: undo those sessions' writes first."
        : `Undo of #${entry.seq} (${entry.operationId}) would orphan later writes that use it: ${list(dependents, false)}. ` +
            (otherSessions.length
              ? `Undo those first. (A cascade would stop at writes from other sessions: ${list(otherSessions, true)}.)`
              : 'Undo those first, or pass { cascade: true }.'),
      entry,
    );
    this.name = 'DependencyError';
  }
}

export interface JournalUpdateMeta {
  /** True when the store delivered a full snapshot (e.g. after prune/compact replacement) rather than an incremental tail. */
  full?: boolean;
  /** Durable sequence high-water mark observed in the store (including pruned entries). */
  highWaterSeq?: number;
}

/** Where the journal lives. Implement this to keep it in a database. */
export interface JournalStore<E extends { seq: number } = JournalEntry> {
  load(): Promise<E[]>;
  /** Called after every change to an entry; the latest save of a seq wins. */
  save(entry: E): Promise<void>;
  /**
   * For a store several processes write to at once: run `fn` with no other writer in between. `fn` gets the entries
   * other writers saved since this store last read (all versions, including voided ones), and `append` to save in the
   * same turn. New sequence numbers and replay checks go through it, so they see every writer's entries.
   * Without it, one process writes to the store at a time.
   */
  update?<T>(fn: (newer: E[], append: (entry: E) => Promise<void>, meta?: JournalUpdateMeta) => Promise<T>): Promise<T>;
  /** Optional per-consumer snapshot load so multiple clients sharing one store keep independent cursors. */
  loadFor?(consumer: object): Promise<{ entries: E[]; highWaterSeq: number }>;
  /** Optional per-consumer update so multiple clients sharing one store keep independent cursors. */
  updateFor?<T>(consumer: object, fn: (newer: E[], append: (entry: E) => Promise<void>, meta: JournalUpdateMeta) => Promise<T>): Promise<T>;
  /** Reconcile an unresolved (`pending` or `unknown`) entry as `confirmed`, `void`, or `undone`. */
  resolve?(seq: number, resolution: ResolutionKind, opts?: { note?: string; force?: boolean }): Promise<E>;
  /** Safely remove eligible settled entries while preserving protected entries. */
  prune?(opts?: PruneOptions): Promise<PruneResult>;
  /** Durable sequence high-water mark (preserved even after pruning). */
  readonly highWaterSeq?: number;
}

/** Who holds a journal's lock: written to `<journal>.lock` by the TypeScript and Python runtimes alike. */
export interface JournalLock {
  pid: number;
  host: string;
  at: string;
  nonce?: string;
}

/** A journal file stayed locked longer than the store waits (another writer hung, or a lock left on another host). */
export class JournalLockedError extends Error {
  constructor(readonly path: string, readonly holder: JournalLock | undefined, waitedMs: number) {
    super(
      `The journal ${path} has been locked ${holder ? `by process ${holder.pid} on ${holder.host} (since ${holder.at}) ` : ''}for over ${waitedMs}ms. ` +
        `Writers hold it only for a moment, so it is probably left over: if no process is writing to the journal, delete ${path}.lock.`,
    );
    this.name = 'JournalLockedError';
  }
}

/** Journal lock files this process holds right now (removed if it exits mid-write). */
const heldLocks = new Map<string, string>();
let exitHookInstalled = false;
function releaseHeldLocks() {
  for (const [lockPath, mine] of heldLocks) {
    try {
      if (readFileSync(lockPath, 'utf8') === mine) unlinkSync(lockPath);
    } catch {
      /* already gone */
    }
  }
  heldLocks.clear();
}
/** One writer at a time per journal file within this process (the lock file covers other processes). */
const fileQueues = new Map<string, Promise<void>>();

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'; // exists, owned by someone else
  }
}

const LOCK_STALE_GRACE_MS = 1000;
const REAP_STALE_MS = 5000;
const MAX_REAP_GENERATIONS = 8;
const LINK_FALLBACK_CODES = new Set(['EXDEV', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);
const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });
const META_KEY = '$undogenMeta';
export const JOURNAL_FORMAT_VERSION = 2;
export const ABSENT_SENTINEL = '$undogenAbsent';
const MARKER_KEY = '$undogenMarker';

/** Unique per-isolate token so same-PID worker threads or external records are never misclassified as dead. */
const RUNTIME_INSTANCE_ID = randomUUID();

/** Shared in-isolate registries of active pending-call and undo attemptIds (used by both HTTP runtime and `undogen wrap`). */
const livePendingAttempts = new Set<string>();
const liveUndoAttempts = new Set<string>();

export function getRuntimeInstanceId(): string {
  return RUNTIME_INSTANCE_ID;
}

export function registerLivePendingAttempt(attemptId: string): void {
  livePendingAttempts.add(attemptId);
}

export function unregisterLivePendingAttempt(attemptId: string): void {
  livePendingAttempts.delete(attemptId);
}

export function registerLiveUndoAttempt(attemptId: string): void {
  liveUndoAttempts.add(attemptId);
}

export function unregisterLiveUndoAttempt(attemptId: string): void {
  liveUndoAttempts.delete(attemptId);
}

export function isPendingOwnerAlive(owner: { pid: number; host: string; attemptId?: string; runtimeId?: string }): boolean {
  return isOwnerAlive(owner, livePendingAttempts);
}

export function isUndoOwnerAlive(owner: { pid: number; host: string; attemptId?: string; runtimeId?: string }): boolean {
  return isOwnerAlive(owner, liveUndoAttempts);
}

function isMetaRecord(v: unknown): v is { $undogenMeta: true; maxSeq: number; formatVersion?: number } {
  return !!v && typeof v === 'object' && !Array.isArray(v) && (v as Record<string, unknown>)[META_KEY] === true;
}

function validateMetaVersion(meta: Record<string, unknown>): void {
  if (!Object.prototype.hasOwnProperty.call(meta, 'formatVersion')) return;
  const ver = meta.formatVersion;
  if (typeof ver !== 'number' || !Number.isInteger(ver) || ver < 1 || ver > JOURNAL_FORMAT_VERSION) {
    throw new Error(
      `Unsupported journal formatVersion ${String(ver)} (this undogen supports versions 1..${JOURNAL_FORMAT_VERSION}); upgrade undogen before reading or modifying this journal`,
    );
  }
}

function isOwnerAlive(owner: { pid: number; host: string; attemptId?: string; runtimeId?: string }, liveSet?: Set<string>): boolean {
  const curHost = hostname();
  if (owner.host !== curHost) return true; // remote host: cannot verify, treat conservatively as live
  if (owner.pid === process.pid) {
    // Only trust our in-isolate set when the owner explicitly belongs to this isolate; unknown same-PID records
    // (e.g. another Node worker thread or external writer) are treated conservatively as live.
    if (owner.runtimeId !== undefined && owner.runtimeId === RUNTIME_INSTANCE_ID) {
      return owner.attemptId ? (liveSet?.has(owner.attemptId) ?? true) : true;
    }
    return true;
  }
  return isAlive(owner.pid);
}

function parseLockHolder(raw: string): JournalLock | undefined {
  try {
    const v = JSON.parse(raw) as unknown;
    if (
      v &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      typeof (v as JournalLock).pid === 'number' &&
      Number.isInteger((v as JournalLock).pid) &&
      typeof (v as JournalLock).host === 'string' &&
      typeof (v as JournalLock).at === 'string'
    ) {
      return v as JournalLock;
    }
  } catch {
    /* invalid or partial JSON */
  }
  return undefined;
}

function isLockStale(raw: string, ageMs: number, host: string): { stale: boolean; holder?: JournalLock } {
  const holder = parseLockHolder(raw);
  // Never evict a live process (including another worker thread sharing this PID).
  if (holder) return { stale: holder.host === host && !isAlive(holder.pid), holder };
  // Give empty or unparseable lock files a grace window so a concurrent fallback O_CREAT|O_EXCL write isn't reaped mid-write.
  return { stale: ageMs > LOCK_STALE_GRACE_MS };
}

/** Read exactly `buf.length` bytes starting at `position`, handling short reads explicitly. */
async function readFull(fh: Awaited<ReturnType<typeof open>>, buf: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesRead } = await fh.read(buf, offset, buf.length - offset, position + offset);
    if (bytesRead <= 0) {
      throw new Error(`Unexpected short read on journal file (expected ${buf.length} bytes, got ${offset})`);
    }
    offset += bytesRead;
  }
}

/** Write all bytes of `buf` starting at `position`, handling short writes explicitly. */
async function writeFull(fh: Awaited<ReturnType<typeof open>>, buf: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset, position + offset);
    if (bytesWritten <= 0) {
      throw new Error(`Unexpected short write on journal file (expected ${buf.length} bytes, wrote ${offset})`);
    }
    offset += bytesWritten;
  }
}

async function findLastNewline(fh: Awaited<ReturnType<typeof open>>, size: number): Promise<number> {
  const chunkSize = 65_536;
  const buf = Buffer.alloc(Math.min(chunkSize, size));
  let pos = size;
  while (pos > 0) {
    const start = Math.max(0, pos - buf.length);
    const len = pos - start;
    const slice = buf.subarray(0, len);
    await readFull(fh, slice, start);
    const idx = slice.lastIndexOf(0x0a);
    if (idx >= 0) return start + idx;
    pos = start;
  }
  return -1;
}

/** Latest version of each entry, in seq order; `void` entries are calls that never happened. */
export function liveEntries<E extends { seq: number }>(versions: E[]): E[] {
  const bySeq = new Map<number, E>();
  for (const e of versions) {
    if (isMetaRecord(e)) continue;
    bySeq.set(e.seq, e);
  }
  return [...bySeq.values()].filter((e) => (e as { outcome?: string }).outcome !== 'void').sort((a, b) => a.seq - b.seq);
}

const VALID_RESOLUTIONS = new Set<ResolutionKind>(['confirmed', 'void', 'undone']);

function applyResolution<E extends { seq: number }>(
  versions: E[],
  seq: number,
  resolution: ResolutionKind,
  note?: string,
  force = false,
): E {
  if (!VALID_RESOLUTIONS.has(resolution)) {
    throw new Error(`Invalid resolution "${String(resolution)}" (expected confirmed, void, or undone)`);
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error(`Invalid sequence number "${String(seq)}" (expected a positive integer)`);
  }
  const bySeq = new Map<number, E>();
  for (const e of versions) {
    if (!isMetaRecord(e)) bySeq.set(e.seq, e);
  }
  const raw = bySeq.get(seq) as (JournalEntry & { kind?: string }) | undefined;
  if (!raw) {
    const stub: JournalEntry = {
      seq,
      session: '',
      at: '',
      operationId: '',
      request: { operationId: '', method: 'post', path: '' },
      response: { status: 0, data: undefined, headers: {} },
      plan: { reversibility: 'unknown', strategy: 'none', confidence: 0 },
      inverse: null,
      status: 'active',
      undone: false,
    };
    throw new UndoError(`No journal entry #${seq}`, stub);
  }
  const hasInterruptedUndo = !!raw.undoClaim && raw.status !== 'undone';
  if ((raw.outcome !== 'pending' && raw.outcome !== 'unknown' && !hasInterruptedUndo) || raw.status === 'undone') {
    const state = raw.outcome === 'void' ? 'already voided' : raw.status === 'undone' ? 'already undone' : `already settled (${raw.status})`;
    throw new UndoError(`Entry #${seq} is not unresolved (${state})`, raw);
  }
  if (hasInterruptedUndo && raw.outcome !== 'pending' && raw.outcome !== 'unknown') {
    if (resolution === 'void') {
      throw new UndoError(`Entry #${seq} has an interrupted undo attempt (not an unresolved forward call); resolve as "confirmed" or "undone"`, raw);
    }
    if (!force && raw.undoClaim && isOwnerAlive(raw.undoClaim, liveUndoAttempts)) {
      throw new UndoError(
        `Entry #${seq} is currently being undone (pid ${raw.undoClaim.pid} on ${raw.undoClaim.host}); wait for it to finish or pass { force: true } to resolve anyway`,
        raw,
      );
    }
  }
  if (!force && raw.outcome === 'pending' && raw.pendingOwner && isOwnerAlive(raw.pendingOwner, livePendingAttempts)) {
    throw new UndoError(
      `Entry #${seq} is currently in progress (pid ${raw.pendingOwner.pid} on ${raw.pendingOwner.host}); wait for it to finish or pass { force: true } to resolve anyway`,
      raw,
    );
  }
  const at = new Date().toISOString();
  const meta: EntryResolution = { as: resolution, at, ...(note ? { note } : {}) };
  const next = clone(raw) as unknown as Record<string, unknown>;
  delete next.pendingOwner;
  delete next.undoClaim;
  if (resolution === 'confirmed') {
    delete next.outcome;
    delete next.undoError;
    next.status = 'active';
    next.undone = false;
    next.resolution = meta;
    if (next.inverse == null) {
      next.inverseError = note ? `Resolved as confirmed (${note}); no inverse recorded` : 'Resolved as confirmed; no inverse recorded';
    }
  } else if (resolution === 'void') {
    next.outcome = 'void';
    next.resolution = meta;
  } else {
    delete next.outcome;
    delete next.undoError;
    next.status = 'undone';
    next.undone = true;
    next.resolution = meta;
  }
  return next as unknown as E;
}

function hasNonEmptyIdMap(entry: Record<string, unknown>): boolean {
  const idMap = entry.idMap;
  if (!idMap || typeof idMap !== 'object' || Array.isArray(idMap)) return false;
  return Object.values(idMap as Record<string, unknown>).some(
    (m) => !!m && typeof m === 'object' && !Array.isArray(m) && Object.keys(m as Record<string, unknown>).length > 0,
  );
}

function isPruneEligible(entry: Record<string, unknown>, includeIrreversible: boolean): boolean {
  // Never prune unresolved pending/unknown entries or entries with active undo claims.
  if (entry.outcome === 'pending' || entry.outcome === 'unknown' || entry.undoClaim) return false;
  // Never prune entries carrying ID remappings needed by surviving entries.
  if (hasNonEmptyIdMap(entry)) return false;
  if (!includeIrreversible) {
    return entry.status === 'undone' && !entry.fingerprint;
  }
  if (entry.status === 'undone') return true;
  if (entry.inverse != null) return false;
  const rev = (entry.plan as { reversibility?: string } | undefined)?.reversibility ?? entry.reversibility;
  return rev === 'irreversible' || rev === 'unknown';
}

function computePrune<E extends { seq: number }>(versions: E[], opts: PruneOptions = {}): { kept: E[]; result: PruneResult; maxSeq: number } {
  const { olderThanMs, keepLast, includeIrreversible = false, now = Date.now() } = opts;
  if (olderThanMs !== undefined && (!Number.isFinite(olderThanMs) || olderThanMs <= 0)) {
    throw new Error(`Invalid olderThanMs "${String(olderThanMs)}": must be a positive finite number`);
  }
  if (keepLast !== undefined && (!Number.isInteger(keepLast) || keepLast < 0)) {
    throw new Error(`Invalid keepLast "${String(keepLast)}": must be a non-negative integer`);
  }
  let maxSeq = 0;
  for (const e of versions) {
    if (isMetaRecord(e)) maxSeq = Math.max(maxSeq, e.maxSeq);
    else maxSeq = Math.max(maxSeq, e.seq);
  }
  const live = liveEntries(versions);
  const eligible: E[] = [];
  let protectedCount = 0;
  for (const e of live) {
    if (isPruneEligible(e as unknown as Record<string, unknown>, includeIrreversible)) eligible.push(e);
    else protectedCount++;
  }
  const keepTailStart = keepLast !== undefined ? Math.max(0, eligible.length - keepLast) : eligible.length;
  const prunedSet = new Set<number>();
  for (let i = 0; i < eligible.length; i++) {
    const e = eligible[i]!;
    const outsideKeepLast = keepLast === undefined ? true : i < keepTailStart;
    let matchesAge = true;
    if (olderThanMs !== undefined) {
      const ts = Date.parse((e as unknown as { at?: string }).at ?? '');
      matchesAge = Number.isFinite(ts) && now - ts >= olderThanMs;
    }
    if (outsideKeepLast && matchesAge) prunedSet.add(e.seq);
  }
  const kept = live.filter((e) => !prunedSet.has(e.seq));
  const prunedSeqs = eligible.filter((e) => prunedSet.has(e.seq)).map((e) => e.seq);
  return {
    kept,
    maxSeq,
    result: {
      before: versions.filter((e) => !isMetaRecord(e)).length,
      after: kept.length,
      pruned: prunedSeqs.length,
      kept: kept.length,
      protected: protectedCount,
      prunedSeqs,
    },
  };
}

/** Keeps the journal in memory only (the default), with the same atomic update/cursor semantics as FileJournalStore. */
export class MemoryJournalStore<E extends { seq: number } = JournalEntry> implements JournalStore<E> {
  private versions: E[] = [];
  private _highWaterSeq = 0;
  private rewriteGen = 0;
  private queue: Promise<void> = Promise.resolve();
  private readonly defaultCursor = { index: 0, gen: 0 };
  private readonly cursors = new WeakMap<object, { index: number; gen: number }>();

  get highWaterSeq(): number {
    return this._highWaterSeq;
  }

  private cursorFor(consumer?: object): { index: number; gen: number } {
    if (!consumer) return this.defaultCursor;
    let c = this.cursors.get(consumer);
    if (!c) {
      c = { index: 0, gen: this.rewriteGen };
      this.cursors.set(consumer, c);
    }
    return c;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const before = this.queue;
    let done!: () => void;
    const turn = new Promise<void>((r) => (done = r));
    this.queue = before.then(() => turn);
    await before;
    try {
      return await fn();
    } finally {
      done();
    }
  }

  async load(): Promise<E[]> {
    return liveEntries(this.versions).map(clone);
  }

  async loadFor(consumer: object): Promise<{ entries: E[]; highWaterSeq: number }> {
    const cursor = this.cursorFor(consumer);
    cursor.index = this.versions.length;
    cursor.gen = this.rewriteGen;
    return { entries: liveEntries(this.versions).map(clone), highWaterSeq: this._highWaterSeq };
  }

  async save(entry: E): Promise<void> {
    await this.exclusive(async () => {
      this._highWaterSeq = Math.max(this._highWaterSeq, entry.seq);
      this.versions.push(clone(entry));
    });
  }

  async update<T>(fn: (newer: E[], append: (entry: E) => Promise<void>, meta?: JournalUpdateMeta) => Promise<T>): Promise<T> {
    return this.updateCursor(this.defaultCursor, fn);
  }

  async updateFor<T>(consumer: object, fn: (newer: E[], append: (entry: E) => Promise<void>, meta: JournalUpdateMeta) => Promise<T>): Promise<T> {
    return this.updateCursor(this.cursorFor(consumer), fn);
  }

  private async updateCursor<T>(
    cursor: { index: number; gen: number },
    fn: (newer: E[], append: (entry: E) => Promise<void>, meta: JournalUpdateMeta) => Promise<T>,
  ): Promise<T> {
    return this.exclusive(async () => {
      const full = cursor.gen !== this.rewriteGen || cursor.index > this.versions.length;
      const start = full ? 0 : cursor.index;
      const newer = this.versions.slice(start).map(clone);
      cursor.index = this.versions.length;
      cursor.gen = this.rewriteGen;
      const append = async (entry: E) => {
        this._highWaterSeq = Math.max(this._highWaterSeq, entry.seq);
        this.versions.push(clone(entry));
      };
      return fn(newer, append, { full, highWaterSeq: this._highWaterSeq });
    });
  }

  async resolve(seq: number, resolution: ResolutionKind, opts: { note?: string; force?: boolean } = {}): Promise<E> {
    return this.exclusive(async () => {
      const resolved = applyResolution(this.versions, seq, resolution, opts.note, !!opts.force);
      this._highWaterSeq = Math.max(this._highWaterSeq, seq);
      this.versions.push(clone(resolved));
      return clone(resolved);
    });
  }

  async prune(opts: PruneOptions = {}): Promise<PruneResult> {
    if (opts.dryRun) {
      return computePrune(this.versions, opts).result;
    }
    return this.exclusive(async () => {
      const { kept, result, maxSeq } = computePrune(this.versions, opts);
      this._highWaterSeq = Math.max(this._highWaterSeq, maxSeq);
      this.versions = kept.map(clone);
      this.rewriteGen++;
      return result;
    });
  }
}

interface StoreCursor {
  offset: number;
  inode?: number;
  gen: number;
}

/**
 * An append-only JSON Lines file. Survives restarts; several processes (TypeScript or Python) can write to it at
 * once: every write holds `<journal>.lock` for a moment, and new entries are numbered after everyone else's.
 */
export class FileJournalStore<E extends { seq: number } = JournalEntry> implements JournalStore<E> {
  /** Default cursor for direct `update(fn)` callers without a consumer token. */
  private readonly defaultCursor: StoreCursor = { offset: 0, inode: undefined, gen: 0 };
  /** Independent cursors per client/session consumer sharing this store instance. */
  private readonly cursors = new WeakMap<object, StoreCursor>();
  /** Tracks how far the file's `$undogenMeta` records have been validated before any write/repair. */
  private readonly validatedCursor: StoreCursor = { offset: 0, inode: undefined, gen: 0 };
  /** Incremented whenever `compact()` or `prune()` replaces the file so all consumers reconcile deletions. */
  private rewriteGen = 0;
  private _highWaterSeq = 0;
  private readonly lockTimeoutMs: number;

  constructor(readonly path: string, options: { lockTimeoutMs?: number } = {}) {
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000;
  }

  get lockPath(): string {
    return `${this.path}.lock`;
  }

  get highWaterSeq(): number {
    return this._highWaterSeq;
  }

  private cursorFor(consumer?: object): StoreCursor {
    if (!consumer) return this.defaultCursor;
    let c = this.cursors.get(consumer);
    if (!c) {
      c = { offset: 0, inode: undefined, gen: this.rewriteGen };
      this.cursors.set(consumer, c);
    }
    return c;
  }

  async load(): Promise<E[]> {
    const { entries } = await this.read(0, undefined, true);
    return liveEntries(entries);
  }

  async loadFor(consumer: object): Promise<{ entries: E[]; highWaterSeq: number }> {
    const cursor = this.cursorFor(consumer);
    const { entries, highWaterSeq } = await this.read(0, cursor, true);
    return { entries: liveEntries(entries), highWaterSeq };
  }

  async save(entry: E) {
    if (isMetaRecord(entry)) validateMetaVersion(entry as unknown as Record<string, unknown>);
    await this.exclusive(async () => {
      await this.validateFileFormat();
      await this.repairTrailingLine();
      await this.append(entry);
    });
  }

  async update<T>(fn: (newer: E[], append: (entry: E) => Promise<void>, meta?: JournalUpdateMeta) => Promise<T>): Promise<T> {
    return this.updateForCursor(this.defaultCursor, fn);
  }

  async updateFor<T>(consumer: object, fn: (newer: E[], append: (entry: E) => Promise<void>, meta: JournalUpdateMeta) => Promise<T>): Promise<T> {
    return this.updateForCursor(this.cursorFor(consumer), fn);
  }

  private async updateForCursor<T>(
    cursor: StoreCursor,
    fn: (newer: E[], append: (entry: E) => Promise<void>, meta: JournalUpdateMeta) => Promise<T>,
  ): Promise<T> {
    return this.exclusive(async () => {
      // Validate formatVersion BEFORE repairing or mutating the file so writers never alter a future-format journal.
      await this.validateFileFormat();
      // Repair any valid newline-less trailing JSON (or truncate corrupt tail) BEFORE reading for replay/seq checks.
      await this.repairTrailingLine();
      const { entries, full, highWaterSeq } = await this.read(cursor.offset, cursor, false);
      return fn(entries, (e) => this.append(e), { full, highWaterSeq });
    });
  }

  /**
   * Strictly read-only validation of all `$undogenMeta` records (including any valid newline-less trailing object)
   * before a writer repairs or appends to the journal.
   */
  private async validateFileFormat(): Promise<void> {
    await this.read(this.validatedCursor.offset, this.validatedCursor, true);
  }

  /**
   * Read entries from `from` (or from 0 when the file was replaced/compacted/pruned).
   * When `includeTrailingValid` is true (read-only `load()`), a complete valid JSON object without a trailing
   * newline is also parsed in memory without mutating the file.
   */
  private async read(
    from: number,
    cursor?: StoreCursor,
    includeTrailingValid = false,
  ): Promise<{ entries: E[]; full: boolean; highWaterSeq: number; exists: boolean }> {
    let fh;
    try {
      fh = await open(this.path, 'r');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (cursor) {
          cursor.offset = 0;
          cursor.inode = undefined;
          cursor.gen = this.rewriteGen;
        }
        return { entries: [], full: true, highWaterSeq: this._highWaterSeq, exists: false };
      }
      throw err;
    }
    try {
      const st = await fh.stat();
      const replaced =
        cursor !== undefined &&
        (cursor.inode === undefined || st.ino !== cursor.inode || st.size < from || cursor.gen !== this.rewriteGen);
      const start = replaced ? 0 : from;
      const buf = Buffer.alloc(Math.max(0, st.size - start));
      if (buf.length) await readFull(fh, buf, start);
      const end = buf.lastIndexOf(0x0a) + 1;
      const entries: E[] = [];
      let highWaterSeq = this._highWaterSeq;
      for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as unknown;
        if (isMetaRecord(parsed)) {
          validateMetaVersion(parsed);
          if (typeof parsed.maxSeq === 'number' && Number.isInteger(parsed.maxSeq)) {
            highWaterSeq = Math.max(highWaterSeq, parsed.maxSeq);
          }
          continue;
        }
        const entry = parsed as E;
        if (typeof entry.seq === 'number') highWaterSeq = Math.max(highWaterSeq, entry.seq);
        entries.push(entry);
      }
      // Read-only visibility of a valid trailing JSON object without a trailing newline (crash before '\n').
      if (includeTrailingValid && end < buf.length) {
        let parsedTail: unknown;
        let tailValid = false;
        try {
          const tailText = fatalUtf8.decode(buf.subarray(end)).trim();
          if (tailText) {
            parsedTail = JSON.parse(tailText) as unknown;
            if (parsedTail && typeof parsedTail === 'object' && !Array.isArray(parsedTail)) {
              tailValid = true;
            }
          }
        } catch {
          /* incomplete or corrupt trailing fragment: ignore on read-only load */
        }
        if (tailValid) {
          if (isMetaRecord(parsedTail)) {
            validateMetaVersion(parsedTail);
            if (typeof parsedTail.maxSeq === 'number' && Number.isInteger(parsedTail.maxSeq)) {
              highWaterSeq = Math.max(highWaterSeq, parsedTail.maxSeq);
            }
          } else {
            const entry = parsedTail as E;
            if (typeof entry.seq === 'number') highWaterSeq = Math.max(highWaterSeq, entry.seq);
            entries.push(entry);
          }
        }
      }
      this._highWaterSeq = Math.max(this._highWaterSeq, highWaterSeq);
      if (cursor) {
        // Note: advance offset only past complete newline-terminated lines so an unrepaired trailing record
        // seen during read-only loadFor() is still repaired and cleanly synced on next exclusive turn.
        cursor.offset = start + end;
        cursor.inode = st.ino;
        cursor.gen = this.rewriteGen;
      }
      return { entries, full: start === 0, highWaterSeq: this._highWaterSeq, exists: true };
    } finally {
      await fh.close();
    }
  }

  /**
   * Must be called under `exclusive()`. If a crash left a trailing fragment without a newline:
   * - valid JSON object -> terminate with `\n` in place so immediately subsequent reads see it
   * - empty/whitespace/invalid/non-object JSON -> truncate the corrupt tail
   *
   * Decoding/parsing is strictly separated from filesystem mutations so I/O failures (e.g. ENOSPC)
   * propagate without truncating a validated trailing record.
   */
  private async repairTrailingLine(): Promise<void> {
    let fh;
    try {
      fh = await open(this.path, 'r+');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    try {
      const st = await fh.stat();
      if (st.size === 0) return;
      const last = Buffer.alloc(1);
      await readFull(fh, last, st.size - 1);
      if (last[0] === 0x0a) return;
      const lastNl = await findLastNewline(fh, st.size);
      const tailStart = lastNl + 1;
      const tailBuf = Buffer.alloc(st.size - tailStart);
      await readFull(fh, tailBuf, tailStart);
      let isValidObject = false;
      try {
        const tail = fatalUtf8.decode(tailBuf);
        if (tail.trim()) {
          const parsed = JSON.parse(tail) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            isValidObject = true;
          }
        }
      } catch {
        isValidObject = false;
      }
      if (isValidObject) {
        await writeFull(fh, Buffer.from('\n'), st.size);
        return;
      }
      await fh.truncate(tailStart);
    } finally {
      await fh.close();
    }
  }

  private async append(entry: E) {
    if (typeof entry.seq === 'number') this._highWaterSeq = Math.max(this._highWaterSeq, entry.seq);
    // Entries hold request and response bodies: keep the file readable by its owner only.
    await appendFile(this.path, JSON.stringify(entry) + '\n', { mode: 0o600 });
  }

  private async rewriteAtomic(entries: E[], highWaterSeq: number): Promise<void> {
    const maxKept = entries.reduce((m, e) => Math.max(m, e.seq), 0);
    const lines: string[] = [];
    if (highWaterSeq > maxKept) {
      lines.push(JSON.stringify({ [META_KEY]: true, formatVersion: JOURNAL_FORMAT_VERSION, maxSeq: highWaterSeq }) + '\n');
    }
    for (const e of entries) lines.push(JSON.stringify(e) + '\n');
    const tmp = `${this.path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(tmp, lines.join(''), { mode: 0o600 });
      await rename(tmp, this.path);
      this.rewriteGen++;
      this._highWaterSeq = Math.max(this._highWaterSeq, highWaterSeq);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  /** Run `fn` as the journal's only writer: first in this process, then across processes through the lock file. */
  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const key = absolutePath(this.path);
    const before = fileQueues.get(key) ?? Promise.resolve();
    let done!: () => void;
    const turn = new Promise<void>((r) => (done = r));
    const queued = before.then(() => turn);
    fileQueues.set(key, queued);
    await before;
    try {
      await mkdir(dirname(this.path), { recursive: true });
      const mine = await this.lock();
      try {
        return await fn();
      } finally {
        heldLocks.delete(this.lockPath);
        try {
          if ((await readFile(this.lockPath, 'utf8')) === mine) await unlink(this.lockPath);
        } catch {
          /* already gone */
        }
      }
    } finally {
      done();
      if (fileQueues.get(key) === queued) fileQueues.delete(key);
    }
  }

  private async tryAcquireLock(mine: string): Promise<boolean> {
    return tryAcquireLockFile(this.lockPath, mine);
  }

  private async lock(): Promise<string> {
    const host = hostname();
    const mine = JSON.stringify({ pid: process.pid, host, at: new Date().toISOString(), nonce: randomUUID().slice(0, 8) } satisfies JournalLock);
    const started = Date.now();
    for (let wait = 2; ; wait = Math.min(wait * 2, 50)) {
      if (await this.tryAcquireLock(mine)) {
        heldLocks.set(this.lockPath, mine);
        if (!exitHookInstalled) {
          exitHookInstalled = true;
          process.once('exit', releaseHeldLocks);
        }
        return mine;
      }
      let raw = '';
      let ageMs = 0;
      try {
        raw = await readFile(this.lockPath, 'utf8');
        ageMs = Date.now() - (await stat(this.lockPath)).mtimeMs;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        /* otherwise treat as not-yet-readable within grace window */
      }
      const { stale, holder } = isLockStale(raw, ageMs, host);
      if (stale && (await reapStaleLock(this.lockPath, raw, host, process.pid))) continue;
      if (Date.now() - started > this.lockTimeoutMs) throw new JournalLockedError(this.path, holder, this.lockTimeoutMs);
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  /**
   * Rewrite the file with only the latest version of each entry (every save appends one), dropping calls that never
   * happened. Atomic (a temporary file renamed over the journal) and safe while others write: it holds the lock, and
   * other stores notice the new file and read it again.
   */
  async compact(): Promise<{ before: number; after: number }> {
    return this.exclusive(async () => {
      await this.validateFileFormat();
      await this.repairTrailingLine();
      const { entries: versions, exists, highWaterSeq } = await this.read(0, undefined, false);
      if (!exists) return { before: 0, after: 0 };
      const entries = liveEntries(versions);
      await this.rewriteAtomic(entries, highWaterSeq);
      return { before: versions.length, after: entries.length };
    });
  }

  /** Atomically reconcile an unresolved (`pending` or `unknown`) entry in this journal. */
  async resolve(seq: number, resolution: ResolutionKind, opts: { note?: string; force?: boolean } = {}): Promise<E> {
    return this.exclusive(async () => {
      await this.validateFileFormat();
      await this.repairTrailingLine();
      const { entries: versions } = await this.read(0, undefined, false);
      const resolved = applyResolution(versions, seq, resolution, opts.note, !!opts.force);
      await this.append(resolved);
      return resolved;
    });
  }

  /** Atomically remove eligible settled entries while preserving unresolved, active, and protected entries. */
  async prune(opts: PruneOptions = {}): Promise<PruneResult> {
    if (opts.dryRun) {
      // Strictly read-only preview: never acquire locks, create directories, or run repairTrailingLine().
      const { entries: versions, exists } = await this.read(0, undefined, true);
      if (!exists) {
        computePrune([], opts); // still validate option arguments
        return { before: 0, after: 0, pruned: 0, kept: 0, protected: 0, prunedSeqs: [] };
      }
      return computePrune(versions, opts).result;
    }
    return this.exclusive(async () => {
      await this.validateFileFormat();
      await this.repairTrailingLine();
      const { entries: versions, exists, highWaterSeq } = await this.read(0, undefined, false);
      if (!exists) {
        computePrune([], opts);
        return { before: 0, after: 0, pruned: 0, kept: 0, protected: 0, prunedSeqs: [] };
      }
      const { kept, result, maxSeq } = computePrune(versions, opts);
      const nextHigh = Math.max(highWaterSeq, maxSeq);
      if (result.pruned > 0 || kept.length !== versions.length) {
        await this.rewriteAtomic(kept, nextHigh);
      }
      return result;
    });
  }
}

async function tryAcquireLockFile(lockPath: string, mine: string): Promise<boolean> {
  const tmp = `${lockPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  let useFallback = false;
  try {
    await writeFile(tmp, mine, { mode: 0o600, flag: 'wx' });
    try {
      await link(tmp, lockPath);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (code && LINK_FALLBACK_CODES.has(code)) useFallback = true;
      else throw err;
    }
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
  if (!useFallback) return false;
  try {
    const fh = await open(lockPath, 'wx', 0o600);
    try {
      await fh.writeFile(mine);
    } finally {
      await fh.close();
    }
    // Revalidate that our lock wasn't reaped while being written in fallback mode.
    try {
      return (await readFile(lockPath, 'utf8')) === mine;
    } catch {
      return false;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

/**
 * Serialize stale-lock removal using monotonic per-stale-lock generation files (`<lockPath>.reap.<hash>.<gen>`).
 * Contenders never unlink-and-recreate a dead reaper file in place; instead they atomically race to create the
 * next generation `<gen + 1>`. Only the sole winner of the newest generation cleans up `<lockPath>` and dead
 * predecessors after verifying `<lockPath>` still matches `expectedRaw`.
 */
async function reapStaleLock(lockPath: string, expectedRaw: string, host: string, pid: number): Promise<boolean> {
  // Respect any live legacy `<lockPath>.reap` lock held by an older writer.
  const legacyReapPath = `${lockPath}.reap`;
  let deadLegacyRaw: string | undefined;
  try {
    const legacyRaw = await readFile(legacyReapPath, 'utf8');
    const legacyAgeMs = Date.now() - (await stat(legacyReapPath)).mtimeMs;
    const legacyHolder = parseLockHolder(legacyRaw);
    const legacyStale = legacyHolder ? legacyHolder.host === host && !isAlive(legacyHolder.pid) : legacyAgeMs > REAP_STALE_MS;
    if (!legacyStale) return false;
    deadLegacyRaw = legacyRaw;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }

  const staleTag = createHash('sha256').update(expectedRaw).digest('hex').slice(0, 16);
  const reapMine = JSON.stringify({ pid, host, at: new Date().toISOString(), nonce: randomUUID().slice(0, 8) } satisfies JournalLock);
  const deadPredecessors: Array<{ path: string; raw: string }> = [];
  let myReapPath: string | undefined;

  for (let gen = 0; gen < MAX_REAP_GENERATIONS; gen++) {
    const candidate = `${lockPath}.reap.${staleTag}.${gen}`;
    if (await tryAcquireLockFile(candidate, reapMine)) {
      myReapPath = candidate;
      break;
    }
    let reapRaw = '';
    let reapAgeMs = 0;
    try {
      reapRaw = await readFile(candidate, 'utf8');
      reapAgeMs = Date.now() - (await stat(candidate)).mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // Another reaper already completed cleanup; let caller retry lock acquisition.
        return false;
      }
      return false;
    }
    const reapHolder = parseLockHolder(reapRaw);
    // Never reclaim a parseable reaper lock solely because of age while its owner is alive.
    const reapStale = reapHolder ? reapHolder.host === host && !isAlive(reapHolder.pid) : reapAgeMs > REAP_STALE_MS;
    if (!reapStale) return false;
    deadPredecessors.push({ path: candidate, raw: reapRaw });
  }
  if (!myReapPath) return false;

  try {
    let currentRaw = '';
    let currentAgeMs = 0;
    try {
      currentRaw = await readFile(lockPath, 'utf8');
      currentAgeMs = Date.now() - (await stat(lockPath)).mtimeMs;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (currentRaw !== expectedRaw) return false;
    if (!isLockStale(currentRaw, currentAgeMs, host).stale) return false;
    await unlink(lockPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    return true;
  } finally {
    // Only the sole live owner of the highest generation cleans up dead predecessors after handling lockPath.
    for (const dead of deadPredecessors) {
      try {
        if ((await readFile(dead.path, 'utf8')) === dead.raw) await unlink(dead.path);
      } catch {
        /* already gone */
      }
    }
    if (deadLegacyRaw !== undefined) {
      try {
        if ((await readFile(legacyReapPath, 'utf8')) === deadLegacyRaw) await unlink(legacyReapPath);
      } catch {
        /* already gone */
      }
    }
    try {
      if ((await readFile(myReapPath, 'utf8')) === reapMine) await unlink(myReapPath);
    } catch {
      /* already gone */
    }
  }
}

export interface OutgoingRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: string | URLSearchParams | FormData;
}

export interface IrreversibleContext {
  /** Set when an identical irreversible call already ran in this journal (or was cut off: `replayOf.outcome === 'unknown'`). */
  replayOf?: JournalEntry;
  /** Set when an identical irreversible call is still running (or awaiting approval) in this client. `at`: when it started. */
  inProgress?: { at: string };
}

export interface ClientOptions {
  spec: ApiSpec;
  baseUrl: string;
  /** Pre-compiled plans; compiled from `spec` when omitted. */
  plans?: InversePlan[];
  /** Static headers, or a function called before every request (e.g. to refresh a token). */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Last chance to change a request before it is sent, e.g. to sign it. */
  beforeRequest?: (req: OutgoingRequest) => void | Promise<void>;
  fetch?: typeof fetch;
  /**
   * Gate for operations that cannot be undone. `false` (default) blocks them;
   * a function lets a human or policy engine approve case by case.
   */
  allowIrreversible?:
    | boolean
    | ((op: Operation, plan: InversePlan, input: CallInput, context: IrreversibleContext) => boolean | Promise<boolean>);
  /** Allow an irreversible call identical to an earlier one when allowIrreversible is `true`. Default false. */
  allowReplays?: boolean;
  /** Where to keep the journal. Use `UndoableClient.open()` to load an existing one. */
  store?: JournalStore;
  /** Session id recorded on entries. Random by default. */
  session?: string;
  /** Re-read state before undoing and refuse if someone changed it. Default true. */
  checkConflicts?: boolean;
  /** Header carrying a stable key on undo requests, so retries are safe. `false` disables. Default "Idempotency-Key". */
  idempotencyHeader?: string | false;
  /** Retries for rate limits (429), timeouts and 5xx on requests that are safe to repeat. Default 2. */
  retries?: number;
  /** Base delay for exponential backoff. Default 250ms. */
  retryDelayMs?: number;
  /** Per-request timeout. Default 30s. */
  timeoutMs?: number;
  /** When compiling plans here: also re-create child collections when undoing a delete. */
  restoreChildren?: boolean;
  /**
   * What the store keeps. 'full' (default): everything, for auditing. 'minimal': only what undo
   * needs (the resolved inverse, conflict-check values, ids, captured children); request and
   * response bodies and the captured state are dropped. The in-memory journal is always full.
   */
  journalDetail?: 'full' | 'minimal';
}

export interface UndoOptions {
  /** Undo even if someone changed the state since (skips the conflict check). */
  force?: boolean;
  /** Undo later entries that depend on this one first. */
  cascade?: boolean;
  /** With cascade, only undo dependents made by this session; dependents from other sessions refuse the undo. */
  cascadeWithin?: string;
  /** Optional abort signal cancelling pre-checks and upstream inverse requests. */
  signal?: AbortSignal;
  /** @internal Set on a cascade's own recursive undos: the top-level call already checked every dependent. */
  dependentsChecked?: boolean;
}

export type UndoPlanStatus =
  | 'ready'
  | 'noop'
  | 'already-undone'
  | 'conflict'
  | 'deferred'
  | 'blocked-by-dependents'
  | 'no-inverse'
  | 'cut-off'
  | 'missing';

export interface UndoPlanStep {
  seq: number;
  operationId: string;
  session?: string;
  status: UndoPlanStatus;
  willRun: boolean;
  inverse: ResolvedRequest | null;
  reason?: string;
  conflicts?: Conflict[];
  dependents?: Array<{ seq: number; operationId: string; session: string }>;
  warnings?: string[];
  cascade?: boolean;
}

export interface UndoPlan {
  steps: UndoPlanStep[];
  ok: boolean;
  ready: number;
  noop: number;
  blocked: number;
}

export type PlanUndoOptions = UndoOptions & { checkConflicts?: boolean };

interface SimulatedWrite {
  seq: number;
  method: HttpMethod;
  path: string;
  pathTemplate?: string;
  query?: Record<string, QueryValue>;
  body: unknown;
  contentType?: string;
  identityParam?: string;
  identityOldValue?: Scalar;
  checkPath?: string;
}

interface CachedGet {
  current?: HttpResult;
  fetchError?: string;
}

interface PlanState {
  steps: UndoPlanStep[];
  willUndoSeqs: Set<number>;
  plannedSeqs: Set<number>;
  simulated: SimulatedWrite[];
  getCache: Map<string, CachedGet>;
}

const BLOCKED_PLAN_STATUSES = new Set<UndoPlanStatus>([
  'conflict',
  'deferred',
  'blocked-by-dependents',
  'no-inverse',
  'cut-off',
  'missing',
]);

function summarizePlan(steps: UndoPlanStep[]): UndoPlan {
  let ready = 0;
  let noop = 0;
  let blocked = 0;
  for (const s of steps) {
    if (s.status === 'ready') ready++;
    else if (s.status === 'noop') noop++;
    else if (BLOCKED_PLAN_STATUSES.has(s.status)) blocked++;
  }
  return { steps, ok: blocked === 0, ready, noop, blocked };
}

/** RFC 7396 JSON Merge Patch recursive overlay using exact JSON member names and whole-document non-object replacement. */
function applyMergePatch(target: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return patch === undefined ? undefined : clone(patch);
  const out: Record<string, unknown> = isPlainObject(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) {
      delete out[k];
    } else if (isPlainObject(v)) {
      const existingVal = Object.prototype.hasOwnProperty.call(out, k) ? out[k] : undefined;
      out[k] = applyMergePatch(existingVal, v);
    } else {
      out[k] = clone(v);
    }
  }
  return out;
}

function applyLoosePatch(base: Record<string, unknown>, patch: Record<string, unknown>, allowNestedEnvelope: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  const nested = allowNestedEnvelope ? envelopeKeys(patch, out) : new Set<string>();
  for (const [k, v] of Object.entries(patch)) {
    const want = looseKey(k);
    const existingKey = Object.keys(out).find((x) => looseKey(x) === want);
    if (nested.has(k) && existingKey !== undefined && isPlainObject(out[existingKey]) && isPlainObject(v)) {
      out[existingKey] = applyLoosePatch(out[existingKey] as Record<string, unknown>, v, true);
    } else {
      if (existingKey !== undefined && existingKey !== k) delete out[existingKey];
      out[k] = clone(v);
    }
  }
  return out;
}

function applyPlanOverlays(fetched: HttpResult, overlays: SimulatedWrite[]): { sim: HttpResult; unsimulatable: number[] } {
  if (!overlays.length) return { sim: fetched, unsimulatable: [] };
  const sim: HttpResult = { status: fetched.status, data: fetched.data === undefined ? undefined : clone(fetched.data), headers: { ...fetched.headers } };
  const unsimulatable: number[] = [];
  for (const ov of overlays) {
    const method = ov.method;
    if (method === 'patch' && /merge-patch/i.test(ov.contentType ?? '') && ov.body !== undefined) {
      sim.data = applyMergePatch(sim.data, ov.body);
    } else if (method === 'patch' && isPlainObject(ov.body) && isPlainObject(sim.data)) {
      sim.data = applyLoosePatch(sim.data, ov.body, true);
    } else if (method === 'put' && isPlainObject(ov.body)) {
      if (sim.status === 404 || sim.status === 410) sim.status = 200;
      sim.data = clone(ov.body);
    } else if (method === 'delete') {
      sim.status = 404;
      sim.data = undefined;
    } else {
      unsimulatable.push(ov.seq);
    }
  }
  return { sim, unsimulatable };
}

/**
 * An HTTP client for an OpenAPI-described API that journals every write
 * together with the request that undoes it.
 */
export class UndoableClient {
  readonly journal: JournalEntry[] = [];
  readonly session: string;
  private readonly ops: Map<string, Operation>;
  private readonly plans: Map<string, InversePlan>;
  private readonly fetchImpl: typeof fetch;
  private readonly store?: JournalStore;
  /** param -> old id -> new id, for resources re-created by undo. */
  private readonly idMap = new Map<string, Map<string, Scalar>>();
  private seq = 0;
  private loading?: Promise<void>;
  /** Irreversible and unknown calls not finished yet (awaiting approval or running), by fingerprint. */
  private readonly inFlight = new Map<string, Array<{ at: string }>>();
  /** Authoritative state of this instance's own in-flight pending entries (kept out of `journal` while pending). */
  private readonly ownPending = new Map<number, JournalEntry | 'void'>();
  /** attemptId for each in-flight pending seq created by this instance. */
  private readonly ownPendingAttempts = new Map<number, string>();
  /** Entries currently being undone by this client, guarded against concurrent undo(seq). */
  private readonly undoing = new Set<number>();

  constructor(private readonly options: ClientOptions) {
    this.ops = new Map(options.spec.operations.map((o) => [o.id, o]));
    const plans = options.plans ?? analyze(options.spec, { restoreChildren: options.restoreChildren }).plans;
    this.plans = new Map(plans.map((p) => [p.operationId, p]));
    this.fetchImpl = options.fetch ?? fetch;
    this.store = options.store;
    this.session = options.session ?? randomUUID().slice(0, 8);
  }

  /** Create a client and load the journal from `options.store`, to resume or undo an earlier session. */
  static async open(options: ClientOptions): Promise<UndoableClient> {
    const client = new UndoableClient(options);
    await client.ready();
    return client;
  }

  /**
   * Load the journal from the store (once). `call` and `undo` wait for it, so a client
   * constructed directly on an existing journal never reuses its sequence numbers.
   */
  ready(): Promise<void> {
    this.loading ??= (async () => {
      let entries: JournalEntry[];
      let highWaterSeq = 0;
      if (this.store?.loadFor) {
        const res = await this.store.loadFor(this);
        entries = liveEntries(res.entries);
        highWaterSeq = res.highWaterSeq;
      } else {
        entries = liveEntries((await this.store?.load()) ?? []);
        highWaterSeq = this.store?.highWaterSeq ?? 0;
      }
      if (entries.some((e) => (e as { kind?: string }).kind === 'tool')) throw new Error('This journal was written by `undogen wrap` (tool calls, not HTTP requests); undo it with `undogen wrap --journal <file> --undo ... -- <server command>`');
      this.seq = Math.max(this.seq, highWaterSeq);
      const known = new Set(this.journal.map((e) => e.seq));
      for (const entry of entries) {
        if (known.has(entry.seq)) continue;
        this.insert(entry);
        this.seq = Math.max(this.seq, entry.seq);
        for (const [param, map] of Object.entries(entry.idMap ?? {})) {
          for (const [oldId, newId] of Object.entries(map)) this.rememberId(param, oldId, newId);
        }
      }
      this.journal.sort((a, b) => a.seq - b.seq);
    })();
    return this.loading;
  }

  planFor(operationId: string): InversePlan | undefined {
    return this.plans.get(operationId);
  }

  operation(operationId: string): Operation | undefined {
    return this.ops.get(operationId);
  }

  /** Call an operation by operationId. Writes are journaled with their inverse. */
  async call(operationId: string, input: CallInput = {}): Promise<HttpResult & { entry?: JournalEntry }> {
    const op = this.ops.get(operationId);
    if (!op) throw new Error(`Unknown operation: ${operationId}`);
    const signal = input.signal ?? activeRequestSignal.getStore();
    if (signal?.aborted) throw abortError(signal);
    await this.ready();
    if (signal?.aborted) throw abortError(signal);
    const callInput = signal && input.signal !== signal ? { ...input, signal } : input;
    const params = callInput.params ?? {};

    if (op.method === 'get') {
      return this.request(op.method, fillPath(op.path, params), { query: callInput.query, headers: callInput.headers, signal });
    }

    const plan = this.plans.get(operationId);
    if (!plan) throw new Error(`No undo plan for ${operationId}`);

    if (plan.reversibility !== 'irreversible' && plan.reversibility !== 'unknown') return this.perform(op, plan, callInput);

    const gate = this.options.allowIrreversible ?? false;
    if (typeof gate !== 'function' && !gate) throw new IrreversibleOperationError(operationId, plan);

    const fingerprint = fingerprintOf(operationId, input);
    const legacy = legacyFingerprintsOf(operationId, input);
    const candidateFingerprints = new Set([fingerprint, ...legacy.fingerprints]);
    const inProgress = this.inFlight.get(fingerprint)?.[0];
    // Registered before approval, so two identical calls waiting on a human see each other.
    const mark = { at: new Date().toISOString() };
    this.inFlight.set(fingerprint, [...(this.inFlight.get(fingerprint) ?? []), mark]);
    const attemptId = randomUUID();
    const pendingOwner = { attemptId, pid: process.pid, host: hostname(), session: this.session, runtimeId: RUNTIME_INSTANCE_ID };
    registerLivePendingAttempt(attemptId);
    const slot: WriteAhead = { seq: 0, settled: false, sent: false, attemptId };
    try {
      // Look for an earlier identical call and journal this one as pending in the same turn, before asking anyone:
      // another process making the same call at the same moment then sees it, and a crash mid-call leaves a trace.
      const replayOf = await this.exclusive(async (append) => {
        const matches = this.journal.filter((e) =>
          this.matchesFingerprint(e, fingerprint, candidateFingerprints, {
            ambiguous: legacy.ambiguous,
            operationId,
            params,
            query: input.query ?? {},
          }),
        );
        // Explicitly prioritize live pending entries, then uncertain outcomes, then completed history.
        const earlier =
          matches.find((e) => e.outcome === 'pending') ??
          matches.find((e) => e.outcome === 'unknown') ??
          matches[0];
        const nextSeq = ++this.seq;
        const pendingEntry = this.unfinishedEntry(
          op,
          plan,
          input,
          fingerprint,
          nextSeq,
          'pending',
          'it was started but no result was recorded (still running, or its process stopped)',
          pendingOwner,
        );
        await append(pendingEntry);
        slot.seq = nextSeq;
        slot.pending = pendingEntry;
        this.ownPending.set(nextSeq, clone(pendingEntry));
        this.ownPendingAttempts.set(nextSeq, attemptId);
        return earlier;
      });
      if (signal?.aborted) throw abortError(signal);
      const context: IrreversibleContext = { replayOf, ...(inProgress ? { inProgress: { at: inProgress.at } } : {}) };
      const approved = typeof gate === 'function' ? await gate(op, plan, callInput, context) : gate;
      if (signal?.aborted) throw abortError(signal);
      if (!approved) throw new IrreversibleOperationError(operationId, plan);
      if (typeof gate !== 'function' && !this.options.allowReplays) {
        if (inProgress) throw new ReplayInProgressError(operationId, plan, inProgress.at);
        if (replayOf) throw new ReplayBlockedError(operationId, plan, replayOf);
      }
      // Fast-fail before capture/prep hooks if our pending entry was already resolved during approval.
      await this.checkPendingOwned(slot);
      return await this.perform(op, plan, callInput, fingerprint, slot);
    } catch (err) {
      if (slot.pending && !slot.settled) {
        // Sent, then something failed: it may have happened. Never sent (refused, or a read before it failed): void.
        if (slot.sent) await this.recordUnfinished(slot, `the call did not finish (${(err as Error).message})`);
        else await this.voidPending(slot);
      }
      throw err;
    } finally {
      unregisterLivePendingAttempt(attemptId);
      if (slot.seq > 0) {
        this.ownPending.delete(slot.seq);
        this.ownPendingAttempts.delete(slot.seq);
      }
      // By now a call that happened (or may have) is in the journal; one that failed or was refused left nothing to repeat.
      const rest = this.inFlight.get(fingerprint)!.filter((m) => m !== mark);
      if (rest.length) this.inFlight.set(fingerprint, rest);
      else this.inFlight.delete(fingerprint);
    }
  }

  private matchesFingerprint(
    entry: JournalEntry,
    canonicalFp: string,
    candidateFps: Set<string>,
    ctx?: { ambiguous: boolean; operationId: string; params: Record<string, Scalar>; query: Record<string, QueryValue> },
  ): boolean {
    if (entry.fingerprint === undefined) return false;
    if (candidateFps.has(entry.fingerprint)) return true;
    // Re-canonicalize full pre-v2 entries from stored request data (handles cross-runtime float/UTF-16/numeric-key upgrades).
    if (entry.fingerprintVersion !== 2 && entry.request) {
      const reqParams = entry.request.params ?? {};
      const reqQuery = entry.request.query ?? {};
      const reqBody = entry.request.body;
      const bodylessFps = new Set([
        fingerprintOf(entry.operationId, { params: reqParams, query: reqQuery, body: undefined }),
        ...legacyFingerprintsOf(entry.operationId, { params: reqParams, query: reqQuery, body: undefined }).fingerprints,
      ]);
      if (reqBody !== undefined && reqBody !== null) {
        const derived = fingerprintOf(entry.operationId, { params: reqParams, query: reqQuery, body: reqBody });
        if (derived === canonicalFp) return true;
      } else if (bodylessFps.has(entry.fingerprint)) {
        // Confirmed bodyless legacy entry: match only if canonical fingerprint also matches bodyless.
        const derived = fingerprintOf(entry.operationId, { params: reqParams, query: reqQuery, body: undefined });
        if (derived === canonicalFp) return true;
      } else if (
        ctx?.ambiguous &&
        entry.operationId === ctx.operationId &&
        stableStringify(reqParams) === stableStringify(ctx.params) &&
        stableStringify(reqQuery) === stableStringify(ctx.query)
      ) {
        // Stripped legacy minimal entry (body removed so canonical re-derivation is impossible) AND the current
        // payload exceeds exact legacy enumeration: fail closed into replay approval rather than silently duplicating.
        return true;
      }
    }
    return false;
  }

  /** Return the authoritative version of an in-flight pending entry under `exclusive()`. */
  private async authoritativePending(seq: number): Promise<JournalEntry | undefined> {
    if (this.store && !this.store.update && !this.store.updateFor) {
      const persisted = liveEntries(await this.store.load()).find((e) => e.seq === seq);
      return persisted;
    }
    const own = this.ownPending.get(seq);
    if (own === 'void') return undefined;
    if (own) return own;
    return this.journal.find((e) => e.seq === seq);
  }

  private isPendingOwnedBy(current: JournalEntry | undefined, slot: WriteAhead): boolean {
    return (
      !!current &&
      !!slot.pending &&
      matchesEntryIdentity(current, slot.pending) &&
      current.outcome === 'pending' &&
      current.pendingOwner?.attemptId === slot.attemptId &&
      !current.resolution
    );
  }

  /** Fast check after approval (before capture/hooks) that our pending entry is still owned by us. */
  private async checkPendingOwned(slot: WriteAhead): Promise<void> {
    if (!slot.pending) return;
    await this.exclusive(async () => {
      const current = await this.authoritativePending(slot.pending!.seq);
      if (!current || !this.isPendingOwnedBy(current, slot)) {
        slot.settled = true;
        const detail = current?.resolution ? ` (${current.resolution.as})` : '';
        throw new UndoError(
          `Refusing to send #${slot.pending!.seq} (${slot.pending!.operationId}): its pending entry was manually resolved${detail} before sending`,
          current ?? slot.pending!,
        );
      }
    });
  }

  /**
   * Persist the explicit `pending -> sending` transition immediately before transmission (and revalidate
   * authoritative ownership immediately before EVERY retry attempt). Refuses to transmit if ownership was lost.
   */
  private async beginSending(slot: WriteAhead, signal?: AbortSignal): Promise<void> {
    if (!slot.pending || !slot.attemptId) return;
    const seq = slot.pending.seq;
    await this.exclusive(async (append) => {
      if (signal?.aborted) throw abortError(signal);
      const current = await this.authoritativePending(seq);
      if (!current || !this.isPendingOwnedBy(current, slot)) {
        slot.settled = true;
        const detail = current?.resolution ? ` (${current.resolution.as})` : '';
        throw new UndoError(
          `Refusing to send #${seq} (${slot.pending!.operationId}): its pending entry was manually resolved${detail} before sending`,
          current ?? slot.pending!,
        );
      }
      if (!current.pendingOwner?.sending) {
        const sendingEntry = clone(current);
        sendingEntry.pendingOwner = { ...sendingEntry.pendingOwner!, sending: true, sendingAt: new Date().toISOString() };
        await append(sendingEntry);
        this.ownPending.set(seq, sendingEntry);
        slot.pending = sendingEntry;
      } else {
        slot.pending = current;
      }
      slot.sent = true;
    });
  }

  /** Conditionally void a pending entry without overwriting an operator's manual resolution. */
  private async voidPending(slot: WriteAhead): Promise<void> {
    if (!slot.pending) return;
    const seq = slot.pending.seq;
    await this.exclusive(async (append) => {
      const current = await this.authoritativePending(seq);
      if (!current || !this.isPendingOwnedBy(current, slot)) {
        slot.settled = true;
        return;
      }
      const voided: JournalEntry = { ...clone(current), outcome: 'void' };
      delete voided.pendingOwner;
      await append(voided);
      this.ownPending.delete(seq);
      this.ownPendingAttempts.delete(seq);
      const idx = this.journal.findIndex((e) => e.seq === seq);
      if (idx >= 0) this.journal.splice(idx, 1);
      slot.settled = true;
    });
  }

  /** Conditionally settle a pending slot ONLY when this attempt still owns the pending record. */
  private async settleSlot(slot: WriteAhead, entry: JournalEntry): Promise<JournalEntry | undefined> {
    const seq = entry.seq;
    let saved: JournalEntry | undefined = entry;
    await this.exclusive(async (append) => {
      const current = await this.authoritativePending(seq);
      if (!current || !this.isPendingOwnedBy(current, slot)) {
        // Entry was manually resolved (void, confirmed, or undone) or superseded while in flight:
        // preserve the operator's decision strictly without appending a stale overwrite.
        slot.settled = true;
        saved = current;
        return;
      }
      const toSave = clone(entry);
      delete toSave.pendingOwner;
      await append(toSave);
      this.ownPending.delete(seq);
      this.ownPendingAttempts.delete(seq);
      this.insert(toSave);
      slot.settled = true;
      saved = toSave;
    });
    return saved;
  }

  /** Make an approved write and journal it with its inverse. */
  private async perform(op: Operation, plan: InversePlan, input: CallInput, fingerprint?: string, slot?: WriteAhead): Promise<HttpResult & { entry?: JournalEntry }> {
    const operationId = op.id;
    const params = input.params ?? {};
    const signal = input.signal;
    if (signal?.aborted) throw abortError(signal);
    const pre: Sources = { params, query: input.query ?? {}, request: input.body };

    // Capture state before the write.
    let before: unknown;
    let captured = false;
    let children: CapturedChildren[] | undefined;
    if (plan.capture) {
      const snap = await this.request('get', resolvePath(plan.capture, pre), { query: resolveQuery(plan.capture, pre), signal });
      if (snap.status === 404 || snap.status === 410) before = null;
      else if (snap.status < 300) before = snap.data ?? {};
      else throw new Error(`Capture before ${operationId} failed: HTTP ${snap.status}`);
      captured = true;
      if (before !== null && plan.children?.length) children = await this.captureChildren(plan.children, params, signal);
    }

    // Paired actions and toggles: read the state first, so we know what the call changed.
    let diffBefore: HttpResult | undefined;
    if (plan.checkMode && plan.check && this.options.checkConflicts !== false) {
      if (signal?.aborted) throw abortError(signal);
      try {
        diffBefore = await this.request('get', resolvePath(plan.check, pre), { query: resolveQuery(plan.check, pre), signal });
      } catch (err) {
        if (signal?.aborted) throw err;
        /* no check possible */
      }
    }

    const path = fillPath(op.path, params);
    const safeOpPath = redactPathForDisplay(path, op.path, params);
    let response: HttpResult;
    try {
      response = await this.request(op.method, path, {
        query: input.query,
        headers: input.headers,
        body: input.body,
        contentType: op.requestContentType,
        signal,
        safePath: safeOpPath,
        beforeSend: slot ? () => this.beginSending(slot, signal) : undefined,
      });
    } catch (err) {
      // If ownership was revoked before a retry (`slot.settled`), do NOT overwrite operator resolution or wrap as cut-off.
      if (slot?.sent && !slot.settled) {
        throw new RequestCutOffError(await this.recordUnfinished(slot, `the request did not finish (${(err as Error).message})`), err as Error);
      }
      throw err;
    }
    if (slot && (response.status === 502 || response.status === 504)) {
      // A gateway gave up waiting for the API, which may still have acted: guard it like a request that didn't finish.
      return { ...response, entry: await this.recordUnfinished(slot, `the request did not finish (HTTP ${response.status} from a gateway)`, response) };
    }
    if (response.status >= 400) {
      // Nothing happened, nothing to undo.
      if (slot?.pending) await this.voidPending(slot);
      return response;
    }

    const sources: Sources = { ...pre, response: response.data, responseHeaders: response.headers, before };
    const template = captured && before === null && plan.inverseIfMissing ? plan.inverseIfMissing : plan.inverse;
    let inverse: ResolvedRequest | null = null;
    let inverseError: string | undefined;
    if (template) {
      try {
        inverse = this.resolveRequest(template, sources);
      } catch (err) {
        inverseError = (err as Error).message;
      }
    } else if (plan.strategy !== 'no-side-effects') {
      inverseError = 'No inverse for this operation';
    }

    const entry: JournalEntry = {
      seq: slot?.seq ?? 0, // numbered below, as it is journaled
      entryId: slot?.pending?.entryId ?? randomUUID(),
      session: this.session,
      at: new Date().toISOString(),
      operationId,
      request: { operationId, method: op.method, path, pathTemplate: op.path, params: { ...params }, query: input.query, body: input.body, contentType: op.requestContentType },
      response,
      before: captured ? before : undefined,
      children,
      plan: { reversibility: plan.reversibility, strategy: plan.strategy, confidence: plan.confidence },
      inverse,
      inverseError,
      fingerprint,
      ...(fingerprint ? { fingerprintVersion: 2 } : {}),
      identity: plan.identity,
      status: 'active',
      undone: false,
    };
    if (inverse && plan.check && diffBefore && isMeaningfulDiffStatus(diffBefore.status)) {
      try {
        const checkPath = resolvePath(plan.check, sources);
        const after = await this.request('get', checkPath, { query: resolveQuery(plan.check, sources) });
        if (isMeaningfulDiffStatus(after.status)) {
          const changed = changedState(diffBefore, after);
          if (Object.keys(changed).length) {
            entry.check = { pathTemplate: plan.check.path, params: resolveParams(plan.check, sources), query: resolveQuery(plan.check, sources), expected: changed, mode: 'diff' };
          } else if (plan.checkMode === 'diff-exact') {
            entry.noop = true;
          }
        }
      } catch {
        /* no check possible; undo proceeds unchecked */
      }
    } else if (inverse && plan.check && !plan.checkMode && this.options.checkConflicts !== false) {
      try {
        entry.check = {
          pathTemplate: plan.check.path,
          params: resolveParams(plan.check, sources),
          query: resolveQuery(plan.check, sources),
          expected: expectedState(input.body, response.data, inverse.method === 'delete' || plan.strategy === 'soft-delete'),
        };
      } catch {
        /* no check possible; undo proceeds unchecked */
      }
    }
    if (inverse && template && (inverse.method === 'delete' || plan.strategy === 'soft-delete')) {
      const createdBy = createdBinding(template);
      if (createdBy && inverse.params?.[createdBy[0]] !== undefined) {
        entry.created = { param: createdBy[0], value: inverse.params[createdBy[0]]!, ...(createdBy[1].from === 'request' ? { chosen: true } : {}) };
      }
    }
    let savedEntry: JournalEntry | undefined = entry;
    if (slot) {
      // Replaces the pending entry written before the call ONLY if ownership was not manually resolved while in flight.
      savedEntry = await this.settleSlot(slot, entry);
    } else {
      await this.exclusive(async (append) => {
        const nextSeq = ++this.seq;
        entry.seq = nextSeq;
        await append(entry);
        this.insert(entry);
      });
    }
    return { ...response, entry: savedEntry };
  }

  /** The journal entry of an irreversible or unknown call with no normal result (yet). */
  private unfinishedEntry(
    op: Operation,
    plan: InversePlan,
    input: CallInput,
    fingerprint: string,
    seq: number,
    outcome: 'pending' | 'unknown',
    why: string,
    pendingOwner?: { attemptId: string; pid: number; host: string; session: string; runtimeId?: string },
  ): JournalEntry {
    return {
      seq,
      entryId: randomUUID(),
      session: this.session,
      at: new Date().toISOString(),
      operationId: op.id,
      request: { operationId: op.id, method: op.method, path: safeFillPath(op.path, input.params ?? {}), pathTemplate: op.path, params: { ...(input.params ?? {}) }, query: input.query, body: input.body, contentType: op.requestContentType },
      response: { status: 0, data: undefined, headers: {} }, // 0: no response arrived
      plan: { reversibility: plan.reversibility, strategy: plan.strategy, confidence: plan.confidence },
      inverse: null,
      inverseError: `${why}, so whether it happened is unknown`,
      fingerprint,
      fingerprintVersion: 2,
      outcome,
      ...(pendingOwner ? { pendingOwner } : {}),
      status: 'active',
      undone: false,
    };
  }

  /** The call was sent but didn't finish: it may or may not have happened. Replaces its pending entry if still owned. */
  private async recordUnfinished(slot: WriteAhead, why: string, response?: HttpResult): Promise<JournalEntry> {
    const entry: JournalEntry = {
      ...slot.pending!,
      at: new Date().toISOString(),
      outcome: 'unknown',
      inverseError: `${why}, so whether it happened is unknown`,
      ...(response ? { response } : {}),
    };
    delete entry.pendingOwner;
    return (await this.settleSlot(slot, entry)) ?? entry;
  }

  /** Add or replace an entry in seq order (syncing in place after commit when entryId matches so caller references stay current). */
  private insert(entry: JournalEntry) {
    const existing = this.journal.findIndex((e) => e.seq === entry.seq);
    if (existing >= 0) {
      const cur = this.journal[existing]!;
      if (!cur.entryId || !entry.entryId || cur.entryId === entry.entryId) {
        syncEntryInPlace(cur as unknown as Record<string, unknown>, entry as unknown as Record<string, unknown>);
      } else {
        this.journal[existing] = entry;
      }
    } else {
      let i = this.journal.length;
      while (i > 0 && this.journal[i - 1]!.seq > entry.seq) i--;
      this.journal.splice(i, 0, entry);
    }
    for (const [param, map] of Object.entries(entry.idMap ?? {})) {
      for (const [oldId, newId] of Object.entries(map)) this.rememberId(param, oldId, newId);
    }
  }

  /** Rebuild `this.idMap` strictly from authoritative committed journal entries (discards any superseded/pruned entries). */
  private rebuildIdMap(): void {
    this.idMap.clear();
    for (const e of this.journal) {
      for (const [param, map] of Object.entries(e.idMap ?? {})) {
        for (const [oldId, newId] of Object.entries(map)) this.rememberId(param, oldId, newId);
      }
    }
  }

  /** Strictly read-only journal sync (for dry-run previews; never opens files for write, locks, or repairs). */
  private async refreshReadOnly(): Promise<void> {
    await this.ready();
    if (!this.store) return;
    const entries = liveEntries(await this.store.load());
    this.merge(entries, { full: true, highWaterSeq: this.store.highWaterSeq });
  }

  /** Bring in what other writers of the journal added since it was last read. */
  async refresh(): Promise<void> {
    await this.ready();
    if (this.store?.updateFor) {
      await this.store.updateFor(this, async (newer, _append, meta) => this.merge(newer, meta));
    } else if (this.store?.update) {
      await this.store.update(async (newer, _append, meta) => this.merge(newer, meta));
    } else if (this.store) {
      const entries = liveEntries(await this.store.load());
      this.merge(entries, { full: true, highWaterSeq: this.store.highWaterSeq });
    }
  }

  /** Run `fn` as the journal's only writer, after merging what other writers added; `append` saves in the same turn. */
  private async exclusive<T>(fn: (append: (entry: JournalEntry) => Promise<void>) => Promise<T>): Promise<T> {
    if (this.store?.updateFor) {
      return this.store.updateFor(this, (newer, append, meta) => {
        this.merge(newer, meta);
        return fn((e) => append(this.stored(e)));
      });
    }
    if (!this.store?.update) return fn((e) => this.persist(e));
    return this.store.update((newer, append, meta) => {
      this.merge(newer, meta);
      return fn((e) => append(this.stored(e)));
    });
  }

  /**
   * Merge latest versions from the store (including external updates to this session's entries and active
   * undo claims). Because in-progress undos work on isolated clones, `this.journal` always reflects the
   * authoritative store snapshot.
   */
  private merge(newer: JournalEntry[], meta?: JournalUpdateMeta) {
    if (meta?.highWaterSeq !== undefined) this.seq = Math.max(this.seq, meta.highWaterSeq);
    const latest = new Map<number, JournalEntry>();
    for (const e of newer) {
      if (isMetaRecord(e)) continue;
      this.seq = Math.max(this.seq, e.seq);
      if ((e as { kind?: string }).kind === 'tool') continue;
      latest.set(e.seq, e);
    }
    if (meta?.full) {
      for (const seq of this.ownPendingAttempts.keys()) {
        if (!latest.has(seq) || latest.get(seq)?.outcome === 'void') {
          this.ownPending.set(seq, 'void');
        }
      }
      for (let i = this.journal.length - 1; i >= 0; i--) {
        const cur = this.journal[i]!;
        const next = latest.get(cur.seq);
        if (!next || next.outcome === 'void') this.journal.splice(i, 1);
      }
    }
    let added = false;
    for (const e of latest.values()) {
      const ownAttempt = this.ownPendingAttempts.get(e.seq);
      if (ownAttempt !== undefined) {
        if (e.outcome === 'void') {
          this.ownPending.set(e.seq, 'void');
          const idx = this.journal.findIndex((x) => x.seq === e.seq);
          if (idx >= 0) this.journal.splice(idx, 1);
          continue;
        }
        if (e.outcome === 'pending' && e.pendingOwner?.attemptId === ownAttempt && !e.resolution) {
          this.ownPending.set(e.seq, e);
          continue;
        }
        // Externally resolved (confirmed/undone) or superseded: record in both ownPending and journal!
        this.ownPending.set(e.seq, e);
      }
      const i = this.journal.findIndex((x) => x.seq === e.seq);
      if (e.outcome === 'void') {
        if (i >= 0) this.journal.splice(i, 1);
        continue;
      }
      if (i >= 0) {
        const existing = this.journal[i]!;
        if (existing.session === this.session && stableStringify(clone(this.stored(existing))) === stableStringify(e)) continue;
        this.insert(e);
      } else {
        this.journal.push(e);
        added = true;
      }
      for (const [param, map] of Object.entries(e.idMap ?? {})) {
        for (const [oldId, newId] of Object.entries(map)) this.rememberId(param, oldId, newId);
      }
    }
    if (added) this.journal.sort((a, b) => a.seq - b.seq);
    if (meta?.full) this.rebuildIdMap();
  }

  /**
   * Later entries (not yet undone) that use the resource `entry` created. Entries that
   * can never be undone (irreversible calls, no inverse) don't count: undoing them first
   * is impossible, so they must not block the rest of a rollback.
   */
  dependentsOf(entry: JournalEntry): JournalEntry[] {
    if (!entry.created || entry.created.value === undefined || entry.created.value === null) return [];
    const { param, value } = entry.created;
    const ids = new Set([String(value), String(this.remapId(param, value))]);
    // In the body too (POST /comments { todoId }), but only for ids that can't be mistaken for small numbers,
    // and not for names the caller chose ("test", "prod"): those turn up in unrelated bodies.
    // A chosen name only counts in bodies when it looks like an id (PROJ-8f3a2c), not a word.
    const bodyIds = [...ids].filter((id) => (entry.created!.chosen ? idLike(id) : id.length >= 4));
    return this.journal.filter(
      (e) =>
        e.seq > entry.seq &&
        e.status !== 'undone' &&
        e.plan.strategy !== 'no-side-effects' &&
        e.inverse !== null &&
        ((e.request.params?.[param] !== undefined && e.request.params[param] !== null && ids.has(String(e.request.params[param]))) ||
          (bodyIds.length > 0 && bodyMentions(e.request.body, bodyIds)) ||
          (bodyIds.length > 0 && !!e.request.bodyRefs?.length && bodyIds.some((id) => e.request.bodyRefs!.includes(refHash(id, e.session))))),
    );
  }

  /** Every later entry that depends on this one, directly or through others (what a cascade would undo). */
  allDependentsOf(entry: JournalEntry): JournalEntry[] {
    const seen = new Map<number, JournalEntry>();
    const queue = this.dependentsOf(entry);
    while (queue.length) {
      const d = queue.shift()!;
      if (seen.has(d.seq)) continue;
      seen.set(d.seq, d);
      queue.push(...this.dependentsOf(d));
    }
    return [...seen.values()].sort((a, b) => a.seq - b.seq);
  }

  /** Undo one entry (or seq). Default: the most recent entry not yet undone. */
  async undo(entryOrSeq?: JournalEntry | number, opts: UndoOptions = {}): Promise<HttpResult> {
    const signal = opts.signal ?? activeRequestSignal.getStore();
    if (signal?.aborted) throw abortError(signal);
    const undoOpts = signal && opts.signal !== signal ? { ...opts, signal } : opts;
    // Other writers' later entries can depend on this one: see them first.
    if (!undoOpts.dependentsChecked) await this.refresh();
    else await this.ready();
    if (signal?.aborted) throw abortError(signal);
    // By default this session's latest write: other writers of a shared journal may have written since. A client that
    // wrote nothing (opened to undo an earlier run) takes the journal's latest.
    const latestDefault = this.journal.some((e) => e.session === this.session)
      ? [...this.journal].reverse().find((e) => e.session === this.session && e.status !== 'undone')
      : [...this.journal].reverse().find((e) => e.status !== 'undone');
    const requestedSeq =
      typeof entryOrSeq === 'number' ? entryOrSeq : entryOrSeq ? entryOrSeq.seq : latestDefault?.seq;
    if (requestedSeq === undefined) throw new Error('Nothing to undo');
    const initialTarget = this.journal.find((e) => e.seq === requestedSeq);
    if (!initialTarget) throw new Error(`No journal entry #${requestedSeq}`);
    if (typeof entryOrSeq === 'object' && entryOrSeq !== null && !matchesEntryIdentity(initialTarget, entryOrSeq)) {
      throw new UndoError(`Stale entry reference for #${requestedSeq} (entry was replaced or pruned)`, initialTarget);
    }
    if (initialTarget.status === 'undone') throw new UndoError(`Entry #${initialTarget.seq} is already undone`, initialTarget);
    if (this.undoing.has(initialTarget.seq)) throw new UndoError(`Entry #${initialTarget.seq} is already being undone`, initialTarget);

    // Atomically verify latest state, check dependents/inverse, and persist a cross-process undo claim under lock.
    // All local claim state (undoing, liveUndoAttempts) is acquired inside try/finally so failed persistence never leaks.
    const attemptId = randomUUID();
    const claim = {
      attemptId,
      session: this.session,
      pid: process.pid,
      host: hostname(),
      at: new Date().toISOString(),
      runtimeId: RUNTIME_INSTANCE_ID,
    };
    let target: JournalEntry | undefined;
    let claimedSeq: number | undefined;
    let dependents: JournalEntry[] = [];
    let undoSent = false;
    let settledUndo = false;
    let claimLost = false;
    try {
      await this.exclusive(async (append) => {
        const latest = this.journal.find((e) => e.seq === requestedSeq);
        if (!latest) throw new Error(`No journal entry #${requestedSeq}`);
        if (typeof entryOrSeq === 'object' && entryOrSeq !== null && !matchesEntryIdentity(latest, entryOrSeq)) {
          throw new UndoError(`Stale entry reference for #${requestedSeq} (entry was replaced or pruned)`, latest);
        }
        if (latest.status === 'undone') throw new UndoError(`Entry #${latest.seq} is already undone`, latest);
        if (this.undoing.has(latest.seq)) throw new UndoError(`Entry #${latest.seq} is already being undone`, latest);
        if (latest.undoClaim) {
          if (isOwnerAlive(latest.undoClaim, liveUndoAttempts)) {
            throw new UndoError(`Entry #${latest.seq} is already being undone`, latest);
          }
          if (!opts.force) {
            throw new UndoError(
              `Entry #${latest.seq} (${latest.operationId}) has an interrupted undo attempt from pid ${latest.undoClaim.pid} on ${latest.undoClaim.host}; verify upstream state and retry with { force: true }`,
              latest,
            );
          }
        }
        // Always revalidate session scope on EVERY claim (top-level and recursive) because newer
        // cross-session dependents may have been merged since the top-level graph traversal.
        if (opts.cascadeWithin !== undefined && opts.dependentsChecked && latest.session !== opts.cascadeWithin) {
          throw new DependencyError(latest, [latest], [], true);
        }
        dependents = this.dependentsOf(latest);
        if (dependents.length) {
          const others =
            opts.cascadeWithin !== undefined ? this.allDependentsOf(latest).filter((d) => d.session !== opts.cascadeWithin) : [];
          if (!opts.cascade) throw new DependencyError(latest, dependents, others);
          if (others.length) throw new DependencyError(latest, others, [], true);
        }
        if (!latest.inverse && latest.plan.strategy !== 'no-side-effects' && !latest.noop) {
          const failedCopy = clone(latest);
          failedCopy.undoError = `cannot be undone: ${latest.inverseError}`;
          failedCopy.status = 'failed';
          await append(failedCopy);
          this.insert(failedCopy);
          throw new UndoError(`Entry #${failedCopy.seq} (${failedCopy.operationId}) cannot be undone: ${failedCopy.inverseError}`, failedCopy);
        }
        const claimedCopy = clone(latest);
        claimedCopy.undoClaim = claim;
        this.undoing.add(claimedCopy.seq);
        claimedSeq = claimedCopy.seq;
        registerLiveUndoAttempt(attemptId);
        await append(claimedCopy);
        this.insert(claimedCopy);
        // Keep a cloned working copy isolated from `this.journal` so merges stay authoritative.
        target = clone(claimedCopy);
      });

      const work = target!;
      // Undo what depends on this entry first: its own conflict check then compares against the state those writes
      // were undone to (a create edited later in the same session is cascaded back, not refused as changed). An error
      // after that leaves the dependents undone; every such error says which.
      const cascaded: JournalEntry[] = [];
      let pendingDeps = dependents;
      while (pendingDeps.length) {
        for (const d of [...pendingDeps].reverse()) {
          const curDep = this.journal.find((e) => e.seq === d.seq);
          if (curDep && curDep.status !== 'undone') await this.undo(curDep, { ...opts, dependentsChecked: true });
          const afterDep = this.journal.find((e) => e.seq === d.seq);
          if (afterDep?.status === 'undone' && !cascaded.some((x) => x.seq === afterDep.seq)) cascaded.push(afterDep);
        }
        // Re-refresh and re-check dependents of `work` in case another session wrote a new dependent while cascading.
        await this.refresh();
        pendingDeps = this.dependentsOf(work);
        if (pendingDeps.length) {
          const others =
            opts.cascadeWithin !== undefined ? this.allDependentsOf(work).filter((d) => d.session !== opts.cascadeWithin) : [];
          if (!opts.cascade) throw new DependencyError(work, pendingDeps, others);
          if (others.length) throw new DependencyError(work, others, [], true);
        }
      }
      const alsoUndone = cascaded.length ? ` The writes that depended on it were already undone: ${cascaded.map((d) => `#${d.seq} ${d.operationId}`).join(', ')}.` : '';

      if (opts.signal?.aborted) throw abortError(opts.signal);

      if (!work.inverse && work.plan.strategy === 'no-side-effects') {
        const res = await this.finish(work, { status: 204, data: undefined, headers: {} }, attemptId);
        settledUndo = true;
        return res;
      }
      if (work.noop) {
        work.undoWarnings = [...(work.undoWarnings ?? []), 'the call changed nothing, so there was nothing to undo'];
        const res = await this.finish(work, { status: 204, data: undefined, headers: {} }, attemptId);
        settledUndo = true;
        return res;
      }
      if (!work.inverse) {
        work.undoError = `cannot be undone: ${work.inverseError}`;
        work.status = 'failed';
        delete work.undoClaim;
        await this.settleUndo(work, attemptId, true);
        settledUndo = true;
        throw new UndoError(`Entry #${work.seq} (${work.operationId}) cannot be undone: ${work.inverseError}`, work);
      }

      const inverse = this.remapRequest(work.inverse);
      const headers: Record<string, string> = {};

      // Refuse to overwrite someone else's change.
      if (work.check && !opts.force && this.options.checkConflicts !== false) {
        const remappedCheckParams = this.remapParams(work.check.params);
        const checkPath = fillPath(work.check.pathTemplate, remappedCheckParams);
        const safeCheckPath = redactPathForDisplay(checkPath, work.check.pathTemplate, remappedCheckParams);
        const current = await this.request('get', checkPath, { query: work.check.query, signal: opts.signal, safePath: safeCheckPath });
        if (work.check.mode === 'diff') {
          const expectsStatus = Object.prototype.hasOwnProperty.call(work.check.expected, '(status)');
          if (!isMeaningfulDiffStatus(current.status) || (!expectsStatus && current.status >= 300)) {
            throw new UndoError(
              `Undo of #${work.seq}: could not read current state (GET ${safeCheckPath} -> HTTP ${current.status})${alsoUndone && `.${alsoUndone}`}`,
              work,
              current,
            );
          }
          // Paired action / toggle: the fields (or status) the call changed must still be as it left them.
          const conflicts = compareExpected(work.check.expected, stateOf(current), '', work.session);
          if (conflicts.length) {
            settledUndo = true;
            return await this.conflict(work, conflicts, current, cascaded, attemptId);
          }
        } else {
          if (current.status === 404 || current.status === 410) {
            if (inverse.method === 'delete') {
              work.undoWarnings = [...(work.undoWarnings ?? []), 'the resource was already gone'];
              const res = await this.finish(work, current, attemptId);
              settledUndo = true;
              return res;
            }
            settledUndo = true;
            return await this.conflict(work, [{ field: '(resource)', expected: 'exists', actual: `HTTP ${current.status}` }], current, cascaded, attemptId);
          }
          if (current.status >= 300) {
            throw new UndoError(
              `Undo of #${work.seq}: could not read current state (GET ${safeCheckPath} -> HTTP ${current.status})${alsoUndone && `.${alsoUndone}`}`,
              work,
              current,
            );
          }
          const conflicts = compareExpected(work.check.expected, current.data, '', work.session);
          if (conflicts.length) {
            settledUndo = true;
            return await this.conflict(work, conflicts, current, cascaded, attemptId);
          }
        }
        const etag = current.headers['etag']; // read after the cascade, so it covers the inverse request
        // If-Match uses strong comparison (RFC 9110): a weak W/ validator would always fail with 412.
        if (etag && !etag.startsWith('W/') && checkPath === inverse.path) headers['if-match'] = etag;
      }

      const idemHeader = this.options.idempotencyHeader ?? 'Idempotency-Key';
      if (idemHeader) headers[idemHeader] = `undogen-${work.session}-${work.seq}-undo`;

      const safeInvPath = redactPathForDisplay(inverse.path, inverse.pathTemplate, inverse.params);
      const beforeInverseSend = async (checkDeps: boolean) => {
        await this.beginUndoSending(work, claim, undoOpts, checkDeps, () => {
          claimLost = true;
        });
        undoSent = true;
      };
      work.undoAttempts = (work.undoAttempts ?? 0) + 1;
      const res = await this.request(inverse.method, inverse.path, {
        query: inverse.query,
        body: inverse.body,
        contentType: inverse.contentType,
        headers,
        signal: opts.signal,
        safePath: safeInvPath,
        beforeSend: () => beforeInverseSend(true),
        // Retrying a POST after a timeout or 5xx could create the resource twice if the API
        // ignores the idempotency key; restoring writes (PUT/PATCH/DELETE) are safe to repeat.
        idempotent: inverse.method !== 'post',
      });
      work.undoResponse = res;
      if (res.status === 412) {
        settledUndo = true;
        return await this.conflict(work, [{ field: '(etag)', expected: headers['if-match'], actual: 'changed' }], res, cascaded, attemptId);
      }
      if (res.status >= 400 && !(inverse.method === 'delete' && (res.status === 404 || res.status === 410))) {
        work.status = 'failed';
        // Ambiguous gateway failure on a non-idempotent inverse POST: the resource may have been recreated upstream.
        // Keep the interrupted claim so an ordinary retry refuses to duplicate it without force/resolution.
        if (inverse.method === 'post' && (res.status === 502 || res.status === 504)) {
          work.undoError = `${inverse.method.toUpperCase()} ${safeInvPath} -> HTTP ${res.status} (gateway error after send; upstream state is uncertain)`;
          work.undoClaim = { ...claim, sent: true };
          await this.settleUndo(work, attemptId, false);
          settledUndo = true;
          throw new UndoError(`Undo of #${work.seq} (${work.operationId}) failed: ${work.undoError}${alsoUndone && `.${alsoUndone}`}`, work, res);
        }
        work.undoError = `${inverse.method.toUpperCase()} ${safeInvPath} -> HTTP ${res.status}`;
        delete work.undoClaim;
        await this.settleUndo(work, attemptId, false);
        settledUndo = true;
        throw new UndoError(`Undo of #${work.seq} (${work.operationId}) failed: ${work.undoError}${alsoUndone && `.${alsoUndone}`}`, work, res);
      }

      // A re-created resource has a new id: keep it scoped to `work.idMap` until settlement CAS commits.
      if (work.identity && inverse.method === 'post') {
        const oldId = work.request.params?.[work.identity.param];
        const newId = (getPath(res.data, work.identity.responseKey) ?? getPath(res.data, 'id')) as Scalar | undefined;
        if (oldId !== undefined && newId !== undefined) this.recordId(work, work.identity.param, oldId, newId);
      }
      if (work.children?.length) {
        await this.restoreChildren(work, work.children, opts.signal, () => beforeInverseSend(false));
      }
      const finished = await this.finish(work, res, attemptId);
      settledUndo = true;
      return finished;
    } catch (err) {
      if (target && !settledUndo && !claimLost) {
        const recovery = clone(target);
        recovery.undone = false;
        if (undoSent) {
          recovery.status = 'failed';
          recovery.undoError = `undo did not finish (${(err as Error).message})`;
          recovery.undoClaim = { ...claim, sent: true };
          await this.settleUndo(recovery, attemptId, false).catch(() => undefined);
        } else {
          if (recovery.status === 'undone') recovery.status = 'active';
          delete recovery.undoClaim;
          await this.settleUndo(recovery, attemptId, false).catch(() => undefined);
        }
      } else if (!target && claimedSeq !== undefined) {
        // Acquisition append failed (may have partially written): reload authoritative state best-effort.
        await this.refresh().catch(() => undefined);
      }
      throw err;
    } finally {
      unregisterLiveUndoAttempt(attemptId);
      if (claimedSeq !== undefined) this.undoing.delete(claimedSeq);
    }
  }

  /**
   * Authoritative pre-send ownership & dependency transition immediately before dispatching an inverse
   * (and before every retry and child restoration POST). Refuses to transmit if ownership was revoked or
   * if new dependent writes appeared before the parent inverse was sent.
   */
  private async beginUndoSending(
    work: JournalEntry,
    claim: { attemptId: string; session: string; pid: number; host: string; at: string; runtimeId?: string },
    opts: UndoOptions,
    checkDeps: boolean,
    onClaimLost: () => void,
  ): Promise<void> {
    await this.exclusive(async (append) => {
      if (opts.signal?.aborted) throw abortError(opts.signal);
      const existing = this.journal.find((e) => e.seq === work.seq);
      if (
        !existing ||
        !matchesEntryIdentity(existing, work) ||
        existing.status === 'undone' ||
        !existing.undoClaim ||
        existing.undoClaim.attemptId !== claim.attemptId
      ) {
        onClaimLost();
        this.rebuildIdMap();
        const provisional = work.idMap && Object.keys(work.idMap).length ? clone(work.idMap) : undefined;
        throw new UndoError(
          `Undo of #${work.seq} (${work.operationId}) lost claim ownership before sending (entry was resolved, pruned, or superseded)${formatProvisionalIdMap(provisional)}`,
          existing ?? work,
          undefined,
          provisional,
        );
      }
      if (checkDeps) {
        const latestDeps = this.dependentsOf(existing);
        if (latestDeps.length) {
          const others =
            opts.cascadeWithin !== undefined ? this.allDependentsOf(existing).filter((d) => d.session !== opts.cascadeWithin) : [];
          if (others.length) throw new DependencyError(existing, others, [], true);
          throw new DependencyError(existing, latestDeps, others);
        }
      }
      if (!existing.undoClaim.sent) {
        const sendingCopy = clone(existing);
        sendingCopy.undoClaim = { ...sendingCopy.undoClaim!, sent: true };
        await append(sendingCopy);
        this.insert(sendingCopy);
      }
    });
  }

  /**
   * Authoritative compare-and-set settlement for an undo attempt.
   * Requires the current store record to exist, match `entryId`/identity, not be undone, and still hold
   * `undoClaim.attemptId === attemptId`. Never overwrites resolved, superseded, or missing entries.
   */
  private async settleUndo(candidate: JournalEntry, attemptId: string, requireOwned = true): Promise<boolean> {
    let applied = false;
    let authoritative: JournalEntry | undefined;
    await this.exclusive(async (append) => {
      const existing = this.journal.find((e) => e.seq === candidate.seq);
      authoritative = existing;
      if (
        !existing ||
        !matchesEntryIdentity(existing, candidate) ||
        existing.status === 'undone' ||
        !existing.undoClaim ||
        existing.undoClaim.attemptId !== attemptId
      ) {
        this.rebuildIdMap();
        return;
      }
      const toSave = clone(candidate);
      await append(toSave);
      this.insert(toSave);
      applied = true;
    });
    if (!applied && requireOwned) {
      const provisional = candidate.idMap && Object.keys(candidate.idMap).length ? clone(candidate.idMap) : undefined;
      throw new UndoError(
        `Undo of #${candidate.seq} (${candidate.operationId}) lost claim ownership before settlement (entry was resolved, pruned, or superseded)${formatProvisionalIdMap(provisional)}`,
        authoritative ?? candidate,
        undefined,
        provisional,
      );
    }
    return applied;
  }

  /**
   * Mark the current point in the journal. Later, `undoTo(checkpoint)` rolls back
   * everything done since (e.g. one task of a longer agent session).
   */
  async checkpoint(): Promise<number> {
    await this.refresh();
    return this.seq;
  }

  /** Undo every entry made after `checkpoint`, newest first. Always scoped to this session unless `opts.session` is provided. */
  async undoTo(checkpoint: number, opts: Omit<UndoOptions, 'cascade'> & { session?: string } = {}) {
    await this.refresh();
    const session = opts.session ?? this.session;
    return this.undoAll({ ...opts, after: checkpoint, session });
  }

  async undoAll(
    opts: UndoOptions & {
      /** Only entries after this checkpoint (seq). */
      after?: number;
      /** Only entries made by this session (a persisted journal holds earlier sessions too). */
      session?: string;
    } = {},
  ): Promise<{ undone: JournalEntry[]; failed: Array<{ entry: JournalEntry; error: Error }> }> {
    await this.refresh();
    const undone: JournalEntry[] = [];
    const failed: Array<{ entry: JournalEntry; error: Error }> = [];
    const { after, session, ...rest } = opts;
    // Rolling back one session never cascades into another session's writes.
    const undoOpts: UndoOptions = { ...rest, ...(session !== undefined ? { cascadeWithin: session } : {}) };
    for (const seq of [...this.journal].reverse().map((e) => e.seq)) {
      const entry = this.journal.find((e) => e.seq === seq);
      if (!entry || entry.status === 'undone') continue;
      if (after !== undefined && entry.seq <= after) continue;
      if (session !== undefined && entry.session !== session) continue;
      try {
        await this.undo(entry, undoOpts);
        undone.push(this.journal.find((e) => e.seq === seq) ?? entry);
      } catch (error) {
        failed.push({ entry: this.journal.find((e) => e.seq === seq) ?? entry, error: error as Error });
      }
    }
    return { undone, failed };
  }

  /**
   * Reconcile an unresolved (`pending` or `unknown`) entry as `confirmed`, `void`, or `undone`,
   * then sync `this.journal`.
   */
  async resolve(seq: number, resolution: ResolutionKind, opts: { note?: string; force?: boolean } = {}): Promise<JournalEntry> {
    await this.ready();
    let resolved: JournalEntry;
    if (this.store?.resolve) {
      resolved = await this.store.resolve(seq, resolution, opts);
      if (this.store.update || this.store.updateFor) {
        await this.refresh();
        return resolved;
      }
    } else if (this.store) {
      throw new Error('This journal store does not support resolve()');
    } else {
      const all: JournalEntry[] = [...this.journal];
      for (const p of this.ownPending.values()) {
        if (p !== 'void' && !all.some((e) => e.seq === p.seq)) all.push(p);
      }
      resolved = applyResolution(all, seq, resolution, opts.note, !!opts.force);
      if (this.ownPendingAttempts.has(seq)) {
        this.ownPending.set(seq, resolved.outcome === 'void' ? 'void' : resolved);
      }
    }
    const idx = this.journal.findIndex((e) => e.seq === seq);
    if (resolved.outcome === 'void') {
      if (idx >= 0) this.journal.splice(idx, 1);
    } else {
      this.insert(resolved);
    }
    return resolved;
  }

  /** Strictly read-only preview of undoing a single entry (or default latest non-undone entry). */
  async planUndo(entryOrSeq?: JournalEntry | number, opts: PlanUndoOptions = {}): Promise<UndoPlan> {
    await this.refreshReadOnly();
    const latest = this.journal.some((e) => e.session === this.session)
      ? [...this.journal].reverse().find((e) => e.session === this.session && e.status !== 'undone')
      : [...this.journal].reverse().find((e) => e.status !== 'undone');
    const target =
      typeof entryOrSeq === 'number'
        ? this.journal.find((e) => e.seq === entryOrSeq)
        : entryOrSeq
          ? this.journal.find((e) => e.seq === entryOrSeq.seq)
          : latest;
    if (!target) {
      if (entryOrSeq === undefined) return summarizePlan([]);
      const seq = typeof entryOrSeq === 'number' ? entryOrSeq : entryOrSeq.seq;
      const opId = typeof entryOrSeq === 'number' ? '' : (entryOrSeq.operationId ?? '');
      return summarizePlan([
        {
          seq,
          operationId: opId,
          status: 'missing',
          willRun: false,
          inverse: null,
          reason: `No journal entry #${seq}`,
        },
      ]);
    }
    const state: PlanState = { steps: [], willUndoSeqs: new Set(), plannedSeqs: new Set(), simulated: [], getCache: new Map() };
    await this.planEntry(target, opts, state, false);
    return summarizePlan(state.steps);
  }

  /** Strictly read-only preview of `undoAll` with the same candidate selection and newest-first order. */
  async planUndoAll(
    opts: PlanUndoOptions & {
      after?: number;
      session?: string;
    } = {},
  ): Promise<UndoPlan> {
    await this.refreshReadOnly();
    const { after, session, ...rest } = opts;
    const planOpts: PlanUndoOptions = {
      ...rest,
      ...(rest.cascadeWithin === undefined && session !== undefined ? { cascadeWithin: session } : {}),
    };
    const state: PlanState = { steps: [], willUndoSeqs: new Set(), plannedSeqs: new Set(), simulated: [], getCache: new Map() };
    for (const entry of [...this.journal].reverse()) {
      if (entry.status === 'undone') continue;
      if (after !== undefined && entry.seq <= after) continue;
      if (session !== undefined && entry.session !== session) continue;
      if (state.plannedSeqs.has(entry.seq)) continue;
      await this.planEntry(entry, planOpts, state, false);
    }
    return summarizePlan(state.steps);
  }

  private async planEntry(entry: JournalEntry, opts: PlanUndoOptions, state: PlanState, cascade: boolean): Promise<void> {
    if (state.plannedSeqs.has(entry.seq)) return;
    const inverse = entry.inverse ? clone(this.remapRequest(entry.inverse)) : null;
    const base = {
      seq: entry.seq,
      operationId: entry.operationId,
      session: entry.session,
      ...(cascade ? { cascade: true } : {}),
    };
    const entrySecrets = collectSecretStrings(entry);
    const record = (step: UndoPlanStep) => {
      state.plannedSeqs.add(entry.seq);
      const safeStep: UndoPlanStep = {
        ...step,
        ...(step.inverse ? { inverse: redactRequestForDisplay(step.inverse) as ResolvedRequest } : {}),
        ...(step.reason ? { reason: redactFreeText(step.reason, entrySecrets) } : {}),
        ...(step.warnings ? { warnings: step.warnings.map((w) => redactFreeText(w, entrySecrets)) } : {}),
      };
      state.steps.push(safeStep);
    };

    if (entry.status === 'undone') {
      state.willUndoSeqs.add(entry.seq);
      return record({ ...base, status: 'already-undone', willRun: false, inverse, reason: `Entry #${entry.seq} is already undone` });
    }
    if (entry.undoClaim) {
      if (isOwnerAlive(entry.undoClaim, liveUndoAttempts)) {
        return record({
          ...base,
          status: 'cut-off',
          willRun: false,
          inverse,
          reason: `Entry #${entry.seq} is currently being undone (pid ${entry.undoClaim.pid} on ${entry.undoClaim.host})`,
        });
      }
      if (!opts.force) {
        return record({
          ...base,
          status: 'cut-off',
          willRun: false,
          inverse,
          reason: `Entry #${entry.seq} has an interrupted undo attempt from pid ${entry.undoClaim.pid} on ${entry.undoClaim.host}; verify state or pass --force`,
        });
      }
    }
    if (entry.outcome === 'pending' || entry.outcome === 'unknown') {
      return record({
        ...base,
        status: 'cut-off',
        willRun: false,
        inverse: null,
        reason:
          entry.inverseError ??
          (entry.outcome === 'pending'
            ? 'it was started but no result was recorded, so whether it happened is unknown'
            : 'the call did not finish, so whether it happened is unknown'),
      });
    }
    if (entry.noop || entry.plan.strategy === 'no-side-effects') {
      state.willUndoSeqs.add(entry.seq);
      return record({
        ...base,
        status: 'noop',
        willRun: false,
        inverse: null,
        reason: entry.noop ? 'the call changed nothing, so there was nothing to undo' : 'no side effects',
      });
    }
    if (!inverse) {
      return record({
        ...base,
        status: 'no-inverse',
        willRun: false,
        inverse: null,
        reason: entry.inverseError ?? 'No inverse for this operation',
      });
    }

    const allDeps = this.allDependentsOf(entry).filter((d) => !state.willUndoSeqs.has(d.seq));
    if (allDeps.length) {
      if (!opts.cascade) {
        return record({
          ...base,
          status: 'blocked-by-dependents',
          willRun: false,
          inverse,
          dependents: allDeps.map((d) => ({ seq: d.seq, operationId: d.operationId, session: d.session })),
          reason: `Blocked by later dependent write(s): ${allDeps.map((d) => `#${d.seq} ${d.operationId}`).join(', ')}`,
        });
      }
      if (opts.cascadeWithin !== undefined) {
        const others = allDeps.filter((d) => d.session !== opts.cascadeWithin);
        if (others.length) {
          return record({
            ...base,
            status: 'blocked-by-dependents',
            willRun: false,
            inverse,
            dependents: others.map((d) => ({ seq: d.seq, operationId: d.operationId, session: d.session })),
            reason: `Cascade refused: later dependent write(s) belong to other sessions: ${others.map((d) => `#${d.seq} ${d.operationId} (session ${d.session})`).join(', ')}`,
          });
        }
      }
      for (const dep of [...allDeps].reverse()) {
        if (!state.plannedSeqs.has(dep.seq)) await this.planEntry(dep, opts, state, true);
      }
      const remaining = this.allDependentsOf(entry).filter((d) => !state.willUndoSeqs.has(d.seq));
      if (remaining.length) {
        return record({
          ...base,
          status: 'blocked-by-dependents',
          willRun: false,
          inverse,
          dependents: remaining.map((d) => ({ seq: d.seq, operationId: d.operationId, session: d.session })),
          reason: `Blocked by dependent write(s) that cannot be undone: ${remaining.map((d) => `#${d.seq} ${d.operationId}`).join(', ')}`,
        });
      }
    }

    const shouldCheck = (opts.checkConflicts ?? this.options.checkConflicts ?? true) !== false;
    let conflicts: Conflict[] | undefined;
    const warnings: string[] = [];
    if (entry.check && shouldCheck) {
      const checkOutcome = await this.checkPlanConflicts(entry, inverse, state.simulated, state.getCache);
      if (checkOutcome.warnings.length) warnings.push(...checkOutcome.warnings);
      if (checkOutcome.fetchError) {
        if (!opts.force) {
          return record({
            ...base,
            status: 'conflict',
            willRun: false,
            inverse,
            reason: checkOutcome.fetchError,
            ...(warnings.length ? { warnings } : {}),
          });
        }
        warnings.push(`--force skips conflict check (${checkOutcome.fetchError})`);
      } else if (checkOutcome.alreadyGone) {
        if (!opts.force) {
          state.willUndoSeqs.add(entry.seq);
          return record({
            ...base,
            status: 'noop',
            willRun: false,
            inverse,
            reason: 'the resource was already gone',
            ...(warnings.length ? { warnings } : {}),
          });
        }
        warnings.push('--force skips conflict check (resource appears already gone)');
      } else if (checkOutcome.deferred) {
        const safeConflicts = checkOutcome.conflicts.length ? redactConflicts(checkOutcome.conflicts) : undefined;
        conflicts = safeConflicts;
        if (!opts.force) {
          return record({
            ...base,
            status: 'deferred',
            willRun: false,
            inverse,
            ...(safeConflicts ? { conflicts: safeConflicts } : {}),
            reason: checkOutcome.warnings[0] ?? 'conflict check deferred due to non-simulatable earlier step',
            ...(warnings.length ? { warnings } : {}),
          });
        }
        warnings.push(
          safeConflicts?.length
            ? `--force would overwrite ${safeConflicts.length} conflict(s)`
            : '--force skips deferred conflict check',
        );
      } else if (checkOutcome.conflicts.length) {
        const safeConflicts = redactConflicts(checkOutcome.conflicts);
        conflicts = safeConflicts;
        if (!opts.force) {
          const what = safeConflicts.map((c) => `${c.field}: expected ${JSON.stringify(c.expected)}, found ${JSON.stringify(c.actual)}`).join('; ');
          return record({
            ...base,
            status: 'conflict',
            willRun: false,
            inverse,
            conflicts: safeConflicts,
            reason: `State changed since (${what})`,
            ...(warnings.length ? { warnings } : {}),
          });
        }
        warnings.push(`--force would overwrite ${safeConflicts.length} conflict(s)`);
      }
    }

    let simCheckPath: string | undefined;
    if (entry.check) {
      try {
        simCheckPath = fillPath(entry.check.pathTemplate, this.remapParams(entry.check.params));
      } catch {
        simCheckPath = undefined;
      }
    }
    state.willUndoSeqs.add(entry.seq);
    state.simulated.push({
      seq: entry.seq,
      method: inverse.method,
      path: inverse.path,
      pathTemplate: inverse.pathTemplate,
      query: inverse.query,
      body: inverse.body,
      contentType: inverse.contentType,
      identityParam: entry.identity?.param,
      identityOldValue: entry.identity ? entry.request.params?.[entry.identity.param] : undefined,
      checkPath: simCheckPath,
    });
    record({
      ...base,
      status: 'ready',
      willRun: true,
      inverse,
      ...(conflicts ? { conflicts } : {}),
      ...(warnings.length ? { warnings } : {}),
    });
  }

  private async checkPlanConflicts(
    entry: JournalEntry,
    inverse: ResolvedRequest,
    simulated: SimulatedWrite[],
    getCache: Map<string, CachedGet>,
  ): Promise<{ conflicts: Conflict[]; warnings: string[]; alreadyGone: boolean; deferred?: boolean; fetchError?: string }> {
    const check = entry.check!;
    const entrySecrets = collectSecretStrings(entry);
    let remappedParams: Record<string, Scalar>;
    let checkPath: string;
    try {
      remappedParams = this.remapParams(check.params);
      checkPath = fillPath(check.pathTemplate, remappedParams);
    } catch (err) {
      return {
        conflicts: [],
        warnings: [],
        alreadyGone: false,
        fetchError: redactFreeText(`could not read current state: ${(err as Error).message}`, entrySecrets),
      };
    }
    const safeCheckPath = redactPathForDisplay(checkPath, check.pathTemplate, remappedParams);
    const cacheKey = `${checkPath}\u0000${stableStringify(check.query ?? {})}`;
    let cached = getCache.get(cacheKey);
    if (!cached) {
      try {
        cached = { current: await this.request('get', checkPath, { query: check.query, safePath: safeCheckPath }) };
      } catch (err) {
        cached = { fetchError: redactFreeText(`could not read current state: ${(err as Error).message}`, entrySecrets) };
      }
      getCache.set(cacheKey, cached);
    }
    if (cached.fetchError !== undefined) {
      return { conflicts: [], warnings: [], alreadyGone: false, fetchError: redactFreeText(cached.fetchError, entrySecrets) };
    }
    const current = cached.current!;
    const checkQueryKey = stableStringify(check.query ?? {});
    const normCheckPath = checkPath.replace(/\/+$/, '');
    const matchingSims: SimulatedWrite[] = [];
    const indirectUncertain: number[] = [];
    for (const s of simulated) {
      const samePath = s.path === checkPath;
      const sameQuery = stableStringify(s.query ?? {}) === checkQueryKey;
      if (samePath && sameQuery) {
        matchingSims.push(s);
        continue;
      }
      if (samePath && !sameQuery) {
        indirectUncertain.push(s.seq);
        continue;
      }
      const normSimPath = s.path.replace(/\/+$/, '');
      const isPrefixOfCheck = normSimPath.length > 0 && checkPath.startsWith(`${normSimPath}/`);
      const sameCheckedResource = s.checkPath !== undefined && s.checkPath === checkPath;
      const subTail = normCheckPath.length > 0 && normSimPath.startsWith(`${normCheckPath}/`) ? normSimPath.slice(normCheckPath.length + 1) : '';
      const isActionOnCheckResource = subTail.length > 0 && !subTail.includes('/');
      const recreatesCheckId =
        s.method === 'post' &&
        s.identityParam !== undefined &&
        remappedParams[s.identityParam] !== undefined &&
        (s.identityOldValue === undefined || String(s.identityOldValue) === String(remappedParams[s.identityParam]));
      if (
        sameCheckedResource ||
        isActionOnCheckResource ||
        recreatesCheckId ||
        (s.method === 'post' && isPrefixOfCheck) ||
        (s.method === 'delete' && isPrefixOfCheck)
      ) {
        indirectUncertain.push(s.seq);
      }
    }
    const { sim, unsimulatable } = applyPlanOverlays(current, matchingSims);
    const uncertainSeqs = [...new Set([...unsimulatable, ...indirectUncertain])];
    let conflicts: Conflict[] = [];
    let alreadyGone = false;
    if (check.mode === 'diff') {
      const expectsStatus = Object.prototype.hasOwnProperty.call(check.expected, '(status)');
      if (!isMeaningfulDiffStatus(sim.status) || (!expectsStatus && sim.status >= 300)) {
        if (uncertainSeqs.length) {
          const refs = uncertainSeqs.map((s) => `#${s}`).join(', ');
          return {
            conflicts: [],
            warnings: [`conflict check deferred: earlier planned step(s) ${refs} affect ${safeCheckPath} with a non-simulatable inverse or unresolved ID remapping`],
            alreadyGone: false,
            deferred: true,
          };
        }
        return { conflicts: [], warnings: [], alreadyGone: false, fetchError: `could not read current state (GET ${safeCheckPath} -> HTTP ${sim.status})` };
      }
      conflicts = compareExpected(check.expected, stateOf(sim), '', entry.session);
    } else if (sim.status === 404 || sim.status === 410) {
      if (inverse.method === 'delete') {
        alreadyGone = true;
      } else {
        conflicts = [{ field: '(resource)', expected: 'exists', actual: `HTTP ${sim.status}` }];
      }
    } else if (sim.status >= 300) {
      if (!uncertainSeqs.length) {
        return { conflicts: [], warnings: [], alreadyGone: false, fetchError: `could not read current state (GET ${safeCheckPath} -> HTTP ${sim.status})` };
      }
    } else {
      conflicts = compareExpected(check.expected, sim.data, '', entry.session);
    }
    // Track uncertainty independently from whether the pre-overlay read currently happens to match.
    if (uncertainSeqs.length) {
      const refs = uncertainSeqs.map((s) => `#${s}`).join(', ');
      return {
        conflicts,
        warnings: [`conflict check deferred: earlier planned step(s) ${refs} affect ${safeCheckPath} with a non-simulatable inverse or unresolved ID remapping`],
        alreadyGone: false,
        deferred: true,
      };
    }
    if (alreadyGone) {
      return { conflicts: [], warnings: ['the resource was already gone'], alreadyGone: true };
    }
    return { conflicts, warnings: [], alreadyGone: false };
  }

  /** Low-level request against the base URL. Not journaled. Retries rate limits and transient failures. */
  async request(
    method: HttpMethod,
    path: string,
    opts: {
      query?: Record<string, QueryValue>;
      body?: unknown;
      headers?: Record<string, string>;
      contentType?: string;
      /** Safe to retry after a timeout or 5xx. Defaults to true for GET, PUT and DELETE. */
      idempotent?: boolean;
      /** Optional abort signal cancelling hooks, retries, and fetch. */
      signal?: AbortSignal;
      /** Redacted path label for error diagnostics so secret path params never leak into exceptions. */
      safePath?: string;
      /** Invoked immediately before EVERY transmission attempt (including retries) to verify/persist ownership. */
      beforeSend?: () => Promise<void> | void;
      /** Invoked once right before the first transmission attempt leaves the process. */
      onSend?: () => void;
    } = {},
  ): Promise<HttpResult> {
      const signal = opts.signal ?? activeRequestSignal.getStore();
      if (signal?.aborted) throw abortError(signal);
      const url = new URL(this.options.baseUrl.replace(/\/$/, '') + path);
      for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
      const base = typeof this.options.headers === 'function' ? await this.options.headers() : this.options.headers;
      if (signal?.aborted) throw abortError(signal);
      // Configured headers (credentials) always win over per-call ones, whatever their case.
      const headers = mergeHeaders({ accept: 'application/json' }, opts.headers, base);
      // The body's own content type wins over a configured one (and multipart must set its own boundary).
      for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-type' && opts.body !== undefined) delete headers[k];
      const encoded = encodeBody(opts.body, opts.contentType);
      if (encoded.contentType) headers['content-type'] = encoded.contentType;
      const outgoing: OutgoingRequest = { method: method.toUpperCase(), url, headers, body: encoded.body };
      await this.options.beforeRequest?.(outgoing);
      if (signal?.aborted) throw abortError(signal);

      const retries = this.options.retries ?? 2;
      const canRetry = opts.idempotent ?? ['get', 'put', 'delete'].includes(method);
      const timeoutMs = this.options.timeoutMs ?? 30_000;
      const displayPath = opts.safePath ?? redactQueryString(outgoing.url.pathname);
      let notifiedSend = false;
      for (let attempt = 0; ; attempt++) {
        if (signal?.aborted) throw abortError(signal);
        if (opts.beforeSend) await opts.beforeSend();
        if (signal?.aborted) throw abortError(signal);
        if (!notifiedSend) {
          notifiedSend = true;
          opts.onSend?.();
        }
        const combined = combineSignals(timeoutMs, signal);
        let res: Response;
        let text: string;
        try {
          try {
            res = await this.fetchImpl(outgoing.url, {
              method: outgoing.method,
              headers: outgoing.headers,
              body: outgoing.body,
              signal: combined.signal,
            });
          } catch (err) {
            if (signal?.aborted) throw abortError(signal);
            if (canRetry && attempt < retries) {
              await sleep(this.backoff(attempt), signal);
              continue;
            }
            const e = err as Error;
            throw new Error(
              e.name === 'TimeoutError'
                ? `${outgoing.method} ${displayPath} timed out after ${timeoutMs}ms`
                : `${outgoing.method} ${displayPath} failed: ${redactFreeText(e.message)}`,
            );
          }
          // 429, or a 403 that says when to retry (GitHub's secondary rate limits), means "slow down", not "forbidden".
          const rateLimited = res.status === 429 || (res.status === 403 && res.headers.has('retry-after'));
          const transient = rateLimited || ((res.status === 502 || res.status === 503 || res.status === 504) && canRetry);
          if (transient && attempt < retries) {
            await res.body?.cancel().catch(() => {});
            await sleep(retryAfterMs(res.headers.get('retry-after')) ?? this.backoff(attempt), signal);
            continue;
          }
          try {
            text = await res.text();
          } catch (err) {
            if (signal?.aborted) throw abortError(signal);
            if (canRetry && attempt < retries) {
              await sleep(this.backoff(attempt), signal);
              continue;
            }
            const e = err as Error;
            throw new Error(
              e.name === 'TimeoutError'
                ? `${outgoing.method} ${displayPath} timed out after ${timeoutMs}ms`
                : `${outgoing.method} ${displayPath} failed: ${redactFreeText(e.message)}`,
            );
          }
        } finally {
          combined.cleanup();
        }
        let data: unknown = undefined;
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = text;
          }
        }
        const outHeaders: Record<string, string> = {};
        res.headers.forEach((v, k) => (outHeaders[k] = v));
        return { status: res.status, data, headers: outHeaders };
      }
  }

  /** The current id of a resource that may have been re-created by an undo (optionally layered with a provisional attempt map). */
  remapId(param: string, id: Scalar, extra?: Record<string, Record<string, Scalar>>): Scalar {
    let cur = id;
    for (let i = 0; i < 32; i++) {
      const next = extra?.[param]?.[String(cur)] ?? this.idMap.get(param)?.get(String(cur));
      if (next === undefined) return cur;
      cur = next;
    }
    return cur;
  }

  /** Save an entry to the store, without bodies the undo doesn't need when journalDetail is 'minimal'. */
  private async persist(entry: JournalEntry) {
    await this.store?.save(this.stored(entry));
  }

  /** What the store keeps of an entry: all of it, or with journalDetail 'minimal' only what undo needs. */
  private stored(entry: JournalEntry): JournalEntry {
    if (this.options.journalDetail !== 'minimal') return entry;
    const slim: JournalEntry = {
      ...entry,
      // Conflict checks only compare values: keep hashes, not the values.
      check: entry.check
        ? { ...entry.check, expected: hashValues(entry.check.expected, entry.session, entry.check.mode === 'diff' ? undefined : entry.response.data) }
        : undefined,
      // A reloaded minimal entry has no body any more: keep the refs it was saved with.
      request: { ...entry.request, body: undefined, bodyRefs: entry.request.body !== undefined ? bodyRefsOf(entry.request.body, entry.session) : entry.request.bodyRefs },
      response: { status: entry.response.status, data: undefined, headers: {} },
      before: undefined,
      undoResponse: entry.undoResponse ? { status: entry.undoResponse.status, data: undefined, headers: {} } : undefined,
    };
    return slim;
  }

  private backoff(attempt: number) {
    return (this.options.retryDelayMs ?? 250) * 2 ** attempt;
  }

  private async finish(target: JournalEntry, res: HttpResult, attemptId?: string): Promise<HttpResult> {
    const finished = clone(target);
    finished.status = 'undone';
    finished.undone = true;
    finished.undoError = undefined;
    delete finished.undoClaim;
    if (attemptId) await this.settleUndo(finished, attemptId, true);
    else {
      await this.persist(finished);
      this.insert(finished);
    }
    return res;
  }

  private async conflict(target: JournalEntry, conflicts: Conflict[], res: HttpResult, cascaded: JournalEntry[] = [], attemptId?: string): Promise<never> {
    target.status = 'conflict';
    target.undoError = 'state changed since the call';
    delete target.undoClaim;
    if (attemptId) await this.settleUndo(target, attemptId, false);
    else {
      await this.persist(target);
      this.insert(target);
    }
    throw new ConflictError(target, conflicts, res, cascaded.length ? ` The writes that depended on it were already undone: ${cascaded.map((d) => `#${d.seq} ${d.operationId}`).join(', ')}.` : '');
  }

  /** List each child collection (and, recursively, each child's own collections) before a delete. */
  private async captureChildren(plans: ChildPlan[], params: Record<string, Scalar>, signal?: AbortSignal): Promise<CapturedChildren[]> {
    const out: CapturedChildren[] = [];
    for (const child of plans) {
      if (signal?.aborted) throw abortError(signal);
      let path: string;
      try {
        path = fillPath(child.list.path, params);
      } catch {
        continue;
      }
      const res = await this.request('get', path, { signal });
      if (res.status >= 300 || !Array.isArray(res.data)) continue;
      const group: CapturedChildren = { plan: child, params: { ...params }, items: res.data };
      if (child.children?.length) {
        group.itemChildren = [];
        for (const item of res.data) {
          const id = getPath(item, child.idKey) as Scalar | undefined;
          group.itemChildren.push(id === undefined ? [] : await this.captureChildren(child.children, { ...params, [child.param]: id }, signal));
        }
      }
      out.push(group);
    }
    return out;
  }

  private async restoreChildren(
    target: JournalEntry,
    groups: CapturedChildren[] = target.children ?? [],
    signal?: AbortSignal,
    beforeSend?: () => Promise<void> | void,
  ) {
    const warnings: string[] = [];
    for (const group of groups) {
      const params = this.remapParams(group.params, target.idMap);
      for (const [index, item] of group.items.entries()) {
        if (signal?.aborted) throw abortError(signal);
        const body = resolveBody(group.plan.create.body, { params, query: {}, before: item });
        let path: string;
        try {
          path = fillPath(group.plan.create.path, params);
        } catch (err) {
          warnings.push((err as Error).message);
          continue;
        }
        const op = this.ops.get(group.plan.create.operationId);
        const safePath = redactPathForDisplay(path, group.plan.create.path, params);
        const res = await this.request('post', path, {
          body,
          contentType: op?.requestContentType,
          signal,
          safePath,
          beforeSend,
          idempotent: false,
        });
        if (res.status >= 300) {
          warnings.push(`re-creating a child with ${group.plan.create.operationId} failed: HTTP ${res.status}`);
          continue;
        }
        const oldId = getPath(item, group.plan.idKey) as Scalar | undefined;
        const newId = getPath(res.data, group.plan.idKey) as Scalar | undefined;
        if (oldId !== undefined && newId !== undefined) this.recordId(target, group.plan.param, oldId, newId);
        // Grandchildren: their captured params name the old child id, which now remaps via target.idMap to the new one.
        const nested = group.itemChildren?.[index];
        if (nested?.length) await this.restoreChildren(target, nested, signal, beforeSend);
      }
    }
    if (warnings.length) target.undoWarnings = [...(target.undoWarnings ?? []), ...warnings];
  }

  /** Record a provisional ID mapping on the working entry; published to `this.idMap` only after settlement CAS commits. */
  private recordId(entry: JournalEntry, param: string, oldId: Scalar, newId: Scalar) {
    entry.idMap ??= {};
    (entry.idMap[param] ??= {})[String(oldId)] = newId;
  }

  private rememberId(param: string, oldId: string, newId: Scalar) {
    if (!this.idMap.has(param)) this.idMap.set(param, new Map());
    this.idMap.get(param)!.set(oldId, newId);
  }

  private remapParams(params: Record<string, Scalar>, extra?: Record<string, Record<string, Scalar>>): Record<string, Scalar> {
    return Object.fromEntries(Object.entries(params).map(([k, v]) => [k, this.remapId(k, v, extra)]));
  }

  private remapRequest(req: ResolvedRequest): ResolvedRequest {
    if (!req.pathTemplate || !req.params) return req;
    const params = this.remapParams(req.params);
    return { ...req, params, path: fillPath(req.pathTemplate, params) };
  }

  private resolveRequest(template: RequestTemplate, sources: Sources): ResolvedRequest {
    const params = resolveParams(template, sources);
    return {
      operationId: template.operationId,
      method: template.method,
      path: fillPath(template.path, params),
      pathTemplate: template.path,
      params,
      query: resolveQuery(template, sources),
      body: resolveBody(template.body, sources),
      contentType: this.ops.get(template.operationId)?.requestContentType,
    };
  }
}

interface Sources {
  params: Record<string, Scalar>;
  query: Record<string, QueryValue>;
  response?: unknown;
  responseHeaders?: Record<string, string>;
  before?: unknown;
  request?: unknown;
}

export function getPath(obj: unknown, dotted: string): unknown {
  let cur: any = obj;
  for (const key of dotted.split('.')) {
    if (cur == null) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** The last path segment of a Location header, decoded (as sent, if it isn't valid percent-encoding). */
export function idFromLocation(location: string): string | undefined {
  const last = new URL(location, 'http://x').pathname.split('/').filter(Boolean).at(-1);
  if (!last) return undefined;
  try {
    return decodeURIComponent(last) || undefined;
  } catch {
    return last;
  }
}

/**
 * The binding that names the resource a create made: the inverse route's last
 * path parameter, when it comes from the response, the request (a client-chosen
 * id) or the Location header; otherwise the first response or Location binding
 * (RPC deletes that take the id in the body).
 */
export function createdBinding(template: Pick<RequestTemplate, 'path' | 'bindings'>): [string, ValueRef] | undefined {
  const last = [...template.path.matchAll(/\{([^}]+)\}/g)].at(-1)?.[1];
  const ref = last ? template.bindings[last] : undefined;
  if (last && ref && (ref.from === 'response' || ref.from === 'request' || ref.from === 'location')) return [last, ref];
  return Object.entries(template.bindings).find(([, r]) => r.from === 'response' || r.from === 'location');
}

function lookup(ref: ValueRef, sources: Sources): unknown {
  if (ref.from === 'location') {
    const loc = sources.responseHeaders?.['location'];
    return loc ? idFromLocation(loc) : undefined;
  }
  return getPath(sources[ref.from], ref.key);
}

export function fillPath(path: string, params: Record<string, unknown>): string {
  return path.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const v = params[name];
    if (v === undefined || v === null) throw new Error(`Missing path parameter "${name}" for ${path}`);
    const s = String(v);
    // "." and ".." survive encodeURIComponent and are collapsed by URL parsing (and by many servers),
    // which would send the request to a different route than the operation that was approved.
    if (s === '' || s === '.' || s === '..') throw new Error(`Path parameter "${name}" for ${path} must not be ${s ? `"${s}"` : 'empty'}`);
    return encodeURIComponent(s);
  });
}

function resolveParams(template: RequestTemplate, sources: Sources): Record<string, Scalar> {
  const values: Record<string, Scalar> = {};
  for (const [name, ref] of Object.entries(template.bindings)) {
    const v = lookup(ref, sources);
    if (v === undefined || v === null) {
      throw new Error(`Cannot resolve {${name}} from ${ref.from}${ref.key ? '.' + ref.key : ''}`);
    }
    values[name] = v as Scalar;
  }
  return values;
}

function resolvePath(template: RequestTemplate, sources: Sources): string {
  return fillPath(template.path, resolveParams(template, sources));
}

function resolveQuery(template: RequestTemplate, sources: Sources): Record<string, QueryValue> | undefined {
  if (!template.query) return undefined;
  const out: Record<string, QueryValue> = {};
  for (const [name, ref] of Object.entries(template.query)) {
    const v = lookup(ref, sources);
    if (v !== undefined && v !== null) out[name] = v as QueryValue;
  }
  return Object.keys(out).length ? out : undefined;
}

const looseKey = (k: string) => k.toLowerCase().replace(/[-_\s]/g, '');

/**
 * Read a field, tolerating case and separator differences: APIs like Twilio take
 * form fields as FriendlyName but return JSON as friendly_name.
 */
export function looseGet(obj: unknown, key: string): { found: boolean; value?: unknown } {
  if (!obj || typeof obj !== 'object') return { found: false };
  const o = obj as Record<string, unknown>;
  if (key in o) return { found: true, value: o[key] };
  const want = looseKey(key);
  const match = Object.keys(o).find((k) => looseKey(k) === want);
  return match === undefined ? { found: false } : { found: true, value: o[match] };
}

function pick(obj: unknown, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const k of keys) if (k in (obj as object)) out[k] = (obj as Record<string, unknown>)[k];
  return out;
}

function resolveBody(body: BodyTemplate | undefined, sources: Sources): unknown {
  if (!body) return undefined;
  switch (body.from) {
    case 'request':
      return body.fields ? pick(sources.request, body.fields) : sources.request;
    case 'literal':
      return body.value;
    case 'fields': {
      const out: Record<string, unknown> = {};
      for (const [k, ref] of Object.entries(body.fields)) {
        const v = lookup(ref, sources);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }
    case 'before':
      if (sources.before == null) throw new Error('No captured state to restore from');
      return body.fields === '*' ? sources.before : pick(sources.before, body.fields);
    case 'before-request-keys': {
      if (sources.before == null) throw new Error('No captured state to restore from');
      return restoreSent(sources.request, sources.before, !!body.nullMissing);
    }
    case 'before-json-patch':
      if (sources.before == null) throw new Error('No captured state to restore from');
      return invertJsonPatch(sources.request, sources.before);
  }
}

/** A value that looks like an identifier rather than a word: 8+ characters with a digit, dash or underscore. */
const idLike = (v: string) => v.length >= 8 && /[\d_-]/.test(v);

const refHash = (id: string, salt: string) => createHash('sha256').update(`${salt}\u0000${id}`).digest('hex').slice(0, 32);

/** Hashes of the id-like values (4+ characters) in a body, a few levels deep. */
function bodyRefsOf(body: unknown, salt: string): string[] | undefined {
  const out = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 3 || v === null || v === undefined) return;
    if ((typeof v === 'string' || typeof v === 'number') && String(v).length >= 4) out.add(refHash(String(v), salt));
    else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (typeof v === 'object') Object.values(v).forEach((x) => walk(x, depth + 1));
  };
  walk(body, 0);
  return out.size ? [...out] : undefined;
}

/** Merge header maps, later ones winning, matching names case-insensitively. */
function mergeHeaders(...layers: Array<Record<string, string> | undefined>): Record<string, string> {
  const out = new Map<string, [string, string]>();
  for (const layer of layers) for (const [k, v] of Object.entries(layer ?? {})) out.set(k.toLowerCase(), [k, v]);
  return Object.fromEntries([...out.values()]);
}

/** Whether any string value in a request body (a few levels deep) is one of `ids`. */
function bodyMentions(body: unknown, ids: string[], depth = 0): boolean {
  if (depth > 3 || body === null || body === undefined) return false;
  if (typeof body === 'string' || typeof body === 'number') return ids.includes(String(body));
  if (Array.isArray(body)) return body.some((x) => bodyMentions(x, ids, depth + 1));
  if (typeof body === 'object') return Object.values(body).some((x) => bodyMentions(x, ids, depth + 1));
  return false;
}

/** Fields that change on every write and say nothing about who changed what. */
export const VOLATILE_FIELDS = [
  'createdAt', 'updatedAt', 'created_at', 'updated_at', 'modifiedAt', 'modified_at',
  'lastModified', 'last_modified', 'etag', 'ETag',
];

/** Only 2xx and intentional resource-absence statuses (404/410) represent meaningful resource state in diff mode. */
function isMeaningfulDiffStatus(status: number): boolean {
  return (status >= 200 && status < 300) || status === 404 || status === 410;
}

/** A response as comparable fields; "(status)" carries the HTTP status (for resources that toggle between 204 and 404). */
function stateOf(res: HttpResult): Record<string, unknown> {
  const data = res.data && typeof res.data === 'object' && !Array.isArray(res.data) && res.status < 300 ? (res.data as Record<string, unknown>) : {};
  return { '(status)': res.status, ...data };
}

/** The fields that differ between two reads, with collision-free absence markers and escaped user objects. */
function changedState(before: HttpResult, after: HttpResult): Record<string, unknown> {
  if (!isMeaningfulDiffStatus(before.status) || !isMeaningfulDiffStatus(after.status)) return {};
  if (before.status !== after.status) return { '(status)': after.status };
  const a = stateOf(before);
  const b = stateOf(after);
  const out: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (VOLATILE_FIELDS.includes(k)) continue;
    const inA = k in a;
    const inB = k in b;
    if (inA !== inB || stableStringify(a[k]) !== stableStringify(b[k])) {
      out[k] = inB ? escapeExpectedValue(b[k]) : { [ABSENT_SENTINEL]: true };
    }
  }
  return out;
}

const unescapePointer = (s: string) => s.replace(/~1/g, '/').replace(/~0/g, '~');
const escapePointer = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');

/** Top-level members an RFC 6902 patch touches (targets, and the sources of move). */
export function jsonPatchMembers(patch: unknown): string[] | undefined {
  if (!Array.isArray(patch) || !patch.every((o) => o && typeof o === 'object' && typeof o.op === 'string' && typeof o.path === 'string')) return undefined;
  const out: string[] = [];
  for (const o of patch as Array<{ op: string; path: string; from?: string }>) {
    for (const p of [o.path, ...(o.op === 'move' && typeof o.from === 'string' ? [o.from] : [])]) {
      const member = p === '' ? '' : unescapePointer(p.split('/')[1] ?? '');
      if (!out.includes(member)) out.push(member);
    }
  }
  return out;
}

/**
 * The inverse of a JSON Patch: put back every top-level member it touched, as it was.
 * `add` restores a member whether or not it still exists; members that did not exist are removed.
 */
export function invertJsonPatch(patch: unknown, before: unknown): unknown[] {
  const members = jsonPatchMembers(patch);
  if (!members) throw new Error('The request body is not a JSON Patch');
  if (members.includes('')) return [{ op: 'replace', path: '', value: before }];
  const prior = (before && typeof before === 'object' ? before : {}) as Record<string, unknown>;
  return members.map((m) => (m in prior ? { op: 'add', path: `/${escapePointer(m)}`, value: prior[m] } : { op: 'remove', path: `/${escapePointer(m)}` }));
}

/**
 * What the call left behind, as far as the caller can know: the top-level keys it sent,
 * with the values the server reported back (or the sent values when it reported nothing).
 * For creates, only keys the server echoed back are expected.
 */
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const ENVELOPE_NAMES = new Set(['data', 'attributes']);
const ENVELOPE_SIBLINGS = new Set(['meta', 'links', 'included', 'jsonapi', 'errors']);

/**
 * Keys of `body` that wrap the resource rather than being a field of it: JSON:API's data/attributes,
 * or a single key holding the whole representation (Asana { data: {...} }, Rails { task: {...} }).
 * A field like { settings: {...} } next to other fields is not an envelope.
 */
function envelopeKeys(body: Record<string, unknown>, state: unknown): Set<string> {
  const out = new Set<string>();
  if (!isPlainObject(state)) return out;
  const keys = Object.keys(body);
  for (const k of keys) {
    const hit = looseGet(state, k);
    if (!isPlainObject(body[k]) || !isPlainObject(hit.value)) continue;
    const wrapsAll = keys.length === 1 && Object.keys(state).every((x) => looseGet({ [x]: 0 }, k).found || ENVELOPE_SIBLINGS.has(x));
    if (ENVELOPE_NAMES.has(k) || wrapsAll) out.add(k);
  }
  return out;
}

/** The previous values of exactly the fields `request` sent, following envelopes into nested objects. */
function restoreSent(request: unknown, before: unknown, nullMissing: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainObject(request)) return out;
  const nested = envelopeKeys(request, before);
  for (const k of Object.keys(request)) {
    const hit = looseGet(before, k);
    if (nested.has(k)) out[k] = restoreSent(request[k], hit.value, nullMissing);
    else if (hit.found) out[k] = hit.value;
    else if (nullMissing) out[k] = null; // merge patch: null removes the key the call added
  }
  return out;
}

function expectedState(request: unknown, response: unknown, onlyEchoed: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const patched = jsonPatchMembers(request);
  if (patched && response && typeof response === 'object' && !Array.isArray(response)) {
    // A JSON Patch: expect the members it touched to still look the way the response showed them
    // (using an explicit collision-free marker for removed members so JSON round-tripping preserves absence checks).
    const resObj = response as Record<string, unknown>;
    for (const m of patched) {
      if (!m) continue;
      out[m] = m in resObj ? escapeExpectedValue(resObj[m]) : { [ABSENT_SENTINEL]: true };
    }
    return out;
  }
  if (!isPlainObject(request)) return out;
  const res = isPlainObject(response) ? response : undefined;
  const nested = envelopeKeys(request, res);
  for (const [k, v] of Object.entries(request)) {
    const hit = looseGet(res, k);
    if (nested.has(k)) {
      const inner = expectedState(v, hit.value, onlyEchoed);
      if (Object.keys(inner).length) out[k] = inner;
    } else if (hit.found) out[k] = escapeExpectedValue(hit.value);
    else if (!onlyEchoed) out[k] = escapeExpectedValue(v);
  }
  return out;
}

const HASHED = '$undogenSha256';

function isLiteralEnvelope(v: unknown): v is { $undogenMarker: 'literal'; value: unknown } {
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  return keys.length === 2 && v[MARKER_KEY] === 'literal' && Object.prototype.hasOwnProperty.call(v, 'value');
}

function isAbsentSentinel(v: unknown): boolean {
  if (v === undefined) return true;
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  if (keys.length === 1 && v[MARKER_KEY] === 'absent') return true;
  // Backward compatibility with legacy exact single-key `{ $undogenAbsent: true }` journals.
  return keys.length === 1 && v[ABSENT_SENTINEL] === true;
}

function getHashSentinel(v: unknown): string | undefined {
  if (!isPlainObject(v)) return undefined;
  const keys = Object.keys(v);
  if (keys.length === 2 && v[MARKER_KEY] === 'sha256' && typeof v.hash === 'string') return v.hash;
  // Backward compatibility with legacy exact single-key `{ $undogenSha256: '<hex>' }` journals.
  if (keys.length === 1 && typeof v[HASHED] === 'string') return v[HASHED];
  return undefined;
}

/** Whether a user-supplied value contains any reserved marker key anywhere inside nested objects/arrays. */
function hasReservedMarkerAnywhere(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.some(hasReservedMarkerAnywhere);
  const rec = v as Record<string, unknown>;
  if (
    Object.prototype.hasOwnProperty.call(rec, MARKER_KEY) ||
    Object.prototype.hasOwnProperty.call(rec, ABSENT_SENTINEL) ||
    Object.prototype.hasOwnProperty.call(rec, HASHED)
  ) {
    return true;
  }
  return Object.values(rec).some(hasReservedMarkerAnywhere);
}

/** Escape user-supplied objects that could otherwise collide (at top level or nested) with internal absence/hash/literal markers. */
function escapeExpectedValue(v: unknown): unknown {
  if (hasReservedMarkerAnywhere(v)) {
    return { [MARKER_KEY]: 'literal', value: v };
  }
  return v;
}

/** Replace expected values by salted hashes (journalDetail 'minimal'): enough to compare, not to read. */
function hashValues(expected: Record<string, unknown>, salt: string, state?: unknown): Record<string, unknown> {
  const nested = envelopeKeys(expected, state);
  const cur = isPlainObject(state) ? state : undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(expected)) {
    if (getHashSentinel(v) !== undefined) out[k] = v; // already hashed (an entry saved again)
    else if (isLiteralEnvelope(v)) out[k] = { [HASHED]: createHash('sha256').update(salt + stableStringify(v.value)).digest('hex') };
    else if (isAbsentSentinel(v)) out[k] = { [HASHED]: createHash('sha256').update(salt + 'undefined').digest('hex') };
    else if (nested.has(k) || containsHash(v)) out[k] = hashValues(v as Record<string, unknown>, salt, cur ? looseGet(cur, k).value : undefined);
    else out[k] = { [HASHED]: createHash('sha256').update(salt + stableStringify(v)).digest('hex') };
  }
  return out;
}

/** Whether a (hashed) expected value holds hash leaves at any depth, so it must be compared leaf by leaf. */
function containsHash(v: unknown): boolean {
  if (!isPlainObject(v) || isLiteralEnvelope(v)) return false;
  return getHashSentinel(v) !== undefined || Object.values(v).some(containsHash);
}

function compareExpected(expected: Record<string, unknown>, current: unknown, prefix = '', salt = ''): Conflict[] {
  const cur = isPlainObject(current) ? current : {};
  const nested = envelopeKeys(expected, cur);
  const out: Conflict[] = [];
  for (const [field, value] of Object.entries(expected)) {
    const hit = looseGet(cur, field);
    const actual = hit.value;
    if (isLiteralEnvelope(value)) {
      const unwrapped = value.value;
      if (!hit.found || stableStringify(actual) !== stableStringify(unwrapped)) {
        out.push({ field: prefix + field, expected: unwrapped, actual });
      }
      continue;
    }
    const storedHash = getHashSentinel(value);
    if (storedHash !== undefined) {
      const candidate = hit.found ? stableStringify(actual) : 'undefined';
      const h = createHash('sha256').update(salt + candidate).digest('hex');
      if (h !== storedHash) out.push({ field: prefix + field, expected: '(hidden: journalDetail is minimal)', actual });
    } else if (isAbsentSentinel(value)) {
      if (hit.found) out.push({ field: prefix + field, expected: '(absent)', actual });
    } else if (nested.has(field) || containsHash(value)) {
      out.push(...compareExpected(value as Record<string, unknown>, actual, `${prefix}${field}.`, salt));
    } else if (!hit.found || stableStringify(actual) !== stableStringify(value)) {
      out.push({ field: prefix + field, expected: value, actual });
    }
  }
  return out;
}

function compareCodePoints(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

function serializeStable(v: unknown): string | undefined {
  if (v !== null && typeof v === 'object' && typeof (v as { toJSON?: unknown }).toJSON === 'function') {
    v = (v as { toJSON: () => unknown }).toJSON();
  }
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return undefined;
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') return Number.isFinite(v) ? JSON.stringify(v) : 'null';
  if (Array.isArray(v)) {
    // Iterate by index so sparse array holes serialize as 'null' (matching JSON.stringify), not skipped slots.
    const parts: string[] = [];
    for (let i = 0; i < v.length; i++) parts.push(serializeStable(v[i]) ?? 'null');
    return `[${parts.join(',')}]`;
  }
  if (typeof v === 'object') {
    const entries: string[] = [];
    for (const k of Object.keys(v as Record<string, unknown>).sort(compareCodePoints)) {
      const encoded = serializeStable((v as Record<string, unknown>)[k]);
      if (encoded !== undefined) entries.push(`${JSON.stringify(k)}:${encoded}`);
    }
    return `{${entries.join(',')}}`;
  }
  return undefined;
}

export function stableStringify(v: unknown): string {
  return serializeStable(v) ?? 'undefined';
}

export function legacyStableStringify(v: unknown): string {
  return (
    JSON.stringify(v, (_, x) =>
      x && typeof x === 'object' && !Array.isArray(x)
        ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : x,
    ) ?? 'undefined'
  );
}

function jsonStringPythonAscii(s: string): string {
  const base = JSON.stringify(s);
  return base.replace(/[^\x00-\x7f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const MAX_LEGACY_INT_SLOTS = 6;

function toPythonFloatRepr(n: number): string {
  if (!Number.isFinite(n)) return 'null';
  if (n === 0) return Object.is(n, -0) ? '-0.0' : '0.0';
  const abs = Math.abs(n);
  if (abs < 1e-4 || abs >= 1e16) {
    const raw = String(n);
    if (raw.includes('e') || raw.includes('E')) {
      return raw.replace(/e([+-])(\d)$/i, 'e$10$2');
    }
    const exp = n.toExponential();
    return exp.replace(/\.?0+(?=e)/i, '').replace(/e([+-])(\d)$/i, 'e$10$2');
  }
  const s = String(n);
  return s.includes('.') ? s : `${s}.0`;
}

function inspectLegacyNumbers(v: unknown): { intSlots: number; unsafeRange: boolean } {
  let intSlots = 0;
  let unsafeRange = false;
  const walk = (x: unknown) => {
    if (x !== null && typeof x === 'object' && typeof (x as { toJSON?: unknown }).toJSON === 'function') {
      x = (x as { toJSON: () => unknown }).toJSON();
    }
    if (typeof x === 'number') {
      if (!Number.isFinite(x)) return;
      if (Math.abs(x) > Number.MAX_SAFE_INTEGER) unsafeRange = true;
      if (Number.isInteger(x)) intSlots++;
      return;
    }
    if (Array.isArray(x)) {
      for (let i = 0; i < x.length; i++) walk(x[i]);
      return;
    }
    if (x && typeof x === 'object') {
      for (const k of Object.keys(x as Record<string, unknown>).sort(compareCodePoints)) {
        walk((x as Record<string, unknown>)[k]);
      }
    }
  };
  walk(v);
  return { intSlots, unsafeRange };
}

function serializePythonLegacyMasked(
  v: unknown,
  ensureAscii: boolean,
  floatMask: number,
  allFloat: boolean,
  slotRef: { idx: number },
): string | undefined {
  if (v !== null && typeof v === 'object' && typeof (v as { toJSON?: unknown }).toJSON === 'function') {
    v = (v as { toJSON: () => unknown }).toJSON();
  }
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return undefined;
  if (v === null || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'string') return ensureAscii ? jsonStringPythonAscii(v) : JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 'null';
    if (Number.isInteger(v)) {
      const bit = slotRef.idx++;
      const asFloat = allFloat || (bit < 30 && ((floatMask >> bit) & 1) === 1);
      return asFloat ? toPythonFloatRepr(v) : Object.is(v, -0) ? '0' : String(v);
    }
    return toPythonFloatRepr(v);
  }
  if (Array.isArray(v)) {
    const parts: string[] = [];
    for (let i = 0; i < v.length; i++) {
      parts.push(serializePythonLegacyMasked(v[i], ensureAscii, floatMask, allFloat, slotRef) ?? 'null');
    }
    return `[${parts.join(',')}]`;
  }
  if (typeof v === 'object') {
    const entries: string[] = [];
    for (const k of Object.keys(v as Record<string, unknown>).sort(compareCodePoints)) {
      const encoded = serializePythonLegacyMasked((v as Record<string, unknown>)[k], ensureAscii, floatMask, allFloat, slotRef);
      if (encoded !== undefined) {
        const keyStr = ensureAscii ? jsonStringPythonAscii(k) : JSON.stringify(k);
        entries.push(`${keyStr}:${encoded}`);
      }
    }
    return `{${entries.join(',')}}`;
  }
  return undefined;
}

function matchesEntryIdentity(current: JournalEntry, ref: JournalEntry): boolean {
  if (ref.entryId && current.entryId && ref.entryId !== current.entryId) return false;
  if (ref.session && current.session && ref.session !== current.session) return false;
  if (ref.operationId && current.operationId && ref.operationId !== current.operationId) return false;
  if (ref.at && current.at && ref.at !== current.at) return false;
  return true;
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' ? reason : 'The operation was aborted');
  err.name = 'AbortError';
  return err;
}

/** Combine a timeout signal and an optional caller AbortSignal, with a Node 20.0–20.2 fallback when AbortSignal.any is absent. */
function combineSignals(timeoutMs: number, signal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return { signal: timeout, cleanup: () => undefined };
  if (typeof (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any === 'function') {
    return { signal: AbortSignal.any([timeout, signal]), cleanup: () => undefined };
  }
  const controller = new AbortController();
  const forward = (src: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(src.reason);
  };
  if (timeout.aborted) {
    controller.abort(timeout.reason);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  if (signal.aborted) {
    controller.abort(signal.reason);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  const onTimeout = () => forward(timeout);
  const onSignal = () => forward(signal);
  timeout.addEventListener('abort', onTimeout, { once: true });
  signal.addEventListener('abort', onSignal, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      timeout.removeEventListener('abort', onTimeout);
      signal.removeEventListener('abort', onSignal);
    },
  };
}

/** The pending entry written before an irreversible or unknown call, and how far the call got. */
interface WriteAhead {
  seq: number;
  pending?: JournalEntry;
  attemptId?: string;
  /** The request was (being) sent: from here on, a failure means it may have happened. */
  sent: boolean;
  /** The pending entry has been replaced by the call's real outcome. */
  settled: boolean;
}

function safeFillPath(path: string, params: Record<string, unknown>): string {
  try {
    return fillPath(path, params as Record<string, Scalar>);
  } catch {
    return path;
  }
}

function fingerprintOf(operationId: string, input: CallInput): string {
  const h = createHash('sha256');
  h.update(stableStringify({ operationId, params: input.params ?? {}, query: input.query ?? {}, body: input.body ?? null }));
  return h.digest('hex').slice(0, 32);
}

function legacyFingerprintsOf(operationId: string, input: CallInput): { fingerprints: string[]; ambiguous: boolean } {
  const payload = { operationId, params: input.params ?? {}, query: input.query ?? {}, body: input.body ?? null };
  const { intSlots, unsafeRange } = inspectLegacyNumbers(payload);
  const out = new Set<string>();
  const addRaw = (raw: string | undefined) => {
    if (raw !== undefined) out.add(createHash('sha256').update(raw).digest('hex').slice(0, 32));
  };
  addRaw(legacyStableStringify(payload));
  const ambiguous = unsafeRange || intSlots > MAX_LEGACY_INT_SLOTS;
  if (!ambiguous) {
    const combos = 1 << intSlots;
    for (let mask = 0; mask < combos; mask++) {
      addRaw(serializePythonLegacyMasked(payload, false, mask, false, { idx: 0 }));
      if (intSlots <= 4 || mask === 0 || mask === combos - 1) {
        addRaw(serializePythonLegacyMasked(payload, true, mask, false, { idx: 0 }));
      }
    }
  } else {
    // Still emit all-int and all-float variants; caller fails closed on body-stripped legacy minimal entries.
    addRaw(serializePythonLegacyMasked(payload, false, 0, false, { idx: 0 }));
    addRaw(serializePythonLegacyMasked(payload, false, 0, true, { idx: 0 }));
    addRaw(serializePythonLegacyMasked(payload, true, 0, false, { idx: 0 }));
    addRaw(serializePythonLegacyMasked(payload, true, 0, true, { idx: 0 }));
  }
  return { fingerprints: [...out], ambiguous };
}

function encodeBody(body: unknown, contentType?: string): { body?: string | URLSearchParams | FormData; contentType?: string } {
  if (body === undefined) return {};
  const ct = contentType ?? 'application/json';
  if (/x-www-form-urlencoded/i.test(ct)) {
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) {
      for (const item of Array.isArray(v) ? v : [v]) {
        if (item !== undefined) form.append(k, typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item));
      }
    }
    return { body: form, contentType: 'application/x-www-form-urlencoded' };
  }
  if (/multipart\/form-data/i.test(ct)) {
    const form = new FormData();
    for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) {
      for (const item of Array.isArray(v) ? v : [v]) {
        if (item === undefined) continue;
        if (item instanceof Blob) form.append(k, item);
        else form.append(k, typeof item === 'object' && item !== null ? JSON.stringify(item) : String(item));
      }
    }
    return { body: form }; // fetch sets the multipart boundary
  }
  if (/^text\//i.test(ct)) return { body: String(body), contentType: ct };
  return { body: JSON.stringify(body), contentType: /json/i.test(ct) ? ct : 'application/json' };
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 60_000) : undefined;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function syncEntryInPlace(target: Record<string, unknown>, next: Record<string, unknown>): void {
  for (const k of Object.keys(target)) {
    if (!Object.prototype.hasOwnProperty.call(next, k)) delete target[k];
  }
  Object.assign(target, next);
}
