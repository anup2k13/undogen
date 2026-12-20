import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, open, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DependencyError, FileJournalStore, JournalLockedError, loadSpec, MemoryJournalStore, ReplayBlockedError, UndoableClient, UndoError, type ApiSpec, type JournalEntry } from '../src/index.js';
import { startTodoServer } from '../examples/todo-api/server.js';

const root = new URL('..', import.meta.url).pathname;
const tsx = join(root, 'node_modules/.bin/tsx');
let dir: string;
let server: Awaited<ReturnType<typeof startTodoServer>>;
let spec: ApiSpec;
let agentScript: string;

/** A separate agent process writing to a journal: `writes <n>`, `remind <todoId>` (after "go" on stdin), or `crash <todoId>`. */
const AGENT = `
import { once } from 'node:events';
import { FileJournalStore, loadSpec, UndoableClient } from ${JSON.stringify(join(root, 'src/index.ts'))};
const [journal, baseUrl, mode, session, arg] = process.argv.slice(2);
const spec = await loadSpec(${JSON.stringify(join(root, 'examples/todo-api/openapi.yaml'))});
// crash: the send-reminder request never returns; the parent kills this process mid-call.
const hang: typeof fetch = async (input, init) => {
  if (String(input).endsWith('/send-reminder')) {
    console.log('sending');
    await new Promise(() => {});
  }
  return fetch(input, init);
};
const client = await UndoableClient.open({ spec, baseUrl, session, allowIrreversible: true, store: new FileJournalStore(journal), fetch: mode === 'crash' ? hang : fetch });
if (mode === 'writes') {
  for (let i = 0; i < Number(arg); i++) await client.call('createTodo', { body: { title: session + ' ' + i } });
  console.log('done');
} else {
  console.log('ready');
  if (mode === 'remind') await once(process.stdin, 'data');
  try {
    const r = await client.call('sendReminder', { params: { todoId: arg } });
    console.log('sent ' + r.status);
  } catch (e) {
    console.log((e as Error).name);
  }
  process.exit(0);
}
`;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'undogen-share-'));
  server = await startTodoServer();
  spec = await loadSpec(join(root, 'examples/todo-api/openapi.yaml'));
  agentScript = join(dir, 'agent.mts');
  await writeFile(agentScript, AGENT);
});
afterAll(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

function agent(journal: string, mode: string, session: string, arg: string | number): { child: ChildProcessWithoutNullStreams; lines: string[]; next: (text: string) => Promise<void>; exited: Promise<void> } {
  const child = spawn(tsx, [agentScript, journal, server.url, mode, session, String(arg)], { cwd: root });
  const lines: string[] = [];
  let buf = '';
  const waiters: Array<() => void> = [];
  child.stdout.on('data', (d: Buffer) => {
    buf += d.toString();
    const parts = buf.split('\n');
    buf = parts.pop()!;
    lines.push(...parts.map((l) => l.trim()).filter(Boolean));
    waiters.splice(0).forEach((w) => w());
  });
  const exited = new Promise<void>((r) => child.on('exit', () => r()));
  const next = async (text: string) => {
    while (!lines.includes(text)) await new Promise<void>((r) => waiters.push(r));
  };
  return { child, lines, next, exited };
}

const idOf = (r: { data: unknown }) => (r.data as { id: string }).id;
const versions = async (path: string) =>
  (await readFile(path, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as JournalEntry);

describe('several writers on one journal', () => {
  it('numbers every entry uniquely when processes write at the same time, and each sees the others', async () => {
    const path = join(dir, 'busy.jsonl');
    const here = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'here' });
    const a = agent(path, 'writes', 'proc-a', 25);
    const b = agent(path, 'writes', 'proc-b', 25);
    for (let i = 0; i < 10; i++) await here.call('createTodo', { body: { title: `here ${i}` } });
    await Promise.all([a.exited, b.exited]);
    expect([a.lines, b.lines]).toEqual([['done'], ['done']]);

    const entries = await new FileJournalStore(path).load();
    expect(entries).toHaveLength(60);
    expect(new Set(entries.map((e) => e.seq)).size).toBe(60);
    const count = (s: string) => entries.filter((e) => e.session === s).length;
    expect([count('proc-a'), count('proc-b'), count('here')]).toEqual([25, 25, 10]);

    await here.refresh();
    expect(here.journal).toHaveLength(60);
    // Undoing one agent's run leaves the others alone.
    const { undone, failed } = await here.undoAll({ session: 'proc-a' });
    expect([undone.length, failed]).toEqual([25, []]);
    expect((await new FileJournalStore(path).load()).filter((e) => e.status === 'undone')).toHaveLength(25);
  }, 30_000);

  it('lets only one of two processes make the same irreversible call at the same moment', async () => {
    for (let round = 0; round < 3; round++) {
      const path = join(dir, `race-${round}.jsonl`);
      const setup = new UndoableClient({ spec, baseUrl: server.url });
      const todo = idOf(await setup.call('createTodo', { body: { title: `race ${round}` } }));
      const before = server.sentReminders.length;
      const a = agent(path, 'remind', 'proc-a', todo);
      const b = agent(path, 'remind', 'proc-b', todo);
      await Promise.all([a.next('ready'), b.next('ready')]);
      a.child.stdin.write('go\n');
      b.child.stdin.write('go\n');
      await Promise.all([a.exited, b.exited]);
      expect([...a.lines, ...b.lines].filter((l) => l !== 'ready').sort()).toEqual(['ReplayBlockedError', 'sent 202']);
      expect(server.sentReminders.length - before).toBe(1);
    }
  }, 60_000);

  it('remembers a call whose process died mid-call, so the next run asks before repeating it', async () => {
    const path = join(dir, 'crash.jsonl');
    const setup = new UndoableClient({ spec, baseUrl: server.url });
    const todo = idOf(await setup.call('createTodo', { body: { title: 'crash' } }));
    const crashed = agent(path, 'crash', 'crashed', todo);
    await crashed.next('sending');
    crashed.child.kill('SIGKILL');
    await crashed.exited;

    const [entry] = await new FileJournalStore(path).load();
    expect(entry).toMatchObject({ session: 'crashed', operationId: 'sendReminder', outcome: 'pending', status: 'active', fingerprint: expect.any(String) });

    const next = await UndoableClient.open({ spec, baseUrl: server.url, allowIrreversible: true, store: new FileJournalStore(path) });
    const err = await next.call('sendReminder', { params: { todoId: todo } }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ReplayBlockedError);
    expect((err as Error).message).toMatch(/was started as #1 at \S+ with no result recorded yet \(still running, or its process stopped\)/);
    await expect(next.undo(1)).rejects.toThrow(/no result was recorded .*whether it happened is unknown/);

    const { stdout } = await promisify(execFile)(tsx, [join(root, 'src/cli.ts'), 'journal', '--journal', path], { cwd: root, env: { ...process.env, NO_COLOR: '1' } });
    expect(stdout).toMatch(/#1 +no result +sendReminder/);
  }, 30_000);

  it('refuses to undo a create another live process has built on since', async () => {
    const path = join(dir, 'deps.jsonl');
    const a = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'a' });
    const b = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'b' });
    const todo = idOf(await a.call('createTodo', { body: { title: 'shared' } }));
    await b.call('createComment', { params: { todoId: todo }, body: { text: 'from b' } });
    const err = await a.undo().catch((e: Error) => e);
    expect(err).toBeInstanceOf(DependencyError);
    expect((err as DependencyError).dependents.map((d) => d.session)).toEqual(['b']);
  });

  it("undoes this session's latest write by default, not another writer's newer one", async () => {
    const path = join(dir, 'default-undo.jsonl');
    const a = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'a' });
    const b = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'b' });
    const mine = idOf(await a.call('createTodo', { body: { title: 'a' } }));
    const theirs = idOf(await b.call('createTodo', { body: { title: 'b' } }));
    await a.undo();
    expect((await fetch(`${server.url}/todos/${mine}`)).status).toBe(404);
    expect((await fetch(`${server.url}/todos/${theirs}`)).status).toBe(200);
    await expect(a.undo()).rejects.toThrow('Nothing to undo');
    // A client that wrote nothing (opened to undo an earlier run) takes the journal's latest, as before.
    const undoer = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    await undoer.undo();
    expect((await fetch(`${server.url}/todos/${theirs}`)).status).toBe(404);
  });

  it("drops calls that never happened, and never reuses a number within a run", async () => {
    const path = join(dir, 'void.jsonl');
    const client = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), allowIrreversible: () => false });
    const todo = idOf(await client.call('createTodo', { body: { title: 'x' } }));
    await expect(client.call('sendReminder', { params: { todoId: todo } })).rejects.toThrow(/Refusing to run sendReminder/);
    await client.call('createTodo', { body: { title: 'y' } });
    expect((await versions(path)).map((e) => [e.seq, e.outcome ?? 'ok'])).toEqual([[1, 'ok'], [2, 'pending'], [2, 'void'], [3, 'ok']]);
    expect((await new FileJournalStore(path).load()).map((e) => e.seq)).toEqual([1, 3]);
    expect(client.journal.map((e) => e.seq)).toEqual([1, 3]);
    expect(await new FileJournalStore(path).compact()).toEqual({ before: 4, after: 2 });
  });

  it('keeps reading correctly after another process compacts the journal', async () => {
    const path = join(dir, 'compact.jsonl');
    const a = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'a' });
    const b = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'b' });
    const t = idOf(await a.call('createTodo', { body: { title: 'one' } }));
    await a.call('updateTodo', { params: { todoId: t }, body: { title: 'two' } });
    await a.undo(); // a second version of entry 2
    await new FileJournalStore(path).compact();
    await b.call('createTodo', { body: { title: 'three' } });
    await a.refresh();
    expect(a.journal.map((e) => [e.seq, e.session, e.status])).toEqual([
      [1, 'a', 'active'],
      [2, 'a', 'undone'],
      [3, 'b', 'active'],
    ]);
  });
});

describe('the journal lock', () => {
  it('takes over a lock left by a process that is no longer running', async () => {
    const path = join(dir, 'stale.jsonl');
    const gone = spawnSync(process.execPath, ['-e', '']).pid!;
    await writeFile(`${path}.lock`, JSON.stringify({ pid: gone, host: hostname(), at: '2026-01-01T00:00:00Z' }));
    const client = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path, { lockTimeoutMs: 1000 }) });
    await client.call('createTodo', { body: { title: 'after a crash' } });
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it('takes over a lock file left half-written', async () => {
    const path = join(dir, 'empty-lock.jsonl');
    await writeFile(`${path}.lock`, '');
    const old = new Date(Date.now() - 5000);
    await utimes(`${path}.lock`, old, old);
    await new FileJournalStore(path, { lockTimeoutMs: 1000 }).save({ seq: 1 } as JournalEntry);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it("waits, then gives up on a lock held on another host, where it can't tell whether the holder is running", async () => {
    const path = join(dir, 'remote.jsonl');
    await writeFile(`${path}.lock`, JSON.stringify({ pid: 1, host: 'elsewhere', at: '2026-01-01T00:00:00Z' }));
    const err = await new FileJournalStore(path, { lockTimeoutMs: 200 }).save({ seq: 1 } as JournalEntry).catch((e: Error) => e);
    expect(err).toBeInstanceOf(JournalLockedError);
    expect((err as Error).message).toMatch(/locked by process 1 on elsewhere .*for over 200ms.*delete .*remote\.jsonl\.lock/);
    expect(existsSync(path)).toBe(false);
  });

  it('serializes writers within one process, whole lines only', async () => {
    const path = join(dir, 'parallel.jsonl');
    const stores = [new FileJournalStore(path), new FileJournalStore(path)];
    await Promise.all(Array.from({ length: 40 }, (_, i) => stores[i % 2]!.save({ seq: i + 1, body: 'x'.repeat(5000) } as unknown as JournalEntry)));
    const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
    expect(lines).toHaveLength(40);
    expect(lines.every((l) => JSON.parse(l).body.length === 5000)).toBe(true);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it('gives a fresh non-empty unparseable lock file a grace window instead of reaping it immediately', async () => {
    const path = join(dir, 'partial-lock.jsonl');
    await writeFile(`${path}.lock`, '{"pid":');
    const err = await new FileJournalStore(path, { lockTimeoutMs: 150 }).save({ seq: 1 } as JournalEntry).catch((e: Error) => e);
    expect(err).toBeInstanceOf(JournalLockedError);
    expect(existsSync(`${path}.lock`)).toBe(true);

    const old = new Date(Date.now() - 5000);
    await utimes(`${path}.lock`, old, old);
    await new FileJournalStore(path, { lockTimeoutMs: 1000 }).save({ seq: 1 } as JournalEntry);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it('never evicts a live lock that replaced a stale lock before reaping ran', async () => {
    const path = join(dir, 'reap-race.jsonl');
    const gone = spawnSync(process.execPath, ['-e', '']).pid!;
    const staleContent = JSON.stringify({ pid: gone, host: hostname(), at: '2026-01-01T00:00:00Z' });
    await writeFile(`${path}.lock`, staleContent);
    const liveHolder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
    try {
      const liveContent = JSON.stringify({ pid: liveHolder.pid!, host: hostname(), at: new Date().toISOString() });
      // Simulate process B holding .reap momentarily after D replaced stale lock S with live lock D.
      await writeFile(`${path}.lock.reap`, JSON.stringify({ pid: liveHolder.pid!, host: hostname(), at: new Date().toISOString() }));
      await writeFile(`${path}.lock`, liveContent);
      const err = await new FileJournalStore(path, { lockTimeoutMs: 200 }).save({ seq: 1 } as JournalEntry).catch((e: Error) => e);
      expect(err).toBeInstanceOf(JournalLockedError);
      expect(await readFile(`${path}.lock`, 'utf8')).toBe(liveContent);
    } finally {
      liveHolder.kill('SIGKILL');
      await new Promise((r) => liveHolder.once('exit', r));
      await rm(`${path}.lock.reap`, { force: true });
      await rm(`${path}.lock`, { force: true });
    }
  });

  it('recovers from crash-truncated and newline-less trailing JSONL fragments without corrupting appends', async () => {
    const truncated = join(dir, 'truncated.jsonl');
    await writeFile(truncated, `${JSON.stringify({ seq: 1 })}\n{"seq":2,"body":"cut`);
    // load() ignores the incomplete tail and does not break.
    expect((await new FileJournalStore(truncated).load()).map((e) => e.seq)).toEqual([1]);
    await new FileJournalStore(truncated).save({ seq: 3 } as JournalEntry);
    expect((await new FileJournalStore(truncated).load()).map((e) => e.seq)).toEqual([1, 3]);

    const missingNl = join(dir, 'missing-nl.jsonl');
    await writeFile(missingNl, `${JSON.stringify({ seq: 1 })}\n${JSON.stringify({ seq: 2 })}`);
    await new FileJournalStore(missingNl).save({ seq: 3 } as JournalEntry);
    expect((await new FileJournalStore(missingNl).load()).map((e) => e.seq)).toEqual([1, 2, 3]);

    const corruptMid = join(dir, 'corrupt-mid.jsonl');
    await writeFile(corruptMid, `${JSON.stringify({ seq: 1 })}\n{not json\n${JSON.stringify({ seq: 3 })}\n`);
    await expect(new FileJournalStore(corruptMid).load()).rejects.toThrow(SyntaxError);
  });

  it('does not let load() clobber incremental update() cursor state', async () => {
    const path = join(dir, 'load-cursor.jsonl');
    const store = new FileJournalStore(path);
    await store.save({ seq: 1 } as JournalEntry);
    let seen: number[] = [];
    await store.update(async (newer) => {
      seen = newer.map((e) => e.seq);
    });
    expect(seen).toEqual([1]);
    await store.save({ seq: 2 } as JournalEntry);
    expect((await store.load()).map((e) => e.seq)).toEqual([1, 2]);
    await store.update(async (newer) => {
      seen = newer.map((e) => e.seq);
    });
    expect(seen).toEqual([2]);
  });
});

describe('shared-journal merge, stale references, and checkpoint refresh', () => {
  it('merges external undos and new entries sharing the same session, and re-resolves stale entry objects', async () => {
    const path = join(dir, 'external-undo.jsonl');
    const agent = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'shared' });
    const created = await agent.call('createTodo', { body: { title: 'first' } });
    const staleEntry = created.entry!;

    // External operator opens the journal and undoes entry #1.
    const operator = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'operator' });
    await operator.undo(1);

    // Passing the stale object reference must still detect that #1 was already undone externally.
    await expect(agent.undo(staleEntry)).rejects.toThrow(UndoError);
    await expect(agent.undo(staleEntry)).rejects.toThrow(/already undone/);
    expect(agent.journal[0]!.status).toBe('undone');

    // Another worker sharing the exact same session appends #2.
    const peer = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'shared' });
    await peer.call('createTodo', { body: { title: 'second' } });
    await agent.refresh();
    expect(agent.journal.map((e) => [e.seq, e.status])).toEqual([
      [1, 'undone'],
      [2, 'active'],
    ]);
  });

  it('refreshes before checkpoint() and undoAll(), and scopes undoTo() to the active session', async () => {
    const path = join(dir, 'cp-refresh.jsonl');
    const a = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'a' });
    const b = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'b' });
    await a.call('createTodo', { body: { title: 'a1' } });
    const b1 = idOf(await b.call('createTodo', { body: { title: 'b1' } }));
    const cp = await a.checkpoint();
    expect(cp).toBe(2);
    const a2 = idOf(await a.call('createTodo', { body: { title: 'a2' } }));
    const b2 = idOf(await b.call('createTodo', { body: { title: 'b2' } }));

    const res = await a.undoTo(cp);
    expect(res.failed).toEqual([]);
    expect(res.undone.map((e) => e.seq)).toEqual([3]);
    expect((await fetch(`${server.url}/todos/${a2}`)).status).toBe(404);
    expect((await fetch(`${server.url}/todos/${b1}`)).status).toBe(200);
    expect((await fetch(`${server.url}/todos/${b2}`)).status).toBe(200);

    // undoAll() refreshes too: an external writer's new entry is seen when undoing all.
    const recovery = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'recovery' });
    await b.call('createTodo', { body: { title: 'b3' } });
    const all = await recovery.undoAll({ session: 'b' });
    expect(all.failed).toEqual([]);
    expect(all.undone.map((e) => e.seq)).toEqual([5, 4, 2]);
  });

  it('C2: newline-less valid pending entry is visible to replay checks, seq allocation, and compact/prune', async () => {
    const path = join(dir, 'newline-less-pending.jsonl');
    const c1 = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 's1' });
    const created = await c1.call('createTodo', { body: { title: 'item' } });
    const todoId = idOf(created);

    // Simulate a process crashing after writing valid pending irreversible #2 WITHOUT trailing '\n'.
    const pendingLine = JSON.stringify({
      seq: 2,
      session: 'crashed',
      at: new Date().toISOString(),
      operationId: 'sendReminder',
      request: { operationId: 'sendReminder', method: 'post', path: `/todos/${todoId}/remind`, pathTemplate: '/todos/{todoId}/remind', params: { todoId } },
      response: { status: 0, headers: {} },
      plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
      inverse: null,
      fingerprint: (await import('node:crypto'))
        .createHash('sha256')
        .update(JSON.stringify({ body: null, operationId: 'sendReminder', params: { todoId }, query: {} }))
        .digest('hex')
        .slice(0, 32),
      outcome: 'pending',
      status: 'active',
      undone: false,
    });
    const prev = await readFile(path, 'utf8');
    await writeFile(path, prev + pendingLine); // NO trailing '\n'

    // Restarted client MUST see #2 on load(), block replay (allocating & voiding #3), and next write gets #4 (never #2)!
    const c2 = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), allowIrreversible: true });
    expect(c2.journal.map((e) => e.seq)).toEqual([1, 2]);
    await expect(c2.call('sendReminder', { params: { todoId } })).rejects.toThrow(/Refusing to repeat/);
    const next = await c2.call('createTodo', { body: { title: 'after-crash' } });
    expect(next.entry!.seq).toBe(4);
    expect((await new FileJournalStore(path).compact()).after).toBe(3);
    expect((await new FileJournalStore(path).load()).map((e) => e.seq)).toEqual([1, 2, 4]);
  });

  it('H1+H2+H6+M1: cross-client undo claims, shared-store cursors, live-pending resolve guard, and empty-session undoTo', async () => {
    // H2: two clients sharing ONE FileJournalStore instance keep independent cursors
    const sharedPath = join(dir, 'shared-store-instance.jsonl');
    const sharedStore = new FileJournalStore(sharedPath);
    const a = await UndoableClient.open({ spec, baseUrl: server.url, store: sharedStore, session: 'a' });
    const b = await UndoableClient.open({ spec, baseUrl: server.url, store: sharedStore, session: 'b' });
    await a.call('createTodo', { body: { title: 'from-a' } });
    await a.refresh();
    await b.refresh();
    expect(b.journal.map((e) => e.seq)).toEqual([1]);

    // M1: fresh client with 0 writes taking checkpoint + undoTo(cp) does NOT undo another session's writes
    const fresh = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(sharedPath), session: 'fresh' });
    const cp = await fresh.checkpoint();
    await b.call('createTodo', { body: { title: 'from-b' } });
    const rolled = await fresh.undoTo(cp);
    expect(rolled.undone).toEqual([]);
    expect(rolled.failed).toEqual([]);

    // H1: two independent clients sharing a journal cannot double-undo the same entry
    const claimPath = join(dir, 'cross-client-undo.jsonl');
    const writer = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(claimPath), session: 'w' });
    const created = await writer.call('createTodo', { body: { title: 'one-undo-only' } });
    const todoId = idOf(created);
    let enteredUndo!: () => void;
    const inUndo = new Promise<void>((r) => (enteredUndo = r));
    let releaseUndo!: () => void;
    const holdUndo = new Promise<void>((r) => (releaseUndo = r));
    const slowFetch: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET') === 'DELETE') {
        enteredUndo();
        await holdUndo;
      }
      return fetch(input, init);
    };
    const u1 = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(claimPath), fetch: slowFetch });
    const u2 = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(claimPath) });
    const p1 = u1.undo(1);
    await inUndo;
    await expect(u2.undo(1)).rejects.toThrow(/already being undone/);
    releaseUndo();
    await p1;
    expect((await fetch(`${server.url}/todos/${todoId}`)).status).toBe(404);

    // H6: resolve() refuses live in-flight pending entry unless force: true, and forced void blocks send!
    const livePath = join(dir, 'live-pending-resolve.jsonl');
    const liveStore = new FileJournalStore(livePath);
    let inGate!: () => void;
    const gateEntered = new Promise<void>((r) => (inGate = r));
    let releaseGate!: () => void;
    const holdGate = new Promise<void>((r) => (releaseGate = r));
    let upstreamSent = 0;
    const guardFetch: typeof fetch = async (input, init) => {
      upstreamSent++;
      return fetch(input, init);
    };
    const caller = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: liveStore,
      fetch: guardFetch,
      allowIrreversible: async () => {
        inGate();
        await holdGate;
        return true;
      },
    });
    const callPromise = caller.call('sendReminder', { params: { todoId: 't-live' } });
    await gateEntered;
    await expect(liveStore.resolve(1, 'void')).rejects.toThrow(/currently in progress/);
    await liveStore.resolve(1, 'void', { force: true, note: 'operator override' });
    releaseGate();
    await expect(callPromise).rejects.toThrow(/manually resolved before sending/);
    expect(upstreamSent).toBe(0);
  });

  it('H4: parseable live .reap lock older than 5s is never evicted while its owner is alive', async () => {
    const path = join(dir, 'live-old-reap.jsonl');
    const gone = spawnSync(process.execPath, ['-e', '']).pid!;
    const liveReaper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
    try {
      const staleLock = JSON.stringify({ pid: gone, host: hostname(), at: '2026-01-01T00:00:00Z' });
      const liveReap = JSON.stringify({ pid: liveReaper.pid!, host: hostname(), at: '2026-01-01T00:00:00Z' });
      await writeFile(`${path}.lock`, staleLock);
      await writeFile(`${path}.lock.reap`, liveReap);
      const old = new Date(Date.now() - 10_000);
      await utimes(`${path}.lock.reap`, old, old);
      const err = await new FileJournalStore(path, { lockTimeoutMs: 200 }).save({ seq: 1 } as JournalEntry).catch((e: Error) => e);
      expect(err).toBeInstanceOf(JournalLockedError);
      expect(await readFile(`${path}.lock.reap`, 'utf8')).toBe(liveReap);
    } finally {
      liveReaper.kill('SIGKILL');
      await new Promise((r) => liveReaper.once('exit', r));
      await rm(`${path}.lock.reap`, { force: true });
      await rm(`${path}.lock`, { force: true });
    }
  });

  it('P0-1 (CR-1): injected ENOSPC on newline repair preserves original valid newline-less bytes without truncation', async () => {
    const path = join(dir, 'cr1-enospc.jsonl');
    const pending = JSON.stringify({
      seq: 1,
      session: 'crashed',
      at: '2026-01-01T00:00:00.000Z',
      operationId: 'sendReminder',
      request: { operationId: 'sendReminder', method: 'post', path: '/todos/t1/remind', params: { todoId: 't1' } },
      response: { status: 0, headers: {} },
      plan: { reversibility: 'irreversible', strategy: 'none', confidence: 0.9 },
      inverse: null,
      fingerprint: 'a'.repeat(32),
      outcome: 'pending',
      status: 'active',
      undone: false,
    });
    await writeFile(path, pending); // NO trailing newline

    const probe = await open(path, 'r');
    const FileHandleProto = Object.getPrototypeOf(probe) as { write: (...a: unknown[]) => Promise<unknown> };
    await probe.close();
    const origWrite = FileHandleProto.write;
    let injected = false;
    FileHandleProto.write = async function (this: unknown, buf: unknown, ...rest: unknown[]) {
      if (!injected && Buffer.isBuffer(buf) && buf.length === 1 && buf[0] === 0x0a) {
        injected = true;
        const err = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        throw err;
      }
      return origWrite.call(this, buf, ...rest);
    };
    try {
      await expect(new FileJournalStore(path).save({ seq: 2 } as JournalEntry)).rejects.toThrow(/ENOSPC/);
    } finally {
      FileHandleProto.write = origWrite;
    }

    // Original valid newline-less record MUST still be intact byte-for-byte (NOT truncated)!
    expect(injected).toBe(true);
    expect(await readFile(path, 'utf8')).toBe(pending);
    expect((await new FileJournalStore(path).load()).map((e) => e.seq)).toEqual([1]);

    // Once disk space recovers, saving #2 repairs the newline and preserves #1 + #2.
    await new FileJournalStore(path).save({ seq: 2 } as JournalEntry);
    expect((await new FileJournalStore(path).load()).map((e) => e.seq)).toEqual([1, 2]);
  });

  it('P0-2 (CR-2): stale undo owner cannot overwrite replacement claim or force-resolved undone entry', async () => {
    const path = join(dir, 'cr2-stale-undo.jsonl');
    const store = new FileJournalStore(path);
    const writer = await UndoableClient.open({ spec, baseUrl: server.url, store, session: 'w' });
    const created = await writer.call('createTodo', { body: { title: 'replace-claim' } });
    const todoId = idOf(created);

    // Pause Client A's inverse AFTER HTTP transmission completes (response delayed)
    let aEntered!: () => void;
    let releaseA!: () => void;
    const aIn = new Promise<void>((r) => (aEntered = r));
    const aHold = new Promise<void>((r) => (releaseA = r));
    const fetchA: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET') === 'DELETE') {
        aEntered();
        await aHold;
        return new Response(null, { status: 204 });
      }
      return fetch(input, init);
    };

    // Pause Client B's replacement inverse too
    let bEntered!: () => void;
    let releaseB!: () => void;
    const bIn = new Promise<void>((r) => (bEntered = r));
    const bHold = new Promise<void>((r) => (releaseB = r));
    const fetchB: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET') === 'DELETE') {
        bEntered();
        await bHold;
        return fetch(input, init);
      }
      return fetch(input, init);
    };

    const clientA = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), fetch: fetchA });
    const clientB = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), fetch: fetchB });

    const pA = clientA.undo(1);
    await aIn;

    // Operator force-resolves as confirmed (clearing A's claim), then Client B acquires a replacement claim
    await new FileJournalStore(path).resolve(1, 'confirmed', { force: true, note: 'retry with B' });
    const pB = clientB.undo(1);
    await bIn;

    const claimB = (await new FileJournalStore(path).load())[0]!.undoClaim!.attemptId;
    expect(claimB).toBeTruthy();

    // Release stale Client A -> MUST fail settlement and MUST NOT overwrite Client B's claim!
    releaseA();
    await expect(pA).rejects.toThrow(/superseded|already|ownership/i);
    const afterA = (await new FileJournalStore(path).load())[0]!;
    expect(afterA.status).toBe('active');
    expect(afterA.undoClaim?.attemptId).toBe(claimB);

    // Release Client B -> settles cleanly as undone!
    releaseB();
    await pB;
    expect((await new FileJournalStore(path).load())[0]!.status).toBe('undone');
    expect((await fetch(`${server.url}/todos/${todoId}`)).status).toBe(404);

    // Also test operator force-resolving directly as undone while an undo is in flight
    const path2 = join(dir, 'cr2-resolve-undone.jsonl');
    const w2 = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path2) });
    await w2.call('createTodo', { body: { title: 'resolve-undone' } });
    let in2!: () => void;
    let rel2!: () => void;
    const pIn2 = new Promise<void>((r) => (in2 = r));
    const pHold2 = new Promise<void>((r) => (rel2 = r));
    const u2 = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: new FileJournalStore(path2),
      fetch: async (input, init) => {
        if ((init?.method ?? 'GET') === 'DELETE') {
          in2();
          await pHold2;
          return new Response('err', { status: 500 });
        }
        return fetch(input, init);
      },
      retries: 0,
    });
    const pu2 = u2.undo(1);
    await pIn2;
    await new FileJournalStore(path2).resolve(1, 'undone', { force: true, note: 'manually undone' });
    rel2();
    await expect(pu2).rejects.toThrow();
    const final2 = (await new FileJournalStore(path2).load())[0]!;
    expect(final2.status).toBe('undone');
    expect(final2.resolution?.as).toBe('undone');
    expect(final2.undoError).toBeUndefined();
  });

  it('P0-3 (CR-3): force-void while headers() or beforeRequest() is suspended prevents upstream send', async () => {
    for (const hook of ['headers', 'beforeRequest'] as const) {
      const path = join(dir, `cr3-void-${hook}.jsonl`);
      let entered!: () => void;
      let release!: () => void;
      const pEntered = new Promise<void>((r) => (entered = r));
      const pHold = new Promise<void>((r) => (release = r));
      let sent = 0;

      const client = await UndoableClient.open({
        spec,
        baseUrl: server.url,
        store: new FileJournalStore(path),
        allowIrreversible: true,
        headers: hook === 'headers' ? async () => { entered(); await pHold; return { 'x-test': '1' }; } : undefined,
        beforeRequest: hook === 'beforeRequest' ? async () => { entered(); await pHold; } : undefined,
        fetch: async (input, init) => {
          sent++;
          return fetch(input, init);
        },
      });

      const callP = client.call('sendReminder', { params: { todoId: `t-${hook}` } });
      await pEntered;
      await new FileJournalStore(path).resolve(1, 'void', { force: true, note: `void during ${hook}` });
      release();
      await expect(callP).rejects.toThrow(/manually resolved before sending/);
      expect(sent).toBe(0);
      expect(await new FileJournalStore(path).load()).toEqual([]);
    }
  });

  it('P0-4 (CR-3): operator resolution during in-flight forward call survives late success, failure, and timeout', async () => {
    const resolutions = ['void', 'confirmed', 'undone'] as const;
    const deliveries = ['success', 'failure', 'timeout'] as const;

    for (const resAs of resolutions) {
      for (const delivery of deliveries) {
        const path = join(dir, `cr3-${resAs}-${delivery}.jsonl`);
        let sentEntered!: () => void;
        let releaseSend!: () => void;
        const pSent = new Promise<void>((r) => (sentEntered = r));
        const pHold = new Promise<void>((r) => (releaseSend = r));

        const client = await UndoableClient.open({
          spec,
          baseUrl: server.url,
          store: new FileJournalStore(path),
          allowIrreversible: true,
          retries: 0,
          fetch: async () => {
            sentEntered();
            await pHold;
            if (delivery === 'success') return new Response(JSON.stringify({ ok: true }), { status: 202 });
            if (delivery === 'failure') return new Response(JSON.stringify({ err: 'bad' }), { status: 400 });
            throw new TypeError('socket hang up');
          },
        });

        const callP = client.call('sendReminder', { params: { todoId: `t-${resAs}-${delivery}` } });
        await pSent;

        // Pending owner MUST already be persisted with sending: true before fetch runs
        const pre = (await new FileJournalStore(path).load())[0]!;
        expect(pre.pendingOwner?.sending).toBe(true);

        // Operator force-resolves while request is in flight
        await new FileJournalStore(path).resolve(1, resAs, { force: true, note: `op-${resAs}` });

        // Deliver late HTTP response / error / cut-off
        releaseSend();
        if (delivery === 'timeout') {
          await expect(callP).rejects.toThrow();
        } else {
          await callP;
        }

        // Disk and in-memory journal MUST strictly preserve operator's resolution!
        const loaded = await new FileJournalStore(path).load();
        if (resAs === 'void') {
          expect(loaded).toEqual([]);
          expect(client.journal).toEqual([]);
        } else {
          expect(loaded).toHaveLength(1);
          expect(loaded[0]!.resolution?.as).toBe(resAs);
          expect(loaded[0]!.outcome).toBeUndefined();
          expect(loaded[0]!.status).toBe(resAs === 'undone' ? 'undone' : 'active');
          expect(client.journal[0]!.resolution?.as).toBe(resAs);
        }
      }
    }
  });

  it('P1-2 (HI-4): failed claim append and failed settlement append clean up state so retry and restart succeed', async () => {
    const path = join(dir, 'hi4-append-fail.jsonl');
    const store = new FileJournalStore(path);
    const writer = await UndoableClient.open({ spec, baseUrl: server.url, store });
    const created = await writer.call('createTodo', { body: { title: 'hi4' } });
    const todoId = idOf(created);

    // 1. Fail append during claim acquisition
    let failNextAppend = true;
    const flakyStore: typeof store = Object.create(store);
    flakyStore.updateFor = (consumer, fn) =>
      store.updateFor(consumer, (newer, append, meta) =>
        fn(
          newer,
          async (entry) => {
            if (failNextAppend) {
              failNextAppend = false;
              throw new Error('simulated EIO on claim append');
            }
            return append(entry);
          },
          meta,
        ),
      );

    const c1 = await UndoableClient.open({ spec, baseUrl: server.url, store: flakyStore });
    await expect(c1.undo(1)).rejects.toThrow(/simulated EIO on claim append/);
    expect(c1.journal[0]!.status).toBe('active');
    expect(c1.journal[0]!.undoClaim).toBeUndefined();
    // Immediate retry succeeds cleanly (undoing set did not leak)
    await c1.undo(1);
    expect(c1.journal[0]!.status).toBe('undone');
    expect((await fetch(`${server.url}/todos/${todoId}`)).status).toBe(404);

    // 2. Fail append during undo settlement
    const path2 = join(dir, 'hi4-settle-fail.jsonl');
    const store2 = new FileJournalStore(path2);
    const w2 = await UndoableClient.open({ spec, baseUrl: server.url, store: store2 });
    const created2 = await w2.call('createTodo', { body: { title: 'hi4-settle' } });
    const todoId2 = idOf(created2);

    let failedSettleOnce = false;
    const flakySettle: typeof store2 = Object.create(store2);
    flakySettle.updateFor = (consumer, fn) =>
      store2.updateFor(consumer, (newer, append, meta) =>
        fn(
          newer,
          async (entry) => {
            if (!failedSettleOnce && entry.status === 'undone') {
              failedSettleOnce = true;
              throw new Error('simulated EIO on settle append');
            }
            return append(entry);
          },
          meta,
        ),
      );

    const c2 = await UndoableClient.open({ spec, baseUrl: server.url, store: flakySettle });
    await expect(c2.undo(1)).rejects.toThrow(/simulated EIO on settle append/);
    // Entry is NOT falsely marked undone; recovery records failed + sent undoClaim
    expect(c2.journal[0]!.status).toBe('failed');
    expect(c2.journal[0]!.undone).toBe(false);
    // Restarted client sees interrupted undo claim and can recover cleanly with force: true
    const restarted = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path2) });
    expect(restarted.journal[0]!.undoClaim?.sent).toBe(true);
    await expect(restarted.undo(1)).rejects.toThrow(/interrupted/i);
    await restarted.undo(1, { force: true });
    expect(restarted.journal[0]!.status).toBe('undone');
    expect((await fetch(`${server.url}/todos/${todoId2}`)).status).toBe(404);

    // 3. Persistent settle failure (both settle and recovery append fail) -> stays active, undoing cleaned up
    const path3 = join(dir, 'hi4-settle-persist-fail.jsonl');
    const store3 = new FileJournalStore(path3);
    const w3 = await UndoableClient.open({ spec, baseUrl: server.url, store: store3 });
    await w3.call('createTodo', { body: { title: 'hi4-persist' } });
    let count3 = 0;
    const alwaysFailAfterClaim: typeof store3 = Object.create(store3);
    alwaysFailAfterClaim.updateFor = (consumer, fn) =>
      store3.updateFor(consumer, (newer, append, meta) =>
        fn(
          newer,
          async (entry) => {
            count3++;
            if (count3 >= 2) throw new Error('persistent EIO');
            return append(entry);
          },
          meta,
        ),
      );
    const c3 = await UndoableClient.open({ spec, baseUrl: server.url, store: alwaysFailAfterClaim });
    await expect(c3.undo(1)).rejects.toThrow(/persistent EIO/);
    expect(c3.journal[0]!.status).toBe('active');
    expect(c3.journal[0]!.undone).toBe(false);
    // Retry on a fresh client against disk sees the persisted interrupted claim (owner is no longer live)
    const c3Retry = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path3) });
    await expect(c3Retry.undo(1)).rejects.toThrow(/interrupted/i);
    await c3Retry.undo(1, { force: true });
    expect(c3Retry.journal[0]!.status).toBe('undone');
  });

  it('P1-3 (HI-5): inverse POST returning HTTP 502 or 504 retains sent undoClaim and blocks ordinary retry', async () => {
    for (const status of [502, 504] as const) {
      const path = join(dir, `hi5-post-${status}.jsonl`);
      const w = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
      const created = await w.call('createTodo', { body: { title: `post-${status}` } });
      const tid = idOf(created);
      await w.call('deleteTodo', { params: { todoId: tid } }); // inverse is POST /todos!

      let postCalls = 0;
      const gatewayFail: typeof fetch = async (input, init) => {
        if ((init?.method ?? 'GET') === 'POST') {
          postCalls++;
          return new Response('gateway timeout', { status });
        }
        return fetch(input, init);
      };
      const u = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), fetch: gatewayFail, retries: 0 });
      await expect(u.undo(2)).rejects.toThrow(UndoError);
      expect(postCalls).toBe(1);

      const loaded = await new FileJournalStore(path).load();
      const entry2 = loaded.find((e) => e.seq === 2)!;
      expect(entry2.status).toBe('failed');
      expect(entry2.undoClaim?.sent).toBe(true);

      // Ordinary retry MUST be refused (no duplicate POST created!)
      await expect(u.undo(2)).rejects.toThrow(/interrupted/i);
      expect(postCalls).toBe(1);
    }
  });

  it('P1-6 (HI-10 + P3-H4): concurrent cross-session dependent inserted after parent claim or before parent inverse send is refused', async () => {
    // Race Window 2 (P3-H4): parent #1 claimed, child #2 cascaded, THEN during #1's pre-send hook (right before DELETE /todos/<parent>)
    // session B inserts a new dependent on parent #1 -> beginUndoSending refuses BEFORE sending DELETE!
    const path = join(dir, 'hi10-cascade-presend.jsonl');
    const store = new FileJournalStore(path);
    const a = await UndoableClient.open({ spec, baseUrl: server.url, store, session: 'sess-a' });
    const b = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path), session: 'sess-b' });

    const parent = idOf(await a.call('createTodo', { body: { title: 'parent' } }));
    const child = idOf(await a.call('createComment', { params: { todoId: parent }, body: { text: 'a-comment' } }));
    expect(child).toBeTruthy();

    let parentDeletes = 0;
    let bPreSendSeq = 0;
    let injectedPreSend = false;
    const raceClient = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: new FileJournalStore(path),
      session: 'sess-a',
      beforeRequest: async (req) => {
        // Fires AFTER comment #2 was cascaded and AFTER #1's conflict check, right BEFORE DELETE /todos/<parent> calls beginUndoSending!
        if (!injectedPreSend && req.method === 'DELETE' && String(req.url).endsWith(`/todos/${parent}`)) {
          injectedPreSend = true;
          const res = await b.call('updateTodo', { params: { todoId: parent }, body: { title: 'from-sess-b' } });
          bPreSendSeq = res.entry!.seq;
        }
      },
      fetch: async (input, init) => {
        if ((init?.method ?? 'GET') === 'DELETE' && String(input).endsWith(`/todos/${parent}`)) {
          parentDeletes++;
        }
        return fetch(input, init);
      },
    });
    await expect(raceClient.undo(1, { cascade: true, cascadeWithin: 'sess-a' })).rejects.toThrow(DependencyError);
    expect(injectedPreSend).toBe(true);
    expect(parentDeletes).toBe(0); // Parent DELETE was NEVER transmitted!
    const afterPreSend = await new FileJournalStore(path).load();
    expect(afterPreSend.find((e) => e.seq === bPreSendSeq)!.status).toBe('active');
    expect(afterPreSend.find((e) => e.seq === 1)!.status).toBe('active');
    expect((await fetch(`${server.url}/todos/${parent}`)).status).toBe(200);

    // Race Window 1: AFTER observing parent #1's durable claim append (and BEFORE recursive child #2's claim),
    // session B inserts a dependent on child #2 -> recursive claim revalidates session scope and refuses!
    const path3 = join(dir, 'hi10-cascade-child.jsonl');
    const a3 = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path3), session: 'sess-a' });
    const b3 = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path3), session: 'sess-b' });
    const t3 = idOf(await a3.call('createTodo', { body: { title: 't3' } }));
    const c3Id = idOf(await a3.call('createComment', { params: { todoId: t3 }, body: { text: 'c-child' } }));
    let bChildSeq = 0;
    let parentClaimObserved = false;
    let childInjected = false;
    const store3 = new FileJournalStore(path3);
    const wrappedStore3: typeof store3 = Object.create(store3);
    wrappedStore3.updateFor = async (consumer, fn) => {
      if (parentClaimObserved && !childInjected) {
        childInjected = true;
        const res = await b3.call('deleteComment', { params: { todoId: t3, commentId: c3Id } });
        bChildSeq = res.entry!.seq;
      }
      return store3.updateFor(consumer, (newer, append, meta) =>
        fn(
          newer,
          async (entry) => {
            await append(entry);
            if (entry.seq === 1 && entry.undoClaim && !entry.undoClaim.sent) {
              parentClaimObserved = true;
            }
          },
          meta,
        ),
      );
    };
    const r3 = await UndoableClient.open({ spec, baseUrl: server.url, store: wrappedStore3, session: 'sess-a' });
    await expect(r3.undo(1, { cascade: true, cascadeWithin: 'sess-a' })).rejects.toThrow(DependencyError);
    expect(parentClaimObserved).toBe(true);
    expect(childInjected).toBe(true);
    const latest3 = await new FileJournalStore(path3).load();
    expect(latest3.find((e) => e.seq === bChildSeq)!.status).toBe('active');
    expect(latest3.find((e) => e.seq === 1)!.status).toBe('active');
  });

  it('ME-1: cross-process stale lock reaping advances monotonically across stale .reap generations without evicting live locks', async () => {
    const path = join(dir, 'me1-reap-gen.jsonl');
    const gone1 = spawnSync(process.execPath, ['-e', '']).pid!;
    const gone2 = spawnSync(process.execPath, ['-e', '']).pid!;
    const staleLock = JSON.stringify({ pid: gone1, host: hostname(), at: '2026-01-01T00:00:00Z' });
    const staleReap = JSON.stringify({ pid: gone2, host: hostname(), at: '2026-01-01T00:00:00Z' });
    const tag = createHash('sha256').update(staleLock).digest('hex').slice(0, 16);
    const gen0 = `${path}.lock.reap.${tag}.0`;

    await writeFile(`${path}.lock`, staleLock);
    await writeFile(gen0, staleReap);
    const old = new Date(Date.now() - 10_000);
    await utimes(`${path}.lock`, old, old);
    await utimes(gen0, old, old);

    // Spawn TWO separate OS processes synchronized on stdin "go" so they genuinely contend on the filesystem lock!
    const reaperScript = join(dir, 'reaper-worker.mts');
    await writeFile(
      reaperScript,
      `import { once } from 'node:events';
import { FileJournalStore } from ${JSON.stringify(join(root, 'src/index.ts'))};
const [journal, seqStr] = process.argv.slice(2);
console.log('ready');
await once(process.stdin, 'data');
await new FileJournalStore(journal).save({ seq: Number(seqStr) });
console.log('done');
`,
    );
    const spawnWorker = (seq: number) => {
      const child = spawn(tsx, [reaperScript, path, String(seq)], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      const ready = new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (d) => {
          if (String(d).includes('ready')) resolve();
        });
        child.once('exit', (code) => {
          if (code !== 0) reject(new Error(`worker failed: ${stderr}`));
        });
      });
      const done = new Promise<number | null>((resolve, reject) => {
        child.once('exit', (code) => {
          if (code === 0) resolve(code);
          else reject(new Error(`worker exited ${code}: ${stderr}`));
        });
      });
      return { child, ready, done };
    };
    const w1 = spawnWorker(1);
    const w2 = spawnWorker(2);
    await Promise.all([w1.ready, w2.ready]);
    w1.child.stdin.end('go\n');
    w2.child.stdin.end('go\n');
    await Promise.all([w1.done, w2.done]);
    expect((await new FileJournalStore(path).load()).map((e) => e.seq).sort()).toEqual([1, 2]);
    expect(existsSync(`${path}.lock`)).toBe(false);
    expect(existsSync(`${path}.lock.reap.${tag}.1`)).toBe(false);
  });

  it('ME-2: shared MemoryJournalStore enforces unique seqs, blocks concurrent double-undo, and honors force-void', async () => {
    const mem = new MemoryJournalStore();
    const a = await UndoableClient.open({ spec, baseUrl: server.url, store: mem, session: 'a' });
    const b = await UndoableClient.open({ spec, baseUrl: server.url, store: mem, session: 'b' });

    await Promise.all([
      a.call('createTodo', { body: { title: 'm1' } }),
      b.call('createTodo', { body: { title: 'm2' } }),
    ]);
    expect((await mem.load()).map((e) => e.seq).sort()).toEqual([1, 2]);

    // Concurrent double-undo on shared MemoryJournalStore
    let entered!: () => void;
    let release!: () => void;
    const pIn = new Promise<void>((r) => (entered = r));
    const pHold = new Promise<void>((r) => (release = r));
    const u1 = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: mem,
      fetch: async (input, init) => {
        if ((init?.method ?? 'GET') === 'DELETE') {
          entered();
          await pHold;
        }
        return fetch(input, init);
      },
    });
    const u2 = await UndoableClient.open({ spec, baseUrl: server.url, store: mem });
    const p1 = u1.undo(1);
    await pIn;
    await expect(u2.undo(1)).rejects.toThrow(/already being undone/);
    release();
    await p1;

    // Force-void during approval on shared MemoryJournalStore blocks transmission
    let gateIn!: () => void;
    let gateRel!: () => void;
    const pGateIn = new Promise<void>((r) => (gateIn = r));
    const pGateHold = new Promise<void>((r) => (gateRel = r));
    let sent = 0;
    const cVoid = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: mem,
      allowIrreversible: async () => {
        gateIn();
        await pGateHold;
        return true;
      },
      fetch: async (input, init) => {
        sent++;
        return fetch(input, init);
      },
    });
    const pCall = cVoid.call('sendReminder', { params: { todoId: 't-mem' } });
    await pGateIn;
    await mem.resolve(3, 'void', { force: true });
    gateRel();
    await expect(pCall).rejects.toThrow(/manually resolved before sending/);
    expect(sent).toBe(0);
  });

  it('P3-C1 + P3-C2 + P3-H3 + P3-M9: revokes forward retries after 429, blocks superseded inverse/child dispatch, isolates provisional idMap, and preserves Node 20 body abort', async () => {
    // P3-C1: irreversible POST gets 429, operator voids before attempt 2 -> retry MUST NOT transmit!
    const pC1 = join(dir, 'p3-c1-retry-void-backoff.jsonl');
    const stC1 = new FileJournalStore(pC1);
    let attemptsC1 = 0;
    const cC1 = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: stC1,
      allowIrreversible: true,
      retries: 2,
      retryDelayMs: 1,
      fetch: async () => {
        attemptsC1++;
        if (attemptsC1 === 1) {
          await new FileJournalStore(pC1).resolve(1, 'void', { force: true });
          return new Response('rate limited', { status: 429 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      },
    });
    await expect(cC1.call('sendReminder', { params: { todoId: 't-retry-void' } })).rejects.toThrow(UndoError);
    expect(attemptsC1).toBe(1);
    expect(await new FileJournalStore(pC1).load()).toEqual([]);

    // P3-C2: superseded undo paused in beforeRequest MUST NOT send its compensating POST!
    const pC2 = join(dir, 'p3-c2-undo-presend.jsonl');
    const wC2 = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(pC2) });
    const tidC2 = idOf(await wC2.call('createTodo', { body: { title: 'p3-c2' } }));
    await wC2.call('deleteTodo', { params: { todoId: tidC2 } }); // seq 2: inverse is POST /todos

    let aPaused!: () => void;
    let aResume!: () => void;
    const pAPaused = new Promise<void>((r) => (aPaused = r));
    const pAHold = new Promise<void>((r) => (aResume = r));
    let aPosts = 0;
    const clientA = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: new FileJournalStore(pC2),
      beforeRequest: async (req) => {
        if (req.method === 'POST') {
          aPaused();
          await pAHold;
        }
      },
      fetch: async (input, init) => {
        if ((init?.method ?? 'GET') === 'POST') aPosts++;
        return fetch(input, init);
      },
    });
    const pUndoA = clientA.undo(2);
    await pAPaused;
    // Operator force-resolves #2 as confirmed, then clientB claims & recreates the resource
    await new FileJournalStore(pC2).resolve(2, 'confirmed', { force: true });
    let bPosts = 0;
    const clientB = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: new FileJournalStore(pC2),
      fetch: async (input, init) => {
        if ((init?.method ?? 'GET') === 'POST') bPosts++;
        return fetch(input, init);
      },
    });
    await clientB.undo(2);
    expect(bPosts).toBe(1);
    aResume();
    await expect(pUndoA).rejects.toThrow(/lost claim ownership before sending/);
    expect(aPosts).toBe(0); // Superseded undo NEVER transmitted its POST!

    // P3-H3: stale compensating undo that loses settlement CAS MUST NOT contaminate clientA's idMap!
    const pH3 = join(dir, 'p3-h3-idmap.jsonl');
    const wH3 = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(pH3) });
    const oldIdH3 = idOf(await wH3.call('createTodo', { body: { title: 'p3-h3' } }));
    await wH3.call('deleteTodo', { params: { todoId: oldIdH3 } }); // seq 2: inverse POST recreates resource

    let h3InFetch!: () => void;
    let h3Release!: () => void;
    const pH3In = new Promise<void>((r) => (h3InFetch = r));
    const pH3Hold = new Promise<void>((r) => (h3Release = r));
    const staleH3 = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: new FileJournalStore(pH3),
      fetch: async (input, init) => {
        if ((init?.method ?? 'GET') === 'POST') {
          h3InFetch();
          await pH3Hold;
          return new Response(JSON.stringify({ id: 'STALE_GHOST_ID', title: 'p3-h3' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        return fetch(input, init);
      },
    });
    const pStale = staleH3.undo(2);
    await pH3In;
    // Operator resolves & winner recreates with WINNER_ID while staleH3 is in-flight
    await new FileJournalStore(pH3).resolve(2, 'confirmed', { force: true });
    const winnerH3 = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      store: new FileJournalStore(pH3),
      fetch: async (input, init) => {
        if ((init?.method ?? 'GET') === 'POST') {
          return new Response(JSON.stringify({ id: 'WINNER_ID', title: 'p3-h3' }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        }
        return fetch(input, init);
      },
    });
    await winnerH3.undo(2);
    h3Release();
    const staleErr = await pStale.catch((e: unknown) => e);
    expect(staleErr).toBeInstanceOf(UndoError);
    expect((staleErr as UndoError).message).toMatch(/lost claim ownership.*STALE_GHOST_ID/);
    expect((staleErr as UndoError).provisionalIdMap).toEqual({ todoId: { [oldIdH3]: 'STALE_GHOST_ID' } });
    // staleH3's idMap MUST reflect WINNER_ID (and never STALE_GHOST_ID)!
    expect(staleH3.remapId('todoId', oldIdH3)).toBe('WINNER_ID');

    // P3-M9: Node 20.0-20.2 AbortSignal.any fallback keeps abort listener alive through res.text() body consumption
    const origAny = (AbortSignal as { any?: unknown }).any;
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
    try {
      const ac = new AbortController();
      const cM9 = new UndoableClient({
        spec,
        baseUrl: 'http://mock.invalid',
        retries: 0,
        timeoutMs: 5000,
        fetch: async (_url, init) => {
          const sig = init?.signal as AbortSignal;
          return {
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            body: null,
            text: () =>
              new Promise<string>((_resolve, reject) => {
                if (sig.aborted) return reject(sig.reason ?? new Error('aborted'));
                sig.addEventListener('abort', () => reject(sig.reason ?? new Error('aborted')), { once: true });
              }),
          } as unknown as Response;
        },
      });
      const reqPromise = cM9.request('get', '/todos', { signal: ac.signal });
      setTimeout(() => ac.abort(new Error('caller cancelled during body')), 25);
      await expect(reqPromise).rejects.toThrow(/caller cancelled during body/);
    } finally {
      Object.defineProperty(AbortSignal, 'any', { value: origAny, configurable: true, writable: true });
    }
  });
});
