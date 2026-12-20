import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  describeEntry,
  FileJournalStore,
  liveEntries,
  loadSpec,
  MemoryJournalStore,
  parseDurationMs,
  parseSpec,
  ReplayBlockedError,
  RequestCutOffError,
  UndoableClient,
  UndoError,
  type ApiSpec,
  type JournalEntry,
  type UndoPlan,
} from '../src/index.js';
import { stableStringify } from '../src/runtime.js';
import { startTodoServer } from '../examples/todo-api/server.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const tsx = join(root, 'node_modules/.bin/tsx');
const cli = join(root, 'src/cli.ts');
const specPath = join(root, 'examples/todo-api/openapi.yaml');

let server: Awaited<ReturnType<typeof startTodoServer>>;
let spec: ApiSpec;
let dir: string;

beforeAll(async () => {
  server = await startTodoServer();
  spec = await loadSpec(specPath);
  dir = await mkdtemp(join(tmpdir(), 'undogen-journal-ops-'));
});

afterAll(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

async function runCli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await promisify(execFile)(tsx, [cli, ...args], {
      cwd: dir,
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

const idOf = (r: { data: unknown }) => (r.data as { id: string }).id;

function makeEntry(overrides: Partial<JournalEntry> & Pick<JournalEntry, 'seq'>): JournalEntry {
  return {
    session: 's1',
    at: '2026-01-01T00:00:00.000Z',
    operationId: 'createTodo',
    request: { operationId: 'createTodo', method: 'post', path: '/todos', pathTemplate: '/todos', params: {} },
    response: { status: 201, data: { id: `t${overrides.seq}` }, headers: {} },
    plan: { reversibility: 'reversible', strategy: 'delete-created', confidence: 0.9 },
    inverse: { operationId: 'deleteTodo', method: 'delete', path: `/todos/t${overrides.seq}`, pathTemplate: '/todos/{todoId}', params: { todoId: `t${overrides.seq}` } },
    status: 'active',
    undone: false,
    ...overrides,
  };
}

function readOnlyGuardFetch(methods: string[] = []): typeof fetch {
  return async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    methods.push(method);
    if (method !== 'GET' && method !== 'HEAD') {
      throw new Error(`Unexpected mutating request during dry-run: ${method} ${String(input)}`);
    }
    return fetch(input, init);
  };
}

describe('parseDurationMs', () => {
  it('parses valid integer and decimal durations', () => {
    expect(parseDurationMs('30s')).toBe(30_000);
    expect(parseDurationMs('1.5m')).toBe(90_000);
    expect(parseDurationMs('2h')).toBe(7_200_000);
    expect(parseDurationMs('7d')).toBe(604_800_000);
    expect(parseDurationMs('4w')).toBe(2_419_200_000);
    expect(parseDurationMs(' 10S ')).toBe(10_000);
  });

  it('rejects invalid durations', () => {
    for (const bad of ['', '0s', '-5d', '10', '1y', 'abc', '1.2.3d', 'NaNd']) {
      expect(() => parseDurationMs(bad)).toThrow();
    }
  });
});

describe('planUndo and planUndoAll', () => {
  it('previews ready, already-undone, missing, noop, no-inverse, cut-off, conflict, force, and dependents without mutating', async () => {
    const journalPath = join(dir, 'plan-all-statuses.jsonl');
    const store = new FileJournalStore(journalPath);
    const writer = await UndoableClient.open({ spec, baseUrl: server.url, store, session: 's1' });

    const created = await writer.call('createTodo', { body: { title: 'orig' } });
    const todoId = idOf(created);
    const updated = await writer.call('updateTodo', { params: { todoId }, body: { title: 'agent-edit' } });
    const reminder = await writer.call('sendReminder', { params: { todoId } }).catch(() => undefined);
    expect(reminder).toBeUndefined();

    // Seed an irreversible (no-inverse), a pending (cut-off), and a noop entry directly in the store.
    await store.save(
      makeEntry({
        seq: 3,
        session: 's1',
        operationId: 'sendReminder',
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
        inverse: null,
        inverseError: 'No inverse for this operation',
        fingerprint: 'fp-sent',
      }),
    );
    await store.save(
      makeEntry({
        seq: 4,
        session: 's1',
        operationId: 'sendReminder',
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
        inverse: null,
        inverseError: 'it was started but no result was recorded, so whether it happened is unknown',
        fingerprint: 'fp-pending',
        outcome: 'pending',
      }),
    );
    await store.save(
      makeEntry({
        seq: 5,
        session: 's1',
        operationId: 'noopOp',
        plan: { reversibility: 'reversible', strategy: 'no-side-effects', confidence: 0.9 },
        inverse: null,
        noop: true,
      }),
    );
    await store.save(
      makeEntry({
        seq: 6,
        session: 's1',
        operationId: 'updateTodo',
        status: 'undone',
        undone: true,
      }),
    );

    const beforeBytes = await readFile(journalPath, 'utf8');
    const methods: string[] = [];
    const planner = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: new FileJournalStore(journalPath),
      fetch: readOnlyGuardFetch(methods),
    });

    // Missing explicit target
    const missing = await planner.planUndo(999);
    expect(missing).toMatchObject({ ok: false, ready: 0, noop: 0, blocked: 1 });
    expect(missing.steps[0]).toMatchObject({ seq: 999, status: 'missing', willRun: false, inverse: null });

    // Already undone
    const already = await planner.planUndo(6);
    expect(already).toMatchObject({ ok: true, ready: 0, noop: 0, blocked: 0 });
    expect(already.steps[0]).toMatchObject({ seq: 6, status: 'already-undone', willRun: false });

    // Noop
    const noop = await planner.planUndo(5);
    expect(noop).toMatchObject({ ok: true, ready: 0, noop: 1, blocked: 0 });
    expect(noop.steps[0]).toMatchObject({ seq: 5, status: 'noop', willRun: false, inverse: null });

    // Cut-off
    const cutOff = await planner.planUndo(4);
    expect(cutOff).toMatchObject({ ok: false, ready: 0, noop: 0, blocked: 1 });
    expect(cutOff.steps[0]).toMatchObject({ seq: 4, status: 'cut-off', willRun: false, inverse: null });

    // No inverse
    const noInv = await planner.planUndo(3);
    expect(noInv).toMatchObject({ ok: false, ready: 0, noop: 0, blocked: 1 });
    expect(noInv.steps[0]).toMatchObject({ seq: 3, status: 'no-inverse', willRun: false, inverse: null });

    // Ready single entry
    const ready = await planner.planUndo(updated.entry!.seq);
    expect(ready).toMatchObject({ ok: true, ready: 1, noop: 0, blocked: 0 });
    expect(ready.steps[0]).toMatchObject({
      seq: updated.entry!.seq,
      operationId: 'updateTodo',
      status: 'ready',
      willRun: true,
    });
    expect(ready.steps[0]!.inverse).toMatchObject({ method: 'patch', path: `/todos/${todoId}` });

    // Blocked by dependents (no cascade)
    const blocked = await planner.planUndo(created.entry!.seq);
    expect(blocked).toMatchObject({ ok: false, ready: 0, noop: 0, blocked: 1 });
    expect(blocked.steps[0]).toMatchObject({
      seq: created.entry!.seq,
      status: 'blocked-by-dependents',
      willRun: false,
      dependents: [{ seq: updated.entry!.seq, operationId: 'updateTodo', session: 's1' }],
    });

    // Cascade resolves dependent first and simulates PATCH so createTodo is ready
    const cascaded = await planner.planUndo(created.entry!.seq, { cascade: true });
    expect(cascaded).toMatchObject({ ok: true, ready: 2, noop: 0, blocked: 0 });
    expect(cascaded.steps.map((s) => ({ seq: s.seq, status: s.status, cascade: !!s.cascade }))).toEqual([
      { seq: updated.entry!.seq, status: 'ready', cascade: true },
      { seq: created.entry!.seq, status: 'ready', cascade: false },
    ]);

    // External conflicting edit
    await new UndoableClient({ spec, baseUrl: server.url }).call('updateTodo', {
      params: { todoId },
      body: { title: 'human-edit' },
    });
    const conflict = await planner.planUndo(updated.entry!.seq);
    expect(conflict).toMatchObject({ ok: false, ready: 0, noop: 0, blocked: 1 });
    expect(conflict.steps[0]!.status).toBe('conflict');
    expect(conflict.steps[0]!.willRun).toBe(false);
    expect(conflict.steps[0]!.conflicts).toEqual([{ field: 'title', expected: 'agent-edit', actual: 'human-edit' }]);

    // Force turns conflict into ready with warning
    const forced = await planner.planUndo(updated.entry!.seq, { force: true });
    expect(forced).toMatchObject({ ok: true, ready: 1, noop: 0, blocked: 0 });
    expect(forced.steps[0]!.status).toBe('ready');
    expect(forced.steps[0]!.willRun).toBe(true);
    expect(forced.steps[0]!.conflicts).toEqual([{ field: 'title', expected: 'agent-edit', actual: 'human-edit' }]);
    expect(forced.steps[0]!.warnings).toEqual(['--force would overwrite 1 conflict(s)']);

    // Zero mutating HTTP calls and zero journal changes!
    expect(methods.every((m) => m === 'GET')).toBe(true);
    expect(await readFile(journalPath, 'utf8')).toBe(beforeBytes);
    expect(planner.journal.find((e) => e.seq === updated.entry!.seq)!.status).toBe('active');
    expect(planner.journal.find((e) => e.seq === updated.entry!.seq)!.undone).toBe(false);
  });

  it('planUndoAll tracks planned dependents newest-first and handles clean create -> update -> update chains', async () => {
    const store = new MemoryJournalStore();
    const client = await UndoableClient.open({ spec, baseUrl: server.url, store, session: 's-chain' });
    const created = await client.call('createTodo', { body: { title: 'a', done: false } });
    const todoId = idOf(created);
    await client.call('updateTodo', { params: { todoId }, body: { title: 'b' } });
    await client.call('updateTodo', { params: { todoId }, body: { title: 'c' } });

    const methods: string[] = [];
    const planner = new UndoableClient({ spec, baseUrl: server.url, store, fetch: readOnlyGuardFetch(methods) });
    const plan = await planner.planUndoAll();
    expect(plan).toMatchObject({ ok: true, ready: 3, noop: 0, blocked: 0 });
    expect(plan.steps.map((s) => s.seq)).toEqual([3, 2, 1]);
    expect(methods.every((m) => m === 'GET')).toBe(true);

    // An external change to an untouched field (`done`) is STILL caught on #1!
    await new UndoableClient({ spec, baseUrl: server.url }).call('updateTodo', {
      params: { todoId },
      body: { done: true },
    });
    const planWithExternal = await planner.planUndoAll();
    expect(planWithExternal.ok).toBe(false);
    expect(planWithExternal.steps.map((s) => ({ seq: s.seq, status: s.status }))).toEqual([
      { seq: 3, status: 'ready' },
      { seq: 2, status: 'ready' },
      { seq: 1, status: 'conflict' },
    ]);
    expect(planWithExternal.steps[2]!.conflicts).toEqual([{ field: 'done', expected: false, actual: true }]);
  });

  it('planUndo returns empty ok plan when nothing is left to undo', async () => {
    const client = new UndoableClient({ spec, baseUrl: server.url, fetch: readOnlyGuardFetch() });
    expect(await client.planUndo()).toEqual({ steps: [], ok: true, ready: 0, noop: 0, blocked: 0 });
  });

  it('planUndoAll respects session boundaries for cascadeWithin', async () => {
    const journalPath = join(dir, 'plan-sessions.jsonl');
    const store = new FileJournalStore(journalPath);
    const s1 = await UndoableClient.open({ spec, baseUrl: server.url, store, session: 's1' });
    const created = await s1.call('createTodo', { body: { title: 'shared' } });
    const todoId = idOf(created);
    const s2 = await UndoableClient.open({ spec, baseUrl: server.url, store, session: 's2' });
    await s2.call('updateTodo', { params: { todoId }, body: { title: 's2-edit' } });

    const planner = await UndoableClient.open({ spec, baseUrl: server.url, store, fetch: readOnlyGuardFetch() });
    const plan = await planner.planUndoAll({ session: 's1', cascade: true });
    expect(plan.ok).toBe(false);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]).toMatchObject({
      seq: created.entry!.seq,
      status: 'blocked-by-dependents',
      willRun: false,
      dependents: [{ seq: 2, operationId: 'updateTodo', session: 's2' }],
    });
  });

  it('CLI undo --dry-run supports human output, --json, and exit codes 0 and 1 without modifying state', async () => {
    const journalPath = join(dir, 'cli-dry-run.jsonl');
    const store = new FileJournalStore(journalPath);
    const client = await UndoableClient.open({ spec, baseUrl: server.url, store, session: 'cli' });
    const created = await client.call('createTodo', { body: { title: 'dry-cli' } });
    const todoId = idOf(created);
    const before = await readFile(journalPath, 'utf8');

    const okHuman = await runCli('undo', specPath, '--base-url', server.url, '--journal', journalPath, '--dry-run');
    expect(okHuman.code).toBe(0);
    expect(okHuman.stdout).toContain('ready');
    expect(okHuman.stdout).toContain(`DELETE /todos/${todoId}`);
    expect(okHuman.stdout).toContain('dry run: 1 ready · 0 noop · 0 blocked');

    const okJson = await runCli('undo', specPath, '--base-url', server.url, '--journal', journalPath, '--all', '--dry-run', '--json');
    expect(okJson.code).toBe(0);
    const parsedOk = JSON.parse(okJson.stdout) as UndoPlan;
    expect(parsedOk).toMatchObject({ ok: true, ready: 1, noop: 0, blocked: 0 });

    // Cause a conflict -> exit 1
    await new UndoableClient({ spec, baseUrl: server.url }).call('updateTodo', {
      params: { todoId },
      body: { title: 'changed-externally' },
    });
    const conflictJson = await runCli('undo', specPath, '--base-url', server.url, '--journal', journalPath, '--dry-run', '--json');
    expect(conflictJson.code).toBe(1);
    const parsedConflict = JSON.parse(conflictJson.stdout) as UndoPlan;
    expect(parsedConflict.ok).toBe(false);
    expect(parsedConflict.steps[0]!.status).toBe('conflict');

    // Resource still exists and journal untouched
    expect((await fetch(`${server.url}/todos/${todoId}`)).status).toBe(200);
    expect(await readFile(journalPath, 'utf8')).toBe(before);
  });
});

describe('resolve', () => {
  it('reconciles pending/unknown entries on MemoryJournalStore and UndoableClient', async () => {
    const store = new MemoryJournalStore();
    await store.save(
      makeEntry({
        seq: 1,
        operationId: 'sendReminder',
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
        inverse: null,
        fingerprint: 'fp1',
        outcome: 'unknown',
      }),
    );
    await store.save(
      makeEntry({
        seq: 2,
        operationId: 'sendReminder',
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
        inverse: null,
        fingerprint: 'fp2',
        outcome: 'pending',
      }),
    );
    await store.save(
      makeEntry({
        seq: 3,
        operationId: 'sendReminder',
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
        inverse: null,
        fingerprint: 'fp3',
        outcome: 'unknown',
      }),
    );
    await store.save(makeEntry({ seq: 4, operationId: 'createTodo' }));

    const client = await UndoableClient.open({ spec, baseUrl: server.url, store });

    const confirmed = await client.resolve(1, 'confirmed', { note: 'verified in inbox' });
    expect(confirmed.outcome).toBeUndefined();
    expect(confirmed.status).toBe('active');
    expect(confirmed.undone).toBe(false);
    expect(confirmed.fingerprint).toBe('fp1');
    expect(confirmed.resolution).toMatchObject({ as: 'confirmed', note: 'verified in inbox' });
    expect(confirmed.inverseError).toContain('confirmed');

    const voided = await client.resolve(2, 'void', { note: 'never sent' });
    expect(voided.outcome).toBe('void');
    expect(voided.resolution).toMatchObject({ as: 'void', note: 'never sent' });
    expect(client.journal.find((e) => e.seq === 2)).toBeUndefined();
    expect((await store.load()).find((e) => e.seq === 2)).toBeUndefined();

    const undone = await client.resolve(3, 'undone');
    expect(undone.outcome).toBeUndefined();
    expect(undone.status).toBe('undone');
    expect(undone.undone).toBe(true);
    expect(undone.resolution).toMatchObject({ as: 'undone' });
    expect(undone.resolution!.note).toBeUndefined();

    // Non-unresolved and missing entries throw UndoError
    await expect(client.resolve(1, 'void')).rejects.toBeInstanceOf(UndoError);
    await expect(client.resolve(2, 'confirmed')).rejects.toBeInstanceOf(UndoError);
    await expect(client.resolve(3, 'confirmed')).rejects.toBeInstanceOf(UndoError);
    await expect(client.resolve(4, 'confirmed')).rejects.toBeInstanceOf(UndoError);
    await expect(client.resolve(99, 'void')).rejects.toBeInstanceOf(UndoError);
  });

  it('confirmed keeps replay protection active while void unblocks replay', async () => {
    const journalPath = join(dir, 'resolve-replay.jsonl');
    const store = new FileJournalStore(journalPath);
    const todo = await new UndoableClient({ spec, baseUrl: server.url }).call('createTodo', { body: { title: 'r' } });
    const todoId = idOf(todo);

    // Cut-off fetch (throws after send)
    let cutOff = true;
    const cutOffFetch: typeof fetch = async (input, init) => {
      if (cutOff && (init?.method ?? 'GET').toUpperCase() === 'POST') {
        throw new Error('connection reset');
      }
      return fetch(input, init);
    };
    const client = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store,
      allowIrreversible: true,
      retries: 0,
      fetch: cutOffFetch,
    });

    const err = await client.call('sendReminder', { params: { todoId } }).catch((e) => e);
    expect(err).toBeInstanceOf(RequestCutOffError);
    const seq = (err as RequestCutOffError).entry.seq;

    // Resolve as confirmed -> replay stays blocked!
    cutOff = false;
    await client.resolve(seq, 'confirmed', { note: 'email arrived' });
    await expect(client.call('sendReminder', { params: { todoId } })).rejects.toBeInstanceOf(ReplayBlockedError);

    // Second cut-off call, resolved as void -> replay is unblocked!
    const journalPath2 = join(dir, 'resolve-void.jsonl');
    const store2 = new FileJournalStore(journalPath2);
    cutOff = true;
    const client2 = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: store2,
      allowIrreversible: true,
      retries: 0,
      fetch: cutOffFetch,
    });
    const err2 = await client2.call('sendReminder', { params: { todoId } }).catch((e) => e);
    expect(err2).toBeInstanceOf(RequestCutOffError);
    const seq2 = (err2 as RequestCutOffError).entry.seq;

    cutOff = false;
    await client2.resolve(seq2, 'void', { note: 'never reached server' });
    const retry = await client2.call('sendReminder', { params: { todoId } });
    expect(retry.status).toBe(202);
  });

  it('works on wrap ToolEntry records and via CLI journal --resolve', async () => {
    const journalPath = join(dir, 'wrap-resolve.jsonl');
    await writeFile(
      journalPath,
      JSON.stringify({
        kind: 'tool',
        seq: 1,
        session: 'w1',
        at: '2026-01-01T00:00:00.000Z',
        tool: 'send_email',
        arguments: { to: 'a@b.com' },
        reversibility: 'irreversible',
        strategy: 'none',
        fingerprint: 'fp-tool',
        outcome: 'unknown',
        inverseError: 'timed out',
        status: 'active',
      }) + '\n',
    );

    const res = await runCli('journal', '--journal', journalPath, '--resolve', '1', '--as', 'confirmed', '--note', 'checked', '--json');
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(parsed.kind).toBe('tool');
    expect(parsed.outcome).toBeUndefined();
    expect(parsed.status).toBe('active');
    expect(parsed.undone).toBe(false);
    expect(parsed.fingerprint).toBe('fp-tool');
    expect(parsed.resolution).toMatchObject({ as: 'confirmed', note: 'checked' });

    // Resolving again exits 1 (not unresolved)
    const again = await runCli('journal', '--journal', journalPath, '--resolve', '1', '--as', 'void');
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('not unresolved');

    // Invalid usage exits 2
    expect((await runCli('journal', '--journal', journalPath, '--resolve', '1')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--as', 'void')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--resolve', '1', '--as', 'bogus')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--resolve', '1', '--as', 'void', '--compact')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--resolve', '1', '--as', 'void', '--prune')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--resolve', '1', '--as', 'void', '--session', 'w1')).code).toBe(2);
  });
});

describe('prune', () => {
  it('enforces safety invariants, age, keepLast, combined filter, and dryRun', async () => {
    const now = Date.parse('2026-01-15T00:00:00.000Z');
    const oldAt = '2026-01-01T00:00:00.000Z'; // 14d ago
    const recentAt = '2026-01-14T00:00:00.000Z'; // 1d ago

    const journalPath = join(dir, 'prune.jsonl');
    const store = new FileJournalStore(journalPath);
    // #1 old undone (eligible)
    await store.save(makeEntry({ seq: 1, at: oldAt, status: 'undone', undone: true }));
    // #2 old undone (eligible)
    await store.save(makeEntry({ seq: 2, at: oldAt, status: 'undone', undone: true }));
    // #3 recent undone (eligible, newer)
    await store.save(makeEntry({ seq: 3, at: recentAt, status: 'undone', undone: true }));
    // #4 active undoable (ALWAYS protected)
    await store.save(makeEntry({ seq: 4, at: oldAt, status: 'active', undone: false }));
    // #5 pending unresolved (ALWAYS protected)
    await store.save(
      makeEntry({
        seq: 5,
        at: oldAt,
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
        inverse: null,
        fingerprint: 'fp5',
        outcome: 'pending',
      }),
    );
    // #6 unknown unresolved (ALWAYS protected)
    await store.save(
      makeEntry({
        seq: 6,
        at: oldAt,
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
        inverse: null,
        fingerprint: 'fp6',
        outcome: 'unknown',
      }),
    );
    // #7 completed irreversible (protected by default, eligible with includeIrreversible)
    await store.save(
      makeEntry({
        seq: 7,
        at: oldAt,
        operationId: 'sendReminder',
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
        inverse: null,
        fingerprint: 'fp7',
      }),
    );
    // #8 undone with fingerprint (protected by default, eligible with includeIrreversible)
    await store.save(
      makeEntry({
        seq: 8,
        at: oldAt,
        status: 'undone',
        undone: true,
        fingerprint: 'fp8',
      }),
    );
    // #9 active reversible whose inverse failed to build (ALWAYS protected)
    await store.save(
      makeEntry({
        seq: 9,
        at: oldAt,
        plan: { reversibility: 'reversible', strategy: 'restore-snapshot', confidence: 0.9 },
        inverse: null,
        inverseError: 'missing before snapshot',
      }),
    );
    // #10 unparseable timestamp undone (kept conservatively when olderThanMs is set)
    await store.save(makeEntry({ seq: 10, at: 'not-a-date', status: 'undone', undone: true }));

    const rawBefore = await readFile(journalPath, 'utf8');

    // dryRun with olderThanMs=7d and keepLast=1:
    // eligible (default): #1 (14d), #2 (14d), #3 (1d), #10 (invalid) -> tail keepLast=1 keeps #10; age >= 7d matches #1, #2
    const dry = await store.prune({ olderThanMs: parseDurationMs('7d'), keepLast: 1, dryRun: true, now });
    expect(dry).toEqual({
      before: 10,
      after: 8,
      pruned: 2,
      kept: 8,
      protected: 6,
      prunedSeqs: [1, 2],
    });
    expect(await readFile(journalPath, 'utf8')).toBe(rawBefore);

    // keepLast only (keepLast=2 keeps #3 and #10)
    const dryKeep = await store.prune({ keepLast: 2, dryRun: true, now });
    expect(dryKeep.prunedSeqs).toEqual([1, 2]);

    // olderThanMs only (7d prunes #1 and #2, keeps #3 and #10)
    const dryAge = await store.prune({ olderThanMs: parseDurationMs('7d'), dryRun: true, now });
    expect(dryAge.prunedSeqs).toEqual([1, 2]);

    // Actual prune with combined filter and keepLast=2 + olderThan=7d (only #1 and #2 satisfy both)
    const applied = await store.prune({ olderThanMs: parseDurationMs('7d'), keepLast: 2, now });
    expect(applied.prunedSeqs).toEqual([1, 2]);
    expect((await store.load()).map((e) => e.seq)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);

    // Default prune with no age/keepLast prunes remaining eligible (#3, #10) but keeps protected (#4..#9)
    const noLimits = await store.prune({ now });
    expect(noLimits.prunedSeqs).toEqual([3, 10]);
    expect(noLimits.protected).toBe(6);
    expect((await store.load()).map((e) => e.seq)).toEqual([4, 5, 6, 7, 8, 9]);

    // includeIrreversible prunes #7 and #8 ONLY; #4 (active undoable), #5 (pending), #6 (unknown), #9 (active reversible) stay protected!
    const incl = await store.prune({ includeIrreversible: true, now });
    expect(incl).toEqual({
      before: 6,
      after: 4,
      pruned: 2,
      kept: 4,
      protected: 4,
      prunedSeqs: [7, 8],
    });
    expect(liveEntries(await store.load()).map((e) => e.seq)).toEqual([4, 5, 6, 9]);
  });

  it('supports CLI journal --prune with --dry-run, --older-than, --keep-last, --include-irreversible, --json, and usage validation', async () => {
    const journalPath = join(dir, 'cli-prune.jsonl');
    const store = new FileJournalStore(journalPath);
    await store.save(makeEntry({ seq: 1, at: '2020-01-01T00:00:00.000Z', status: 'undone', undone: true }));
    await store.save(makeEntry({ seq: 2, at: '2020-01-02T00:00:00.000Z', status: 'undone', undone: true }));
    await store.save(makeEntry({ seq: 3, at: new Date().toISOString(), status: 'undone', undone: true }));
    await store.save(
      makeEntry({
        seq: 4,
        at: '2020-01-01T00:00:00.000Z',
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
        inverse: null,
        fingerprint: 'fp4',
      }),
    );

    const before = await readFile(journalPath, 'utf8');
    const dry = await runCli('journal', '--journal', journalPath, '--prune', '--older-than', '30d', '--keep-last', '1', '--dry-run', '--json');
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout)).toEqual({
      before: 4,
      after: 2,
      pruned: 2,
      kept: 2,
      protected: 1,
      prunedSeqs: [1, 2],
    });
    expect(await readFile(journalPath, 'utf8')).toBe(before);

    const applied = await runCli('journal', '--journal', journalPath, '--prune', '--older-than', '30d', '--keep-last', '1');
    expect(applied.code).toBe(0);
    expect(applied.stdout).toContain('pruned 2');
    expect((await store.load()).map((e) => e.seq)).toEqual([3, 4]);

    const incl = await runCli('journal', '--journal', journalPath, '--prune', '--include-irreversible', '--json');
    expect(incl.code).toBe(0);
    expect(JSON.parse(incl.stdout).prunedSeqs).toEqual([3, 4]);
    expect(await store.load()).toEqual([]);

    // Invalid usage exits 2
    expect((await runCli('journal', '--journal', journalPath, '--older-than', '7d')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--keep-last', '1')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--include-irreversible')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--dry-run')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--prune', '--compact')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--prune', '--session', 's1')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--prune', '--older-than', '0d')).code).toBe(2);
    expect((await runCli('journal', '--journal', journalPath, '--prune', '--keep-last', '-1')).code).toBe(2);
  });

  it('prunes MemoryJournalStore with dryRun and actual mode', async () => {
    const store = new MemoryJournalStore();
    await store.save(makeEntry({ seq: 1, status: 'undone', undone: true }));
    await store.save(makeEntry({ seq: 2, status: 'active', undone: false }));

    const dry = await store.prune({ dryRun: true });
    expect(dry).toEqual({ before: 2, after: 1, pruned: 1, kept: 1, protected: 1, prunedSeqs: [1] });
    expect((await store.load()).map((e) => e.seq)).toEqual([1, 2]);

    const actual = await store.prune();
    expect(actual).toEqual(dry);
    expect((await store.load()).map((e) => e.seq)).toEqual([2]);
  });
});

describe('audit regression fixes', () => {
  it('planUndo reports conflict (ok: false) on HTTP 500, fetch error, and missing check path param', async () => {
    const store = new MemoryJournalStore();
    await store.save(
      makeEntry({
        seq: 1,
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, expected: { title: 'a' } },
      }),
    );
    await store.save(
      makeEntry({
        seq: 2,
        check: { pathTemplate: '/todos/{todoId}', params: {}, expected: { title: 'b' } },
      }),
    );

    const err500: typeof fetch = async () => new Response('boom', { status: 500 });
    const c500 = new UndoableClient({ spec, baseUrl: server.url, store, fetch: err500, retries: 0 });
    const p500 = await c500.planUndo(1);
    expect(p500).toMatchObject({ ok: false, blocked: 1 });
    expect(p500.steps[0]).toMatchObject({ status: 'conflict', willRun: false });
    expect(p500.steps[0]!.reason).toContain('HTTP 500');

    const netErr: typeof fetch = async () => {
      throw new Error('socket closed');
    };
    const cNet = new UndoableClient({ spec, baseUrl: server.url, store, fetch: netErr, retries: 0 });
    const pNet = await cNet.planUndo(1);
    expect(pNet).toMatchObject({ ok: false, blocked: 1 });
    expect(pNet.steps[0]).toMatchObject({ status: 'conflict', willRun: false });
    expect(pNet.steps[0]!.reason).toContain('socket closed');

    const pMissingParam = await cNet.planUndo(2);
    expect(pMissingParam).toMatchObject({ ok: false, blocked: 1 });
    expect(pMissingParam.steps[0]).toMatchObject({ status: 'conflict', willRun: false });
    expect(pMissingParam.steps[0]!.reason).toContain('Missing path parameter');
  });

  it('planUndoAll memoizes GETs and aligns DELETE, merge-patch null, PUT-over-404, and unsimulatable POST overlays', async () => {
    const store = new MemoryJournalStore();
    let getCount = 0;
    const mockFetch: typeof fetch = async (input) => {
      getCount++;
      const url = String(input);
      if (url.endsWith('/todos/t-merge')) return new Response(JSON.stringify({ id: 't-merge', title: 'orig', extra: 'added' }), { status: 200 });
      if (url.endsWith('/todos/t-put')) return new Response('', { status: 404 });
      if (url.endsWith('/todos/t-del')) return new Response(JSON.stringify({ id: 't-del', title: 'x' }), { status: 200 });
      if (url.endsWith('/todos/t-post')) return new Response(JSON.stringify({ id: 't-post', title: 'changed' }), { status: 200 });
      return new Response(JSON.stringify({ id: 't-same', title: 'ok' }), { status: 200 });
    };

    // Two entries sharing the same check path and simulatable inverses on that resource -> GET memoized (1 call)
    const patchSame = {
      operationId: 'updateTodo',
      method: 'patch' as const,
      path: '/todos/t-same',
      pathTemplate: '/todos/{todoId}',
      params: { todoId: 't-same' },
      body: { title: 'ok' },
    };
    await store.save(makeEntry({ seq: 1, inverse: patchSame, check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't-same' }, expected: { title: 'ok' } } }));
    await store.save(makeEntry({ seq: 2, inverse: patchSame, check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't-same' }, expected: { title: 'ok' } } }));
    const clientMemo = new UndoableClient({ spec, baseUrl: 'http://mock', store, fetch: mockFetch });
    const memoPlan = await clientMemo.planUndoAll();
    expect(memoPlan).toMatchObject({ ok: true, ready: 2 });
    expect(getCount).toBe(1);

    // merge-patch+json null deletion
    const sMerge = new MemoryJournalStore();
    await sMerge.save(
      makeEntry({
        seq: 1,
        inverse: { operationId: 'updateTodo', method: 'patch', path: '/todos/t-merge', pathTemplate: '/todos/{todoId}', params: { todoId: 't-merge' }, body: { title: 'orig' } },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't-merge' }, expected: { title: 'orig', extra: undefined } },
      }),
    );
    await sMerge.save(
      makeEntry({
        seq: 2,
        inverse: {
          operationId: 'updateTodo',
          method: 'patch',
          path: '/todos/t-merge',
          pathTemplate: '/todos/{todoId}',
          params: { todoId: 't-merge' },
          body: { extra: null },
          contentType: 'application/merge-patch+json',
        },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't-merge' }, expected: { extra: 'added' } },
      }),
    );
    const mergePlan = await new UndoableClient({ spec, baseUrl: 'http://mock', store: sMerge, fetch: mockFetch }).planUndoAll();
    expect(mergePlan).toMatchObject({ ok: true, ready: 2, blocked: 0 });

    // PUT over 404 flips status to 200
    const sPut = new MemoryJournalStore();
    await sPut.save(
      makeEntry({
        seq: 1,
        inverse: { operationId: 'updateTodo', method: 'patch', path: '/todos/t-put', pathTemplate: '/todos/{todoId}', params: { todoId: 't-put' }, body: { title: 'restored' } },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't-put' }, expected: { title: 'restored' } },
      }),
    );
    await sPut.save(
      makeEntry({
        seq: 2,
        inverse: { operationId: 'replaceTodo', method: 'put', path: '/todos/t-put', pathTemplate: '/todos/{todoId}', params: { todoId: 't-put' }, body: { title: 'restored' } },
      }),
    );
    const putPlan = await new UndoableClient({ spec, baseUrl: 'http://mock', store: sPut, fetch: mockFetch }).planUndoAll();
    expect(putPlan).toMatchObject({ ok: true, ready: 2, blocked: 0 });

    // DELETE flips simulated status to 404 -> delete inverse becomes noop ('already gone')
    const sDel = new MemoryJournalStore();
    await sDel.save(
      makeEntry({
        seq: 1,
        inverse: { operationId: 'deleteTodo', method: 'delete', path: '/todos/t-del', pathTemplate: '/todos/{todoId}', params: { todoId: 't-del' } },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't-del' }, expected: { title: 'x' } },
      }),
    );
    await sDel.save(
      makeEntry({
        seq: 2,
        inverse: { operationId: 'deleteTodo', method: 'delete', path: '/todos/t-del', pathTemplate: '/todos/{todoId}', params: { todoId: 't-del' } },
      }),
    );
    const delPlan = await new UndoableClient({ spec, baseUrl: 'http://mock', store: sDel, fetch: mockFetch }).planUndoAll();
    expect(delPlan).toMatchObject({ ok: true, ready: 1, noop: 1, blocked: 0 });
    expect(delPlan.steps[1]).toMatchObject({ seq: 1, status: 'noop', warnings: ['the resource was already gone'] });

    // Unsimulatable POST inverse preserves observed conflicts and marks step deferred (blocked) unless forced
    const sPost = new MemoryJournalStore();
    await sPost.save(
      makeEntry({
        seq: 1,
        inverse: { operationId: 'updateTodo', method: 'patch', path: '/todos/t-post', pathTemplate: '/todos/{todoId}', params: { todoId: 't-post' }, body: { title: 'a' } },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't-post' }, expected: { title: 'expected-old' } },
      }),
    );
    await sPost.save(
      makeEntry({
        seq: 2,
        inverse: { operationId: 'createTodo', method: 'post', path: '/todos/t-post', pathTemplate: '/todos/{todoId}', params: { todoId: 't-post' }, body: {} },
      }),
    );
    const postPlan = await new UndoableClient({ spec, baseUrl: 'http://mock', store: sPost, fetch: mockFetch }).planUndoAll();
    expect(postPlan).toMatchObject({ ok: false, ready: 1, blocked: 1 });
    expect(postPlan.steps[1]).toMatchObject({
      seq: 1,
      status: 'deferred',
      willRun: false,
      conflicts: [{ field: 'title', expected: 'expected-old', actual: 'changed' }],
    });
    expect(postPlan.steps[1]!.warnings?.[0]).toContain('conflict check deferred');
    expect(postPlan.steps[1]!.warnings?.[0]).toContain('#2');

    // --force aligns with real undo: ready even on deferred conflict, read error, or already-gone DELETE
    const forcedPost = await new UndoableClient({ spec, baseUrl: 'http://mock', store: sPost, fetch: mockFetch }).planUndoAll({ force: true });
    expect(forcedPost).toMatchObject({ ok: true, ready: 2, blocked: 0 });
    const forcedErr = await new UndoableClient({
      spec,
      baseUrl: 'http://mock',
      store: sDel,
      fetch: async () => new Response('boom', { status: 500 }),
      retries: 0,
    }).planUndo(1, { force: true });
    expect(forcedErr).toMatchObject({ ok: true, ready: 1, blocked: 0 });
    expect(forcedErr.steps[0]!.warnings?.[0]).toContain('--force skips conflict check');
  });

  it('C4+H3: prune preserves idMap entries, maintains durable high-water seq, and reconciles live clients', async () => {
    const journalPath = join(dir, 'prune-idmap-hwm.jsonl');
    const store = new FileJournalStore(journalPath);
    const client = await UndoableClient.open({ spec, baseUrl: server.url, store, session: 's-idmap' });

    // Create -> Delete -> Undo delete (recreates with new id & records idMap on #2)
    const created = await client.call('createTodo', { body: { title: 'remap-me' } });
    const oldId = idOf(created);
    await client.call('deleteTodo', { params: { todoId: oldId } });
    await client.undo(2);
    const newId = client.remapId('todoId', oldId);
    expect(newId).not.toBe(oldId);

    // Default prune MUST protect #2 because it carries non-empty idMap!
    const pr = await store.prune();
    expect(pr.pruned).toBe(0);
    expect((await store.load()).map((e) => e.seq)).toEqual([1, 2]);

    // Restarted client still remaps oldId -> newId and deletes the recreated resource cleanly
    const restarted = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(journalPath), session: 's-restart' });
    await restarted.undo(1);
    expect((await fetch(`${server.url}/todos/${newId}`)).status).toBe(404);

    // Durable sequence high-water mark & live client reconciliation after pruning
    const hwmPath = join(dir, 'prune-hwm.jsonl');
    const cA = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(hwmPath), session: 'a' });
    const first = await cA.call('createTodo', { body: { title: 'first' } });
    const staleObj = first.entry!;
    await cA.undo(1);

    // Live observer cB sees #1 before prune
    const cB = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(hwmPath), session: 'b' });
    expect(cB.journal.map((e) => e.seq)).toEqual([1]);

    // Prune drops #1 completely; durable $undogenMeta keeps highWaterSeq = 1
    const pr2 = await new FileJournalStore(hwmPath).prune();
    expect(pr2.prunedSeqs).toEqual([1]);
    expect(await new FileJournalStore(hwmPath).load()).toEqual([]);

    // Live observer refreshes and reconciles deletion
    await cB.refresh();
    expect(cB.journal).toEqual([]);

    // Restarted writer allocates #2 (never reuses #1!)
    const cC = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(hwmPath), session: 'c' });
    const second = await cC.call('createTodo', { body: { title: 'second' } });
    expect(second.entry!.seq).toBe(2);

    // Stale entry object with mismatched identity is rejected even if another entry exists at the same seq
    const spoofPath = join(dir, 'stale-identity.jsonl');
    const sSpoof = new FileJournalStore(spoofPath);
    await sSpoof.save(makeEntry({ seq: 1, entryId: 'new-id', session: 'other', operationId: 'createTodo', at: '2026-02-02T00:00:00.000Z' }));
    const cSpoof = await UndoableClient.open({ spec, baseUrl: server.url, store: sSpoof });
    await expect(cSpoof.undo(staleObj)).rejects.toThrow(/Stale entry reference/);
  });

  it('M6: merge-patch overlay recursively merges nested non-envelope objects and deletes nested nulls', async () => {
    const store = new MemoryJournalStore();
    await store.save(
      makeEntry({
        seq: 1,
        inverse: { operationId: 'updateTodo', method: 'patch', path: '/todos/t-nested', pathTemplate: '/todos/{todoId}', params: { todoId: 't-nested' }, body: { settings: { theme: 'dark', enabled: true } } },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't-nested' }, expected: { settings: { theme: 'dark', enabled: true } } },
      }),
    );
    await store.save(
      makeEntry({
        seq: 2,
        inverse: {
          operationId: 'updateTodo',
          method: 'patch',
          path: '/todos/t-nested',
          pathTemplate: '/todos/{todoId}',
          params: { todoId: 't-nested' },
          body: { settings: { theme: 'dark', extra: null } },
          contentType: 'application/merge-patch+json',
        },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't-nested' }, expected: { settings: { theme: 'light', enabled: true, extra: 1 } } },
      }),
    );
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 't-nested', settings: { theme: 'light', enabled: true, extra: 1 } }), { status: 200 });
    const plan = await new UndoableClient({ spec, baseUrl: 'http://mock', store, fetch: mockFetch }).planUndoAll();
    expect(plan).toMatchObject({ ok: true, ready: 2, blocked: 0 });
  });

  it('H8: JSON Patch field removal persists explicit absence sentinel in full journals and detects restored fields after restart', async () => {
    const patchSpec = await parseSpec({
      openapi: '3.0.3',
      info: { title: 'Patch', version: '1.0' },
      paths: {
        '/items/{id}': {
          get: { operationId: 'getItem', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } },
          patch: {
            operationId: 'patchItem',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { content: { 'application/json-patch+json': { schema: { type: 'array' } } } },
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    });
    const state: Record<string, unknown> = { id: '1', email: 'old@example.com' };
    const mockFetch: typeof fetch = async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify(state), { status: 200 });
      const ops = JSON.parse(String(init?.body)) as Array<{ op: string; path: string; value?: unknown }>;
      for (const o of ops) {
        const key = o.path.slice(1);
        if (o.op === 'remove') delete state[key];
        else state[key] = o.value;
      }
      return new Response(JSON.stringify(state), { status: 200 });
    };

    const jPath = join(dir, 'patch-absent.jsonl');
    const c1 = await UndoableClient.open({ spec: patchSpec, baseUrl: 'http://mock', store: new FileJournalStore(jPath), fetch: mockFetch });
    await c1.call('patchItem', { params: { id: '1' }, body: [{ op: 'remove', path: '/email' }] });
    expect(state.email).toBeUndefined();

    // Another actor restores email; a restarted full-journal client MUST detect the conflict!
    state.email = 'restored@example.com';
    const c2 = await UndoableClient.open({ spec: patchSpec, baseUrl: 'http://mock', store: new FileJournalStore(jPath), fetch: mockFetch });
    await expect(c2.undo(1)).rejects.toThrow(/email/);
  });

  it('CLI journal --resolve and --prune exit 2 when journal file does not exist', async () => {
    const missing = join(dir, 'does-not-exist.jsonl');
    const rResolve = await runCli('journal', '--journal', missing, '--resolve', '1', '--as', 'void');
    expect(rResolve.code).toBe(2);
    expect(rResolve.stderr).toContain(`No journal at ${missing}`);

    const rPrune = await runCli('journal', '--journal', missing, '--prune');
    expect(rPrune.code).toBe(2);
    expect(rPrune.stderr).toContain(`No journal at ${missing}`);
  });

  it('resolve(..., undone) deletes undoError, refused pending is spliced from memory, and repairTrailingLine truncates non-object JSON', async () => {
    // 1. resolve('undone') clears undoError
    const sRes = new MemoryJournalStore();
    await sRes.save(makeEntry({ seq: 1, outcome: 'unknown', inverse: null, undoError: 'stale error' }));
    const resolved = await sRes.resolve(1, 'undone');
    expect(resolved.undoError).toBeUndefined();
    expect(resolved.status).toBe('undone');
    expect(resolved.undone).toBe(true);

    // 2. Concurrent refresh merges slot.pending before gate denies -> void splices it from in-memory journal
    const jPending = join(dir, 'pending-void-splice.jsonl');
    const storePending = new FileJournalStore(jPending);
    let clientRef!: UndoableClient;
    clientRef = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: storePending,
      allowIrreversible: async () => {
        await clientRef.refresh();
        expect(clientRef.journal).toHaveLength(1);
        return false;
      },
    });
    await expect(clientRef.call('sendReminder', { params: { todoId: 't1' } })).rejects.toThrow();
    expect(clientRef.journal).toHaveLength(0);

    // 3. repairTrailingLine truncates non-object valid JSON tails (null, 123, [])
    for (const tail of ['null', '123', '[]']) {
      const jTail = join(dir, `tail-${tail.replace(/[^a-z0-9]/gi, 'x')}.jsonl`);
      await writeFile(jTail, JSON.stringify(makeEntry({ seq: 1 })) + '\n' + tail);
      const sTail = new FileJournalStore(jTail);
      await sTail.save(makeEntry({ seq: 2 }));
      const raw = await readFile(jTail, 'utf8');
      expect(raw.split('\n').filter(Boolean)).toHaveLength(2);
      expect((await sTail.load()).map((e) => e.seq)).toEqual([1, 2]);
    }
  });

  it('P1-4 (HI-6): planUndo, planUndoAll, and prune({ dryRun: true }) are strictly read-only byte-for-byte', async () => {
    const mockFetch: typeof fetch = async () => new Response(JSON.stringify({ id: 't1', title: 'after' }), { status: 200 });
    const entry1 = makeEntry({ seq: 1, status: 'undone', undone: true });
    const entry2 = makeEntry({
      seq: 2,
      inverse: { operationId: 'updateTodo', method: 'patch', path: '/todos/t1', pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, body: { title: 'before' } },
      check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, expected: { title: 'after' } },
    });

    // (a) Valid newline-less trailing record
    const pValid = join(dir, 'ro-valid.jsonl');
    const rawValid = JSON.stringify(entry1) + '\n' + JSON.stringify(entry2); // NO trailing '\n'
    await writeFile(pValid, rawValid);
    const sValid = new FileJournalStore(pValid);
    const cValid = await UndoableClient.open({ spec, baseUrl: 'http://mock', store: sValid, fetch: mockFetch });
    expect((await cValid.planUndo(2)).ok).toBe(true);
    expect((await cValid.planUndoAll()).ok).toBe(true);
    expect((await sValid.prune({ dryRun: true })).pruned).toBe(1);
    expect(await readFile(pValid, 'utf8')).toBe(rawValid);
    expect(existsSync(`${pValid}.lock`)).toBe(false);

    // (b) Truncated corrupt trailing fragment
    const pTrunc = join(dir, 'ro-trunc.jsonl');
    const rawTrunc = JSON.stringify(entry1) + '\n' + JSON.stringify(entry2) + '\n{"seq":3,"partial';
    await writeFile(pTrunc, rawTrunc);
    const sTrunc = new FileJournalStore(pTrunc);
    const cTrunc = await UndoableClient.open({ spec, baseUrl: 'http://mock', store: sTrunc, fetch: mockFetch });
    expect((await cTrunc.planUndoAll()).ok).toBe(true);
    expect((await sTrunc.prune({ dryRun: true })).pruned).toBe(1);
    expect(await readFile(pTrunc, 'utf8')).toBe(rawTrunc);
    expect(existsSync(`${pTrunc}.lock`)).toBe(false);

    // (c) 0o444 read-only file inside a 0o555 read-only directory
    const roDir = join(dir, 'ro-dir-hi6');
    const pRo = join(roDir, 'journal.jsonl');
    await mkdir(roDir, { recursive: true });
    await writeFile(pRo, rawValid);
    await chmod(pRo, 0o444);
    await chmod(roDir, 0o555);
    try {
      const sRo = new FileJournalStore(pRo);
      const cRo = await UndoableClient.open({ spec, baseUrl: 'http://mock', store: sRo, fetch: mockFetch });
      expect((await cRo.planUndo(2)).ok).toBe(true);
      expect((await cRo.planUndoAll()).ok).toBe(true);
      expect((await sRo.prune({ dryRun: true })).pruned).toBe(1);
      expect(await readFile(pRo, 'utf8')).toBe(rawValid);
      expect(existsSync(`${pRo}.lock`)).toBe(false);
    } finally {
      await chmod(roDir, 0o755);
      await chmod(pRo, 0o644);
    }
  });

  it('P1-5 (HI-7 + ME-10): cross-runtime legacy fingerprints, sparse arrays, and journal formatVersion validation', async () => {
    // Sparse arrays serialize holes as null (matches JSON.stringify, never 'undefined')
    const sparse = [1, , 3];
    expect(stableStringify(sparse)).toBe('[1,null,3]');

    const unicodeSpec = parseSpec({
      openapi: '3.0.3',
      info: { title: 'Unicode', version: '1.0' },
      paths: {
        '/charge': {
          post: {
            operationId: 'chargeCard',
            requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    });

    // Old Python v1 fingerprint: json.dumps(ensure_ascii=True, separators=(',', ':'), sort_keys=True) with float 10.0!
    const oldPyMinimalPayload = '{"body":{"amount":10.0,"note":"Gr\\u00fc\\u00dfe"},"operationId":"chargeCard","params":{},"query":{}}';
    const oldPyFp = createHash('sha256').update(oldPyMinimalPayload).digest('hex').slice(0, 32);

    // 1. Minimal journal (body stripped): TS matches via legacy Python ensure_ascii + float .0 fallback!
    const minStore = new MemoryJournalStore();
    await minStore.save({
      seq: 1,
      session: 'old-py',
      at: '2026-01-01T00:00:00.000Z',
      operationId: 'chargeCard',
      request: { operationId: 'chargeCard', method: 'post', path: '/charge' }, // minimal: no body!
      response: { status: 200, data: null, headers: {} },
      plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
      inverse: null,
      fingerprint: oldPyFp,
      status: 'active',
      undone: false,
    });
    const cMin = await UndoableClient.open({ spec: unicodeSpec, baseUrl: 'http://mock', store: minStore, allowIrreversible: true });
    await expect(cMin.call('chargeCard', { body: { amount: 10, note: 'Grüße' } })).rejects.toThrow(ReplayBlockedError);

    // 2. Full journal with pre-v2 entry whose stored request re-derives the canonical v2 fingerprint
    const fullStore = new MemoryJournalStore();
    await fullStore.save({
      seq: 1,
      session: 'old-py',
      at: '2026-01-01T00:00:00.000Z',
      operationId: 'chargeCard',
      request: { operationId: 'chargeCard', method: 'post', path: '/charge', params: {}, query: {}, body: { amount: 10, note: 'Grüße', extra: { '2': 'b', '10': 'a' } } },
      response: { status: 200, data: null, headers: {} },
      plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
      inverse: null,
      fingerprint: '0'.repeat(32), // arbitrary legacy pre-v2 hash; re-derived from stored request!
      status: 'active',
      undone: false,
    });
    const cFull = await UndoableClient.open({ spec: unicodeSpec, baseUrl: 'http://mock', store: fullStore, allowIrreversible: true });
    await expect(
      cFull.call('chargeCard', { body: { amount: 10, note: 'Grüße', extra: { '10': 'a', '2': 'b' } } }),
    ).rejects.toThrow(ReplayBlockedError);

    // 3. ME-10: unsupported future formatVersion is rejected cleanly; pre-metadata v1 upgrades to formatVersion: 2 on prune
    const futurePath = join(dir, 'future-v99.jsonl');
    await writeFile(futurePath, JSON.stringify({ $undogenMeta: true, formatVersion: 99, maxSeq: 5 }) + '\n');
    await expect(new FileJournalStore(futurePath).load()).rejects.toThrow(/Unsupported journal formatVersion 99/);

    const v1Path = join(dir, 'v1-upgrade.jsonl');
    await writeFile(v1Path, JSON.stringify(makeEntry({ seq: 3, status: 'undone', undone: true })) + '\n');
    await new FileJournalStore(v1Path).prune();
    const upgraded = JSON.parse((await readFile(v1Path, 'utf8')).trim());
    expect(upgraded).toEqual({ $undogenMeta: true, formatVersion: 2, maxSeq: 3 });
  });

  it('ME-3 + ME-4 + ME-5: exact RFC 7396 merge-patch, independent planner uncertainty, collision-free markers, and diff-mode 500 rejection', async () => {
    // ME-3: exact key matching on RFC 7396 merge-patch + whole-document non-object replacement
    const sMerge = new MemoryJournalStore();
    await sMerge.save(
      makeEntry({
        seq: 1,
        inverse: { operationId: 'updateTodo', method: 'patch', path: '/todos/t1', pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, body: { user_name: 'A' } },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, expected: { user_name: 'A' } },
      }),
    );
    await sMerge.save(
      makeEntry({
        seq: 2,
        inverse: {
          operationId: 'updateTodo',
          method: 'patch',
          path: '/todos/t1',
          pathTemplate: '/todos/{todoId}',
          params: { todoId: 't1' },
          body: { userName: null }, // MUST delete exact key 'userName', NOT 'user_name'!
          contentType: 'application/merge-patch+json',
        },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, expected: { user_name: 'A', userName: 'B' } },
      }),
    );
    const mergeFetch: typeof fetch = async () => new Response(JSON.stringify({ id: 't1', user_name: 'A', userName: 'B' }), { status: 200 });
    const mergePlan = await new UndoableClient({ spec, baseUrl: 'http://mock', store: sMerge, fetch: mergeFetch }).planUndoAll();
    expect(mergePlan).toMatchObject({ ok: true, ready: 2, blocked: 0 });

    // ME-4: independent uncertainty — even when pre-overlay GET currently matches, earlier POST /todos (collection prefix / identity) defers check!
    const sDef = new MemoryJournalStore();
    await sDef.save(
      makeEntry({
        seq: 1,
        inverse: { operationId: 'updateTodo', method: 'patch', path: '/todos/t1', pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, body: { title: 'orig' } },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, expected: { title: 'cur' } },
      }),
    );
    await sDef.save(
      makeEntry({
        seq: 2,
        operationId: 'deleteTodo',
        plan: { reversibility: 'compensable', strategy: 'recreate-from-snapshot', confidence: 0.9 },
        request: { operationId: 'deleteTodo', method: 'delete', path: '/todos/t1', pathTemplate: '/todos/{todoId}', params: { todoId: 't1' } },
        inverse: { operationId: 'createTodo', method: 'post', path: '/todos', body: { title: 'cur' } },
        identity: { param: 'todoId', responseKey: 'id' },
      }),
    );
    const defPlan = await new UndoableClient({
      spec,
      baseUrl: 'http://mock',
      store: sDef,
      fetch: async () => new Response(JSON.stringify({ id: 't1', title: 'cur' }), { status: 200 }),
    }).planUndoAll();
    // Even though current read has title === 'cur' matching expected, #2 is a POST recreation affecting t1 -> #1 MUST be deferred!
    expect(defPlan.steps[1]).toMatchObject({ seq: 1, status: 'deferred', willRun: false });

    // ME-5: legitimate user objects containing $undogenAbsent / $undogenSha256 do NOT collide with internal markers,
    // and diff-mode HTTP 500 read fails cleanly (does not pass absence check!)
    const markerSpec = parseSpec({
      openapi: '3.0.3',
      info: { title: 'Markers', version: '1.0' },
      paths: {
        '/docs/{id}': {
          get: { operationId: 'getDoc', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok' } } },
          patch: {
            operationId: 'patchDoc',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { content: { 'application/json-patch+json': { schema: { type: 'array' } } } },
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    });
    const docState: Record<string, unknown> = {
      id: 'd1',
      payload: { $undogenAbsent: true, description: 'legit' },
      exactAbsent: { $undogenAbsent: true },
      exactHash: { $undogenSha256: 'abc' },
      temp: 'gone',
    };
    let failGetWith500 = false;
    const markerFetch: typeof fetch = async (_u, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        if (failGetWith500) return new Response('boom', { status: 500 });
        return new Response(JSON.stringify(docState), { status: 200 });
      }
      const ops = JSON.parse(String(init?.body)) as Array<{ op: string; path: string; value?: unknown }>;
      for (const o of ops) {
        const k = o.path.slice(1);
        if (o.op === 'remove') delete docState[k];
        else docState[k] = o.value;
      }
      return new Response(JSON.stringify(docState), { status: 200 });
    };
    const mPath = join(dir, 'me5-markers.jsonl');
    const cM1 = await UndoableClient.open({ spec: markerSpec, baseUrl: 'http://mock', store: new FileJournalStore(mPath), fetch: markerFetch });
    await cM1.call('patchDoc', {
      params: { id: 'd1' },
      body: [
        { op: 'replace', path: '/payload', value: { $undogenAbsent: true, description: 'updated' } },
        { op: 'replace', path: '/exactAbsent', value: { $undogenAbsent: true } },
        { op: 'replace', path: '/exactHash', value: { $undogenSha256: 'abc' } },
        { op: 'remove', path: '/temp' },
      ],
    });
    // Reload from disk to verify persisted escaping works across restarts
    const cM2 = await UndoableClient.open({ spec: markerSpec, baseUrl: 'http://mock', store: new FileJournalStore(mPath), fetch: markerFetch, retries: 0 });
    // HTTP 500 on GET during diff-mode check MUST reject (never pass absence check!)
    failGetWith500 = true;
    await expect(cM2.undo(1)).rejects.toThrow(/HTTP 500|Conflict/);
    failGetWith500 = false;
    // Deleting exactAbsent externally MUST be detected as a conflict (NOT treated as expected absence!)
    delete docState.exactAbsent;
    await expect(cM2.undo(1)).rejects.toThrow(/exactAbsent/);
    // Restoring exactAbsent allows clean undo!
    docState.exactAbsent = { $undogenAbsent: true };
    await cM2.undo(1);
    expect(docState.temp).toBe('gone');
  });

  it('P1-8 (HI-9 + ME-9): redacts secrets across dry-run, describeEntry, and journal --redact; rejects invalid command flags', async () => {
    const secPath = join(dir, 'hi9-secrets.jsonl');
    const canary1 = 'CANARY_PATH_SECRET_111';
    const canary2 = 'CANARY_QUERY_SECRET_222';
    const canary3 = 'CANARY_CONFLICT_PW_333';
    const canary4 = 'CANARY_BODY_TOKEN_444';

    const secEntry = makeEntry({
      seq: 1,
      operationId: 'updateCred',
      request: {
        operationId: 'updateCred',
        method: 'patch',
        path: `/users/1/tokens/${canary1}?api_key=${canary2}`,
        pathTemplate: '/users/{id}/tokens/{api_token}',
        params: { id: '1', api_token: canary1 },
        query: { api_key: canary2 },
        body: { token: canary4 },
      },
      inverse: {
        operationId: 'updateCred',
        method: 'patch',
        path: `/users/1/tokens/${canary1}?api_key=${canary2}`,
        pathTemplate: '/users/{id}/tokens/{api_token}',
        params: { id: '1', api_token: canary1 },
        query: { api_key: canary2 },
        body: { password: canary3 },
      },
      check: {
        pathTemplate: '/users/{id}/tokens/{api_token}',
        params: { id: '1', api_token: canary1 },
        expected: { password: canary3 },
      },
    });
    await new FileJournalStore(secPath).save(secEntry);

    // 1. describeEntry redacts secret path/query segments
    const desc = describeEntry(secEntry);
    expect(desc).not.toContain(canary1);
    expect(desc).not.toContain(canary2);

    // 2. planUndo redacts secret conflicts in both structured conflicts and human reason string
    const secClient = await UndoableClient.open({
      spec,
      baseUrl: 'http://mock',
      store: new FileJournalStore(secPath),
      fetch: async () => new Response(JSON.stringify({ password: 'CANARY_ACTUAL_PW_555' }), { status: 200 }),
    });
    const plan = await secClient.planUndo(1);
    const planJson = JSON.stringify(plan);
    for (const c of [canary1, canary2, canary3, canary4, 'CANARY_ACTUAL_PW_555']) {
      expect(planJson).not.toContain(c);
    }

    // 3. CLI journal --json --redact removes all secret canaries
    const jRedacted = await runCli('journal', '--journal', secPath, '--json', '--redact');
    expect(jRedacted.code).toBe(0);
    for (const c of [canary1, canary2, canary3, canary4]) {
      expect(jRedacted.stdout).not.toContain(c);
    }

    // 4. CLI undo --dry-run (human and JSON) redacts path/query/body secrets
    const dryHuman = await runCli('undo', specPath, '--base-url', server.url, '--journal', secPath, '--dry-run');
    const dryJson = await runCli('undo', specPath, '--base-url', server.url, '--journal', secPath, '--dry-run', '--json');
    for (const out of [dryHuman.stdout + dryHuman.stderr, dryJson.stdout + dryJson.stderr]) {
      for (const c of [canary1, canary2, canary3, canary4]) {
        expect(out).not.toContain(c);
      }
    }

    // 5. CLI journal --resolve --json --redact redacts resolved entry
    const resPath = join(dir, 'hi9-resolve-redact.jsonl');
    await new FileJournalStore(resPath).save({ ...secEntry, outcome: 'unknown', inverse: null });
    const resolvedOut = await runCli('journal', '--journal', resPath, '--resolve', '1', '--as', 'confirmed', '--json', '--redact');
    expect(resolvedOut.code).toBe(0);
    for (const c of [canary1, canary2, canary4]) {
      expect(resolvedOut.stdout).not.toContain(c);
    }

    // 6. ME-9 + P3-M8: incompatible command flags and mode combinations rejected with exit 2 before touching API/journal
    const badUndo = await runCli('undo', specPath, '--base-url', 'http://127.0.0.1:1', '--journal', secPath, '--resolve', '1', '--as', 'void');
    expect(badUndo.code).toBe(2);
    expect(badUndo.stderr).toMatch(/not supported for `undogen undo`/);
    const badJournal = await runCli('journal', '--journal', secPath, '--cascade');
    expect(badJournal.code).toBe(2);
    expect(badJournal.stderr).toMatch(/not supported for `undogen journal`/);
    const badJournalForce = await runCli('journal', '--journal', secPath, '--force');
    expect(badJournalForce.code).toBe(2);
    expect(badJournalForce.stderr).toMatch(/--force on journal requires --resolve/);
    const badUndoJson = await runCli('undo', specPath, '--base-url', 'http://127.0.0.1:1', '--journal', secPath, '--json');
    expect(badUndoJson.code).toBe(2);
    expect(badUndoJson.stderr).toMatch(/--json on undo requires --dry-run/);
  });

  it('Pass 3 regressions (P3-H1, P3-H6, P3-M2, P3-M3, P3-M4, P3-M7): legacy minimal mixed numbers & fail-closed, dry-run/derived redaction, diff 500, nested markers, parent-action deferral, and direct save formatVersion guard', async () => {
    const bodySpec = parseSpec({
      openapi: '3.0.3',
      info: { title: 'Charge', version: '1.0' },
      paths: {
        '/charges': {
          post: {
            operationId: 'chargeCard',
            requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
            responses: { '200': { description: 'ok' } },
          },
        },
        '/todos/{todoId}': {
          get: {
            operationId: 'getTodo',
            parameters: [{ name: 'todoId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'ok' } },
          },
          patch: {
            operationId: 'updateTodo',
            parameters: [{ name: 'todoId', in: 'path', required: true, schema: { type: 'string' } }],
            requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
            responses: { '200': { description: 'ok' } },
          },
        },
        '/todos/{todoId}/archive': {
          post: {
            operationId: 'archiveTodo',
            parameters: [{ name: 'todoId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'ok' } },
          },
        },
        '/todos/{todoId}/unarchive': {
          post: {
            operationId: 'unarchiveTodo',
            parameters: [{ name: 'todoId', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    });

    // P3-H1 (1): legacy Python minimal journal with mixed int/float {"amount":10.0,"quantity":2} and scientific notation 1e-07
    const mixedPyRaw = '{"body":{"amount":10.0,"eps":1e-07,"quantity":2},"operationId":"chargeCard","params":{},"query":{}}';
    const mixedPyFp = createHash('sha256').update(mixedPyRaw).digest('hex').slice(0, 32);
    const pMixed = join(dir, 'p3-h1-mixed-minimal.jsonl');
    await writeFile(
      pMixed,
      JSON.stringify({
        seq: 1,
        session: 'py-old',
        at: '2026-01-01T00:00:00Z',
        operationId: 'chargeCard',
        request: { operationId: 'chargeCard', method: 'post', path: '/charges', params: {}, query: null, body: null },
        response: { status: 200, data: null, headers: {} },
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 'high' },
        inverse: null,
        fingerprint: mixedPyFp,
        status: 'active',
        undone: false,
      }) + '\n',
    );
    const cMixed = await UndoableClient.open({
      spec: bodySpec,
      baseUrl: 'http://mock',
      store: new FileJournalStore(pMixed),
      allowIrreversible: true,
      fetch: async () => new Response('{}', { status: 200 }),
    });
    await expect(cMixed.call('chargeCard', { body: { amount: 10, eps: 1e-7, quantity: 2 } })).rejects.toThrow(ReplayBlockedError);

    // P3-H1 (2): stripped legacy minimal entry exceeding exact enumeration (>6 integral slots) fails CLOSED into ReplayBlockedError!
    const manyPyRaw = '{"body":{"a":1.0,"b":2,"c":3.0,"d":4,"e":5.0,"f":6,"g":7.0},"operationId":"chargeCard","params":{},"query":{}}';
    const manyPyFp = createHash('sha256').update(manyPyRaw).digest('hex').slice(0, 32);
    const pMany = join(dir, 'p3-h1-ambiguous-minimal.jsonl');
    await writeFile(
      pMany,
      JSON.stringify({
        seq: 1,
        session: 'py-old',
        at: '2026-01-01T00:00:00Z',
        operationId: 'chargeCard',
        request: { operationId: 'chargeCard', method: 'post', path: '/charges', params: {}, query: null, body: null },
        response: { status: 200, data: null, headers: {} },
        plan: { reversibility: 'irreversible', strategy: 'none', confidence: 'high' },
        inverse: null,
        fingerprint: manyPyFp,
        status: 'active',
        undone: false,
      }) + '\n',
    );
    const cMany = await UndoableClient.open({
      spec: bodySpec,
      baseUrl: 'http://mock',
      store: new FileJournalStore(pMany),
      allowIrreversible: true,
      fetch: async () => new Response('{}', { status: 200 }),
    });
    await expect(
      cMany.call('chargeCard', { body: { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 } }),
    ).rejects.toThrow(ReplayBlockedError);

    // P3-H6: dry-run network failure on secret path param redacts secret from plan.steps[0].reason,
    // AND redactJournalEntry redacts derived secret identities (`created` + `idMap`)!
    const secretCanary = 'P3_H6_SECRET_TOKEN_XYZ';
    const secErrEntry = makeEntry({
      seq: 1,
      request: {
        operationId: 'updateTodo',
        method: 'patch',
        path: `/tokens/${secretCanary}`,
        pathTemplate: '/tokens/{api_token}',
        params: { api_token: secretCanary },
      },
      inverse: {
        operationId: 'updateTodo',
        method: 'patch',
        path: `/tokens/${secretCanary}`,
        pathTemplate: '/tokens/{api_token}',
        params: { api_token: secretCanary },
      },
      check: { pathTemplate: '/tokens/{api_token}', params: { api_token: secretCanary }, expected: { active: true } },
      created: { param: 'api_token', value: secretCanary },
      idMap: { api_token: { [secretCanary]: 'NEW_SECRET_TOKEN_ABC' } },
    });
    const memSec = new MemoryJournalStore();
    await memSec.save(secErrEntry);
    const cSecNet = await UndoableClient.open({
      spec,
      baseUrl: 'http://mock',
      store: memSec,
      retries: 0,
      fetch: async () => {
        throw new Error(`ECONNREFUSED https://mock/tokens/${secretCanary}?api_key=INLINE_KEY_999`);
      },
    });
    const errPlan = await cSecNet.planUndo(1);
    expect(errPlan.ok).toBe(false);
    expect(JSON.stringify(errPlan)).not.toContain(secretCanary);
    expect(JSON.stringify(errPlan)).not.toContain('INLINE_KEY_999');

    const { redactJournalEntry } = await import('../src/redact.js');
    const redactedEntry = redactJournalEntry(secErrEntry as unknown as Record<string, unknown>);
    expect(JSON.stringify(redactedEntry)).not.toContain(secretCanary);
    expect(JSON.stringify(redactedEntry)).not.toContain('NEW_SECRET_TOKEN_ABC');

    // Over-redaction guard: short session label ("run") and nested schema keys under secret parents ("host", "user")
    // must NOT mangle undoError free text, while real secret values & idMap secrets are still scrubbed.
    const cleanMsgEntry = makeEntry({
      seq: 2,
      session: 'run',
      request: {
        operationId: 'updateTodo',
        method: 'patch',
        path: '/todos/t1',
        pathTemplate: '/todos/{todoId}',
        params: { todoId: 't1' },
        body: { credentials: { host: 'db.internal', user: 'svc', secret: 'REAL_PW_789' } },
      },
      idMap: { api_token: { OLD_ID_456: 'NEW_ID_789' } },
      undoError: 'run failed talking to host as user with REAL_PW_789 and OLD_ID_456',
    });
    const redClean = redactJournalEntry(cleanMsgEntry as unknown as Record<string, unknown>);
    expect(redClean.undoError).toBe('run failed talking to host as user with ‹hidden› and ‹hidden›');

    // P3-M2: diff-mode GET returning 500 never matches stored "(status)": 500 AND post-write 500 never stores "(status)": 500 or false noop
    const m2Mem = new MemoryJournalStore();
    await m2Mem.save(
      makeEntry({
        seq: 1,
        inverse: { operationId: 'unarchiveTodo', method: 'post', path: '/todos/t1/unarchive', pathTemplate: '/todos/{todoId}/unarchive', params: { todoId: 't1' } },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, expected: { '(status)': 500 }, mode: 'diff' },
      }),
    );
    const cM2 = await UndoableClient.open({
      spec: bodySpec,
      baseUrl: 'http://mock',
      store: m2Mem,
      retries: 0,
      fetch: async () => new Response('server error', { status: 500 }),
    });
    const m2Plan = await cM2.planUndo(1);
    expect(m2Plan.ok).toBe(false);
    expect(m2Plan.steps[0]!.reason).toMatch(/HTTP 500/);
    await expect(cM2.undo(1)).rejects.toThrow(/HTTP 500/);

    // Post-write 500 after pre-write 200 (or 500+500) must NOT record {"(status)": 500} or noop=true
    let getIdx = 0;
    const cM2Write = new UndoableClient({
      spec: bodySpec,
      baseUrl: 'http://mock',
      retries: 0,
      fetch: async (_url, init) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getIdx++;
          return getIdx === 1 ? new Response(JSON.stringify({ id: 't1', archived: false }), { status: 200 }) : new Response('err', { status: 500 });
        }
        return new Response(JSON.stringify({ id: 't1', archived: true }), { status: 200 });
      },
    });
    const archivedRes = await cM2Write.call('archiveTodo', { params: { todoId: 't1' } });
    expect(archivedRes.entry?.check).toBeUndefined();
    expect(archivedRes.entry?.noop).toBeFalsy();

    // P3-M3: nested marker-shaped user value {"preferences": {"metadata": {"$undogenSha256": "abc"}}} is escaped & compared literally!
    let nestedState: Record<string, unknown> = { id: 't1', preferences: { metadata: { $undogenSha256: 'abc' } } };
    const cM3 = new UndoableClient({
      spec: bodySpec,
      baseUrl: 'http://mock',
      fetch: async (_url, init) => {
        const m = (init?.method ?? 'GET').toUpperCase();
        if (m === 'GET') return new Response(JSON.stringify(nestedState), { status: 200 });
        if (m === 'PATCH') {
          const b = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          nestedState = { ...nestedState, ...b };
          return new Response(JSON.stringify(nestedState), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      },
    });
    await cM3.call('updateTodo', { params: { todoId: 't1' }, body: { preferences: { metadata: { $undogenSha256: 'abc' } } } });
    // Exact match passes conflict check!
    const m3PlanOk = await cM3.planUndo(1);
    expect(m3PlanOk.ok).toBe(true);
    // Changing nested marker value triggers conflict!
    nestedState = { id: 't1', preferences: { metadata: { $undogenSha256: 'CHANGED' } } };
    const m3PlanConflict = await cM3.planUndo(1);
    expect(m3PlanConflict.ok).toBe(false);
    expect(m3PlanConflict.steps[0]!.status).toBe('conflict');

    // P3-M4: earlier planned inverse POST /todos/t1/unarchive affects later check GET /todos/t1 even when pre-overlay GET matches!
    const m4Mem = new MemoryJournalStore();
    await m4Mem.save(
      makeEntry({
        seq: 1,
        operationId: 'updateTodo',
        inverse: { operationId: 'updateTodo', method: 'patch', path: '/todos/t1', pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, body: { title: 'orig' } },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, expected: { title: 'new' } },
      }),
    );
    await m4Mem.save(
      makeEntry({
        seq: 2,
        operationId: 'archiveTodo',
        inverse: { operationId: 'unarchiveTodo', method: 'post', path: '/todos/t1/unarchive', pathTemplate: '/todos/{todoId}/unarchive', params: { todoId: 't1' } },
        check: { pathTemplate: '/todos/{todoId}', params: { todoId: 't1' }, expected: { archived: true }, mode: 'diff' },
      }),
    );
    const cM4 = await UndoableClient.open({
      spec: bodySpec,
      baseUrl: 'http://mock',
      store: m4Mem,
      // Pre-overlay GET matches BOTH #2 (archived: true) and #1 (title: 'new'), yet #2's POST /todos/t1/unarchive is unsimulatable!
      fetch: async () => new Response(JSON.stringify({ id: 't1', title: 'new', archived: true }), { status: 200 }),
    });
    const m4Plan = await cM4.planUndoAll();
    expect(m4Plan.ok).toBe(false);
    expect(m4Plan.steps[0]).toMatchObject({ seq: 2, status: 'ready' });
    expect(m4Plan.steps[1]).toMatchObject({ seq: 1, status: 'deferred', willRun: false });

    // P3-M7: direct FileJournalStore.save() rejects future formatVersion WITHOUT repairing/mutating file, and rejects 0/-1/null!
    const futurePath = join(dir, 'p3-m7-future-noline.jsonl');
    const futureRaw = JSON.stringify({ $undogenMeta: true, formatVersion: 99, maxSeq: 10 }); // NO trailing newline!
    await writeFile(futurePath, futureRaw);
    await expect(new FileJournalStore(futurePath).save(makeEntry({ seq: 11 }))).rejects.toThrow(/Unsupported journal formatVersion/);
    // File MUST stay byte-identical (no newline appended, no truncation)!
    expect(await readFile(futurePath, 'utf8')).toBe(futureRaw);

    for (const badVer of [0, -1, null, '2'] as unknown[]) {
      const badPath = join(dir, `p3-m7-bad-${String(badVer)}.jsonl`);
      await writeFile(badPath, JSON.stringify({ $undogenMeta: true, formatVersion: badVer, maxSeq: 1 }) + '\n');
      await expect(new FileJournalStore(badPath).load()).rejects.toThrow(/Unsupported journal formatVersion/);
      await expect(new FileJournalStore(badPath).save(makeEntry({ seq: 2 }))).rejects.toThrow(/Unsupported journal formatVersion/);
    }
  });
});
