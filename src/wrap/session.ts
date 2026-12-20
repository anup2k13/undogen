/**
 * Journal and undo for calls to another MCP server's tools (experimental).
 * The counterpart of UndoableClient for tools instead of HTTP operations.
 */
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { collectSecretStrings, redactConflicts, redactFreeText } from '../redact.js';
import {
  getPath,
  getRuntimeInstanceId,
  isUndoOwnerAlive,
  legacyStableStringify,
  liveEntries,
  MemoryJournalStore,
  registerLivePendingAttempt,
  registerLiveUndoAttempt,
  stableStringify,
  unregisterLivePendingAttempt,
  unregisterLiveUndoAttempt,
  type JournalStore,
  type JournalUpdateMeta,
} from '../runtime.js';
import { isAuthorizedReadCall, isUnsafeFlagEnabled, planKey, type ArgSource, type ToolCallTemplate, type ToolPlan } from './plans.js';

function cloneEntry<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function syncToolEntryInPlace(target: Record<string, unknown>, next: Record<string, unknown>): void {
  for (const k of Object.keys(target)) {
    if (!Object.prototype.hasOwnProperty.call(next, k)) delete target[k];
  }
  Object.assign(target, next);
}

function matchesToolIdentity(current: ToolEntry, ref: ToolEntry): boolean {
  if (ref.entryId && current.entryId && ref.entryId !== current.entryId) return false;
  if (ref.session && current.session && ref.session !== current.session) return false;
  if (ref.tool && current.tool && ref.tool !== current.tool) return false;
  if (ref.at && current.at && ref.at !== current.at) return false;
  return true;
}

/** Calls a tool on the wrapped server. */
export type CallUpstream = (name: string, args: Record<string, unknown>, options?: RequestOptions) => Promise<CallToolResult>;

export interface ToolCall {
  tool: string;
  arguments: Record<string, unknown>;
}

export interface ToolEntry {
  kind: 'tool';
  seq: number;
  session: string;
  at: string;
  tool: string;
  arguments: Record<string, unknown>;
  reversibility: ToolPlan['reversibility'];
  strategy: ToolPlan['strategy'];
  /** The tool result (structured content, or parsed text). */
  result?: unknown;
  /** The state read before the call (restore-snapshot, recreate-from-snapshot). */
  before?: unknown;
  inverse?: ToolCall;
  /** Why there is no inverse. */
  inverseError?: string;
  /** The call changed nothing (the state read before and after was the same), so undo does nothing. */
  noop?: boolean;
  /** Ids this call created (the inverse's arguments read from the result), for finding later calls that use them. */
  created?: Array<{ name: string; value: unknown }>;
  /** The other arguments that locate what was created (owner, repo): a later call naming another scope doesn't depend on it. */
  scope?: Record<string, unknown>;
  /** Read before undoing; `expected` holds what the call left, as the server reported it right after. */
  check?: ToolCall & { expected: Record<string, unknown> };
  /** Fingerprint of an irreversible or unknown call (tool and arguments), used to catch accidental replays. */
  fingerprint?: string;
  /** Fingerprint canonicalization version (2 = code-point sorted stableStringify). */
  fingerprintVersion?: number;
  /**
   * Set for irreversible and unknown calls whose result isn't the normal one:
   * - 'pending': started (written before it was sent), no result recorded yet: still running, or its process stopped
   * - 'unknown': sent, but didn't finish (timed out, cancelled, connection lost): it may or may not have happened
   * - 'void': never happened (refused, or the server answered with an error); dropped when the journal is read
   */
  outcome?: 'pending' | 'unknown' | 'void';
  status: 'active' | 'undone' | 'failed' | 'conflict';
  undoError?: string;
  undoWarnings?: string[];
  entryId?: string;
  pendingOwner?: { attemptId: string; pid: number; host: string; session: string; runtimeId?: string; sending?: boolean; sendingAt?: string };
  undoClaim?: { attemptId: string; session: string; pid: number; host: string; at: string; runtimeId?: string; sent?: boolean };
  resolution?: { as: string; at: string; note?: string };
}

export interface ToolSessionOptions {
  call: CallUpstream;
  plans: ToolPlan[];
  store?: JournalStore<ToolEntry>;
  session?: string;
  /**
   * Approve an irreversible or unknown call; refused when missing or false. `replayOf` is set when an identical
   * call (same tool and arguments) already ran in this journal, e.g. an agent retrying or restored from a checkpoint.
   */
  approve?: (plan: ToolPlan, call: ToolCall, context: ToolApprovalContext) => Promise<boolean>;
  /** Read and compare before undoing (default true). */
  checkConflicts?: boolean;
}

export interface ToolApprovalContext {
  /** Set when an identical irreversible or unknown call already ran in this journal. */
  replayOf?: ToolEntry;
  /**
   * Set when an identical irreversible or unknown call is still running (or waiting for approval) in this session,
   * e.g. an agent retrying after a timeout or sending the same call twice in parallel. `at`: when it started.
   */
  inProgress?: { at: string };
  /** Cancellation signal for the request waiting on approval. */
  signal?: AbortSignal;
}

const abortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error(typeof signal.reason === 'string' && signal.reason ? signal.reason : 'Request cancelled');

async function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw abortError(signal);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export class ToolRefusedError extends Error {
  constructor(readonly plan: ToolPlan) {
    super(`Refusing to call ${plan.tool}: it is ${plan.reversibility} (${plan.reasons.join('; ')}) and was not approved.`);
    this.name = 'ToolRefusedError';
  }
}

/**
 * A refused irreversible or unknown call identical to one already made (as ReplayBlockedError for HTTP):
 * `previous` when that call is in the journal, `inProgress` when it hasn't finished yet.
 */
export class ToolReplayBlockedError extends ToolRefusedError {
  constructor(plan: ToolPlan, readonly previous?: ToolEntry, readonly inProgress?: { at: string }) {
    super(plan);
    const earlier = !previous
      ? `started at ${inProgress?.at} and hasn't finished yet`
      : previous.outcome === 'unknown'
        ? `may already have run (#${previous.seq} at ${previous.at} didn't finish)`
        : previous.outcome === 'pending'
          ? `was started as #${previous.seq} at ${previous.at} with no result recorded yet (still running, or its process stopped)`
          : `already ran as #${previous.seq} at ${previous.at}`;
    this.message = `Refusing to repeat ${plan.tool}: an identical ${plan.reversibility} call ${earlier}, and repeating it was not approved.`;
    this.name = 'ToolReplayBlockedError';
  }
}

/** An irreversible or unknown call that didn't finish: journaled as `entry` (outcome unknown), the original error as `cause`. */
export class ToolCutOffError extends Error {
  constructor(readonly entry: ToolEntry, readonly cause: Error) {
    super(`${cause.message}. ${entry.tool} may or may not have happened: undogen journaled it as #${entry.seq}, so repeating it will ask first. Check whether it happened before retrying.`);
    this.name = 'ToolCutOffError';
  }
}

export class ToolUndoError extends Error {
  constructor(message: string, readonly entry: ToolEntry) {
    super(message);
    this.name = 'ToolUndoError';
  }
}

export class ToolDependencyError extends ToolUndoError {
  /** As DependencyError: direct dependents, or with `cascadeRefused` the other sessions' calls a cascade would reach. */
  constructor(entry: ToolEntry, readonly dependents: ToolEntry[], otherSessionsOrRefused: ToolEntry[] | boolean = [], cascadeRefused = false) {
    const otherSessions = Array.isArray(otherSessionsOrRefused) ? otherSessionsOrRefused : [];
    if (otherSessionsOrRefused === true) cascadeRefused = true;
    const list = (ds: ToolEntry[], withSession: boolean) => ds.map((d) => `#${d.seq} ${d.tool}${withSession ? ` (session ${d.session})` : ''}`).join(', ');
    super(
      cascadeRefused
        ? `Undo of #${entry.seq} (${entry.tool}) refused: later calls from other sessions use what it created (${list(dependents, true)}). Cascade doesn't touch other sessions: undo those sessions' calls first.`
        : `Undo of #${entry.seq} (${entry.tool}) refused: later calls use what it created (${list(dependents, false)}). ` +
            (otherSessions.length
              ? `Undo those first. (A cascade would stop at calls from other sessions: ${list(otherSessions, true)}.)`
              : 'Undo those first, or pass cascade to undo them too.'),
      entry,
    );
    this.name = 'ToolDependencyError';
  }
}

export class ToolConflictError extends ToolUndoError {
  readonly conflicts: Array<{ field: string; expected: unknown; actual: unknown }>;
  constructor(entry: ToolEntry, conflicts: Array<{ field: string; expected: unknown; actual: unknown }>, suffix = '') {
    const safeConflicts = redactConflicts(conflicts);
    const what = safeConflicts.map((c) => `${c.field}: expected ${JSON.stringify(c.expected)}, found ${JSON.stringify(c.actual)}`).join('; ');
    super(`Undo of #${entry.seq} (${entry.tool}) refused: what it wrote has changed since (${what}). Pass force to overwrite anyway.${suffix}`, entry);
    this.conflicts = safeConflicts;
    this.name = 'ToolConflictError';
  }
}

/** The data in a tool result: structured content, else the text parsed as JSON, else the text. */
export function resultData(result: CallToolResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = (result.content ?? [])
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
  try {
    return JSON.parse(text);
  } catch {
    return text || undefined;
  }
}

const errorText = (r: CallToolResult) =>
  (r.content ?? [])
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join(' ')
    .slice(0, 300);

export class ToolSession {
  readonly session: string;
  readonly journal: ToolEntry[] = [];
  private readonly plans: Map<string, ToolPlan>;
  /** Multi-action tools: the argument that picks the action. */
  private readonly dispatchArg = new Map<string, string>();
  /** Plans a real call disproved; they survive replacePlans. */
  private readonly downgraded = new Map<string, ToolPlan>();

  /** New plans after the wrapped server's tools changed; what real calls taught is kept. */
  replacePlans(plans: ToolPlan[]): void {
    this.plans.clear();
    this.dispatchArg.clear();
    for (const p of plans) {
      this.plans.set(planKey(p), this.downgraded.get(planKey(p)) ?? p);
      if (p.dispatch) this.dispatchArg.set(p.tool, p.dispatch.arg);
    }
  }
  private readonly store: JournalStore<ToolEntry>;
  private seq = 0;
  /** Irreversible and unknown calls not finished yet (awaiting approval or running), by fingerprint. */
  private readonly inFlight = new Map<string, Array<{ at: string }>>();
  /** Authoritative state of this instance's own in-flight pending entries (kept out of `journal` while pending). */
  private readonly ownPending = new Map<number, ToolEntry | 'void'>();
  /** attemptId for each in-flight pending seq created by this instance. */
  private readonly ownPendingAttempts = new Map<number, string>();
  /** Sequence numbers currently being undone in this instance (guarded against double-undo). */
  private readonly undoing = new Set<number>();

  private constructor(private readonly options: ToolSessionOptions) {
    this.session = options.session ?? randomUUID().slice(0, 8);
    this.plans = new Map(options.plans.map((p) => [planKey(p), p]));
    for (const p of options.plans) if (p.dispatch) this.dispatchArg.set(p.tool, p.dispatch.arg);
    this.store = options.store ?? new MemoryJournalStore<ToolEntry>();
  }

  /** Open a session, loading earlier sessions' entries from the store. */
  static async open(options: ToolSessionOptions): Promise<ToolSession> {
    const s = new ToolSession(options);
    let entries: ToolEntry[];
    let highWaterSeq = 0;
    if (s.store.loadFor) {
      const res = await s.store.loadFor(s);
      entries = liveEntries(res.entries);
      highWaterSeq = res.highWaterSeq;
    } else {
      entries = liveEntries(await s.store.load());
      highWaterSeq = s.store.highWaterSeq ?? 0;
    }
    if (entries.some((e) => (e as { kind?: string }).kind !== 'tool')) {
      throw new Error('This journal holds entries written by `undogen mcp` or UndoableClient; give `undogen wrap` its own --journal file');
    }
    s.journal.push(...entries);
    s.seq = Math.max(highWaterSeq, ...s.journal.map((e) => e.seq));
    return s;
  }

  /** The plan for a call; for a multi-action tool, the one for the action its arguments pick. */
  planFor(tool: string, args: Record<string, unknown> = {}): ToolPlan {
    const arg = this.dispatchArg.get(tool);
    if (arg) {
      const value = args[arg];
      return (
        this.plans.get(`${tool}#${String(value)}`) ?? {
          tool,
          reversibility: 'unknown',
          strategy: 'none',
          reasons: [`${tool} has no known action ${arg}: ${JSON.stringify(value)}`],
          caveats: [],
        }
      );
    }
    return this.plans.get(tool) ?? { tool, reversibility: 'unknown', strategy: 'none', reasons: ['not in the plans'], caveats: [] };
  }

  /** Call a tool: reads pass through; writes are journaled with the call that undoes them. */
  /** `options` (cancellation, progress) apply to the call itself, not to the reads around it. */
  async call(tool: string, args: Record<string, unknown>, options?: RequestOptions): Promise<{ result: CallToolResult; entry?: ToolEntry }> {
    let plan = this.planFor(tool, args);
    const readAuth = isAuthorizedReadCall(plan, args, this.plans.has(planKey(plan)) || this.plans.has(tool));
    if (readAuth.ok) return { result: await this.options.call(tool, args, options) };
    const flag = plan.unsafeFlags?.find((f) => isUnsafeFlagEnabled(args[f]));
    if (flag && plan.reversibility !== 'irreversible') {
      plan = { ...plan, reversibility: 'unknown', strategy: 'none', inverse: undefined, reasons: [`with ${flag}: ${JSON.stringify(args[flag])}, ${tool} replaces something its undo can't put back`, ...plan.reasons] };
    }

    // Gate calls whose inverse has a required `args.<key>` binding missing at runtime before transmitting.
    if (plan.inverse && plan.reversibility !== 'irreversible' && plan.reversibility !== 'unknown') {
      const missingArgs = Object.entries(plan.inverse.arguments)
        .filter(([, src]) => 'from' in src && src.from === 'args' && src.required && args[src.key] === undefined)
        .map(([name, src]) => `${name} (args.${(src as { key: string }).key})`);
      if (missingArgs.length) {
        plan = {
          ...plan,
          reversibility: 'unknown',
          strategy: 'none',
          inverse: undefined,
          reasons: [`cannot build undo call ${plan.inverse.tool}: missing required argument(s) ${missingArgs.join(', ')}`, ...plan.reasons],
        };
      }
    }

    // Read what the call will change first. Only independently validated read-only tools (with safe args) may run automatically.
    let before: unknown;
    if (plan.snapshot) {
      let failure: string | undefined;
      try {
        const snapArgs = resolve(plan.snapshot, args, undefined, undefined);
        const snapPlan = this.planFor(plan.snapshot.tool, snapArgs);
        const snapAuth = isAuthorizedReadCall(snapPlan, snapArgs, this.plans.has(planKey(snapPlan)) || this.plans.has(plan.snapshot.tool));
        if (!snapAuth.ok) {
          failure = `snapshot ${snapAuth.reason}`;
        } else {
          const read = await this.options.call(plan.snapshot.tool, snapArgs);
          if (read.isError) failure = redactFreeText(errorText(read), collectSecretStrings({ args, snapArgs }));
          else before = resultData(read);
        }
      } catch (err) {
        failure = redactFreeText((err as Error).message, collectSecretStrings(args));
      }
      // Only an inverse built from the snapshot is lost; a paired action's undo doesn't need it.
      if (failure !== undefined && !plan.detectNoop) {
        plan = { ...plan, reversibility: 'unknown', strategy: 'none', inverse: undefined, reasons: [`${plan.snapshot.tool} could not read the current state first (${failure}), so this call could not be undone`, ...plan.reasons] };
      }
    }
    // Validate required `before.<path>` snapshot bindings BEFORE transmitting the forward call.
    if (plan.inverse && plan.reversibility !== 'irreversible' && plan.reversibility !== 'unknown') {
      const missingBefore = Object.entries(plan.inverse.arguments)
        .filter(([, src]) => 'from' in src && src.from === 'before' && !src.optional && getPath(before, src.key) === undefined)
        .map(([name, src]) => `${name} (before.${(src as { key: string }).key})`);
      if (missingBefore.length) {
        plan = {
          ...plan,
          reversibility: 'unknown',
          strategy: 'none',
          inverse: undefined,
          reasons: [`cannot build undo call ${plan.inverse.tool}: snapshot did not contain required value(s) ${missingBefore.join(', ')}`, ...plan.reasons],
        };
      }
    }
    if (plan.reversibility !== 'irreversible' && plan.reversibility !== 'unknown') return this.run(tool, args, plan, before, undefined, options);
    if (options?.signal?.aborted) throw abortError(options.signal);

    const fingerprint = fingerprintOf(tool, args);
    const candidateFps = new Set([fingerprint, legacyWrapFingerprintOf(tool, args)]);
    const inProgress = this.inFlight.get(fingerprint)?.[0];
    // Registered before approval, so two identical calls waiting on the human see each other.
    const mark = { at: new Date().toISOString() };
    this.inFlight.set(fingerprint, [...(this.inFlight.get(fingerprint) ?? []), mark]);
    const attemptId = randomUUID();
    const pendingOwner = { attemptId, pid: process.pid, host: hostname(), session: this.session, runtimeId: getRuntimeInstanceId() };
    registerLivePendingAttempt(attemptId);
    let pending: ToolEntry | undefined;
    const slot = { sent: false, settled: false, attemptId, pending: undefined as ToolEntry | undefined };
    try {
      // Look for an earlier identical call and journal this one as pending in the same turn, before asking anyone:
      // another process making the same call at the same moment then sees it, and a crash mid-call leaves a trace.
      const replayOf = await this.exclusive(async (append) => {
        const matches = this.journal.filter((e) => this.matchesToolFingerprint(e, fingerprint, candidateFps));
        // Explicitly prioritize live pending entries, then uncertain outcomes, then completed history.
        const earlier =
          matches.find((e) => e.outcome === 'pending') ??
          matches.find((e) => e.outcome === 'unknown') ??
          matches[0];
        const nextSeq = ++this.seq;
        const pendingEntry: ToolEntry = {
          kind: 'tool',
          seq: nextSeq,
          entryId: randomUUID(),
          session: this.session,
          at: new Date().toISOString(),
          tool,
          arguments: args,
          reversibility: plan.reversibility,
          strategy: plan.strategy,
          inverseError: 'it was started but no result was recorded (still running, or its process stopped), so whether it happened is unknown',
          fingerprint,
          fingerprintVersion: 2,
          outcome: 'pending',
          pendingOwner,
          status: 'active',
        };
        await append(pendingEntry);
        pending = pendingEntry;
        slot.pending = pendingEntry;
        this.ownPending.set(nextSeq, cloneEntry(pendingEntry));
        this.ownPendingAttempts.set(nextSeq, attemptId);
        return earlier;
      });
      if (options?.signal?.aborted) throw abortError(options.signal);
      const approveCtx: ToolApprovalContext = {
        replayOf,
        ...(inProgress ? { inProgress: { at: inProgress.at } } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      };
      const approved = this.options.approve
        ? await waitWithSignal(Promise.resolve(this.options.approve(plan, { tool, arguments: args }, approveCtx)), options?.signal)
        : false;
      if (options?.signal?.aborted) throw abortError(options.signal);
      if (!approved) {
        throw replayOf || inProgress ? new ToolReplayBlockedError(plan, replayOf, inProgress) : new ToolRefusedError(plan);
      }
      await this.checkPendingOwned(slot);
      return await this.run(tool, args, plan, before, fingerprint, options, { pending: slot.pending!, slot });
    } catch (err) {
      // Never sent (refused or cancelled while awaiting approval): it didn't happen. (A call cut off after it was sent is journaled by run.)
      if (slot.pending && !slot.settled) {
        if (slot.sent) await this.unfinished(slot.pending, `the call did not finish (${(err as Error).message})`, slot);
        else await this.voidPending(slot);
      }
      throw err;
    } finally {
      unregisterLivePendingAttempt(attemptId);
      if (pending) {
        this.ownPending.delete(pending.seq);
        this.ownPendingAttempts.delete(pending.seq);
      }
      // By now a call that happened is in the journal; one that failed or was refused left nothing to repeat.
      const rest = this.inFlight.get(fingerprint)!.filter((m) => m !== mark);
      if (rest.length) this.inFlight.set(fingerprint, rest);
      else this.inFlight.delete(fingerprint);
    }
  }

  private matchesToolFingerprint(entry: ToolEntry, canonicalFp: string, candidateFps: Set<string>): boolean {
    if (entry.fingerprint === undefined) return false;
    if (candidateFps.has(entry.fingerprint)) return true;
    // Re-canonicalize pre-v2 wrap entries from stored tool + arguments (handles legacy key ordering upgrades).
    if (entry.fingerprintVersion !== 2) {
      return fingerprintOf(entry.tool, entry.arguments ?? {}) === canonicalFp;
    }
    return false;
  }

  private async authoritativePending(seq: number): Promise<ToolEntry | undefined> {
    if (!this.store.update && !this.store.updateFor) {
      return liveEntries(await this.store.load()).find((e) => e.seq === seq);
    }
    const own = this.ownPending.get(seq);
    if (own === 'void') return undefined;
    if (own) return own;
    return this.journal.find((e) => e.seq === seq);
  }

  private isPendingOwnedBy(current: ToolEntry | undefined, slot: { pending?: ToolEntry; attemptId: string }): current is ToolEntry {
    return (
      !!current &&
      !!slot.pending &&
      matchesToolIdentity(current, slot.pending) &&
      current.outcome === 'pending' &&
      current.pendingOwner?.attemptId === slot.attemptId &&
      !current.resolution
    );
  }

  private async checkPendingOwned(slot: { pending?: ToolEntry; attemptId: string; settled: boolean }): Promise<void> {
    if (!slot.pending) return;
    await this.exclusive(async () => {
      const current = await this.authoritativePending(slot.pending!.seq);
      if (!this.isPendingOwnedBy(current, slot)) {
        slot.settled = true;
        throw new ToolUndoError(
          `Refusing to call ${slot.pending!.tool} (#${slot.pending!.seq}): its pending entry was manually resolved before sending`,
          current ?? slot.pending!,
        );
      }
    });
  }

  /** Persist the explicit `pending -> sending` transition right before upstream tool invocation. */
  private async beginSending(slot: { pending?: ToolEntry; attemptId: string; sent: boolean; settled: boolean }, signal?: AbortSignal): Promise<void> {
    if (!slot.pending) return;
    const seq = slot.pending.seq;
    await this.exclusive(async (append) => {
      if (signal?.aborted) throw abortError(signal);
      const current = await this.authoritativePending(seq);
      if (!this.isPendingOwnedBy(current, slot)) {
        slot.settled = true;
        throw new ToolUndoError(
          `Refusing to call ${slot.pending!.tool} (#${seq}): its pending entry was manually resolved before sending`,
          current ?? slot.pending!,
        );
      }
      const sendingEntry = cloneEntry(current);
      sendingEntry.pendingOwner = { ...sendingEntry.pendingOwner!, sending: true, sendingAt: new Date().toISOString() };
      await append(sendingEntry);
      this.ownPending.set(seq, sendingEntry);
      slot.pending = sendingEntry;
      slot.sent = true;
    });
  }

  private async voidPending(slot: { pending?: ToolEntry; attemptId: string; settled: boolean }): Promise<void> {
    if (!slot.pending) return;
    const seq = slot.pending.seq;
    await this.exclusive(async (append) => {
      const current = await this.authoritativePending(seq);
      if (!this.isPendingOwnedBy(current, slot)) {
        slot.settled = true;
        return;
      }
      const voided: ToolEntry = { ...cloneEntry(current), outcome: 'void' };
      delete voided.pendingOwner;
      await append(voided);
      this.ownPending.delete(seq);
      this.ownPendingAttempts.delete(seq);
      const i = this.journal.findIndex((x) => x.seq === seq);
      if (i >= 0) this.journal.splice(i, 1);
      slot.settled = true;
    });
  }

  private async settleSlot(
    entry: ToolEntry,
    slot: { pending?: ToolEntry; attemptId: string; settled: boolean },
  ): Promise<ToolEntry | undefined> {
    const seq = entry.seq;
    let saved: ToolEntry | undefined = entry;
    await this.exclusive(async (append) => {
      const current = await this.authoritativePending(seq);
      if (!this.isPendingOwnedBy(current, slot)) {
        // Entry was manually resolved (void, confirmed, or undone) or superseded while in flight:
        // preserve the operator's decision strictly without appending a stale overwrite.
        slot.settled = true;
        saved = current;
        return;
      }
      const toSave = cloneEntry(entry);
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

  /** Make an approved call and journal it. */
  private async run(
    tool: string,
    args: Record<string, unknown>,
    plan: ToolPlan,
    before: unknown,
    fingerprint: string | undefined,
    options?: RequestOptions,
    ahead?: { pending: ToolEntry; slot: { pending?: ToolEntry; sent: boolean; settled: boolean; attemptId: string } },
  ): Promise<{ result: CallToolResult; entry?: ToolEntry }> {
    if (options?.signal?.aborted) throw abortError(options.signal);
    if (ahead) await this.beginSending(ahead.slot, options?.signal);
    let result: CallToolResult;
    try {
      result = await this.options.call(tool, args, options);
    } catch (err) {
      // Timed out, cancelled or cut off: the wrapped server may have acted. Journal it, so repeating it is caught.
      if (!ahead) throw err;
      throw new ToolCutOffError(await this.unfinished(ahead.slot.pending ?? ahead.pending, `the call did not finish (${(err as Error).message})`, ahead.slot), err as Error);
    }
    if (result.isError) {
      // Nothing happened: nothing to undo.
      if (ahead) await this.voidPending(ahead.slot);
      return { result };
    }

    const data = resultData(result);
    const entry: ToolEntry = {
      kind: 'tool',
      seq: ahead?.pending.seq ?? 0, // numbered below, as it is journaled
      entryId: ahead?.pending.entryId ?? randomUUID(),
      session: this.session,
      at: new Date().toISOString(),
      tool,
      arguments: args,
      reversibility: plan.reversibility,
      strategy: plan.strategy,
      result: data,
      ...(before !== undefined ? { before } : {}),
      ...(fingerprint ? { fingerprint, fingerprintVersion: 2 } : {}),
      status: 'active',
    };
    try {
      const { call, notRestored } = this.inverseOf(plan, args, data, before);
      entry.inverse = call;
      const fromResult = Object.entries(plan.inverse?.arguments ?? {}).filter(([, src]) => 'from' in src && src.from === 'result');
      if (call && fromResult.length) {
        entry.created = fromResult.map(([name]) => ({ name, value: call.arguments[name] }));
        const fromArgs = Object.entries(plan.inverse?.arguments ?? {}).filter(([k, src]) => 'from' in src && src.from === 'args' && call.arguments[k] !== undefined);
        if (fromArgs.length) entry.scope = Object.fromEntries(fromArgs.map(([k]) => [k, call.arguments[k]]));
      }
      if (notRestored.length) {
        entry.undoWarnings = [`undo will not restore ${notRestored.join(', ')}: ${plan.snapshot?.tool} returned no earlier value for ${notRestored.length === 1 ? 'it' : 'them'}`];
      }
    } catch (err) {
      entry.inverseError = (err as Error).message;
      // The plan was a guess that this call disproved: from now on, treat the tool as unknown (approval needed).
      if (plan.reversibility !== 'irreversible' && plan.reversibility !== 'unknown') {
        const downgraded: ToolPlan = { ...plan, reversibility: 'unknown', strategy: 'none', inverse: undefined, reasons: [`its undo could not be worked out from a real call (${entry.inverseError})`, ...plan.reasons] };
        this.plans.set(planKey(plan), downgraded);
        this.downgraded.set(planKey(plan), downgraded);
      }
    }
    if (plan.detectNoop && plan.snapshot && before !== undefined) {
      try {
        const snapArgs = resolve(plan.snapshot, args, undefined, undefined);
        const snapPlan = this.planFor(plan.snapshot.tool, snapArgs);
        if (isAuthorizedReadCall(snapPlan, snapArgs, this.plans.has(planKey(snapPlan)) || this.plans.has(plan.snapshot.tool)).ok) {
          const read = await this.options.call(plan.snapshot.tool, snapArgs);
          if (!read.isError && stableStringify(resultData(read)) === stableStringify(before)) entry.noop = true;
        }
      } catch {
        /* can't tell: undo will call the inverse */
      }
    }
    // The write happened: journal it before anything else can fail.
    let savedEntry: ToolEntry | undefined = entry;
    if (ahead) {
      // Replaces the pending entry written before the call ONLY if ownership was not manually resolved.
      savedEntry = await this.settleSlot(entry, ahead.slot);
    } else {
      await this.exclusive(async (append) => {
        const nextSeq = ++this.seq;
        entry.seq = nextSeq;
        await append(entry);
        this.insert(entry);
      });
    }
    if (savedEntry && savedEntry.inverse && plan.check && this.options.checkConflicts !== false) {
      // Record what the call left, as the server reports it, so undo can tell whether someone changed it since.
      // Attach conditionally under the journal lock so a late check never overwrites an external undo.
      try {
        const checkArgs = resolve(plan.check, args, data, before);
        const checkPlan = this.planFor(plan.check.tool, checkArgs);
        if (isAuthorizedReadCall(checkPlan, checkArgs, this.plans.has(planKey(checkPlan)) || this.plans.has(plan.check.tool)).ok) {
          const touched = Object.keys(args).filter((k) => !(k in checkArgs));
          const after = await this.options.call(plan.check.tool, checkArgs);
          if (!after.isError) {
            const state = resultData(after);
            const expected = Object.fromEntries(touched.filter((k) => getPath(state, k) !== undefined).map((k) => [k, getPath(state, k)]));
            if (Object.keys(expected).length) {
              const checkObj = { tool: plan.check.tool, arguments: checkArgs, expected };
              const targetSeq = savedEntry.seq;
              const targetEntryId = savedEntry.entryId;
              await this.exclusive(async (append) => {
                const latest = this.journal.find((e) => e.seq === targetSeq);
                if (!latest || (targetEntryId && latest.entryId && latest.entryId !== targetEntryId)) return;
                if (latest.status !== 'active' || latest.undoClaim || latest.resolution) return;
                const updated = cloneEntry(latest);
                updated.check = checkObj;
                await append(updated);
                this.insert(updated);
                savedEntry!.check = checkObj;
              });
            }
          }
        }
      } catch {
        /* no check possible; undo proceeds unchecked */
      }
    }
    return { result, entry: savedEntry };
  }

  /** The call was sent but didn't finish: it may or may not have happened. Replaces its pending entry if still owned. */
  private async unfinished(pending: ToolEntry, why: string, slot?: { pending?: ToolEntry; attemptId: string; settled: boolean }): Promise<ToolEntry> {
    const entry: ToolEntry = { ...pending, at: new Date().toISOString(), outcome: 'unknown', inverseError: `${why}, so whether it happened is unknown` };
    delete entry.pendingOwner;
    if (slot) return (await this.settleSlot(entry, slot)) ?? entry;
    await this.store.save(entry);
    this.insert(entry);
    return entry;
  }

  /** Add or replace an entry in seq order (syncing in place after commit when entryId matches). */
  private insert(entry: ToolEntry) {
    const existing = this.journal.findIndex((x) => x.seq === entry.seq);
    if (existing >= 0) {
      const cur = this.journal[existing]!;
      if (!cur.entryId || !entry.entryId || cur.entryId === entry.entryId) {
        syncToolEntryInPlace(cur as unknown as Record<string, unknown>, entry as unknown as Record<string, unknown>);
      } else {
        this.journal[existing] = entry;
      }
      return;
    }
    let i = this.journal.length;
    while (i > 0 && this.journal[i - 1]!.seq > entry.seq) i--;
    this.journal.splice(i, 0, entry);
  }

  /** Bring in what other writers of the journal added since it was last read. */
  async refresh(): Promise<void> {
    if (this.store.updateFor) await this.store.updateFor(this, async (newer, _append, meta) => this.merge(newer, meta));
    else if (this.store.update) await this.store.update(async (newer, _append, meta) => this.merge(newer, meta));
  }

  /** Run `fn` as the journal's only writer, after merging what other writers added; `append` saves in the same turn. */
  private async exclusive<T>(fn: (append: (entry: ToolEntry) => Promise<void>) => Promise<T>): Promise<T> {
    if (this.store.updateFor) {
      return this.store.updateFor(this, (newer, append, meta) => {
        this.merge(newer, meta);
        return fn(append);
      });
    }
    if (!this.store.update) return fn((e) => this.store.save(e));
    return this.store.update((newer, append, meta) => {
      this.merge(newer, meta);
      return fn(append);
    });
  }

  /** Merge entries written since the last read (always authoritative; active undos work on isolated copies). */
  private merge(newer: ToolEntry[], meta?: JournalUpdateMeta) {
    if (meta?.highWaterSeq !== undefined) this.seq = Math.max(this.seq, meta.highWaterSeq);
    const latest = new Map<number, ToolEntry>();
    for (const e of newer) {
      this.seq = Math.max(this.seq, e.seq);
      if (e.kind !== 'tool') continue;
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
        this.ownPending.set(e.seq, e);
      }
      const i = this.journal.findIndex((x) => x.seq === e.seq);
      if (e.outcome === 'void') {
        if (i >= 0) this.journal.splice(i, 1);
        continue;
      }
      if (i >= 0) {
        this.insert(e);
        continue;
      }
      this.journal.push(e);
      added = true;
    }
    if (added) this.journal.sort((a, b) => a.seq - b.seq);
  }

  private inverseOf(plan: ToolPlan, args: Record<string, unknown>, data: unknown, before: unknown): { call?: ToolCall; notRestored: string[] } {
    if (!plan.inverse) return { notRestored: [] };
    const out = resolve(plan.inverse, args, data, before);
    let notRestored: string[] = [];
    if (plan.restoreSent) {
      if (before === undefined) throw new Error(`${plan.snapshot?.tool} could not read the old values before the call`);
      const sent = Object.keys(args).filter((k) => !plan.restoreSent!.includes(k) && k !== plan.dispatch?.arg);
      const restorable = sent.filter((k) => getPath(before, k) !== undefined);
      if (!restorable.length) throw new Error(`the old values of ${sent.join(', ')} were not in what ${plan.snapshot?.tool} returned`);
      for (const k of restorable) out[k] = getPath(before, k);
      notRestored = sent.filter((k) => !restorable.includes(k));
    }
    return { call: { tool: plan.inverse.tool, arguments: out }, notRestored };
  }

  /** Later, not-undone calls that use an id this entry created: the same argument name and value, or an id-like string (4+ characters) anywhere. */
  dependentsOf(entry: ToolEntry): ToolEntry[] {
    if (!entry.created?.length) return [];
    const ids = entry.created.flatMap(({ name, value }) => (Array.isArray(value) ? value : [value]).map((v) => ({ name, v })));
    return this.journal.filter(
      (e) =>
        e.seq > entry.seq &&
        e.status !== 'undone' &&
        !!e.inverse &&
        ids.some(({ name, v }) => (usesArg(e.arguments, name, v) && sameScope(entry.scope, e.arguments)) || (typeof v === 'string' && v.length >= 4 && mentions(e.arguments, v))),
    );
  }

  /** Every later entry that depends on this one, directly or through others (what a cascade would undo). */
  allDependentsOf(entry: ToolEntry): ToolEntry[] {
    const seen = new Map<number, ToolEntry>();
    const queue = this.dependentsOf(entry);
    while (queue.length) {
      const d = queue.shift()!;
      if (seen.has(d.seq)) continue;
      seen.set(d.seq, d);
      queue.push(...this.dependentsOf(d));
    }
    return [...seen.values()].sort((a, b) => a.seq - b.seq);
  }

  /**
   * Undo one entry (default: this session's most recent active one). With `cascade`, later calls that use
   * what it created are undone first, after its own checks pass. `undone` collects every entry undone.
   */
  async undo(
    target?: number | ToolEntry,
    opts: { force?: boolean; cascade?: boolean; cascadeWithin?: string; undone?: ToolEntry[]; dependentsChecked?: boolean } = {},
  ): Promise<ToolEntry> {
    // Other writers' later calls or external undos of this entry must be visible before we act.
    if (!opts.dependentsChecked) await this.refresh();
    const defaultEntry = [...this.journal].reverse().find((e) => e.session === this.session && e.status !== 'undone');
    const requestedSeq = typeof target === 'object' ? target.seq : target ?? defaultEntry?.seq;
    if (requestedSeq === undefined) throw new Error('Nothing to undo');

    const attemptId = randomUUID();
    const claim = {
      attemptId,
      session: this.session,
      pid: process.pid,
      host: hostname(),
      at: new Date().toISOString(),
      runtimeId: getRuntimeInstanceId(),
    };
    let entry: ToolEntry | undefined;
    let claimedSeq: number | undefined;
    let dependents: ToolEntry[] = [];
    let undoSent = false;
    let settledUndo = false;
    let claimLost = false;
    try {
      await this.exclusive(async (append) => {
        const latest = this.journal.find((e) => e.seq === requestedSeq);
        if (!latest) throw new Error(`No journal entry #${requestedSeq}`);
        if (typeof target === 'object' && !matchesToolIdentity(latest, target)) {
          throw new ToolUndoError(`Stale entry reference for #${requestedSeq} (entry was replaced or pruned)`, latest);
        }
        if (latest.status === 'undone') throw new ToolUndoError(`Entry #${latest.seq} is already undone`, latest);
        if (this.undoing.has(latest.seq)) throw new ToolUndoError(`Entry #${latest.seq} is already being undone`, latest);
        if (latest.undoClaim) {
          if (isUndoOwnerAlive(latest.undoClaim)) {
            throw new ToolUndoError(`Entry #${latest.seq} is already being undone`, latest);
          }
          if (!opts.force) {
            throw new ToolUndoError(
              `Entry #${latest.seq} (${latest.tool}) has an interrupted undo attempt from pid ${latest.undoClaim.pid} on ${latest.undoClaim.host}; verify state and retry with force`,
              latest,
            );
          }
        }
        if (!latest.noop) {
          // Always revalidate session scope on EVERY claim (top-level and recursive).
          if (opts.cascadeWithin !== undefined && opts.dependentsChecked && latest.session !== opts.cascadeWithin) {
            throw new ToolDependencyError(latest, [latest], [], true);
          }
          dependents = this.dependentsOf(latest);
          const others =
            dependents.length && opts.cascadeWithin !== undefined
              ? this.allDependentsOf(latest).filter((d) => d.session !== opts.cascadeWithin)
              : [];
          if (dependents.length && !opts.cascade) throw new ToolDependencyError(latest, dependents, others);
          if (others.length) throw new ToolDependencyError(latest, others, [], true);
          if (!latest.inverse) {
            const failedCopy = cloneEntry(latest);
            failedCopy.status = 'failed';
            failedCopy.undoError = `cannot be undone: ${latest.inverseError ?? describeNoInverse(latest)}`;
            await append(failedCopy);
            this.insert(failedCopy);
            throw new ToolUndoError(`Entry #${failedCopy.seq} (${failedCopy.tool}) ${failedCopy.undoError}`, failedCopy);
          }
        }
        const claimedCopy = cloneEntry(latest);
        claimedCopy.undoClaim = claim;
        this.undoing.add(claimedCopy.seq);
        claimedSeq = claimedCopy.seq;
        registerLiveUndoAttempt(attemptId);
        await append(claimedCopy);
        this.insert(claimedCopy);
        entry = cloneEntry(claimedCopy);
      });

      const work = entry!;
      if (work.noop) {
        work.undoWarnings = [...(work.undoWarnings ?? []), 'the call changed nothing, so there was nothing to undo'];
        const finished = await this.finish(work, attemptId);
        settledUndo = true;
        opts.undone?.push(finished);
        return finished;
      }

      // Undo what depends on this entry first: its own conflict check then compares against the state those calls
      // were undone to (an item created and then edited in the same session is cascaded back, not refused as changed).
      const cascaded: ToolEntry[] = [];
      let pendingDeps = dependents;
      while (pendingDeps.length) {
        for (const d of [...pendingDeps].reverse()) {
          const curDep = this.journal.find((e) => e.seq === d.seq);
          if (curDep && curDep.status !== 'undone') await this.undo(curDep, { ...opts, dependentsChecked: true });
          const afterDep = this.journal.find((e) => e.seq === d.seq);
          if (afterDep?.status === 'undone' && !cascaded.some((x) => x.seq === afterDep.seq)) cascaded.push(afterDep);
        }
        await this.refresh();
        pendingDeps = this.dependentsOf(work);
        if (pendingDeps.length) {
          const others =
            opts.cascadeWithin !== undefined ? this.allDependentsOf(work).filter((d) => d.session !== opts.cascadeWithin) : [];
          if (!opts.cascade) throw new ToolDependencyError(work, pendingDeps, others);
          if (others.length) throw new ToolDependencyError(work, others, [], true);
        }
      }
      const alsoUndone = cascaded.length ? ` The calls that depended on it were already undone: ${cascaded.map((d) => `#${d.seq} ${d.tool}`).join(', ')}.` : '';

      const entrySecrets = collectSecretStrings({ arguments: work.arguments, inverse: work.inverse, check: work.check, result: work.result });
      if (work.check && !opts.force && this.options.checkConflicts !== false) {
        const checkPlan = this.planFor(work.check.tool, work.check.arguments);
        const checkAuth = isAuthorizedReadCall(checkPlan, work.check.arguments, this.plans.has(planKey(checkPlan)) || this.plans.has(work.check.tool));
        if (!checkAuth.ok) {
          throw new ToolUndoError(`Undo of #${work.seq}: refusing to run non-read-only conflict check tool ${work.check.tool} (${checkAuth.reason}). Pass force to undo without checking.${alsoUndone}`, work);
        }
        const read = await this.options.call(work.check.tool, work.check.arguments);
        if (read.isError) {
          const safeErr = redactFreeText(errorText(read), entrySecrets);
          // Tool errors carry no status code: "not found" can't be told from an outage or a permissions error, so don't guess.
          throw new ToolUndoError(`Undo of #${work.seq}: could not read the current state (${work.check.tool}: ${safeErr}). Pass force to undo without checking.${alsoUndone}`, work);
        }
        const state = resultData(read);
        const conflicts = Object.entries(work.check.expected)
          .filter(([k, v]) => stableStringify(getPath(state, k)) !== stableStringify(v))
          .map(([field, expected]) => ({ field, expected, actual: getPath(state, field) }));
        if (conflicts.length) {
          work.status = 'conflict';
          work.undoError = 'changed since the call';
          delete work.undoClaim;
          await this.settleUndo(work, attemptId, false);
          settledUndo = true;
          throw new ToolConflictError(work, conflicts, alsoUndone);
        }
      }

      // Authoritative pre-send ownership & dependency verification right before dispatching the inverse tool.
      await this.beginUndoSending(work, claim, opts, () => {
        claimLost = true;
      });
      undoSent = true;
      const res = await this.options.call(work.inverse!.tool, work.inverse!.arguments);
      if (res.isError) {
        const safeErr = redactFreeText(errorText(res), entrySecrets);
        work.status = 'failed';
        work.undoError = `${work.inverse!.tool} failed: ${safeErr}`;
        delete work.undoClaim;
        await this.settleUndo(work, attemptId, false);
        settledUndo = true;
        throw new ToolUndoError(`Undo of #${work.seq} (${work.tool}) failed: ${work.undoError}${alsoUndone && `.${alsoUndone}`}`, work);
      }
      const finished = await this.finish(work, attemptId);
      settledUndo = true;
      opts.undone?.push(finished);
      return finished;
    } catch (err) {
      if (entry && !settledUndo && !claimLost) {
        const recovery = cloneEntry(entry);
        const entrySecrets = collectSecretStrings({ arguments: recovery.arguments, inverse: recovery.inverse, check: recovery.check });
        if (undoSent) {
          recovery.status = 'failed';
          recovery.undoError = `undo did not finish (${redactFreeText((err as Error).message, entrySecrets)})`;
          recovery.undoClaim = { ...claim, sent: true };
          await this.settleUndo(recovery, attemptId, false).catch(() => undefined);
        } else {
          if (recovery.status === 'undone') recovery.status = 'active';
          delete recovery.undoClaim;
          await this.settleUndo(recovery, attemptId, false).catch(() => undefined);
        }
      } else if (!entry && claimedSeq !== undefined) {
        await this.refresh().catch(() => undefined);
      }
      throw err;
    } finally {
      unregisterLiveUndoAttempt(attemptId);
      if (claimedSeq !== undefined) this.undoing.delete(claimedSeq);
    }
  }

  private async beginUndoSending(
    work: ToolEntry,
    claim: { attemptId: string; session: string; pid: number; host: string; at: string; runtimeId?: string },
    opts: { cascadeWithin?: string },
    onClaimLost: () => void,
  ): Promise<void> {
    await this.exclusive(async (append) => {
      const existing = this.journal.find((e) => e.seq === work.seq);
      if (
        !existing ||
        !matchesToolIdentity(existing, work) ||
        existing.status === 'undone' ||
        !existing.undoClaim ||
        existing.undoClaim.attemptId !== claim.attemptId
      ) {
        onClaimLost();
        throw new ToolUndoError(
          `Undo of #${work.seq} (${work.tool}) lost claim ownership before sending (entry was resolved, pruned, or superseded)`,
          existing ?? work,
        );
      }
      const latestDeps = this.dependentsOf(existing);
      if (latestDeps.length) {
        const others =
          opts.cascadeWithin !== undefined ? this.allDependentsOf(existing).filter((d) => d.session !== opts.cascadeWithin) : [];
        if (others.length) throw new ToolDependencyError(existing, others, [], true);
        throw new ToolDependencyError(existing, latestDeps, others);
      }
      if (!existing.undoClaim.sent) {
        const sendingCopy = cloneEntry(existing);
        sendingCopy.undoClaim = { ...sendingCopy.undoClaim!, sent: true };
        await append(sendingCopy);
        this.insert(sendingCopy);
      }
    });
  }

  private async settleUndo(candidate: ToolEntry, attemptId: string, requireOwned = true): Promise<ToolEntry> {
    let applied = false;
    let authoritative: ToolEntry | undefined;
    await this.exclusive(async (append) => {
      const existing = this.journal.find((e) => e.seq === candidate.seq);
      authoritative = existing;
      if (
        !existing ||
        !matchesToolIdentity(existing, candidate) ||
        existing.status === 'undone' ||
        !existing.undoClaim ||
        existing.undoClaim.attemptId !== attemptId
      ) {
        return;
      }
      const toSave = cloneEntry(candidate);
      await append(toSave);
      this.insert(toSave);
      authoritative = this.journal.find((e) => e.seq === candidate.seq) ?? toSave;
      applied = true;
    });
    if (!applied && requireOwned) {
      throw new ToolUndoError(
        `Undo of #${candidate.seq} (${candidate.tool}) lost claim ownership before settlement (entry was resolved, pruned, or superseded)`,
        authoritative ?? candidate,
      );
    }
    return authoritative ?? candidate;
  }

  private async finish(entry: ToolEntry, attemptId?: string): Promise<ToolEntry> {
    const finished = cloneEntry(entry);
    finished.status = 'undone';
    finished.undoError = undefined;
    delete finished.undoClaim;
    if (attemptId) return await this.settleUndo(finished, attemptId, true);
    await this.store.save(finished);
    this.insert(finished);
    return this.journal.find((e) => e.seq === finished.seq) ?? finished;
  }

  /** Undo entries newest first: all of them, one session's, or those after a checkpoint. */
  async undoAll(opts: { force?: boolean; cascade?: boolean; after?: number; session?: string } = {}): Promise<{ undone: ToolEntry[]; failed: Array<{ entry: ToolEntry; error: Error }> }> {
    await this.refresh();
    const undone: ToolEntry[] = [];
    const failed: Array<{ entry: ToolEntry; error: Error }> = [];
    for (const entry of [...this.journal].reverse()) {
      if (entry.status === 'undone' || (opts.after !== undefined && entry.seq <= opts.after) || (opts.session !== undefined && entry.session !== opts.session)) continue;
      const latest = this.journal.find((e) => e.seq === entry.seq);
      if (!latest || latest.status === 'undone') continue; // a cascade or external undo earlier in this loop may have undone it
      try {
        // Rolling back one session never cascades into another session's writes.
        await this.undo(latest, { ...opts, undone, ...(opts.session !== undefined ? { cascadeWithin: opts.session } : {}) }); // also collects what a cascade undid
      } catch (err) {
        failed.push({ entry: latest, error: err as Error });
      }
    }
    return { undone, failed };
  }

  /** The current position, to roll back to with undoAll({ after }). */
  checkpoint(): number {
    return this.seq;
  }
}

/** Same tool, same arguments (key order ignored): what makes a call a replay of an earlier one. */
function fingerprintOf(tool: string, args: Record<string, unknown>): string {
  return createHash('sha256').update(stableStringify({ tool, arguments: args })).digest('hex').slice(0, 32);
}

/** Legacy pre-0.3.0 wrap fingerprint (JS numeric-index + UTF-16 key ordering). */
function legacyWrapFingerprintOf(tool: string, args: Record<string, unknown>): string {
  return createHash('sha256').update(legacyStableStringify({ tool, arguments: args })).digest('hex').slice(0, 32);
}

function describeNoInverse(entry: ToolEntry): string {
  return entry.reversibility === 'irreversible' ? 'it is irreversible' : 'no tool undoes it';
}

/** Whether `args` passes `value` under the argument `name`, at any depth (or in an array under it). */
function usesArg(args: unknown, name: string, value: unknown): boolean {
  if (Array.isArray(args)) return args.some((x) => usesArg(x, name, value));
  if (!args || typeof args !== 'object') return false;
  return Object.entries(args).some(
    ([k, v]) => (k === name && (stableStringify(v) === stableStringify(value) || (Array.isArray(v) && v.some((x) => stableStringify(x) === stableStringify(value))))) || usesArg(v, name, value),
  );
}

/** Whether a later call's arguments agree with where something was created (same owner/repo), where they name it at all. */
function sameScope(scope: Record<string, unknown> | undefined, args: Record<string, unknown>): boolean {
  return Object.entries(scope ?? {}).every(([k, v]) => args[k] === undefined || stableStringify(args[k]) === stableStringify(v));
}

/** Whether a string appears as a value anywhere in `args`. */
function mentions(args: unknown, value: string): boolean {
  if (args === value) return true;
  if (Array.isArray(args)) return args.some((x) => mentions(x, value));
  return !!args && typeof args === 'object' && Object.values(args).some((x) => mentions(x, value));
}

/** Resolve a template's arguments against the original call. Throws when a needed value is missing. */
function resolve(t: ToolCallTemplate, args: Record<string, unknown>, data: unknown, before: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, src] of Object.entries(t.arguments)) {
    const value = valueOf(src, args, data, before);
    if (value !== undefined) out[name] = value;
    else if (!('from' in src && ((src.from === 'args' && !src.required) || (src.from === 'before' && src.optional)))) {
      const where = 'value' in src ? 'value' : src.from === 'result' ? `result (${src.keys.join(' / ')})` : `${src.from}.${src.key}`;
      throw new Error(`${t.tool} needs ${name}, and the ${where} was not there`);
    }
  }
  return out;
}

function valueOf(src: ArgSource, args: Record<string, unknown>, data: unknown, before: unknown): unknown {
  if ('value' in src) return src.value;
  if (src.from === 'args') return args[src.key];
  if (src.from === 'before') return getPath(before, src.key);
  for (const k of src.keys) {
    const v = pick(data, k);
    if (v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)) return v;
  }
  return undefined;
}

/** getPath, plus `items[].id` (that field of every item; undefined if any item lacks it). */
function pick(data: unknown, key: string): unknown {
  const i = key.indexOf('[].');
  if (i === -1) return getPath(data, key);
  const list = i === 0 ? data : getPath(data, key.slice(0, i));
  if (!Array.isArray(list)) return undefined;
  const values = list.map((x) => getPath(x, key.slice(i + 3)));
  return values.every((v) => v !== undefined && v !== null) ? values : undefined;
}
