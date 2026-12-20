import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { FileJournalStore, loadSpec, UndoableClient } from '../src/index.js';
import { startTodoServer } from '../examples/todo-api/server.js';

const root = new URL('..', import.meta.url).pathname;
const tsx = join(root, 'node_modules/.bin/tsx');
const cli = join(root, 'src/cli.ts');
const spec = join(root, 'examples/todo-api/openapi.yaml');
const fixtures = join(root, 'examples/todo-api/fixtures.json');

let server: Awaited<ReturnType<typeof startTodoServer>>;
let dir: string;
beforeAll(async () => {
  server = await startTodoServer();
  dir = await mkdtemp(join(tmpdir(), 'undogen-cli-'));
});
afterAll(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await promisify(execFile)(tsx, [cli, ...args], { cwd: dir, env: { ...process.env, NO_COLOR: '1' } });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

describe('cli', () => {
  it('prints its version from package.json', async () => {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    expect((await run('--version')).stdout.trim()).toBe(pkg.version);
  });

  it('exits 2 on usage errors', async () => {
    expect((await run('verify', spec)).code).toBe(2);
    expect((await run('frobnicate', spec)).code).toBe(2);
  });

  it('verify writes reports, JUnit and SARIF, and exits 1 on failures', async () => {
    const r = await run('verify', spec, '--base-url', server.url, '--fixtures', fixtures, '--report', 'out', '--junit', 'out/junit.xml', '--sarif', 'out/undogen.sarif', '--redact');
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('6 verified · 2 failed');
    const junit = await readFile(join(dir, 'out/junit.xml'), 'utf8');
    expect(junit).toContain('tests="9" failures="2" errors="0" skipped="1"');
    expect(junit).toMatch(/<testcase classname="undogen.compensable" name="deleteTodo \(DELETE \/todos\/\{todoId\}\)" time="0"><failure/);
    const sarif = JSON.parse(await readFile(join(dir, 'out/undogen.sarif'), 'utf8'));
    const results = sarif.runs[0].results;
    expect(results.map((x: any) => x.ruleId)).toEqual(['undo-failed', 'undo-failed']);
    const specLines = (await readFile(spec, 'utf8')).split('\n');
    expect(specLines[results[0].locations[0].physicalLocation.region.startLine - 1]).toContain('operationId: deleteTodo');
    const html = await readFile(join(dir, 'out/report.html'), 'utf8');
    expect(html).toContain('<span class="badge failed">Failed</span></td><td data-label="Operation"><code class="id">deleteTodo</code>');
    expect(html).not.toMatch(/<script|https?:\/\/(?!127)/); // self-contained
    const report = JSON.parse(await readFile(join(dir, 'out/report.json'), 'utf8'));
    const diff = report.results.find((x: any) => x.operationId === 'deleteTodo').diffs[0];
    expect(diff.before).toMatchObject({ text: '‹redacted string(16)›' });
    expect(Object.values(diff.before).every((v) => typeof v === 'string' && v.startsWith('‹redacted string('))).toBe(true);
  });

  it('--strict also fails on inconclusive results', async () => {
    await writeFile(join(dir, 'noop.json'), JSON.stringify({ updateTodo: { body: {} } }));
    expect((await run('verify', spec, '--base-url', server.url, '--only', 'updateTodo', '--fixtures', 'noop.json')).code).toBe(0);
    expect((await run('verify', spec, '--base-url', server.url, '--only', 'updateTodo', '--fixtures', 'noop.json', '--strict')).code).toBe(1);
  });

  it('undo and journal work on a journal written by another process', async () => {
    const journal = join(dir, 'session.jsonl');
    const s = await loadSpec(spec);
    const agent = await UndoableClient.open({ spec: s, baseUrl: server.url, store: new FileJournalStore(journal) });
    const id = ((await agent.call('createTodo', { body: { title: 'cli' } })).data as { id: string }).id;
    await agent.call('updateTodo', { params: { todoId: id }, body: { done: true } });

    expect((await run('journal', '--journal', journal)).stdout).toMatch(/#2 +active +updateTodo/);
    const one = await run('undo', spec, '--base-url', server.url, '--journal', journal);
    expect(one.stdout).toContain(`↺ #2 updateTodo  PATCH /todos/${id}`);
    const all = await run('undo', spec, '--base-url', server.url, '--journal', journal, '--all');
    expect(all.stdout).toContain(`↺ #1 createTodo  DELETE /todos/${id}`);
    expect((await fetch(`${server.url}/todos/${id}`)).status).toBe(404);
  });

  it('journal groups entries by session, and undo --session rolls back one agent run', async () => {
    const journal = join(dir, 'sessions.jsonl');
    const s = await loadSpec(spec);
    const monday = await UndoableClient.open({ spec: s, baseUrl: server.url, store: new FileJournalStore(journal) });
    const kept = ((await monday.call('createTodo', { body: { title: 'monday' } })).data as { id: string }).id;
    const tuesday = await UndoableClient.open({ spec: s, baseUrl: server.url, store: new FileJournalStore(journal) });
    const a = ((await tuesday.call('createTodo', { body: { title: 'tuesday a' } })).data as { id: string }).id;
    const b = ((await tuesday.call('createTodo', { body: { title: 'tuesday b' } })).data as { id: string }).id;

    const listed = (await run('journal', '--journal', journal)).stdout;
    expect(listed).toMatch(new RegExp(`session ${monday.session} .* · 1 write\\n`));
    expect(listed).toMatch(new RegExp(`session ${tuesday.session} .* · 2 writes\\n`));
    expect((await run('journal', '--journal', journal, '--session', tuesday.session)).stdout).not.toContain('#1 ');

    const out = await run('undo', spec, '--base-url', server.url, '--journal', journal, '--session', tuesday.session);
    expect(out.stdout.split('\n').map((l) => l.trim()).filter(Boolean)).toEqual([`↺ #3 createTodo  DELETE /todos/${b}`, `↺ #2 createTodo  DELETE /todos/${a}`]);
    expect((await fetch(`${server.url}/todos/${kept}`)).status).toBe(200);

    expect((await run('undo', spec, '--base-url', server.url, '--journal', journal, '--session', 'nope')).stderr).toMatch(/No entries for session nope/);
    expect((await run('undo', spec, '--base-url', server.url, '--journal', journal, '--seq', '1', '--all')).stderr).toMatch(/use one of/);
    expect((await run('undo', spec, '--base-url', server.url, '--journal', journal, '--session', '')).stderr).toMatch(/--session needs a session id/);
    expect((await run('journal', '--journal', journal, '--session', tuesday.session, '--compact')).stderr).toMatch(/takes no --session/);

    // A session resumed after another one is still listed once, with all its writes.
    const resumed = await UndoableClient.open({ spec: s, baseUrl: server.url, store: new FileJournalStore(journal), session: monday.session });
    await resumed.call('createTodo', { body: { title: 'monday again' } });
    const grouped = (await run('journal', '--journal', journal)).stdout;
    expect(grouped.match(new RegExp(`session ${monday.session}`, 'g'))).toHaveLength(1);
    expect(grouped).toMatch(new RegExp(`session ${monday.session} .* · 2 writes\\n +#1 .*\\n +#4 `));
    const asJson = JSON.parse((await run('journal', '--journal', journal, '--json')).stdout) as Array<{ seq: number }>;
    expect(asJson.map((e) => e.seq)).toEqual([1, 2, 3, 4]); // JSON stays in seq order, as python -m undogen prints it
  });

  it('wrap puts undo in front of another MCP server, over stdio', async () => {
    const fixture = ['--', tsx, join(root, 'test/fixtures/issues-mcp-server.ts')];
    const analyzed = await run('wrap', '--analyze', ...fixture);
    expect(analyzed.stdout).toMatch(/create_issue +compensable/);
    expect(analyzed.stdout).toMatch(/get_issue +read-only/);
    expect(analyzed.stdout).toContain('10 tools: 2 read-only · 5 reversible · 1 compensable · 1 irreversible · 1 unknown');

    const journal = join(dir, 'wrap.jsonl');
    const agent = new Client({ name: 'agent', version: '1' });
    await agent.connect(new StdioClientTransport({ command: tsx, args: [cli, 'wrap', '--journal', journal, ...fixture], cwd: dir, stderr: 'ignore' }));
    const created = await agent.callTool({ name: 'create_issue', arguments: { repo: 'r', title: 'from the agent' } });
    expect((created.content as Array<{ text: string }>).at(-1)!.text).toContain('journaled as #1');
    await agent.callTool({ name: 'star_repository', arguments: { repo: 'r' } });
    await agent.close();

    const entries = await new FileJournalStore<{ seq: number; session: string; tool: string }>(journal).load();
    expect(entries.map((e) => e.tool)).toEqual(['create_issue', 'star_repository']);
    // A new fixture process starts empty: issue #1 can't be read, so the check refuses, and --force goes ahead.
    const undone = await run('wrap', '--journal', journal, '--undo', '--session', entries[0]!.session, ...fixture);
    expect(undone.code).toBe(1);
    expect(undone.stdout).toContain('↺ #2 star_repository  unstar_repository {"repo":"r"}');
    expect(undone.stdout).toMatch(/✗ #1 create_issue: Undo of #1: could not read the current state \(get_issue: Issue 1 not found\)/);
    const forced = await run('wrap', '--journal', journal, '--undo', '--seq', '1', '--force', ...fixture);
    expect(forced.stdout).toContain('✗ Undo of #1 (create_issue) failed: update_issue failed: Issue 1 not found'); // no check: the inverse itself ran
    expect((await run('wrap', 'npx', 'server')).stderr).toMatch(/after --/);

    // The same journal, read by the other commands.
    expect((await run('journal', '--journal', journal)).stdout).toMatch(/#1 +failed +create_issue +\{"repo":"r","title":"from the agent"\} +↺ update_issue/);
    expect((await run('undo', spec, '--base-url', server.url, '--journal', journal, '--all')).stderr).toMatch(/written by `undogen wrap`/);
    expect((await run('wrap', '--help', '--', 'npx', 'server')).stdout).toContain('undogen wrap');
    expect((await run('analyze', '--', spec)).code).toBe(0); // -- keeps its usual meaning elsewhere
  }, 40_000); // starts several processes

  it('wrap --verify proves the undo plans against the server', async () => {
    const fixture = ['--', tsx, join(root, 'test/fixtures/issues-mcp-server.ts')];
    const out = await run('wrap', '--verify', join(root, 'test/fixtures/issues-verify.json'), ...fixture);
    expect(out.code).toBe(0);
    expect(out.stdout).toMatch(/✓ update_issue +reversible +state restored exactly/);
    expect(out.stdout).toContain('2 verified · 1 compensated · 0 failed · 0 inconclusive · 1 gated · 0 errors');
    const json = JSON.parse((await run('wrap', '--verify', join(root, 'test/fixtures/issues-verify.json'), '--json', ...fixture)).stdout);
    expect(json.summary).toMatchObject({ verified: 2, compensated: 1, gated: 1, total: 4 });
  }, 30_000);

  it('wrap reaches a server over Streamable HTTP with header auth', async () => {
    const { startIssuesHttpServer } = await import('./fixtures/issues-mcp-server.js');
    const http = await startIssuesHttpServer({ token: 't0ken' });
    try {
      const refused = await run('wrap', '--analyze', '--url', http.url);
      expect(refused.stderr).toMatch(/The server wants credentials \(HTTP 401\): pass --header "authorization: Bearer/); // a JSON 401 body, no "unauthorized" in it
      const wrong = await run('wrap', '--analyze', '--url', http.url, '--header', 'authorization: Bearer nope');
      expect(wrong.stderr).toMatch(/The server refused the credentials \(HTTP 401\): check the token/);
      const analyzed = await run('wrap', '--analyze', '--url', http.url, '--header', 'authorization: Bearer t0ken');
      expect(analyzed.stdout).toContain('10 tools: 2 read-only');

      const agent = new Client({ name: 'agent', version: '1' });
      await agent.connect(new StdioClientTransport({ command: tsx, args: [cli, 'wrap', '--url', http.url, '--header', 'authorization: Bearer t0ken'], cwd: dir, stderr: 'ignore' }));
      await agent.callTool({ name: 'create_issue', arguments: { repo: 'r', title: 'over http' } });
      expect(http.state.issues.get(1)).toMatchObject({ title: 'over http', state: 'open' });
      await agent.callTool({ name: 'undogen_undo', arguments: {} });
      expect(http.state.issues.get(1)).toMatchObject({ state: 'closed' });
      await agent.close();

      expect((await run('wrap', '--url', http.url, '--', 'npx', 'x')).stderr).toMatch(/either --url or a command/);
      expect((await run('wrap', '--url', 'http://mcp.example.com/mcp')).stderr).toMatch(/must be https \(plain http only for localhost\)/);
      expect((await run('wrap', '--header', 'authorization: x', '--', 'npx', 'x')).stderr).toMatch(/--header is for servers reached with --url/);
      expect((await run('analyze', spec, '--url', 'https://x')).stderr).toMatch(/--url is only for wrap \(did you mean --base-url\?\)/);
    } finally {
      await http.close();
    }
  }, 40_000);

  it('init, annotate, arazzo and compile write files', async () => {
    await run('init', spec, '--overrides-out', 'init/overrides.json', '--fixtures-out', 'init/fixtures.json');
    expect(JSON.parse(await readFile(join(dir, 'init/fixtures.json'), 'utf8')).unarchiveTodo.prepare).toEqual([{ operationId: 'archiveTodo' }]);

    await run('annotate', spec, '-o', 'annotated.yaml');
    expect(parseYaml(await readFile(join(dir, 'annotated.yaml'), 'utf8')).paths['/todos'].post['x-undogen']).toMatchObject({ inverse: 'deleteTodo' });

    expect((await run('arazzo', spec)).stdout).toContain('workflowId: undo-createTodo');

    const bundle = JSON.parse((await run('compile', spec)).stdout);
    expect(bundle.format).toBe('undogen-bundle/1');
    expect(bundle.operations).toHaveLength(13);
  });
});

describe('cli: mcp over stdio', () => {
  it('serves tools a real MCP client can call', async () => {
    const transport = new StdioClientTransport({ command: tsx, args: [cli, 'mcp', spec, '--base-url', server.url, '--only', 'createTodo,getTodo'], stderr: 'pipe' });
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['createTodo', 'getTodo', 'undogen_undo', 'undogen_undo_all', 'undogen_checkpoint', 'undogen_preview', 'undogen_journal']);
      const res = await client.callTool({ name: 'createTodo', arguments: { body: { title: 'stdio' } } });
      const id = JSON.parse((res.content as Array<{ text: string }>)[0]!.text).data.id;
      await client.callTool({ name: 'undogen_undo', arguments: {} });
      expect((await fetch(`${server.url}/todos/${id}`)).status).toBe(404);
    } finally {
      await client.close();
    }
  }, 20_000);
});

describe('examples', () => {
  it('the Claude Desktop config and the GitHub workflow are well-formed', async () => {
    const cfg = JSON.parse(await readFile(join(root, 'examples/mcp/claude_desktop_config.json'), 'utf8'));
    expect(cfg.mcpServers['todo-api'].args.slice(0, 3)).toEqual(['-y', '/absolute/path/to/undogen', 'mcp']);
    // undogen wrap: a local server after --, a hosted one with --url and a header filled from the config's env.
    const wrapCfg = JSON.parse(await readFile(join(root, 'examples/mcp/wrap_config.json'), 'utf8')).mcpServers;
    expect(wrapCfg.memory.args.slice(0, 3)).toEqual(['-y', '/absolute/path/to/undogen', 'wrap']);
    expect(wrapCfg.memory.args).toContain('--');
    const { expandHeaders } = await import('../src/wrap/cli.js');
    const header = wrapCfg.github.args[wrapCfg.github.args.indexOf('--header') + 1] as string;
    const [name, value] = [header.slice(0, header.indexOf(':')), header.slice(header.indexOf(':') + 1).trim()];
    expect(expandHeaders({ [name]: value }, wrapCfg.github.env)).toEqual({ authorization: 'Bearer YOUR_TOKEN' });
    expect(new URL(wrapCfg.github.args[wrapCfg.github.args.indexOf('--url') + 1]).protocol).toBe('https:');
    const wf = parseYaml(await readFile(join(root, 'examples/github-workflow/undogen.yml'), 'utf8'));
    expect(Object.keys(wf.jobs)).toEqual(['diff', 'verify']);
    const action = parseYaml(await readFile(join(root, 'action.yml'), 'utf8'));
    for (const key of Object.keys(wf.jobs.verify.steps[1].with)) expect(Object.keys(action.inputs)).toContain(key);
  });
});

describe('cli: review fixes', () => {
  it('rejects a non-numeric --concurrency instead of taking empty snapshots', async () => {
    const r = await run('verify', spec, '--base-url', server.url, '--concurrency', 'x');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--concurrency must be a whole number');
  });

  it('undo without --seq reports the entry it actually undid', async () => {
    const journal = join(dir, 'which.jsonl');
    const s = await loadSpec(spec);
    const agent = await UndoableClient.open({ spec: s, baseUrl: server.url, store: new FileJournalStore(journal) });
    const id = ((await agent.call('createTodo', { body: { title: 'which' } })).data as { id: string }).id;
    await agent.call('updateTodo', { params: { todoId: id }, body: { done: true } });
    await agent.undo(2); // #2 is already undone
    const out = await run('undo', spec, '--base-url', server.url, '--journal', journal);
    expect(out.stdout).toContain(`↺ #1 createTodo  DELETE /todos/${id}`);
  });

  it('verify exits 1 when operations error (e.g. dead sandbox)', async () => {
    const r = await run('verify', spec, '--base-url', 'http://127.0.0.1:1', '--only', 'createTodo');
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('0 verified · 0 failed · 0 gated · 1 errors');
  });

  it('journal masks secret keys in ToolEntry arguments and inverse arguments', async () => {
    const journal = join(dir, 'wrap-secrets.jsonl');
    await writeFile(
      journal,
      JSON.stringify({
        kind: 'tool',
        seq: 1,
        session: 's1',
        at: '2026-01-01T00:00:00.000Z',
        tool: 'create_secret',
        arguments: { api_key: 'sk_live_secret', credentials: { user: 'alice', pass: 'hunter2' }, tokens: ['tok_1'] },
        plan: { reversibility: 'reversible', strategy: 'paired-action', confidence: 0.9 },
        inverse: { tool: 'delete_secret', arguments: { token: 'inv_tok_999', name: 'main' } },
        status: 'active',
        undone: false,
      }) + '\n',
    );
    const out = (await run('journal', '--journal', journal)).stdout;
    expect(out).not.toContain('sk_live_secret');
    expect(out).not.toContain('alice');
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('tok_1');
    expect(out).not.toContain('inv_tok_999');
    expect(out).toContain('redacted string');
    expect(out).toContain('"name":"main"');
  });

  it('C1+L2: rejects --dry-run on unsupported commands (zero upstream calls) and rejects non-decimal --seq/--after', async () => {
    const journal = join(dir, 'dry-guard.jsonl');
    await writeFile(journal, '');
    const wrapDry = await run('wrap', '--journal', journal, '--undo', '--all', '--dry-run', '--url', 'http://127.0.0.1:1');
    expect(wrapDry.code).toBe(2);
    expect(wrapDry.stderr).toMatch(/--dry-run is not supported/);

    const verifyDry = await run('verify', spec, '--base-url', 'http://127.0.0.1:1', '--dry-run');
    expect(verifyDry.code).toBe(2);
    expect(verifyDry.stderr).toMatch(/--dry-run is only supported/);

    // L2: empty string, hex, and zero selectors rejected cleanly with exit 2
    expect((await run('undo', spec, '--base-url', server.url, '--journal', journal, '--after', '')).code).toBe(2);
    expect((await run('undo', spec, '--base-url', server.url, '--journal', journal, '--after', '0x10')).code).toBe(2);
    expect((await run('undo', spec, '--base-url', server.url, '--journal', journal, '--seq', '0')).code).toBe(2);
    expect((await run('undo', spec, '--base-url', server.url, '--journal', journal, '--seq', '1e2')).code).toBe(2);

    // P1-8 (HI-9) + Low (wrap/cli safe-int): wrap --analyze --json redacts literal override secrets & wrap --undo rejects non-safe ints
    const ovPath = join(dir, 'secret-overrides.json');
    await writeFile(
      ovPath,
      JSON.stringify({
        star_repository: { inverse: 'unstar_repository', arguments: { repo: 'args.repo', api_key: 'CANARY_WRAP_ANALYZE_KEY' } },
      }),
    );
    const analyzeOut = await run('wrap', '--analyze', '--json', '--overrides', ovPath, '--', tsx, join(root, 'test/fixtures/issues-mcp-server.ts'));
    expect(analyzeOut.code).toBe(0);
    expect(analyzeOut.stdout).not.toContain('CANARY_WRAP_ANALYZE_KEY');
    expect((await run('wrap', '--journal', journal, '--undo', '--seq', '9007199254740992', '--url', 'http://127.0.0.1:1')).code).toBe(2);
  });
});
