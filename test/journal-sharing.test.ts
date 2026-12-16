import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DependencyError, FileJournalStore, JournalLockedError, loadSpec, ReplayBlockedError, UndoableClient, type ApiSpec, type JournalEntry } from '../src/index.js';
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
});
