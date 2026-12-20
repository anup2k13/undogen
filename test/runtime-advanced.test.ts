import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  analyze,
  ConflictError,
  DependencyError,
  FileJournalStore,
  loadSpec,
  parseSpec,
  ReplayBlockedError,
  ReplayInProgressError,
  RequestCutOffError,
  UndoableClient,
  UndoError,
  type ApiSpec,
  type ClientOptions,
} from '../src/index.js';
import { startTodoServer } from '../examples/todo-api/server.js';

let server: Awaited<ReturnType<typeof startTodoServer>>;
let spec: ApiSpec;
let dir: string;

beforeAll(async () => {
  server = await startTodoServer();
  spec = await loadSpec(new URL('../examples/todo-api/openapi.yaml', import.meta.url).pathname);
  dir = await mkdtemp(join(tmpdir(), 'undogen-'));
});
afterAll(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

const newClient = (opts: Partial<ClientOptions> = {}) => new UndoableClient({ spec, baseUrl: server.url, ...opts });
const idOf = (r: { data: unknown }) => (r.data as { id: string }).id;

/** Records every request the client sends. */
function recordingFetch() {
  const calls: Array<{ method: string; url: string; headers: Record<string, string>; body?: unknown }> = [];
  const f: typeof fetch = async (input, init) => {
    calls.push({ method: init?.method ?? 'GET', url: String(input), headers: { ...(init?.headers as Record<string, string>) }, body: init?.body });
    return fetch(input, init);
  };
  return { calls, fetch: f };
}

describe('conflict detection', () => {
  it("refuses to undo over someone else's change, and leaves their change in place", async () => {
    const agent = newClient();
    const human = newClient();
    const id = idOf(await agent.call('createTodo', { body: { title: 'orig' } }));
    const { entry } = await agent.call('updateTodo', { params: { todoId: id }, body: { title: 'agent edit' } });
    await human.call('updateTodo', { params: { todoId: id }, body: { title: 'human edit' } });

    const err = await agent.undo(entry).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.conflicts).toEqual([{ field: 'title', expected: 'agent edit', actual: 'human edit' }]);
    expect(entry!.status).toBe('conflict');
    expect(((await agent.call('getTodo', { params: { todoId: id } })).data as { title: string }).title).toBe('human edit');
  });

  it('overwrites anyway with { force: true }', async () => {
    const agent = newClient();
    const id = idOf(await agent.call('createTodo', { body: { title: 'orig' } }));
    const { entry } = await agent.call('updateTodo', { params: { todoId: id }, body: { title: 'agent edit' } });
    await newClient().call('updateTodo', { params: { todoId: id }, body: { title: 'human edit' } });
    await agent.undo(entry, { force: true });
    expect(((await agent.call('getTodo', { params: { todoId: id } })).data as { title: string }).title).toBe('orig');
  });

  it('ignores changes to fields the agent did not write', async () => {
    const agent = newClient();
    const id = idOf(await agent.call('createTodo', { body: { title: 'orig' } }));
    const { entry } = await agent.call('updateTodo', { params: { todoId: id }, body: { title: 'agent edit' } });
    await newClient().call('updateTodo', { params: { todoId: id }, body: { done: true } });
    await agent.undo(entry);
    expect((await agent.call('getTodo', { params: { todoId: id } })).data).toMatchObject({ title: 'orig', done: true });
  });

  it('refuses to delete a created resource that someone else has since edited', async () => {
    const agent = newClient();
    const created = await agent.call('createTodo', { body: { title: 'mine' } });
    await newClient().call('updateTodo', { params: { todoId: idOf(created) }, body: { title: 'theirs now' } });
    await expect(agent.undo(created.entry)).rejects.toBeInstanceOf(ConflictError);
  });

  it('treats a created resource that is already gone as undone', async () => {
    const agent = newClient();
    const created = await agent.call('createTodo', { body: { title: 'short-lived' } });
    await newClient().call('deleteTodo', { params: { todoId: idOf(created) } });
    await agent.undo(created.entry);
    expect(created.entry!.status).toBe('undone');
    expect(created.entry!.undoWarnings).toContain('the resource was already gone');
  });

  it('sends If-Match with the ETag it checked, and an idempotency key', async () => {
    const rec = recordingFetch();
    const agent = newClient({ fetch: rec.fetch });
    const id = idOf(await agent.call('createTodo', { body: { title: 'orig' } }));
    const { entry } = await agent.call('updateTodo', { params: { todoId: id }, body: { title: 'x' } });
    await agent.undo(entry);
    const undoCall = rec.calls.at(-1)!;
    expect(undoCall.method).toBe('PATCH');
    expect(undoCall.headers['if-match']).toMatch(/^"[0-9a-f]+"$/);
    expect(undoCall.headers['Idempotency-Key']).toBe(`undogen-${agent.session}-${entry!.seq}-undo`);
  });
});

describe('ids that change on undo', () => {
  it('follows a re-created resource, so older undos address its new id', async () => {
    const agent = newClient();
    const id = idOf(await agent.call('createTodo', { body: { title: 'orig' } }));
    const session = newClient(); // a separate session: its undoAll covers only the update and the delete
    await session.call('updateTodo', { params: { todoId: id }, body: { title: 'edited' } });
    await session.call('deleteTodo', { params: { todoId: id } });
    const { failed } = await session.undoAll();
    expect(failed).toEqual([]);
    const newId = session.remapId('todoId', id);
    expect(newId).not.toBe(id);
    expect((await session.call('getTodo', { params: { todoId: newId } })).data).toMatchObject({ title: 'orig' });
    expect(session.journal[1]!.idMap).toEqual({ todoId: { [id]: newId } });
  });
});

describe('dependencies between entries', () => {
  it('refuses to undo a create that later writes still use, unless cascading', async () => {
    const agent = newClient();
    const created = await agent.call('createTodo', { body: { title: 'parent' } });
    const comment = await agent.call('createComment', { params: { todoId: idOf(created) }, body: { text: 'hi' } });

    const err = await agent.undo(created.entry).catch((e) => e);
    expect(err).toBeInstanceOf(DependencyError);
    expect(err.dependents.map((d: { seq: number }) => d.seq)).toEqual([comment.entry!.seq]);

    await agent.undo(created.entry, { cascade: true });
    expect(comment.entry!.status).toBe('undone');
    expect(created.entry!.status).toBe('undone');
    expect((await agent.call('getTodo', { params: { todoId: idOf(created) } })).status).toBe(404);
  });
});

describe('restoreChildren', () => {
  it('re-creates the children a cascading delete destroyed', async () => {
    const setup = newClient();
    const id = idOf(await setup.call('createTodo', { body: { title: 'with comments' } }));
    await setup.call('createComment', { params: { todoId: id }, body: { text: 'first' } });
    await setup.call('createComment', { params: { todoId: id }, body: { text: 'second' } });

    const agent = newClient({ restoreChildren: true });
    const del = await agent.call('deleteTodo', { params: { todoId: id } });
    expect(del.entry!.children![0]!.items).toHaveLength(2);
    await agent.undo();
    const newId = agent.remapId('todoId', id);
    const comments = (await agent.call('listComments', { params: { todoId: newId } })).data as Array<{ text: string }>;
    expect(comments.map((c) => c.text)).toEqual(['first', 'second']);
    expect(Object.keys(del.entry!.idMap!.commentId!)).toHaveLength(2);
  });
});

describe('persistent journal', () => {
  it('resumes a journal in another client and undoes by seq', async () => {
    const path = join(dir, 'journal.jsonl');
    const first = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    const id = idOf(await first.call('createTodo', { body: { title: 'persisted' } }));
    await first.call('updateTodo', { params: { todoId: id }, body: { title: 'changed' } });

    const second = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    expect(second.journal.map((e) => e.operationId)).toEqual(['createTodo', 'updateTodo']);
    await second.undo(2);
    await second.undo(1);

    const third = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    expect(third.journal.map((e) => e.status)).toEqual(['undone', 'undone']);
    expect((await third.call('getTodo', { params: { todoId: id } })).status).toBe(404);
  });
});

describe('irreversible replays', () => {
  it('blocks an identical irreversible call even when irreversible calls are allowed', async () => {
    const path = join(dir, 'replay.jsonl');
    const opts = { spec, baseUrl: server.url, allowIrreversible: true, store: new FileJournalStore(path) };
    const first = await UndoableClient.open(opts);
    const id = idOf(await first.call('createTodo', { body: { title: 'x' } }));
    await first.call('sendReminder', { params: { todoId: id } });
    const sent = server.sentReminders.length;

    // e.g. the agent restarted from a checkpoint and retries the same step
    const restarted = await UndoableClient.open(opts);
    await expect(restarted.call('sendReminder', { params: { todoId: id } })).rejects.toBeInstanceOf(ReplayBlockedError);
    expect(server.sentReminders.length).toBe(sent);
  });

  it('lets an approval function decide, telling it about the earlier call', async () => {
    const seen: unknown[] = [];
    const client = newClient({
      allowIrreversible: (_op, _plan, _input, ctx) => {
        seen.push(ctx.replayOf?.seq);
        return true;
      },
    });
    const id = idOf(await client.call('createTodo', { body: { title: 'x' } }));
    await client.call('sendReminder', { params: { todoId: id } });
    await client.call('sendReminder', { params: { todoId: id } });
    expect(seen).toEqual([undefined, 2]);
  });

  /** A fetch that holds send-reminder requests: `started` resolves once one is sent, `release()` lets them through. */
  function holdingFetch() {
    let release!: () => void;
    let entered!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const started = new Promise<void>((r) => (entered = r));
    const f: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/send-reminder')) {
        entered();
        await released;
      }
      return fetch(input, init);
    };
    return { fetch: f, started, release };
  }

  it('treats an identical call that is still running as a repeat', async () => {
    const hold = holdingFetch();
    const seen: unknown[] = [];
    const client = newClient({ allowIrreversible: true, fetch: hold.fetch });
    const id = idOf(await client.call('createTodo', { body: { title: 'x' } }));
    const sent = server.sentReminders.length;
    const first = client.call('sendReminder', { params: { todoId: id } }); // e.g. timed out on the agent's side, still running
    await hold.started;
    const retry = await client.call('sendReminder', { params: { todoId: id } }).catch((e: Error) => e);
    expect(retry).toBeInstanceOf(ReplayInProgressError);
    expect((retry as Error).message).toMatch(/started at \S+ and hasn't finished yet/);
    hold.release();
    await first;
    expect(server.sentReminders.length).toBe(sent + 1);
    // Finished and journaled: now it's a replay of that entry.
    await expect(client.call('sendReminder', { params: { todoId: id } })).rejects.toBeInstanceOf(ReplayBlockedError);

    // An approval function is told, and decides.
    const hold2 = holdingFetch();
    const asking = newClient({
      fetch: hold2.fetch,
      allowIrreversible: (_op, _plan, _input, ctx) => (seen.push(ctx.inProgress ? 'running' : ctx.replayOf ? 'replay' : 'new'), true),
    });
    const one = asking.call('sendReminder', { params: { todoId: id } });
    await hold2.started;
    const two = asking.call('sendReminder', { params: { todoId: id } });
    hold2.release();
    await Promise.all([one, two]);
    expect(seen).toEqual(['new', 'running']);
  });

  it('journals an irreversible request that did not finish, so repeating it is caught, even after a restart', async () => {
    const path = join(dir, 'cut-off.jsonl');
    const timingOut: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/send-reminder')) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      return fetch(input, init);
    };
    const store = new FileJournalStore(path);
    const client = await UndoableClient.open({ spec, baseUrl: server.url, allowIrreversible: true, fetch: timingOut, store });
    const id = idOf(await client.call('createTodo', { body: { title: 'x' } }));
    const err = await client.call('sendReminder', { params: { todoId: id } }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(RequestCutOffError);
    expect((err as Error).message).toMatch(/timed out after 30000ms\. sendReminder may or may not have happened: undogen journaled it as #2/);
    expect((err as RequestCutOffError).entry).toMatchObject({ seq: 2, outcome: 'unknown', inverse: null, response: { status: 0 }, fingerprint: expect.any(String) });

    const sent = server.sentReminders.length;
    const retry = await client.call('sendReminder', { params: { todoId: id } }).catch((e: Error) => e);
    expect(retry).toBeInstanceOf(ReplayBlockedError);
    expect((retry as Error).message).toMatch(/may already have run \(#2 at \S+ didn't finish\)/);
    expect(server.sentReminders.length).toBe(sent);
    await expect(client.undo(2)).rejects.toThrow(/cannot be undone: the request did not finish .*whether it happened is unknown/);

    // The agent restarts.
    const restarted = await UndoableClient.open({ spec, baseUrl: server.url, allowIrreversible: true, store: new FileJournalStore(path) });
    await expect(restarted.call('sendReminder', { params: { todoId: id } })).rejects.toBeInstanceOf(ReplayBlockedError);
    expect(server.sentReminders.length).toBe(sent);
  });

  it('treats a 502 or 504 from a gateway on an irreversible call as "may have happened"', async () => {
    const gateway: typeof fetch = async (input, init) => (String(input).endsWith('/send-reminder') ? new Response('upstream timed out', { status: 504 }) : fetch(input, init));
    const client = newClient({ allowIrreversible: true, fetch: gateway });
    const id = idOf(await client.call('createTodo', { body: { title: 'x' } }));
    const res = await client.call('sendReminder', { params: { todoId: id } });
    expect(res.status).toBe(504); // returned as before, now with the entry that guards it
    expect(res.entry).toMatchObject({ outcome: 'unknown', response: { status: 504 }, inverseError: expect.stringMatching(/HTTP 504 from a gateway/) });
    await expect(client.call('sendReminder', { params: { todoId: id } })).rejects.toBeInstanceOf(ReplayBlockedError);
    // Other errors mean the API said no: nothing happened, nothing journaled.
    const refusing: typeof fetch = async (input, init) => (String(input).endsWith('/send-reminder') ? new Response('{}', { status: 422 }) : fetch(input, init));
    const other = newClient({ allowIrreversible: true, fetch: refusing });
    expect((await other.call('sendReminder', { params: { todoId: id } })).entry).toBeUndefined();
    expect(other.journal).toEqual([]);
  });

  it("doesn't journal a reversible write that didn't finish (nothing to replay-guard; a retry is journaled as usual)", async () => {
    const failing: typeof fetch = async (input, init) => (init?.method === 'POST' ? Promise.reject(new Error('socket hang up')) : fetch(input, init));
    const client = newClient({ fetch: failing });
    await expect(client.call('createTodo', { body: { title: 'x' } })).rejects.not.toBeInstanceOf(RequestCutOffError);
    expect(client.journal).toEqual([]);
  });
});

describe('transport', () => {
  const tiny = parseSpec({
    openapi: '3.0.3',
    info: { title: 't', version: '1' },
    paths: {
      '/items': {
        parameters: [{ name: 'api-version', in: 'query', required: true, schema: { type: 'string' } }],
        post: {
          operationId: 'createItem',
          requestBody: { content: { 'application/x-www-form-urlencoded': { schema: { type: 'object', properties: { name: { type: 'string' } } } } } },
          responses: { '201': { description: '', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } } },
        },
      },
      '/items/{itemId}': {
        parameters: [{ name: 'api-version', in: 'query', required: true, schema: { type: 'string' } }],
        delete: { operationId: 'deleteItem', responses: { '204': { description: '' } } },
      },
    },
  });

  function scripted(responses: Array<() => Response>) {
    const calls: Array<{ method: string; url: URL; headers: Record<string, string>; body?: unknown }> = [];
    const f: typeof fetch = async (input, init) => {
      calls.push({ method: init!.method!, url: new URL(String(input)), headers: init!.headers as Record<string, string>, body: init!.body });
      return responses.shift()!();
    };
    return { calls, fetch: f };
  }
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  it('encodes form bodies, carries shared query params to the inverse, and runs auth hooks', async () => {
    const s = scripted([json(201, { id: 'i1' }), () => new Response(null, { status: 204 })]);
    let n = 0;
    const client = new UndoableClient({
      spec: tiny,
      baseUrl: 'http://api.test',
      fetch: s.fetch,
      headers: async () => ({ authorization: `Bearer token-${++n}` }),
      beforeRequest: (req) => {
        req.headers['x-signature'] = `sig:${req.method}:${req.url.pathname}`;
      },
    });
    const res = await client.call('createItem', { query: { 'api-version': '2024-01' }, body: { name: 'a' } });
    expect(String(s.calls[0]!.body)).toBe('name=a');
    expect(s.calls[0]!.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(res.entry!.inverse).toMatchObject({ path: '/items/i1', query: { 'api-version': '2024-01' } });

    await client.undo();
    expect(s.calls[1]!.url.search).toBe('?api-version=2024-01');
    expect(s.calls[1]!.headers.authorization).toBe('Bearer token-2');
    expect(s.calls[1]!.headers['x-signature']).toBe('sig:DELETE:/items/i1');
  });

  it('retries rate limits, honouring Retry-After', async () => {
    const s = scripted([json(429, {}, { 'retry-after': '0' }), json(201, { id: 'i2' })]);
    const client = new UndoableClient({ spec: tiny, baseUrl: 'http://api.test', fetch: s.fetch, retryDelayMs: 1 });
    const res = await client.call('createItem', { query: { 'api-version': '1' }, body: { name: 'b' } });
    expect(res.status).toBe(201);
    expect(s.calls).toHaveLength(2);
  });

  it('does not retry a non-idempotent call after a 503, but does retry the undo', async () => {
    const s = scripted([json(503, {}), json(201, { id: 'i3' }), json(503, {}), () => new Response(null, { status: 204 })]);
    const client = new UndoableClient({ spec: tiny, baseUrl: 'http://api.test', fetch: s.fetch, retryDelayMs: 1 });
    expect((await client.call('createItem', { query: { 'api-version': '1' }, body: { name: 'c' } })).status).toBe(503);
    await client.call('createItem', { query: { 'api-version': '1' }, body: { name: 'c' } });
    await client.undo();
    expect(s.calls.map((c) => c.method)).toEqual(['POST', 'POST', 'DELETE', 'DELETE']);
  });

  it('times out slow requests', async () => {
    const never: typeof fetch = (_input, init) =>
      new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    const client = new UndoableClient({ spec: tiny, baseUrl: 'http://api.test', fetch: never, timeoutMs: 20, retries: 0 });
    await expect(client.call('createItem', { query: { 'api-version': '1' }, body: {} })).rejects.toThrow(/timed out after 20ms/);
  });
});

describe('Twilio-style APIs', () => {
  it('restores form-encoded PascalCase fields from snake_case JSON, through .json routes', async () => {
    const { createServer } = await import('node:http');
    const queues = new Map<string, { sid: string; friendly_name: string; max_size: number }>();
    let n = 0;
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
      const m = /^\/Accounts\/AC1\/Queues(?:\/(\w+))?\.json$/.exec(req.url ?? '');
      const send = (status: number, body?: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(body ? JSON.stringify(body) : undefined);
      if (!m) return send(404);
      if (!m[1] && req.method === 'POST') {
        const q = { sid: `QU${++n}`, friendly_name: form.FriendlyName ?? '', max_size: Number(form.MaxSize ?? 100) };
        queues.set(q.sid, q);
        return send(201, q);
      }
      const q = queues.get(m[1] ?? '');
      if (!q) return send(404);
      if (req.method === 'GET') return send(200, q);
      if (req.method === 'POST') {
        if (form.FriendlyName !== undefined) q.friendly_name = form.FriendlyName;
        if (form.MaxSize !== undefined) q.max_size = Number(form.MaxSize);
        return send(200, q);
      }
      if (req.method === 'DELETE') {
        queues.delete(q.sid);
        return send(204);
      }
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}`;
    const form = { 'application/x-www-form-urlencoded': { schema: { type: 'object', properties: { FriendlyName: { type: 'string' }, MaxSize: { type: 'integer' } } } } };
    const ok = { '200': { description: '', content: { 'application/json': { schema: { type: 'object', properties: { sid: { type: 'string' } } } } } } };
    const twilio = parseSpec({
      openapi: '3.0.3',
      info: { title: 'Twilio-ish', version: '1' },
      paths: {
        '/Accounts/{AccountSid}/Queues.json': { post: { operationId: 'CreateQueue', requestBody: { content: form }, responses: { '201': ok['200'] } } },
        '/Accounts/{AccountSid}/Queues/{Sid}.json': {
          get: { operationId: 'FetchQueue', responses: ok },
          post: { operationId: 'UpdateQueue', requestBody: { content: form }, responses: ok },
          delete: { operationId: 'DeleteQueue', responses: { '204': { description: '' } } },
        },
      },
    });
    try {
      const client = new UndoableClient({ spec: twilio, baseUrl: url });
      const created = await client.call('CreateQueue', { params: { AccountSid: 'AC1' }, body: { FriendlyName: 'support', MaxSize: 10 } });
      const sid = (created.data as { sid: string }).sid;
      const upd = await client.call('UpdateQueue', { params: { AccountSid: 'AC1', Sid: sid }, body: { FriendlyName: 'sales' } });
      expect(upd.entry!.inverse!.body).toEqual({ FriendlyName: 'support' });
      expect(upd.entry!.check!.expected).toEqual({ FriendlyName: 'sales' });
      await client.undo();
      expect(queues.get(sid)!.friendly_name).toBe('support');
      await client.undo();
      expect(queues.size).toBe(0);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});

describe('review fixes', () => {
  it('does not let an irreversible call that can never be undone block undoing what it used', async () => {
    const client = newClient({ allowIrreversible: true });
    const id = idOf(await client.call('createTodo', { body: { title: 'reminded' } }));
    await client.call('sendReminder', { params: { todoId: id } });
    const { undone, failed } = await client.undoAll();
    expect(failed.map((f) => f.entry.operationId)).toEqual(['sendReminder']);
    expect(undone.map((e) => e.operationId)).toEqual(['createTodo']);
    expect((await client.call('getTodo', { params: { todoId: id } })).status).toBe(404);
  });

  it('loads an existing journal even when constructed directly, so sequence numbers never collide', async () => {
    const path = join(dir, 'constructed.jsonl');
    const first = new UndoableClient({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    await first.call('createTodo', { body: { title: 'one' } });
    const second = new UndoableClient({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    const res = await second.call('createTodo', { body: { title: 'two' } });
    expect(res.entry!.seq).toBe(2);
    expect(second.journal.map((e) => e.seq)).toEqual([1, 2]);
    expect((await new FileJournalStore(path).load()).map((e) => (e.request.body as { title: string }).title)).toEqual(['one', 'two']);
  });

  it('does not retry a POST undo after a 5xx (it could create the resource twice)', async () => {
    const calls: string[] = [];
    let deleted = false;
    const f: typeof fetch = async (input, init) => {
      const method = init!.method!;
      calls.push(method);
      if (method === 'POST' && deleted) return new Response('{}', { status: 503 });
      return fetch(input, init).then((r) => {
        if (method === 'DELETE') deleted = true;
        return r;
      });
    };
    const setup = newClient();
    const id = idOf(await setup.call('createTodo', { body: { title: 'x' } }));
    const client = newClient({ fetch: f, retryDelayMs: 1 });
    await client.call('deleteTodo', { params: { todoId: id } });
    await expect(client.undo()).rejects.toThrow(/HTTP 503/);
    expect(calls.filter((m) => m === 'POST')).toHaveLength(1);
  });
});

describe('restoreChildren: grandchildren', () => {
  it('re-creates tasks and their notes after a cascading project delete', async () => {
    const { startProjectsServer, projectsSpec } = await import('./fixtures/projects-server.js');
    const api = await startProjectsServer();
    try {
      const s = parseSpec(projectsSpec);
      const setup = new UndoableClient({ spec: s, baseUrl: api.url });
      const p = idOf(await setup.call('createProject', { body: { title: 'launch' } }));
      const t1 = idOf(await setup.call('createTask', { params: { projectId: p }, body: { title: 'design' } }));
      const t2 = idOf(await setup.call('createTask', { params: { projectId: p }, body: { title: 'build' } }));
      await setup.call('createNote', { params: { projectId: p, taskId: t1 }, body: { title: 'use blue' } });
      await setup.call('createNote', { params: { projectId: p, taskId: t2 }, body: { title: 'ship friday' } });

      const agent = new UndoableClient({ spec: s, baseUrl: api.url, restoreChildren: true });
      await agent.call('deleteProject', { params: { projectId: p } });
      expect(api.tables.notes!.size).toBe(0);
      await agent.undo();

      const np = agent.remapId('projectId', p);
      const tasks = (await agent.call('listTasks', { params: { projectId: np } })).data as Array<{ id: string; title: string }>;
      expect(tasks.map((t) => t.title)).toEqual(['design', 'build']);
      const notesOf = async (taskId: string) =>
        ((await agent.call('listNotes', { params: { projectId: np, taskId } })).data as Array<{ title: string }>).map((n) => n.title);
      expect(await notesOf(agent.remapId('taskId', t1) as string)).toEqual(['use blue']);
      expect(await notesOf(agent.remapId('taskId', t2) as string)).toEqual(['ship friday']);
      expect(agent.journal[0]!.undoWarnings).toBeUndefined();
    } finally {
      await api.close();
    }
  });
});

describe('JSON Patch and JSON Merge Patch', () => {
  async function docServer() {
    const { createServer } = await import('node:http');
    const doc: Record<string, unknown> = { title: 'orig', tags: ['a'], meta: { owner: 'ann' } };
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      if (req.method === 'PATCH' && /json-patch/.test(req.headers['content-type'] ?? '')) {
        for (const op of body as Array<{ op: string; path: string; value?: unknown }>) {
          const [key, ...rest] = op.path.slice(1).split('/');
          if (rest.length) {
            const arr = doc[key!] as unknown[];
            if (op.op === 'add') arr.splice(rest[0] === '-' ? arr.length : Number(rest[0]), 0, op.value);
            if (op.op === 'remove') arr.splice(Number(rest[0]), 1);
            if (op.op === 'replace') arr[Number(rest[0])] = op.value;
          } else if (op.op === 'remove') delete doc[key!];
          else doc[key!] = op.value;
        }
      } else if (req.method === 'PATCH') {
        for (const [k, v] of Object.entries(body as object)) if (v === null) delete doc[k]; else doc[k] = v; // merge patch
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(doc));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    return { doc, url: `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}`, close: () => new Promise((r) => srv.close(r)) };
  }
  const specFor = (type: string) =>
    parseSpec({
      openapi: '3.0.3',
      info: { title: 'Docs', version: '1' },
      paths: {
        '/docs/{docId}': {
          get: { operationId: 'getDoc', responses: { '200': { description: '' } } },
          patch: { operationId: 'patchDoc', requestBody: { content: { [type]: { schema: type.includes('json-patch') ? { type: 'array' } : { type: 'object' } } } }, responses: { '200': { description: '' } } },
        },
      },
    });

  it('inverts a JSON Patch from the captured state', async () => {
    const api = await docServer();
    try {
      const client = new UndoableClient({ spec: specFor('application/json-patch+json'), baseUrl: api.url });
      const res = await client.call('patchDoc', {
        params: { docId: 'd1' },
        body: [
          { op: 'replace', path: '/title', value: 'new' },
          { op: 'add', path: '/tags/-', value: 'b' },
          { op: 'add', path: '/status', value: 'draft' },
          { op: 'remove', path: '/meta' },
        ],
      });
      expect(res.entry!.inverse!.body).toEqual([
        { op: 'add', path: '/title', value: 'orig' },
        { op: 'add', path: '/tags', value: ['a'] },
        { op: 'remove', path: '/status' },
        { op: 'add', path: '/meta', value: { owner: 'ann' } },
      ]);
      await client.undo();
      expect(api.doc).toEqual({ title: 'orig', tags: ['a'], meta: { owner: 'ann' } });
    } finally {
      await api.close();
    }
  });

  it('removes fields a merge patch added by sending null', async () => {
    const api = await docServer();
    try {
      const client = new UndoableClient({ spec: specFor('application/merge-patch+json'), baseUrl: api.url });
      await client.call('patchDoc', { params: { docId: 'd1' }, body: { title: 'new', status: 'draft' } });
      expect(client.journal[0]!.inverse!.body).toEqual({ title: 'orig', status: null });
      await client.undo();
      expect(api.doc).toEqual({ title: 'orig', tags: ['a'], meta: { owner: 'ann' } });
    } finally {
      await api.close();
    }
  });
});

describe('conflict checks for paired actions and toggles', () => {
  it('undoes a PUT that created a singleton (GET was 404) with the DELETE on the same route', async () => {
    const { createServer } = await import('node:http');
    let on = false;
    const srv = createServer((req, res) => {
      if (req.method === 'GET') return res.writeHead(on ? 200 : 404, { 'content-type': 'application/json' }).end(on ? '{"enabled":true}' : '{}');
      on = req.method === 'PUT';
      res.writeHead(204).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'x', version: '1' },
      paths: { '/repos/{repo}/subscription': { get: { operationId: 'getSub', responses: {} }, put: { operationId: 'setSub', responses: {} }, delete: { operationId: 'deleteSub', responses: {} } } },
    });
    try {
      const client = new UndoableClient({ spec: s, baseUrl: `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}` });
      const res = await client.call('setSub', { params: { repo: 'r' }, body: { subscribed: true } });
      expect(res.entry!.inverse).toMatchObject({ method: 'delete', path: '/repos/r/subscription' });
      await client.undo();
      expect(on).toBe(false);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it("refuses to unarchive when someone else changed what archive did", async () => {
    const agent = newClient();
    const id = idOf(await agent.call('createTodo', { body: { title: 'x' } }));
    const archived = await agent.call('archiveTodo', { params: { todoId: id } });
    expect(archived.entry!.check).toMatchObject({ mode: 'diff', expected: { archived: true, done: true } });
    await newClient().call('unarchiveTodo', { params: { todoId: id } });
    const err = await agent.undo(archived.entry).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.conflicts).toEqual([{ field: 'archived', expected: true, actual: false }]);
  });

  async function starServer() {
    const { createServer } = await import('node:http');
    const starred = new Set<string>(['already']);
    const srv = createServer((req, res) => {
      const repo = (req.url ?? '').split('/').at(-2)!; // /repos/{repo}/star
      if (req.method === 'GET') return res.writeHead(starred.has(repo) ? 204 : 404).end();
      if (req.method === 'PUT' || req.method === 'POST') starred.add(repo);
      if (req.method === 'DELETE') starred.delete(repo);
      res.writeHead(204).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    return { starred, url: `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}`, close: () => new Promise((r) => srv.close(r)) };
  }
  const starSpec = parseSpec({
    openapi: '3.0.3',
    info: { title: 'Stars', version: '1' },
    paths: {
      '/repos/{repo}/star': {
        get: { operationId: 'checkStarred', responses: { '204': { description: '' }, '404': { description: '' } } },
        post: { operationId: 'star', responses: { '204': { description: '' } } },
        delete: { operationId: 'unstar', responses: { '204': { description: '' } } },
      },
    },
  });

  it('does nothing when undoing a toggle that changed nothing (starring an already-starred repo)', async () => {
    const api = await starServer();
    try {
      const client = new UndoableClient({ spec: starSpec, baseUrl: api.url });
      const res = await client.call('star', { params: { repo: 'already' } });
      expect(res.entry!.noop).toBe(true);
      await client.undo();
      expect(api.starred.has('already')).toBe(true);
      expect(res.entry!.undoWarnings).toEqual(['the call changed nothing, so there was nothing to undo']);
    } finally {
      await api.close();
    }
  });

  it('undoes a toggle that did change something, and refuses if it was flipped back since', async () => {
    const api = await starServer();
    try {
      const client = new UndoableClient({ spec: starSpec, baseUrl: api.url });
      await client.call('star', { params: { repo: 'new' } });
      await client.undo();
      expect(api.starred.has('new')).toBe(false);

      const again = await client.call('star', { params: { repo: 'other' } });
      api.starred.delete('other'); // someone else unstarred it
      await expect(client.undo(again.entry)).rejects.toBeInstanceOf(ConflictError);
    } finally {
      await api.close();
    }
  });
});

describe('checkpoints', () => {
  it('undoes only what was done after a checkpoint', async () => {
    const client = newClient();
    const keep = idOf(await client.call('createTodo', { body: { title: 'before the task' } }));
    const cp = await client.checkpoint();
    const t = idOf(await client.call('createTodo', { body: { title: 'task' } }));
    await client.call('updateTodo', { params: { todoId: keep }, body: { title: 'touched by the task' } });
    const { undone, failed } = await client.undoTo(cp);
    expect(failed).toEqual([]);
    expect(undone.map((e) => e.operationId)).toEqual(['updateTodo', 'createTodo']);
    expect((await client.call('getTodo', { params: { todoId: t } })).status).toBe(404);
    expect((await client.call('getTodo', { params: { todoId: keep } })).data).toMatchObject({ title: 'before the task' });
  });

  it('works through the tools: checkpoint, then undo_all { to }', async () => {
    const { toolDefinitions } = await import('../src/tools.js');
    const client = newClient();
    const tools = Object.fromEntries(toolDefinitions(client, spec.operations).map((t) => [t.name, t]));
    await tools.createTodo!.execute({ body: { title: 'kept' } });
    const { checkpoint } = (await tools.undogen_checkpoint!.execute({})) as { checkpoint: number };
    await tools.createTodo!.execute({ body: { title: 'rolled back' } });
    const res = (await tools.undogen_undo_all!.execute({ to: checkpoint })) as { undone: unknown[] };
    expect(res.undone).toHaveLength(1);
    expect(client.journal.map((e) => e.status)).toEqual(['active', 'undone']);
  });
});

describe('journal compaction', () => {
  it('keeps only the latest version of each entry, atomically and owner-only', async () => {
    const { stat, readFile } = await import('node:fs/promises');
    const path = join(dir, 'compact.jsonl');
    const client = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    const id = idOf(await client.call('createTodo', { body: { title: 'x' } }));
    await client.call('updateTodo', { params: { todoId: id }, body: { title: 'y' } });
    await client.undoAll();
    // 2 creates + 2 persistent undo-claim + 2 pre-send sending + 2 settled undone = 8 versions before compaction.
    expect((await readFile(path, 'utf8')).trim().split('\n')).toHaveLength(8);
    expect(await new FileJournalStore(path).compact()).toEqual({ before: 8, after: 2 });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const reopened = await UndoableClient.open({ spec, baseUrl: server.url, store: new FileJournalStore(path) });
    expect(reopened.journal.map((e) => [e.seq, e.status])).toEqual([[1, 'undone'], [2, 'undone']]);
  });
});

describe('envelope APIs ({ data: { ... } })', () => {
  it('restores and checks only the nested fields that were sent', async () => {
    const { createServer } = await import('node:http');
    const task = { gid: 't1', name: 'orig', notes: 'n', created_at: '2020-01-01', resource_type: 'task' };
    const seen: unknown[] = [];
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (req.method === 'PUT') {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        seen.push(body);
        for (const k of Object.keys(body.data)) if (['gid', 'created_at', 'resource_type'].includes(k)) return res.writeHead(400).end('{"errors":["read-only"]}');
        Object.assign(task, body.data);
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: task }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'Asana-ish', version: '1' },
      paths: { '/tasks/{task_gid}': { get: { operationId: 'getTask', responses: {} }, put: { operationId: 'updateTask', responses: {} } } },
    });
    try {
      const client = new UndoableClient({ spec: s, baseUrl: `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}` });
      const res = await client.call('updateTask', { params: { task_gid: 't1' }, body: { data: { name: 'new' } } });
      expect(res.entry!.check!.expected).toEqual({ data: { name: 'new' } });
      task.notes = 'someone else edited the notes'; // unrelated: not a conflict
      await client.undo();
      expect(seen.at(-1)).toEqual({ data: { name: 'orig' } });
      expect(task.name).toBe('orig');
      expect(task.notes).toBe('someone else edited the notes');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});

describe('envelopes vs object-valued fields', () => {
  it('restores an object-valued field whole when it is not an envelope', async () => {
    const { createServer } = await import('node:http');
    const user = { id: 'u1', name: 'ann', settings: { theme: 'dark', lang: 'en' } };
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (req.method === 'PATCH') Object.assign(user, JSON.parse(Buffer.concat(chunks).toString())); // replaces settings wholesale
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(user));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const s = parseSpec({ openapi: '3.0.3', info: { title: 'x', version: '1' }, paths: { '/users/{id}': { get: { operationId: 'getUser', responses: {} }, patch: { operationId: 'patchUser', responses: {} } } } });
    try {
      const client = new UndoableClient({ spec: s, baseUrl: `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}` });
      await client.call('patchUser', { params: { id: 'u1' }, body: { settings: { theme: 'light' } } });
      expect(user.settings).toEqual({ theme: 'light' });
      await client.undo();
      expect(user.settings).toEqual({ theme: 'dark', lang: 'en' });
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});

describe('RPC create/delete with body arguments (Slack style)', () => {
  it('deletes a posted message with channel and ts from the response, and a reminder by response.reminder.id', async () => {
    const { createServer } = await import('node:http');
    const messages = new Map<string, string>();
    const reminders = new Set<string>();
    const calls: Array<[string, Record<string, string>]> = [];
    let n = 0;
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
      const method = (req.url ?? '').slice(1);
      calls.push([method, form]);
      const send = (b: object) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ...b }));
      if (method === 'chat.postMessage') {
        const ts = `17000000.00${++n}`;
        messages.set(`${form.channel}/${ts}`, form.text!);
        return send({ channel: form.channel, ts, message: { text: form.text } });
      }
      if (method === 'chat.delete') return send({ deleted: messages.delete(`${form.channel}/${form.ts}`) });
      if (method === 'reminders.add') {
        const id = `Rm${++n}`;
        reminders.add(id);
        return send({ reminder: { id, text: form.text } });
      }
      if (method === 'reminders.delete') return send({ deleted: reminders.delete(form.reminder!) });
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const form = (...names: string[]) => names.map((name) => ({ name, in: 'formData', type: 'string', required: true }));
    const s = parseSpec({
      swagger: '2.0',
      info: { title: 'Slack-ish', version: '1' },
      consumes: ['application/x-www-form-urlencoded'],
      paths: {
        '/chat.postMessage': { post: { operationId: 'chat_postMessage', parameters: form('channel', 'text'), responses: { '200': { description: '', schema: { type: 'object', properties: { channel: { type: 'string' }, ts: { type: 'string' }, message: { type: 'object' } } } } } } },
        '/chat.delete': { post: { operationId: 'chat_delete', parameters: form('channel', 'ts'), responses: { '200': { description: '' } } } },
        '/reminders.add': { post: { operationId: 'reminders_add', parameters: form('text', 'time'), responses: { '200': { description: '', schema: { type: 'object', properties: { reminder: { type: 'object', properties: { id: { type: 'string' } } } } } } } } },
        '/reminders.delete': { post: { operationId: 'reminders_delete', parameters: form('reminder'), responses: { '200': { description: '' } } } },
      },
    });
    try {
      const plans = Object.fromEntries(analyze(s).plans.map((p) => [p.operationId, p]));
      expect(plans.chat_postMessage).toMatchObject({ reversibility: 'compensable', inverse: { operationId: 'chat_delete' } });
      const client = new UndoableClient({ spec: s, baseUrl: `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}` });
      await client.call('chat_postMessage', { body: { channel: 'C1', text: 'hello' } });
      await client.call('reminders_add', { body: { text: 'standup', time: 'in 5 minutes' } });
      expect(messages.size).toBe(1);
      expect(reminders.size).toBe(1);
      const { failed } = await client.undoAll();
      expect(failed).toEqual([]);
      expect(messages.size).toBe(0);
      expect(reminders.size).toBe(0);
      expect(calls.slice(-2)).toEqual([
        ['reminders.delete', { reminder: 'Rm2' }],
        ['chat.delete', { ts: '17000000.001', channel: 'C1' }],
      ]);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});

describe("journalDetail: 'minimal'", () => {
  it('persists only what undo needs, and undo (with its conflict check) still works from it', async () => {
    const { readFile } = await import('node:fs/promises');
    const path = join(dir, 'minimal.jsonl');
    const opts = { spec, baseUrl: server.url, store: new FileJournalStore(path), journalDetail: 'minimal' as const };
    const agent = await UndoableClient.open(opts);
    const id = idOf(await agent.call('createTodo', { body: { title: 'private: salary review' } }));
    // A create is undone by a bodiless DELETE: nothing of its data needs to be kept.
    expect(await readFile(path, 'utf8')).not.toContain('salary');
    expect(agent.journal[0]!.request.body).toEqual({ title: 'private: salary review' }); // memory stays full

    // The conflict check still works from hashes.
    await newClient().call('updateTodo', { params: { todoId: id }, body: { title: 'edited by someone else' } });
    const later = await UndoableClient.open(opts);
    const err = await later.undo(1).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.conflicts).toEqual([{ field: 'title', expected: '(hidden: journalDetail is minimal)', actual: 'edited by someone else' }]);
    await later.undo(1, { force: true });
    expect((await later.call('getTodo', { params: { todoId: id } })).status).toBe(404);
  });
});

describe('rate limits', () => {
  it("retries a 403 that carries Retry-After (GitHub's secondary rate limit), but not a plain 403", async () => {
    let n = 0;
    const f: typeof fetch = async () => {
      n++;
      if (n === 1) return new Response('{"message":"You have exceeded a secondary rate limit"}', { status: 403, headers: { 'retry-after': '0' } });
      return new Response('[]', { status: 200 });
    };
    const client = new UndoableClient({ spec, baseUrl: 'http://x', fetch: f, retryDelayMs: 1 });
    expect((await client.call('listTodos')).status).toBe(200);
    expect(n).toBe(2);

    let m = 0;
    const forbidden: typeof fetch = async () => (m++, new Response('{}', { status: 403 }));
    const c2 = new UndoableClient({ spec, baseUrl: 'http://x', fetch: forbidden, retryDelayMs: 1 });
    expect((await c2.call('listTodos')).status).toBe(403);
    expect(m).toBe(1);
  });
});

describe('dependencies through request bodies', () => {
  it('knows a later write that names the created id in its body depends on it', async () => {
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'x', version: '1' },
      paths: {
        '/boards': { post: { operationId: 'createBoard', responses: { '201': { description: '', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } } } } },
        '/boards/{boardId}': { delete: { operationId: 'deleteBoard', responses: {} } },
        '/cards': { post: { operationId: 'createCard', responses: { '201': { description: '', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } } } } },
        '/cards/{cardId}': { delete: { operationId: 'deleteCard', responses: {} } },
      },
    });
    let n = 0;
    const f: typeof fetch = async (_u, init) =>
      init?.method === 'POST' ? new Response(JSON.stringify({ id: `obj_${++n}abc` }), { status: 201 }) : new Response(null, { status: 204 });
    const client = new UndoableClient({ spec: s, baseUrl: 'http://x', fetch: f });
    const board = await client.call('createBoard', { body: { name: 'b' } });
    const card = await client.call('createCard', { body: { boardId: (board.data as { id: string }).id, title: 'c' } });
    expect(client.dependentsOf(board.entry!).map((e) => e.seq)).toEqual([card.entry!.seq]);
    await expect(client.undo(board.entry)).rejects.toBeInstanceOf(DependencyError);
  });

  it('does not treat small numbers in bodies as references', async () => {
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'x', version: '1' },
      paths: {
        '/boards': { post: { operationId: 'createBoard', responses: { '201': { description: '', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'integer' } } } } } } } } },
        '/boards/{boardId}': { delete: { operationId: 'deleteBoard', responses: {} } },
      },
    });
    let n = 0;
    const f: typeof fetch = async (_u, init) => (init?.method === 'POST' ? new Response(JSON.stringify({ id: ++n }), { status: 201 }) : new Response(null, { status: 204 }));
    const client = new UndoableClient({ spec: s, baseUrl: 'http://x', fetch: f });
    const first = await client.call('createBoard', { body: { name: 'a' } });
    await client.call('createBoard', { body: { name: 'b', position: 1 } });
    expect(client.dependentsOf(first.entry!)).toEqual([]);
  });
});

describe('review fixes (round 2)', () => {
  it('a minimal journal still knows a write that names a created id in its body depends on it', async () => {
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'x', version: '1' },
      paths: {
        '/boards': { post: { operationId: 'createBoard', responses: { '201': { description: '', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } } } } },
        '/boards/{boardId}': { delete: { operationId: 'deleteBoard', responses: {} } },
        '/cards': { post: { operationId: 'createCard', responses: { '201': { description: '', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } } } } },
        '/cards/{cardId}': { delete: { operationId: 'deleteCard', responses: {} } },
      },
    });
    let n = 0;
    const f: typeof fetch = async (_u, init) =>
      init?.method === 'POST' ? new Response(JSON.stringify({ id: `obj_${++n}abc` }), { status: 201 }) : new Response(null, { status: 204 });
    const path = join(dir, 'minimal-deps.jsonl');
    const opts = { spec: s, baseUrl: 'http://x', fetch: f, store: new FileJournalStore(path), journalDetail: 'minimal' as const };
    const first = await UndoableClient.open(opts);
    const board = await first.call('createBoard', { body: { name: 'b' } });
    await first.call('createCard', { body: { boardId: (board.data as { id: string }).id, title: 'private card' } });
    const reopened = await UndoableClient.open(opts);
    expect(reopened.journal[1]!.request.body).toBeUndefined();
    await expect(reopened.undo(1)).rejects.toBeInstanceOf(DependencyError);
  });

  it('fails fast on allowIrreversible: false without locking or writing pending/void lines', async () => {
    const path = join(dir, 'fail-fast.jsonl');
    let updateCalls = 0;
    const inner = new FileJournalStore(path);
    const spyStore = {
      load: () => inner.load(),
      save: (e: Parameters<typeof inner.save>[0]) => inner.save(e),
      update: <T>(fn: Parameters<typeof inner.update<T>>[0]) => {
        updateCalls++;
        return inner.update(fn);
      },
    };
    const client = await UndoableClient.open({ spec, baseUrl: server.url, store: spyStore });
    await expect(client.call('sendReminder', { params: { todoId: 't1' } })).rejects.toThrow(/Refusing to run sendReminder/);
    expect(updateCalls).toBe(0);
    expect(client.journal).toEqual([]);
    const { existsSync } = await import('node:fs');
    expect(existsSync(path)).toBe(false);
  });

  it('voids an irreversible call if headers() or beforeRequest() throws before send', async () => {
    const path = join(dir, 'pre-send-fail.jsonl');
    const { readFile } = await import('node:fs/promises');
    const client = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      allowIrreversible: true,
      store: new FileJournalStore(path),
      headers: async () => {
        throw new Error('token refresh failed');
      },
    });
    const err = await client.call('sendReminder', { params: { todoId: 't1' } }).catch((e: Error) => e);
    expect((err as Error).message).toBe('token refresh failed');
    expect(err).not.toBeInstanceOf(RequestCutOffError);
    expect(await new FileJournalStore(path).load()).toEqual([]);
    const rawLines = (await readFile(path, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { outcome?: string });
    expect(rawLines.map((l) => l.outcome)).toEqual(['pending', 'void']);

    const client2 = await UndoableClient.open({
      spec,
      baseUrl: server.url,
      allowIrreversible: true,
      store: new FileJournalStore(join(dir, 'pre-send-fail-2.jsonl')),
      beforeRequest: () => {
        throw new Error('signing failed');
      },
    });
    const err2 = await client2.call('sendReminder', { params: { todoId: 't2' } }).catch((e: Error) => e);
    expect((err2 as Error).message).toBe('signing failed');
    expect(err2).not.toBeInstanceOf(RequestCutOffError);
    expect(client2.journal).toEqual([]);
  });

  it('guards against concurrent in-process undo() calls on the same seq', async () => {
    let deleteCount = 0;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const entered = new Promise<void>((r) => (started = r));
    const f: typeof fetch = async (input, init) => {
      if (init?.method === 'DELETE') {
        deleteCount++;
        started();
        await gate;
      }
      return fetch(input, init);
    };
    const client = newClient({ fetch: f });
    await client.call('createTodo', { body: { title: 'once' } });
    const first = client.undo(1);
    await entered;
    const second = await client.undo(1).catch((e: Error) => e);
    expect(second).toBeInstanceOf(UndoError);
    expect((second as Error).message).toMatch(/already being undone/);
    release();
    await first;
    expect(deleteCount).toBe(1);
  });

  it('minimal journal hashes non-envelope nested objects whole so concurrent nested key additions conflict, and keeps memory full across refresh', async () => {
    const { createServer } = await import('node:http');
    const user: { id: string; name: string; settings: Record<string, unknown> } = {
      id: 'u1',
      name: 'ann',
      settings: { theme: 'dark' },
    };
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (req.method === 'PATCH') Object.assign(user, JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(user));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'x', version: '1' },
      paths: { '/users/{id}': { get: { operationId: 'getUser', responses: {} }, patch: { operationId: 'patchUser', responses: {} } } },
    });
    try {
      const path = join(dir, 'minimal-nested.jsonl');
      const opts = { spec: s, baseUrl: `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}`, store: new FileJournalStore(path), journalDetail: 'minimal' as const };
      const c = await UndoableClient.open(opts);
      await c.call('patchUser', { params: { id: 'u1' }, body: { settings: { theme: 'light' } } });
      await c.refresh();
      // Memory stays full even after merging/refreshing from disk.
      expect(c.journal[0]!.request.body).toEqual({ settings: { theme: 'light' } });

      // Someone adds a new key inside the non-envelope `settings` object.
      user.settings = { theme: 'light', admin: true };
      const reopened = await UndoableClient.open(opts);
      const err = await reopened.undo(1).catch((e: Error) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).conflicts.map((x) => x.field)).toEqual(['settings']);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});
