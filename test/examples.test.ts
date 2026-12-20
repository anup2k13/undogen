import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyze, loadSpec, toBundle, verify, VERSION } from '../src/index.js';
import { startTodoServer } from '../examples/todo-api/server.js';
import archiveFixtures from '../examples/todo-archive-side-effect/fixtures.json' with { type: 'json' };

const root = fileURLToPath(new URL('..', import.meta.url));
const archiveSpecPath = join(root, 'examples/todo-archive-side-effect/openapi.yaml');
const fullTodoSpecPath = join(root, 'examples/todo-api/openapi.yaml');
const conflictScriptPath = join(root, 'examples/python/concurrent_conflict.py');
const pythonDir = join(root, 'python');
const pythonBin = process.env.PYTHON || 'python3';

describe('examples', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'undogen-examples-'));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('todo-archive-side-effect reproduces the leftover done flag on archiveTodo', async () => {
    const server = await startTodoServer();
    try {
      const seedRes = await fetch(`${server.url}/todos`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Review PR', done: false }),
      });
      expect(seedRes.status).toBe(201);
      const seeded = (await seedRes.json()) as { id: string };
      expect(seeded.id).toBe(archiveFixtures.archiveTodo.params.todoId);

      const spec = await loadSpec(archiveSpecPath);
      const report = await verify({
        spec,
        baseUrl: server.url,
        fixtures: archiveFixtures,
        only: ['archiveTodo'],
      });

      expect(report.results).toHaveLength(1);
      const result = report.results[0]!;
      expect(result.operationId).toBe('archiveTodo');
      expect(result.outcome).toBe('failed');
      expect(result.diffs).toContainEqual({
        resource: 'GET /todos/{todoId}',
        path: '$.done',
        before: false,
        after: true,
      });
      expect(report.summary).toMatchObject({ verified: 0, failed: 1, gated: 0, error: 0, skipped: 0, total: 1 });
    } finally {
      await server.close();
    }
  });

  it('python concurrent_conflict.py catches ConflictError and preserves the newer edit', async () => {
    const server = await startTodoServer();
    try {
      const spec = await loadSpec(fullTodoSpecPath);
      const bundlePath = join(dir, 'undogen.json');
      await writeFile(bundlePath, JSON.stringify(toBundle(spec, analyze(spec), VERSION)));

      const { stdout, stderr } = await promisify(execFile)(pythonBin, [conflictScriptPath, bundlePath, server.url], {
        env: { ...process.env, PYTHONPATH: pythonDir },
      });

      expect(stderr).toBe('');
      expect(stdout).toContain('ConflictError');
      expect(stdout).toContain("kept client B's title: 'Wait for QA sign-off'");
    } finally {
      await server.close();
    }
  });
});
