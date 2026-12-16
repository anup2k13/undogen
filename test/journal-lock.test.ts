import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileJournalStore, JournalInUseError, loadSpec, UndoableClient, type ApiSpec } from '../src/index.js';
import { startTodoServer } from '../examples/todo-api/server.js';

const root = new URL('..', import.meta.url).pathname;
let dir: string;
let server: Awaited<ReturnType<typeof startTodoServer>>;
let spec: ApiSpec;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'undogen-lock-'));
  server = await startTodoServer();
  spec = await loadSpec(join(root, 'examples/todo-api/openapi.yaml'));
});
afterAll(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const todos = async () => ((await (await fetch(`${server.url}/todos`)).json()) as Array<{ title: string }>).map((t) => t.title);

describe('one live session per journal file', () => {
  it('refuses a second session that would write to the same journal, before sending anything', async () => {
    const path = join(dir, 'shared.jsonl');
    const firstStore = new FileJournalStore(path);
    const first = await UndoableClient.open({ spec, baseUrl: server.url, store: firstStore });
    await first.call('createTodo', { body: { title: 'first' } });

    const second = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    const err = await second.call('createTodo', { body: { title: 'second' } }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(JournalInUseError);
    expect((err as JournalInUseError).holder).toMatchObject({ pid: process.pid, host: hostname(), session: first.session });
    expect((err as Error).message).toMatch(/give each agent its own journal/);
    expect(await todos()).not.toContain('second');
    // Reads don't write to the journal: they still work.
    expect((await second.call('listTodos')).status).toBe(200);

    // Undoing from another process doesn't need the journal to be free (as `undogen undo --journal` does).
    const undoer = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    await undoer.undo(1);
    expect(await todos()).not.toContain('first');

    // Once the first session ends, the next one may write.
    await firstStore.release();
    expect(existsSync(`${path}.lock`)).toBe(false);
    expect((await second.call('createTodo', { body: { title: 'second' } })).entry!.seq).toBe(2);
  });

  it('takes over a lock left by a process that is no longer running', async () => {
    const path = join(dir, 'stale.jsonl');
    const gone = spawnSync(process.execPath, ['-e', '']).pid!; // has exited by now
    await writeFile(`${path}.lock`, JSON.stringify({ pid: gone, host: hostname(), session: 'crashed', at: '2026-01-01T00:00:00Z' }));
    const store = new FileJournalStore(path);
    const client = await UndoableClient.open({ spec, baseUrl: server.url, store, session: 'next' });
    await client.call('createTodo', { body: { title: 'after a crash' } });
    expect(JSON.parse(await readFile(`${path}.lock`, 'utf8'))).toMatchObject({ pid: process.pid, session: 'next' });
    await store.release();
  });

  it("doesn't take over a lock held on another host, where it can't tell whether the holder is running", async () => {
    const path = join(dir, 'remote.jsonl');
    await writeFile(`${path}.lock`, JSON.stringify({ pid: 1, host: 'elsewhere', session: 'remote', at: '2026-01-01T00:00:00Z' }));
    const client = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    await expect(client.call('createTodo', { body: { title: 'x' } })).rejects.toThrow(/in use by session remote .*delete .*remote\.jsonl\.lock/);
  });

  it('releases the journal when the process exits', async () => {
    const path = join(dir, 'exit.jsonl');
    const script = `
      import { FileJournalStore } from ${JSON.stringify(join(root, 'src/index.ts'))};
      await new FileJournalStore(${JSON.stringify(path)}).claim('child');
      console.log((await import('node:fs')).existsSync(${JSON.stringify(`${path}.lock`)}));
    `;
    const file = join(dir, 'child.mts');
    await writeFile(file, script);
    const { stdout } = await promisify(execFile)(join(root, 'node_modules/.bin/tsx'), [file]);
    expect(stdout.trim()).toBe('true');
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it("never removes a lock it doesn't hold", async () => {
    const path = join(dir, 'other.jsonl');
    const holder = new FileJournalStore(path);
    await holder.claim('holder');
    await new FileJournalStore(path).release();
    expect(existsSync(`${path}.lock`)).toBe(true);
    await holder.release();
    expect(existsSync(`${path}.lock`)).toBe(false);
  });
});
