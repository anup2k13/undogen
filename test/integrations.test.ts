import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyze, loadSpec, parseSpec, type ApiSpec } from '../src/index.js';
import { annotate, toArazzo, toDeclaration } from '../src/export.js';
import { initFiles } from '../src/init.js';
import { candidateIds, learn } from '../src/learn.js';
import { createMcpServer } from '../src/mcp.js';
import { toolDefinitions } from '../src/tools.js';
import { MemoryJournalStore, UndoableClient } from '../src/runtime.js';
import { startTodoServer } from '../examples/todo-api/server.js';
import { parse as parseYaml } from 'yaml';

const specPath = new URL('../examples/todo-api/openapi.yaml', import.meta.url).pathname;
let server: Awaited<ReturnType<typeof startTodoServer>>;
let spec: ApiSpec;
beforeAll(async () => {
  server = await startTodoServer();
  spec = await loadSpec(specPath);
});
afterAll(() => server.close());

async function connect(
  opts: {
    elicit?: (msg: string) => { action: 'accept' | 'decline'; content?: Record<string, unknown> } | Promise<{ action: 'accept' | 'decline'; content?: Record<string, unknown> }>;
    irreversible?: 'ask' | 'allow' | 'deny';
    fetch?: typeof fetch;
  } = {},
) {
  const { server: mcp, client: undoClient } = await createMcpServer({ spec, baseUrl: server.url, irreversible: opts.irreversible, fetch: opts.fetch });
  const client = new Client({ name: 'test', version: '1' }, { capabilities: opts.elicit ? { elicitation: { form: {} } } : {} });
  const asked: string[] = [];
  if (opts.elicit) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(req.params.message);
      return await opts.elicit!(req.params.message);
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ text: string }>)[0]!.text;
    return { isError: !!res.isError, body: JSON.parse(text) };
  };
  return { client, undoClient, call, asked };
}

describe('MCP proxy', () => {
  it('gives the model instructions for working safely', async () => {
    const { client } = await connect();
    const text = client.getInstructions();
    expect(text).toContain('undogen_checkpoint');
    expect(text).toContain('Todo API (demo)');
  });

  it('lists one tool per operation with undo-aware annotations, plus undo tools', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName)).toEqual(expect.arrayContaining(['createTodo', 'sendReminder', 'undogen_undo', 'undogen_undo_all', 'undogen_journal']));
    expect(byName.listTodos!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.createTodo!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.deleteTodo!.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    expect(byName.sendReminder!.description).toMatch(/IRREVERSIBLE/);
    expect(byName.updateTodo!.inputSchema).toMatchObject({ required: ['todoId', 'body'] });
  });

  it('journals calls and undoes them through tools', async () => {
    const { call } = await connect();
    const created = await call('createTodo', { body: { title: 'via mcp' } });
    expect(created.body.journal).toMatchObject({ seq: 1, reversibility: 'reversible', undo: `DELETE /todos/${created.body.data.id}` });
    await call('updateTodo', { todoId: created.body.data.id, body: { title: 'edited' } });
    expect((await call('undogen_journal')).body.entries).toHaveLength(2);
    const undone = await call('undogen_undo_all');
    expect(undone.body.undone.map((e: { operationId: string }) => e.operationId)).toEqual(['updateTodo', 'createTodo']);
  });

  it('refuses irreversible calls when the client cannot ask a human', async () => {
    const { call } = await connect();
    const id = (await call('createTodo', { body: { title: 'x' } })).body.data.id;
    const sent = server.sentReminders.length;
    const res = await call('sendReminder', { todoId: id });
    expect(res.isError).toBe(true);
    expect(res.body.message).toMatch(/cannot ask a human/);
    expect(server.sentReminders.length).toBe(sent);
  });

  it('asks the human through elicitation, and asks again (flagging the repeat) for a replay', async () => {
    const { call, asked } = await connect({ elicit: () => ({ action: 'accept', content: { approve: true } }) });
    const id = (await call('createTodo', { body: { title: 'x' } })).body.data.id;
    expect((await call('sendReminder', { todoId: id })).isError).toBe(false);
    await call('sendReminder', { todoId: id });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatch(/sendReminder: POST \/todos\/t\d+\/send-reminder\. It is irreversible/);
    expect(asked[1]).toMatch(/identical call already ran as #2/);
  });

  it('with --irreversible allow, still refuses a repeat it cannot ask about, and says why', async () => {
    let release!: () => void;
    let entered!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const started = new Promise<void>((r) => (entered = r));
    const holding: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/send-reminder')) {
        entered();
        await released;
      }
      return fetch(input, init);
    };
    const { call } = await connect({ irreversible: 'allow', fetch: holding });
    const id = (await call('createTodo', { body: { title: 'x' } })).body.data.id;
    const first = call('sendReminder', { todoId: id });
    await started;
    const running = await call('sendReminder', { todoId: id });
    expect(running.body).toMatchObject({ error: 'ReplayInProgressError', inProgress: true });
    expect(running.body.message).toMatch(/hasn't finished yet.*wait for the first call's result/);
    expect(running.body.message).not.toMatch(/--irreversible allow/);
    release();
    expect((await first).isError).toBe(false);
    const again = await call('sendReminder', { todoId: id });
    expect(again.body).toMatchObject({ error: 'ReplayBlockedError', replayOf: 2 });
    expect(again.body.message).toMatch(/already ran as #2.*tell the user it already ran/);
  });

  it('flags a call still running in the prompt', async () => {
    let release!: () => void;
    let entered!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const started = new Promise<void>((r) => (entered = r));
    const holding: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/send-reminder')) {
        entered();
        await released;
      }
      return fetch(input, init);
    };
    const { call, asked } = await connect({ fetch: holding, elicit: () => ({ action: 'accept', content: { approve: true } }) });
    const id = (await call('createTodo', { body: { title: 'x' } })).body.data.id;
    const first = call('sendReminder', { todoId: id });
    await started;
    const second = call('sendReminder', { todoId: id });
    await expect.poll(() => asked.length).toBe(2);
    expect(asked[1]).toMatch(/identical call started at \S+ and hasn't finished yet; this would do it a second time\. Allow it\?$/);
    release();
    await Promise.all([first, second]);
  });

  it('respects a declined elicitation', async () => {
    const { call } = await connect({ elicit: () => ({ action: 'decline' }) });
    const id = (await call('createTodo', { body: { title: 'x' } })).body.data.id;
    expect((await call('sendReminder', { todoId: id })).isError).toBe(true);
  });

  it('does not execute an irreversible call when cancelled during elicitation', async () => {
    let release!: () => void;
    let prompted!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const shown = new Promise<void>((r) => (prompted = r));
    const { client, undoClient, call } = await connect({
      elicit: async () => {
        prompted();
        await released;
        return { action: 'accept', content: { approve: true } };
      },
    });
    const id = (await call('createTodo', { body: { title: 'cancel-me' } })).body.data.id;
    const sentBefore = server.sentReminders.length;
    const ac = new AbortController();
    const pending = client.callTool({ name: 'sendReminder', arguments: { todoId: id } }, undefined, { signal: ac.signal });
    await shown;
    ac.abort(new Error('client cancelled'));
    await expect(pending).rejects.toThrow();
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(server.sentReminders.length).toBe(sentBefore);
    expect(undoClient.journal.some((e) => e.operationId === 'sendReminder')).toBe(false);
  });

  it('cancels immediately even if elicitInput ignores the abort signal', async () => {
    const { server: mcp, client: undoClient } = await createMcpServer({ spec, baseUrl: server.url });
    const client = new Client({ name: 'test', version: '1' }, { capabilities: { elicitation: { form: {} } } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(a), client.connect(b)]);
    let prompted!: () => void;
    const shown = new Promise<void>((r) => (prompted = r));
    // Stub elicitInput to ignore options.signal and hang forever.
    mcp.elicitInput = () => {
      prompted();
      return new Promise(() => undefined);
    };
    const created = await client.callTool({ name: 'createTodo', arguments: { body: { title: 'hang-elicit' } } });
    const id = JSON.parse((created.content as Array<{ text: string }>)[0]!.text).data.id;
    const sentBefore = server.sentReminders.length;
    const ac = new AbortController();
    const pending = client.callTool({ name: 'sendReminder', arguments: { todoId: id } }, undefined, { signal: ac.signal });
    await shown;
    ac.abort(new Error('client cancelled'));
    await expect(pending).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 30));
    expect(server.sentReminders.length).toBe(sentBefore);
    expect(undoClient.journal.some((e) => e.operationId === 'sendReminder')).toBe(false);
  });

  it("returns conflicts as tool errors instead of overwriting someone's change", async () => {
    const { call } = await connect();
    const id = (await call('createTodo', { body: { title: 'a' } })).body.data.id;
    await call('updateTodo', { todoId: id, body: { title: 'agent' } });
    await fetch(`${server.url}/todos/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'human' }) });
    const res = await call('undogen_undo', { seq: 2 });
    expect(res.isError).toBe(true);
    expect(res.body).toMatchObject({
      error: 'ConflictError',
      status: 'conflict',
      conflicts: [{ field: 'title', expected: 'agent', actual: 'human' }],
    });
  });

  it('includes dependents on DependencyError payloads returned by MCP undo tools', async () => {
    const { call } = await connect();
    const id = (await call('createTodo', { body: { title: 'parent' } })).body.data.id;
    await call('updateTodo', { todoId: id, body: { title: 'child-write' } });
    const res = await call('undogen_undo', { seq: 1 });
    expect(res.isError).toBe(true);
    expect(res.body).toMatchObject({
      error: 'DependencyError',
      entry: 1,
      status: 'active',
      dependents: [{ seq: 2, operationId: 'updateTodo' }],
    });
    expect(typeof res.body.dependents[0].session).toBe('string');
  });
});

describe('framework-neutral tools', () => {
  it('filters with only (prefix globs) and can drop reads', () => {
    const client = new UndoableClient({ spec, baseUrl: server.url });
    const names = toolDefinitions(client, spec.operations, { only: ['create*'], includeReads: false, undoTools: false }).map((t) => t.name);
    expect(names).toEqual(['createTodo', 'createComment']);
  });

  it('sanitises and de-duplicates names', () => {
    const s = parseSpec({ openapi: '3.0.3', info: { title: 'x', version: '1' }, paths: { '/a': { post: { operationId: 'repos/create', responses: {} } }, '/b': { post: { operationId: 'repos.create', responses: {} } } } });
    const client = new UndoableClient({ spec: s, baseUrl: 'http://x' });
    expect(toolDefinitions(client, s.operations, { undoTools: false }).map((t) => t.name)).toEqual(['repos_create', 'repos_create_2']);
  });
});

describe('annotate and arazzo', () => {
  it('writes declarations and links that re-analyze to the same plans', async () => {
    const source = '# Hand-written header comment\n' + (await readFile(specPath, 'utf8'));
    const analysis = analyze(spec);
    const annotated = annotate(source, analysis);
    expect(annotated.startsWith('# Hand-written header comment\n')).toBe(true);
    const again = analyze(parseSpec(annotated));
    const strip = (p: any) => ({ id: p.operationId, r: p.reversibility, s: p.strategy, c: p.confidence, inv: p.inverse, cap: p.capture, chk: p.check, idn: p.identity, miss: p.inverseIfMissing });
    expect(again.plans.map(strip)).toEqual(analysis.plans.map(strip));
    const doc = parseYaml(annotated);
    expect(doc.paths['/todos'].post.responses['201'].links.undo).toEqual({
      operationId: 'deleteTodo',
      description: 'Undo (reversible, delete-created)',
      parameters: { todoId: '$response.body#/id' },
    });
    expect(doc.paths['/todos/{todoId}'].patch.responses['200'].links).toBeUndefined(); // needs captured state
  });

  it('keeps hand-written declarations unless overwrite is set', () => {
    const src = 'openapi: 3.0.3\ninfo: {title: x, version: "1"}\npaths:\n  /a/{id}/explode:\n    post:\n      operationId: explode\n      x-undogen: {reversibility: irreversible, reason: mine}\n      responses: {"200": {description: ok}}\n';
    const out = annotate(src, analyze(parseSpec(src)));
    expect(parseYaml(out).paths['/a/{id}/explode'].post['x-undogen']).toEqual({ reversibility: 'irreversible', reason: 'mine' });
  });

  it('declares nothing for unknown plans', () => {
    expect(toDeclaration({ reversibility: 'unknown' } as any)).toBeUndefined();
  });

  it('emits an Arazzo workflow per undoable operation', () => {
    const doc = parseYaml(toArazzo(spec, analyze(spec), './openapi.yaml'));
    expect(doc.arazzo).toBe('1.0.1');
    const patch = doc.workflows.find((w: any) => w.workflowId === 'undo-updateTodo');
    expect(patch.steps.map((s: any) => s.stepId)).toEqual(['capture', 'do', 'undo']);
    expect(patch.steps[2].requestBody.payload).toEqual({ title: '$steps.capture.outputs.title', done: '$steps.capture.outputs.done' });
    const create = doc.workflows.find((w: any) => w.workflowId === 'undo-createTodo');
    const step = (id: string) => create.steps.find((s: any) => s.stepId === id);
    expect(create.steps.map((s: any) => s.stepId)).toEqual(['do', 'undo']);
    expect(step('do').outputs).toEqual({ id: '$response.body#/id' });
    expect(step('undo').parameters).toEqual([{ name: 'todoId', in: 'path', value: '$steps.do.outputs.id' }]);
    expect(doc.workflows.find((w: any) => w.workflowId === 'undo-sendReminder')).toBeUndefined();
  });
});

describe('learn', () => {
  // An API whose create returns only a Location header and an opaque "ref": the analyzer can't bind it.
  let url: string;
  let close: () => Promise<void>;
  const jobs = new Map<string, object>();
  beforeAll(async () => {
    let n = 0;
    const srv = createServer((req, res) => {
      const parts = (req.url ?? '').split('/').filter(Boolean);
      if (req.method === 'POST' && parts.length === 1) {
        const id = `job-${++n}`;
        jobs.set(id, { status: 'queued' });
        res.writeHead(201, { location: `/jobs/${id}`, 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ref: `r${n}`, status: 'queued' }));
      }
      const job = jobs.get(parts[1] ?? '');
      if (!job) return res.writeHead(404).end();
      if (req.method === 'GET') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(job));
      if (req.method === 'DELETE') {
        jobs.delete(parts[1]!);
        return res.writeHead(204).end();
      }
      res.writeHead(405).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    close = () => new Promise((r) => srv.close(() => r()));
  });
  afterAll(() => close());

  const jobsSpec = parseSpec({
    openapi: '3.0.3',
    info: { title: 'Jobs', version: '1' },
    paths: {
      '/jobs': { post: { operationId: 'createJob', responses: { '201': { description: '', content: { 'application/json': { schema: { type: 'object', properties: { ref: { type: 'string' }, status: { type: 'string' } } } } } } } } },
      '/jobs/{jobId}': {
        get: { operationId: 'getJob', responses: { '200': { description: '' } } },
        delete: { operationId: 'deleteJob', responses: { '204': { description: '' } } },
      },
    },
  });

  it('finds the binding by experiment, cleans up, and the result verifies', async () => {
    expect(analyze(jobsSpec).plans[0]!.reversibility).toBe('unknown');
    const { learned, attempts } = await learn({ spec: jobsSpec, baseUrl: url });
    expect(attempts).toEqual([expect.objectContaining({ operationId: 'createJob', outcome: 'learned', detail: 'jobId ← location' })]);
    expect(learned.createJob).toMatchObject({ inverse: 'deleteJob', bindings: { jobId: 'location' } });
    expect(jobs.size).toBe(0);

    const plan = analyze(jobsSpec, { overrides: learned }).plans[0]!;
    const client = new UndoableClient({ spec: jobsSpec, baseUrl: url, plans: [plan] });
    await client.call('createJob', { body: {} });
    expect(jobs.size).toBe(1);
    await client.undo();
    expect(jobs.size).toBe(0);
  });

  it('ranks id-like fields first', () => {
    expect(candidateIds({ name: 'x y', meta: { uuid: 'u1' }, id: 7, count: 3 }).map((c) => c.binding)).toEqual(['response.id', 'response.meta.uuid', 'response.count']);
  });
});

describe('init', () => {
  it('writes override stubs for unknowns and prepare fixtures for paired actions', () => {
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'x', version: '1' },
      paths: {
        '/w/{id}/frob': { post: { operationId: 'frob', responses: {} } },
        '/w/{id}/archive': { post: { operationId: 'archiveW', responses: {} } },
        '/w/{id}/unarchive': { post: { operationId: 'unarchiveW', responses: {} } },
      },
    });
    const { overrides, fixtures } = initFiles(s, analyze(s));
    expect(overrides.frob).toMatchObject({ inverse: '', _candidates: ['archiveW', 'unarchiveW'] });
    expect(fixtures).toEqual({ unarchiveW: expect.objectContaining({ prepare: [{ operationId: 'archiveW' }] }) });
    // The generated files are valid as-is.
    expect(() => analyze(s, { overrides })).not.toThrow();
    expect(analyze(s, { overrides }).plans.find((p) => p.operationId === 'frob')!.reversibility).toBe('unknown');
  });

  it('adds body templates for operations that errored in a verify report', () => {
    const report = { results: [{ operationId: 'createTodo', outcome: 'error', detail: 'HTTP 400' }] } as any;
    const { fixtures } = initFiles(spec, analyze(spec), report);
    expect(fixtures.createTodo).toMatchObject({ body: { title: 'Write the README', done: false }, _note: 'error: HTTP 400' });
    expect(fixtures.unarchiveTodo).toMatchObject({ prepare: [{ operationId: 'archiveTodo' }] });
  });
});

describe('tools: header parameters', () => {
  it('exposes header parameters and sends them', async () => {
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'x', version: '1' },
      paths: { '/things': { get: { operationId: 'listThings', parameters: [{ name: 'X-Tenant', in: 'header', required: true, schema: { type: 'string' } }], responses: {} } } },
    });
    const seen: Record<string, string>[] = [];
    const f: typeof fetch = async (_u, init) => {
      seen.push(init!.headers as Record<string, string>);
      return new Response('[]', { status: 200 });
    };
    const client = new UndoableClient({ spec: s, baseUrl: 'http://x', fetch: f });
    const [tool] = toolDefinitions(client, s.operations, { undoTools: false });
    expect(tool!.inputSchema).toMatchObject({ required: ['headers'], properties: { headers: { required: ['X-Tenant'] } } });
    await tool!.execute({ headers: { 'X-Tenant': 'acme' } });
    expect(seen[0]!['X-Tenant']).toBe('acme');
  });
});

describe('tools: undogen_preview', () => {
  it('explains what undo would do before the agent acts, without calling the API', async () => {
    const calls: string[] = [];
    const f: typeof fetch = async (u) => {
      calls.push(String(u));
      return new Response('{}');
    };
    const client = new UndoableClient({ spec, baseUrl: 'http://x', fetch: f });
    const preview = toolDefinitions(client, spec.operations).find((t) => t.name === 'undogen_preview')!;
    expect(await preview.execute({ tool: 'createTodo' })).toMatchObject({
      reversibility: 'reversible',
      needsApproval: false,
      undo: 'DELETE /todos/{todoId} (todoId ← response.id)',
    });
    expect(await preview.execute({ tool: 'replaceTodo' })).toMatchObject({ capture: 'GET /todos/{todoId}', undoIfNew: 'DELETE /todos/{todoId}' });
    expect(await preview.execute({ tool: 'sendReminder' })).toMatchObject({ reversibility: 'irreversible', needsApproval: true, undo: null });
    expect(await preview.execute({ tool: 'getTodo' })).toMatchObject({ reversibility: 'read-only' });
    await expect(preview.execute({ tool: 'nope' })).rejects.toThrow(/Unknown tool/);
    expect(calls).toEqual([]);
  });
});

describe('security', () => {
  it('tools only pass declared header parameters, so an agent cannot replace Authorization', async () => {
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'x', version: '1' },
      paths: { '/things': { get: { operationId: 'listThings', parameters: [{ name: 'X-Tenant', in: 'header', schema: { type: 'string' } }], responses: {} } } },
    });
    const seen: Record<string, string>[] = [];
    const f: typeof fetch = async (_u, init) => {
      seen.push(init!.headers as Record<string, string>);
      return new Response('[]');
    };
    const client = new UndoableClient({ spec: s, baseUrl: 'http://x', fetch: f, headers: { authorization: 'Bearer configured' } });
    const [tool] = toolDefinitions(client, s.operations, { undoTools: false });
    await tool!.execute({ headers: { authorization: 'Bearer agent', 'x-tenant': 'acme', cookie: 'a=b' } });
    expect(seen[0]).toMatchObject({ authorization: 'Bearer configured', 'X-Tenant': 'acme' });
    expect(seen[0]!.cookie).toBeUndefined();
  });

  it('creates journal files readable by their owner only', async () => {
    const { mkdtemp, stat, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { FileJournalStore } = await import('../src/runtime.js');
    const d = await mkdtemp(join(tmpdir(), 'undogen-perm-'));
    const client = new UndoableClient({ spec, baseUrl: server.url, store: new FileJournalStore(join(d, 'j.jsonl')) });
    await client.call('createTodo', { body: { title: 'secret' } });
    expect((await stat(join(d, 'j.jsonl'))).mode & 0o777).toBe(0o600);
    await rm(d, { recursive: true, force: true });
  });
});

describe('tools for large APIs', () => {
  const tagged = parseSpec({
    openapi: '3.0.3',
    info: { title: 'x', version: '1' },
    paths: {
      '/issues': { post: { operationId: 'createIssue', tags: ['issues'], summary: 'Create an issue', responses: {} } },
      '/issues/{n}/close': { post: { operationId: 'closeIssue', tags: ['issues'], summary: 'Close an issue', responses: {} } },
      '/pulls': { post: { operationId: 'createPull', tags: ['pulls'], summary: 'Open a pull request', responses: {} } },
    },
  });

  it('filters by OpenAPI tags', () => {
    const client = new UndoableClient({ spec: tagged, baseUrl: 'http://x' });
    expect(toolDefinitions(client, tagged.operations, { tags: ['Issues'], undoTools: false }).map((t) => t.name)).toEqual(['createIssue', 'closeIssue']);
  });

  it('compact mode: search, describe and call reach every operation through three tools', async () => {
    const client = new UndoableClient({ spec, baseUrl: server.url });
    const tools = Object.fromEntries(toolDefinitions(client, spec.operations, { compact: true }).map((t) => [t.name, t]));
    expect(Object.keys(tools)).toEqual(['undogen_search', 'undogen_describe', 'undogen_call', 'undogen_undo', 'undogen_undo_all', 'undogen_checkpoint', 'undogen_preview', 'undogen_journal']);
    const found = (await tools.undogen_search!.execute({ query: 'archive a todo' })) as { results: Array<{ operation: string }> };
    expect(found.results[0]!.operation).toBe('archiveTodo');
    const described = (await tools.undogen_describe!.execute({ operation: 'createTodo' })) as { input: { required: string[] } };
    expect(described.input.required).toEqual(['body']);
    const created = (await tools.undogen_call!.execute({ operation: 'createTodo', input: { body: { title: 'compact' } } })) as { data: { id: string } };
    await tools.undogen_undo!.execute({});
    expect((await fetch(`${server.url}/todos/${created.data.id}`)).status).toBe(404);
    await expect(tools.undogen_call!.execute({ operation: 'nope' })).rejects.toThrow(/undogen_search/);
  });
});

describe('compact mode: preview by the names search returns', () => {
  it('previews an operation whose tool name was sanitized (issues/create -> issues_create)', async () => {
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'x', version: '1' },
      paths: { '/repos/{repo}/issues': { post: { operationId: 'issues/create', summary: 'Create an issue', responses: {} } } },
    });
    const client = new UndoableClient({ spec: s, baseUrl: 'http://x' });
    const tools = Object.fromEntries(toolDefinitions(client, s.operations, { compact: true }).map((t) => [t.name, t]));
    const found = (await tools.undogen_search!.execute({ query: 'create issue' })) as { results: Array<{ operation: string }> };
    expect(found.results[0]!.operation).toBe('issues_create');
    expect(await tools.undogen_preview!.execute({ tool: 'issues_create' })).toMatchObject({ tool: 'issues_create', operation: 'POST /repos/{repo}/issues' });
  });
});

describe('MCP redaction (H12+L3) and post-approval cancellation (M3)', () => {
  it('masks secret path/query params in describeCall, redacts toJSON() secrets, and redacts ConflictError payloads', async () => {
    const { describeCall, maskedJson } = await import('../src/mcp.js');
    const op = parseSpec({
      openapi: '3.0.3',
      info: { title: 'Sec', version: '1' },
      paths: {
        '/tokens/{api_token}': {
          post: {
            operationId: 'useToken',
            parameters: [
              { name: 'api_token', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'api_key', in: 'query', schema: { type: 'string' } },
              { name: 'label', in: 'query', schema: { type: 'string' } },
            ],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    }).operations[0]!;
    const desc = describeCall(op, {
      params: { api_token: 'tok_path_secret' },
      query: { api_key: 'sk_query_secret', label: 'public' },
      body: { ok: 1, custom: { toJSON: () => ({ safe: true, password: 'pw_from_tojson' }) } },
    });
    expect(desc).not.toContain('tok_path_secret');
    expect(desc).not.toContain('sk_query_secret');
    expect(desc).not.toContain('pw_from_tojson');
    expect(desc).toContain('label=public');
    expect(desc).toContain('‹hidden›');
    expect(maskedJson({ toJSON: () => ({ secret: 'hidden_val', ok: 1 }) })).toBe('{"secret":"‹hidden›","ok":1}');

    // ConflictError redacts secret-looking fields in both message and structured conflicts
    const { ConflictError } = await import('../src/runtime.js');
    const ce = new ConflictError(
      { seq: 1, session: 's', at: '', operationId: 'updateCred', request: { operationId: 'updateCred', method: 'patch', path: '/c' }, response: { status: 200, data: {}, headers: {} }, plan: { reversibility: 'reversible', strategy: 'restore-snapshot', confidence: 0.9 }, inverse: null, status: 'conflict', undone: false },
      [{ field: 'credentials.password', expected: 'old_pw', actual: 'new_pw' }, { field: 'title', expected: 'a', actual: 'b' }],
    );
    expect(ce.message).not.toContain('old_pw');
    expect(ce.message).not.toContain('new_pw');
    expect(ce.conflicts).toEqual([
      { field: 'credentials.password', expected: '‹hidden›', actual: '‹hidden›' },
      { field: 'title', expected: 'a', actual: 'b' },
    ]);
  });

  it('M3: cancelling MCP request after approval while headers() is suspended aborts before HTTP send and voids pending', async () => {
    let headersEntered!: () => void;
    const inHeaders = new Promise<void>((r) => (headersEntered = r));
    let releaseHeaders!: () => void;
    const holdHeaders = new Promise<void>((r) => (releaseHeaders = r));
    let upstreamCalls = 0;
    const store = new MemoryJournalStore();
    const { server: mcpServer } = await createMcpServer({
      spec,
      baseUrl: 'http://mock',
      store,
      irreversible: 'allow',
      headers: async () => {
        headersEntered();
        await holdHeaders;
        return { authorization: 'Bearer tok' };
      },
      fetch: async () => {
        upstreamCalls++;
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      },
    });
    const mcpClient = new Client({ name: 'test', version: '1' });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(t1);
    await mcpClient.connect(t2);
    const ac = new AbortController();
    const callP = mcpClient.callTool({ name: 'sendReminder', arguments: { todoId: 't-m3' } }, undefined, { signal: ac.signal });
    await inHeaders;
    ac.abort(new Error('cancelled during headers'));
    releaseHeaders();
    await expect(callP).rejects.toThrow();
    expect(upstreamCalls).toBe(0);
    expect(await store.load()).toEqual([]);
  });

  it('P0-5 (CR-4) + P1-8 (ME-8): rejects malformed/unknown destructive selectors with zero rollbacks and displays both inProgress + replayOf in HTTP MCP elicitation', async () => {
    // 1. Direct toolDefinitions() rejects malformed/null/unknown/unsafe-int selectors with ZERO rollbacks
    const client = new UndoableClient({ spec, baseUrl: server.url });
    await client.call('createTodo', { body: { title: 'keep-me' } });
    const tools = Object.fromEntries(toolDefinitions(client, spec.operations).map((t) => [t.name, t]));
    for (const [name, badArgs] of [
      ['undogen_undo', null],
      ['undogen_undo', { seq: '1' }],
      ['undogen_undo', { seq: null }],
      ['undogen_undo', { seq: 0 }],
      ['undogen_undo', { seq: 9007199254740992 }],
      ['undogen_undo', { checkpoint: 1 }],
      ['undogen_undo_all', null],
      ['undogen_undo_all', { to: '1' }],
      ['undogen_undo_all', { to: null }],
      ['undogen_undo_all', { to: 9007199254740992 }],
      ['undogen_undo_all', { checkpoint: 1 }],
    ] as const) {
      await expect(tools[name]!.execute(badArgs as unknown as Record<string, unknown>), `${name} ${JSON.stringify(badArgs)}`).rejects.toThrow();
    }
    // Also verify compact undogen_call rejects explicit null input container without mutating
    const compactTools = Object.fromEntries(toolDefinitions(client, spec.operations, { compact: true }).map((t) => [t.name, t]));
    await expect(compactTools.undogen_call!.execute({ operation: 'createTodo', input: null })).rejects.toThrow(/must be a JSON object/);
    expect(client.journal).toHaveLength(1);
    expect(client.journal[0]!.status).toBe('active');

    // 2. HTTP MCP server rejects malformed/null/unknown selectors with ZERO rollbacks AND shows both inProgress + replayOf
    const { ElicitRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
    const prompts: string[] = [];
    let secondEntered!: () => void;
    let releaseSecond!: () => void;
    const pSecondIn = new Promise<void>((r) => (secondEntered = r));
    const pSecondHold = new Promise<void>((r) => (releaseSecond = r));
    let elicitCount = 0;

    const { server: mcpServer } = await createMcpServer({
      spec,
      baseUrl: server.url,
      irreversible: 'ask',
    });
    const mcpClient = new Client({ name: 'test-cr4-me8', version: '1' }, { capabilities: { elicitation: { form: {} } } });
    mcpClient.setRequestHandler(ElicitRequestSchema, async (req) => {
      elicitCount++;
      prompts.push((req.params as { message: string }).message);
      if (elicitCount === 1) return { action: 'accept', content: { approve: true } };
      if (elicitCount === 2) {
        secondEntered();
        await pSecondHold;
        return { action: 'accept', content: { approve: false } };
      }
      return { action: 'accept', content: { approve: false } };
    });
    const [t1, t2] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(t1);
    await mcpClient.connect(t2);

    const created = await mcpClient.callTool({ name: 'createTodo', arguments: { body: { title: 'mcp-keep' } } });
    const todoId = JSON.parse((created.content as Array<{ text: string }>)[0]!.text).data.id as string;

    for (const [name, badArgs] of [
      ['undogen_undo', { seq: '1' }],
      ['undogen_undo', { seq: null }],
      ['undogen_undo', { checkpoint: 1 }],
      ['undogen_undo_all', { to: '1' }],
      ['undogen_undo_all', { to: null }],
      ['undogen_undo_all', { checkpoint: 1 }],
    ] as const) {
      const r = await mcpClient.callTool({ name, arguments: badArgs as Record<string, unknown> });
      expect(r.isError, `${name} ${JSON.stringify(badArgs)}`).toBe(true);
    }
    expect((await fetch(`${server.url}/todos/${todoId}`)).status).toBe(200);

    // Dual inProgress + replayOf in HTTP MCP elicitation prompt
    await mcpClient.callTool({ name: 'sendReminder', arguments: { todoId } });
    const p2 = mcpClient.callTool({ name: 'sendReminder', arguments: { todoId } });
    await pSecondIn;
    await mcpClient.callTool({ name: 'sendReminder', arguments: { todoId } });
    releaseSecond();
    await p2;

    const thirdPrompt = prompts[2]!;
    expect(thirdPrompt).toContain("hasn't finished yet");
    expect(thirdPrompt).toContain('#2');
    expect(thirdPrompt.indexOf("hasn't finished yet")).toBeLessThan(thirdPrompt.indexOf('#2'));
  });
});
