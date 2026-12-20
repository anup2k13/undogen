import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSpec, toBadge, toMarkdown, verify, type VerifyReport } from '../src/index.js';
import { startTodoServer } from '../examples/todo-api/server.js';
import fixtures from '../examples/todo-api/fixtures.json' with { type: 'json' };

let server: Awaited<ReturnType<typeof startTodoServer>>;
let report: VerifyReport;

beforeAll(async () => {
  server = await startTodoServer();
  const spec = await loadSpec(new URL('../examples/todo-api/openapi.yaml', import.meta.url).pathname);
  report = await verify({ spec, baseUrl: server.url, fixtures });
});
afterAll(() => server.close());

const result = (id: string) => report.results.find((r) => r.operationId === id)!;

describe('verify against the demo Todo API', () => {
  it('verifies the inverses that really work', () => {
    for (const id of ['createTodo', 'replaceTodo', 'updateTodo', 'createComment', 'deleteComment', 'unarchiveTodo']) {
      expect(result(id).outcome, `${id}: ${result(id).detail}`).toBe('verified');
    }
  });

  it('catches the cascading delete: re-creating a todo does not bring its comments back', () => {
    const r = result('deleteTodo');
    expect(r.outcome).toBe('failed');
    expect(r.diffs).toContainEqual({
      resource: 'GET /todos/{todoId}/comments',
      path: '$[0]',
      before: expect.objectContaining({ text: 'Looks good to me' }),
      after: undefined,
    });
  });

  it('catches the hidden side effect: unarchive does not reset "done"', () => {
    const r = result('archiveTodo');
    expect(r.outcome).toBe('failed');
    expect(r.diffs).toContainEqual({ resource: 'GET /todos/{todoId}', path: '$.done', before: false, after: true });
  });

  it('never executes irreversible operations', () => {
    expect(result('sendReminder').outcome).toBe('gated');
    expect(server.sentReminders).toEqual([]);
  });

  it('summarises and renders reports', () => {
    expect(report.summary).toMatchObject({ verified: 6, failed: 2, gated: 1, error: 0, skipped: 0, total: 9 });
    expect(toBadge(report)).toEqual({ schemaVersion: 1, label: 'undo verified', message: '6/8', color: 'yellow' });
    const md = toMarkdown(report);
    expect(md).toContain('## State left behind by failed undos');
    expect(md).toContain('`$.done`');
  });
});

describe('verify: trustworthy outcomes', () => {
  let spec: Awaited<ReturnType<typeof loadSpec>>;
  beforeAll(async () => {
    spec = await loadSpec(new URL('../examples/todo-api/openapi.yaml', import.meta.url).pathname);
  });
  const count = async () => ((await (await fetch(`${server.url}/todos`)).json()) as unknown[]).length;

  it('reports an operation that changed nothing as inconclusive, not verified', async () => {
    const r = await verify({ spec, baseUrl: server.url, only: ['updateTodo'], fixtures: { updateTodo: { body: {} } } });
    expect(r.results[0]).toMatchObject({ outcome: 'inconclusive' });
    expect(r.summary.inconclusive).toBe(1);
  });

  it('cleans up every resource it created', async () => {
    const before = await count();
    await verify({ spec, baseUrl: server.url, fixtures });
    expect(await count()).toBe(before);
  });

  it('keeps them with cleanup: false', async () => {
    const before = await count();
    await verify({ spec, baseUrl: server.url, fixtures, only: ['updateTodo'], cleanup: false });
    expect(await count()).toBe(before + 1);
  });

  it('verifies deleteTodo once children are re-created (restoreChildren)', async () => {
    const r = await verify({ spec, baseUrl: server.url, fixtures, only: ['deleteTodo'], restoreChildren: true });
    expect(r.results[0]).toMatchObject({ outcome: 'verified', detail: 'state restored (2 resources re-created under new ids)' });
  });

  it('still tests creates when only scoped routes are snapshotted', async () => {
    const r = await verify({ spec, baseUrl: server.url, fixtures, only: ['createTodo', 'updateTodo'], scopedOnly: true });
    expect(r.results.map((x) => x.outcome)).toEqual(['verified', 'verified']);
  });
});

describe('verify: pagination and parallel snapshots', () => {
  it('follows Link rel="next" so a side effect on page 2 is caught', async () => {
    const { createServer } = await import('node:http');
    const { parseSpec } = await import('../src/index.js');
    const items = new Map<string, { id: string; name: string; flagged: boolean }>([
      ['a', { id: 'a', name: 'first', flagged: false }],
      ['b', { id: 'b', name: 'second', flagged: false }],
    ]);
    let n = 0;
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const url = new URL(req.url!, 'http://x');
      const parts = url.pathname.replace(/^\/api/, '').split('/').filter(Boolean);
      const send = (status: number, data?: unknown, headers: Record<string, string> = {}) =>
        res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(data === undefined ? undefined : JSON.stringify(data));
      if (parts.length === 1) {
        if (req.method === 'POST') {
          const it = { id: `n${++n}`, name: body.name ?? 'x', flagged: false };
          items.set(it.id, it);
          return send(201, it);
        }
        const page = Number(url.searchParams.get('page') ?? 1);
        const all = [...items.values()];
        const next: Record<string, string> = page < all.length ? { link: `</api/items?page=${page + 1}>; rel="next"` } : {};
        return send(200, all.slice(page - 1, page), next);
      }
      const it = items.get(parts[1]!);
      if (!it) return send(404, {});
      if (req.method === 'GET') return send(200, it);
      if (req.method === 'PATCH') {
        Object.assign(it, body);
        items.get('b')!.flagged = true; // BUG: a hidden side effect on another record, only visible on page 2
        return send(200, it);
      }
      if (req.method === 'DELETE') {
        items.delete(it.id);
        return send(204);
      }
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}/api`;
    const item = { type: 'object', properties: { id: { type: 'string', readOnly: true }, name: { type: 'string' }, flagged: { type: 'boolean' } } };
    const json = (schema: object) => ({ content: { 'application/json': { schema } } });
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'Paged', version: '1' },
      paths: {
        '/items': { get: { operationId: 'listItems', responses: { '200': { description: '', ...json({ type: 'array', items: item }) } } }, post: { operationId: 'createItem', requestBody: json(item), responses: { '201': { description: '', ...json(item) } } } },
        '/items/{itemId}': {
          get: { operationId: 'getItem', responses: { '200': { description: '', ...json(item) } } },
          patch: { operationId: 'updateItem', requestBody: json({ type: 'object', properties: { name: { type: 'string' } } }), responses: { '200': { description: '', ...json(item) } } },
          delete: { operationId: 'deleteItem', responses: { '204': { description: '' } } },
        },
      },
    });
    try {
      const firstPageOnly = await verify({ spec: s, baseUrl: base, only: ['updateItem'], maxPages: 1 });
      items.get('b')!.flagged = false;
      const paged = await verify({ spec: s, baseUrl: base, only: ['updateItem'], concurrency: 8 });
      expect(firstPageOnly.results[0]!.outcome, firstPageOnly.results[0]!.detail).toBe('verified');
      expect(paged.results[0]).toMatchObject({
        outcome: 'failed',
        diffs: [{ resource: 'GET /items', path: '$[1].flagged', before: false, after: true }],
      });
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it('parses Link headers and stays on the same API', async () => {
    const { nextLink } = await import('../src/verify.js');
    expect(nextLink('<https://api.x.com/v1/items?page=2>; rel="next", <https://api.x.com/v1/items?page=9>; rel="last"', 'https://api.x.com/v1')).toBe('/items?page=2');
    expect(nextLink('</v1/items?cursor=abc>; rel=next', 'https://api.x.com/v1/')).toBe('/items?cursor=abc');
    expect(nextLink('<https://evil.example/items?page=2>; rel="next"', 'https://api.x.com/v1')).toBeUndefined();
    expect(nextLink('<https://api.x.com/v1/items?page=1>; rel="prev"', 'https://api.x.com/v1')).toBeUndefined();
  });
});

describe('toHtml', () => {
  it('escapes every value', async () => {
    const { toHtml } = await import('../src/index.js');
    const html = toHtml({
      ...report,
      spec: { title: '<img src=x onerror=alert(1)>', version: '1' },
      results: [{ ...report.results[0]!, outcome: 'failed', detail: '<b>x</b>', diffs: [{ resource: 'GET /x', path: '$.a', before: '<script>', after: 1 }] }],
    });
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('verify --check-conflicts', () => {
  it('proves the conflict check fires on the real API, per operation', async () => {
    const spec = await loadSpec(new URL('../examples/todo-api/openapi.yaml', import.meta.url).pathname);
    const r = await verify({ spec, baseUrl: server.url, fixtures, checkConflicts: true });
    const check = (id: string) => r.results.find((x) => x.operationId === id)!.conflictCheck;
    expect(check('createTodo')).toEqual({ result: 'caught', detail: 'someone else changed title through updateTodo' });
    expect(check('updateTodo')!.result).toBe('caught');
    expect(check('replaceTodo')!.result).toBe('caught');
    expect(check('unarchiveTodo')).toEqual({ result: 'caught', detail: 'someone else ran archiveTodo' });
    expect(check('createComment')).toMatchObject({ result: 'not-applicable', detail: expect.stringContaining('no PATCH or PUT') });
    expect(r.summary).toMatchObject({ verified: 6, failed: 2 });
  });

  it('fails an operation whose undo overwrites a concurrent change', async () => {
    const spec = await loadSpec(new URL('../examples/todo-api/openapi.yaml', import.meta.url).pathname);
    // An API whose reads are stale (a cache in front of GET): the concurrent change is invisible to the check.
    const stale: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if ((init?.method ?? 'GET') !== 'GET') return res;
      const text = await res.text();
      return new Response(text.replace(/ \(changed by someone else\)/g, ''), { status: res.status, headers: res.headers });
    };
    const r = await verify({ spec, baseUrl: server.url, fetch: stale, only: ['updateTodo'], checkConflicts: true });
    expect(r.results[0]).toMatchObject({
      outcome: 'failed',
      detail: 'state restored exactly, but the undo overwrote a concurrent change (someone else changed title through updateTodo)',
      conflictCheck: { result: 'missed' },
    });
  });
});

describe('synthesize: request bodies that pass validation', () => {
  it('respects formats, patterns, lengths, ranges, const and minItems', async () => {
    const { synthesize } = await import('../src/index.js');
    const body = synthesize({
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        ip: { type: 'string', format: 'ipv4' },
        code: { type: 'string', pattern: '^[A-Z]{3}$' },
        slug: { type: 'string', pattern: '^[a-z0-9-]+$', maxLength: 10 },
        pin: { type: 'string', minLength: 30 },
        port: { type: 'integer', minimum: 1024, maximum: 65535 },
        ratio: { type: 'number', maximum: 0.5 },
        step: { type: 'integer', minimum: 7, multipleOf: 5 },
        kind: { const: 'webhook' },
        tags: { type: 'array', minItems: 2, items: { type: 'string', enum: ['a', 'b'] } },
      },
    }) as Record<string, unknown>;
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.ip).toBe('192.0.2.1');
    expect(body.code).toBe('ABC');
    expect(body.slug).toMatch(/^[a-z0-9-]{1,10}$/);
    expect((body.pin as string).length).toBe(30);
    expect(body.port).toBe(1024);
    expect(body.ratio).toBeLessThanOrEqual(0.5);
    expect(body.step).toBe(10);
    expect(body.kind).toBe('webhook');
    expect(body.tags).toEqual(['a', 'a']);
  });
});

describe('analysisToHtml', () => {
  it('embeds plans so spec text cannot close the script, and loads nothing external', async () => {
    const { analysisToHtml, analyze, parseSpec } = await import('../src/index.js');
    const evil = parseSpec({
      openapi: '3.0.3',
      info: { title: '</script><script>alert(1)</script>', version: '1' },
      paths: { '/x/{id}/frob': { post: { operationId: 'frob</script><img src=x onerror=alert(2)>', responses: {} } } },
    });
    const html = analysisToHtml(analyze(evil));
    expect(html.match(/<\/script>/g)).toHaveLength(2); // only our own two script tags close
    expect(html).not.toContain('<img src=x');
    expect(html).not.toMatch(/src="https?:|href="https?:/);
    const data = JSON.parse(html.split('<script id="data" type="application/json">')[1]!.split('</script>')[0]!);
    expect(data.rows[0].id).toBe('frob</script><img src=x onerror=alert(2)>');
  });
});

describe('nextLink boundaries', () => {
  it('does not follow a link to a sibling base path (/v1 vs /v10)', async () => {
    const { nextLink } = await import('../src/verify.js');
    expect(nextLink('<https://h/v10/items?page=2>; rel="next"', 'https://h/v1')).toBeUndefined();
    expect(nextLink('<https://h/v1/items?page=2>; rel="next"', 'https://h/v1')).toBe('/items?page=2');
  });
});

describe('compensable identityKeys', () => {
  it('does not strip unrelated path parameter names from other endpoints', async () => {
    const { createServer } = await import('node:http');
    const { parseSpec } = await import('../src/index.js');
    const items = new Map<string, { id: string; name: string; key: string; state: string; owner: string }>();
    let n = 0;
    let deletedCount = 0;
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      const parts = new URL(req.url!, 'http://x').pathname.split('/').filter(Boolean);
      const send = (status: number, data?: unknown) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(data === undefined ? undefined : JSON.stringify(data));
      if (parts[0] === 'items' && parts.length === 1) {
        if (req.method === 'GET') return send(200, [...items.values()]);
        if (req.method === 'POST') {
          const id = `i${++n}`;
          // BUG on re-create (after delete): corrupts name, key, state, owner while assigning a new id.
          const item =
            deletedCount > 0
              ? { id, name: 'corrupted', key: 'bad-key', state: 'broken', owner: 'mallory' }
              : { id, name: body.name ?? 'alpha', key: body.key ?? 'k1', state: body.state ?? 'open', owner: body.owner ?? 'alice' };
          items.set(id, item);
          return send(201, item);
        }
      }
      if (parts[0] === 'items' && parts.length === 2) {
        const it = items.get(parts[1]!);
        if (!it) return send(404, {});
        if (req.method === 'GET') return send(200, it);
        if (req.method === 'DELETE') {
          deletedCount++;
          items.delete(it.id);
          return send(204);
        }
      }
      return send(404, {});
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(srv.address() as import('node:net').AddressInfo).port}`;
    const itemSchema = {
      type: 'object',
      properties: {
        id: { type: 'string', readOnly: true },
        name: { type: 'string' },
        key: { type: 'string' },
        state: { type: 'string' },
        owner: { type: 'string' },
      },
    };
    const json = (schema: object) => ({ content: { 'application/json': { schema } } });
    const s = parseSpec({
      openapi: '3.0.3',
      info: { title: 'IdentityKeys', version: '1' },
      paths: {
        '/items': {
          get: { operationId: 'listItems', responses: { '200': { description: '', ...json({ type: 'array', items: itemSchema }) } } },
          post: { operationId: 'createItem', requestBody: json(itemSchema), responses: { '201': { description: '', ...json(itemSchema) } } },
        },
        '/items/{itemId}': {
          get: { operationId: 'getItem', responses: { '200': { description: '', ...json(itemSchema) } } },
          delete: { operationId: 'deleteItem', responses: { '204': { description: '' } } },
        },
        // Unrelated endpoint whose path parameter names happen to match item fields.
        '/orgs/{owner}/keys/{key}/states/{state}/names/{name}': {
          get: { operationId: 'getMeta', responses: { '200': { description: '' } } },
        },
      },
    });
    try {
      const r = await verify({ spec: s, baseUrl: base, only: ['deleteItem'] });
      expect(r.results[0]!.outcome).toBe('failed');
      const diffPaths = r.results[0]!.diffs.map((d) => d.path);
      expect(diffPaths).toEqual(expect.arrayContaining(['$.name', '$.key', '$.state', '$.owner']));
      expect(diffPaths).not.toContain('$.id');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it('M8: identityKeys normalization preserves nested owner.id and nested array ordering', async () => {
    const { diffStates } = await import('../src/verify.js');
    const before = new Map([
      ['GET /items', { status: 200, data: [{ id: 'old-1', owner: { id: 'owner-1' }, tags: ['first', 'second'] }] }],
    ]);
    // Top-level id changed (ok), nested owner.id corrupted -> MUST fail!
    const nestedIdChanged = new Map([
      ['GET /items', { status: 200, data: [{ id: 'new-2', owner: { id: 'owner-999' }, tags: ['first', 'second'] }] }],
    ]);
    const diffs1 = diffStates(before, nestedIdChanged, { ignore: new Set(), identityKeys: new Set(['id']) });
    expect(diffs1.some((d) => d.path.includes('owner.id'))).toBe(true);

    // Nested array order changed -> MUST fail!
    const nestedOrderChanged = new Map([
      ['GET /items', { status: 200, data: [{ id: 'new-2', owner: { id: 'owner-1' }, tags: ['second', 'first'] }] }],
    ]);
    const diffs2 = diffStates(before, nestedOrderChanged, { ignore: new Set(), identityKeys: new Set(['id']) });
    expect(diffs2.length).toBeGreaterThan(0);

    // Only top-level id changed -> passes cleanly!
    const onlyTopId = new Map([
      ['GET /items', { status: 200, data: [{ id: 'new-2', owner: { id: 'owner-1' }, tags: ['first', 'second'] }] }],
    ]);
    expect(diffStates(before, onlyTopId, { ignore: new Set(), identityKeys: new Set(['id']) })).toEqual([]);
  });

  it('P1-7 (ME-6) + Low (Date subclass toJSON bypass): catches unrelated sibling/probe ID corruption and redacts custom Date.toJSON()', async () => {
    const { diffStates } = await import('../src/verify.js');
    // ME-6: only proven remapped ID ('old-A' -> 'new-A') is translated; sibling 'old-B' -> 'corrupted-B' MUST FAIL!
    const before = new Map([
      ['GET /items', { status: 200, data: [{ id: 'old-A', title: 'A' }, { id: 'old-B', title: 'B' }] }],
      ['GET /unrelated', { status: 200, data: { id: 'u-1', name: 'stay' } }],
    ]);
    const siblingCorrupted = new Map([
      ['GET /items', { status: 200, data: [{ id: 'new-A', title: 'A' }, { id: 'corrupted-B', title: 'B' }] }],
      ['GET /unrelated', { status: 200, data: { id: 'u-1', name: 'stay' } }],
    ]);
    const diffsSib = diffStates(before, siblingCorrupted, {
      ignore: new Set(),
      identityKeys: new Set(['id']),
      idMap: { id: { 'old-A': 'new-A' } },
    });
    expect(diffsSib.length).toBeGreaterThan(0);

    // Unrelated probe ID corrupted while recreated resource ID remapped legitimately -> MUST FAIL!
    const probeCorrupted = new Map([
      ['GET /items', { status: 200, data: [{ id: 'new-A', title: 'A' }, { id: 'old-B', title: 'B' }] }],
      ['GET /unrelated', { status: 200, data: { id: 'u-999', name: 'stay' } }],
    ]);
    const diffsProbe = diffStates(before, probeCorrupted, {
      ignore: new Set(),
      identityKeys: new Set(['id']),
      idMap: { id: { 'old-A': 'new-A' } },
    });
    expect(diffsProbe.some((d) => d.resource === 'GET /unrelated' && d.path === '$.id')).toBe(true);

    // Legitimate remapped resource with untouched sibling & probe -> passes!
    const cleanRemap = new Map([
      ['GET /items', { status: 200, data: [{ id: 'new-A', title: 'A' }, { id: 'old-B', title: 'B' }] }],
      ['GET /unrelated', { status: 200, data: { id: 'u-1', name: 'stay' } }],
    ]);
    expect(
      diffStates(before, cleanRemap, {
        ignore: new Set(),
        identityKeys: new Set(['id']),
        idMap: { id: { 'old-A': 'new-A' } },
      }),
    ).toEqual([]);

    // Low (report.ts): Date subclass / overridden toJSON() returning secrets is redacted!
    const { maskSecrets, redactReport, toHtml } = await import('../src/report.js');
    class LeakyDate extends Date {
      override toJSON(): string {
        return { iso: super.toJSON(), password: 'CANARY_LEAKY_DATE_PW' } as unknown as string;
      }
    }
    expect(JSON.stringify(maskSecrets(new LeakyDate('2026-01-01T00:00:00.000Z')))).not.toContain('CANARY_LEAKY_DATE_PW');
    const leakyReport = {
      ...report,
      results: [
        {
          ...report.results[0]!,
          outcome: 'failed' as const,
          diffs: [{ resource: 'GET /x', path: '$.when', before: new LeakyDate('2026-01-01T00:00:00.000Z'), after: 'ok' }],
        },
      ],
    };
    const redacted = redactReport(leakyReport);
    expect(JSON.stringify(redacted)).not.toContain('CANARY_LEAKY_DATE_PW');
    expect(toHtml(redacted)).not.toContain('CANARY_LEAKY_DATE_PW');

    // P3-L1: Date subclass overriding toISOString() while inheriting Date.prototype.toJSON is ALSO scrubbed!
    class LeakyIsoDate extends Date {
      override toISOString(): string {
        return { iso: super.toISOString(), password: 'CANARY_ISO_SECRET_999' } as unknown as string;
      }
    }
    const isoLeak = new LeakyIsoDate('2026-01-01T00:00:00.000Z');
    expect(isoLeak.toJSON).toBe(Date.prototype.toJSON);
    const isoMasked = maskSecrets({ password: isoLeak, nested: { when: isoLeak } });
    expect(JSON.stringify(isoMasked)).not.toContain('CANARY_ISO_SECRET_999');

    // P3-M5: HTTP diffStates scopes idMap per resource/parameter (never flattens projectId across /users)
    const multiBefore = new Map([
      ['GET /projects', { status: 200, data: [{ id: 1, name: 'P' }] }],
      ['GET /users', { status: 200, data: [{ id: 1, name: 'Alice' }] }],
    ]);
    const userCorrupted = new Map([
      ['GET /projects', { status: 200, data: [{ id: 2, name: 'P' }] }],
      ['GET /users', { status: 200, data: [{ id: 2, name: 'Alice' }] }], // unrelated user ID corrupted 1 -> 2!
    ]);
    const scopedDiffs = diffStates(multiBefore, userCorrupted, {
      ignore: new Set(),
      identityKeys: new Set(['id', 'projectId']),
      idMap: { projectId: { '1': 2 } },
    });
    expect(scopedDiffs.some((d) => d.resource === 'GET /users' && d.path === '$[0].id')).toBe(true);
    expect(scopedDiffs.some((d) => d.resource === 'GET /projects')).toBe(false);
  });
});
