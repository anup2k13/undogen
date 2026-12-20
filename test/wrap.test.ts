import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema, ResourceListChangedNotificationSchema, ToolListChangedNotificationSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileJournalStore } from '../src/index.js';
import { planTools, resultKeysFor, type McpTool } from '../src/wrap/plans.js';
import { createWrapServer } from '../src/wrap/server.js';
import type { ToolEntry } from '../src/wrap/session.js';
import { createIssuesServer, issueTools } from './fixtures/issues-mcp-server.js';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'undogen-wrap-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The fixture issues server, wrapped, with an agent connected to the wrapper. */
async function setup(opts: { irreversible?: 'ask' | 'allow' | 'deny'; elicit?: boolean; journal?: string; prompts?: string[] } = {}) {
  const { server: upstreamServer, state, addTools } = createIssuesServer();
  const [up1, up2] = InMemoryTransport.createLinkedPair();
  await upstreamServer.connect(up1);
  const upstream = new Client({ name: 'undogen', version: '1' });
  await upstream.connect(up2);
  const store = opts.journal ? new FileJournalStore<ToolEntry>(opts.journal) : undefined;
  const { server, session } = await createWrapServer({ upstream, irreversible: opts.irreversible, store });
  const agent = new Client({ name: 'agent', version: '1' }, { capabilities: opts.elicit !== undefined ? { elicitation: { form: {} } } : {} });
  if (opts.elicit !== undefined) {
    agent.setRequestHandler(ElicitRequestSchema, async (req) => {
      opts.prompts?.push((req.params as { message: string }).message);
      return { action: 'accept', content: { approve: opts.elicit } };
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await agent.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => (await agent.callTool({ name, arguments: args })) as CallToolResult;
  const data = (r: CallToolResult) => JSON.parse((r.content[0] as { text: string }).text);
  return { agent, state, call, data, session, addTools, upstreamServer, store };
}

describe('planTools', () => {
  const plans = Object.fromEntries(planTools(issueTools as McpTool[]).map((p) => [p.tool, p]));

  it('finds an inverse from names and arguments alone', () => {
    expect(plans.list_issues).toMatchObject({ strategy: 'no-side-effects' });
    expect(plans.get_issue).toMatchObject({ strategy: 'no-side-effects' });
    expect(plans.update_issue).toMatchObject({ reversibility: 'reversible', strategy: 'restore-snapshot', snapshot: { tool: 'get_issue' } });
    expect(plans.add_issue_labels).toMatchObject({ strategy: 'paired-action', inverse: { tool: 'remove_issue_labels' } });
    expect(plans.star_repository).toMatchObject({ strategy: 'paired-action', inverse: { tool: 'unstar_repository' } });
    expect(plans.send_email).toMatchObject({ reversibility: 'irreversible' });
    expect(plans.create_or_update_file).toMatchObject({ reversibility: 'unknown' });
  });

  it('closes what it cannot delete, binding the new id from the result', () => {
    expect(plans.create_issue).toMatchObject({
      reversibility: 'compensable',
      strategy: 'close-created',
      inverse: { tool: 'update_issue', arguments: { repo: { from: 'args', key: 'repo' }, issue_number: { from: 'result', keys: ['issue_number', 'number'] }, state: { value: 'closed' } } },
    });
  });

  it('prefers a delete tool, and takes overrides', () => {
    const o = (props: string[]) => ({ type: 'object' as const, properties: Object.fromEntries(props.map((p) => [p, {}])), required: props });
    const tools = [
      { name: 'createPage', inputSchema: o(['title']) },
      { name: 'deletePage', inputSchema: o(['pageId']) },
      { name: 'run_job', inputSchema: o(['job']) },
      { name: 'cancel_job', inputSchema: o(['job_id']) },
    ];
    const p = planTools(tools, { run_job: { inverse: 'cancel_job', arguments: { job_id: 'result.id', reason: 'undo' } } });
    expect(p[0]).toMatchObject({ strategy: 'delete-created', inverse: { tool: 'deletePage', arguments: { pageId: { from: 'result', keys: ['pageId', 'id'] } } } });
    expect(p[1]).toMatchObject({ reversibility: 'irreversible' });
    expect(p[2]).toMatchObject({ strategy: 'declared', inverse: { tool: 'cancel_job', arguments: { job_id: { from: 'result', keys: ['id'] }, reason: { value: 'undo' } } } });
  });

  it('maps argument names to result fields', () => {
    expect(resultKeysFor('issue_number', 'issue')).toEqual(['issue_number', 'number']);
    expect(resultKeysFor('page_id', 'page')).toEqual(['page_id', 'id']);
    expect(resultKeysFor('name', 'label')).toEqual(['name']);
  });
});

describe('undogen wrap', () => {
  it('passes tools through with what undo does, and adds the undo tools', async () => {
    const { agent } = await setup();
    const { tools } = await agent.listTools();
    expect(tools.map((t) => t.name)).toEqual([...issueTools.map((t) => t.name), 'undogen_undo', 'undogen_undo_all', 'undogen_journal', 'undogen_checkpoint', 'undogen_preview']);
    expect(tools.find((t) => t.name === 'update_issue')!.description).toBe('Edit an issue.\n\nCan be undone with undogen_undo: get_issue reads the old values; update_issue writes them back.');
    expect(tools.find((t) => t.name === 'send_email')!.description).toMatch(/IRREVERSIBLE/);
    expect(agent.getInstructions()).toContain('Issue numbers are per repository.'); // the wrapped server's own instructions are kept
  });

  it('undoes a create (by closing it), an update, a label and a star', async () => {
    const { call, state, data } = await setup();
    const created = await call('create_issue', { repo: 'acme/app', title: 'Bug', body: 'it breaks' });
    expect((created.content.at(-1) as { text: string }).text).toBe('undogen: journaled as #1; undogen_undo { "seq": 1 } undoes it with update_issue.');
    const n = data(created).number;
    await call('update_issue', { repo: 'acme/app', issue_number: n, title: 'Bug in login', state: 'closed' });
    await call('add_issue_labels', { repo: 'acme/app', issue_number: n, labels: ['p1'] });
    await call('star_repository', { repo: 'acme/app' });
    await call('get_issue', { repo: 'acme/app', issue_number: n }); // reads aren't journaled
    expect(data(await call('undogen_journal')).entries.map((e: { tool: string }) => e.tool)).toEqual(['create_issue', 'update_issue', 'add_issue_labels', 'star_repository']);

    await call('undogen_undo');
    expect(state.starred.size).toBe(0);
    await call('undogen_undo');
    expect(state.issues.get(n)!.labels).toEqual([]);
    await call('undogen_undo');
    expect(state.issues.get(n)).toMatchObject({ title: 'Bug', state: 'open' });
    await call('undogen_undo');
    expect(state.issues.get(n)).toMatchObject({ state: 'closed' });
  });

  it('refuses to undo over someone else\'s change, unless forced', async () => {
    const { call, state, data } = await setup();
    const n = data(await call('create_issue', { repo: 'r', title: 'a' })).number;
    await call('update_issue', { repo: 'r', issue_number: n, title: 'b' });
    state.issues.get(n)!.title = 'edited by someone else';
    const refused = await call('undogen_undo');
    expect(refused.isError).toBe(true);
    expect(data(refused)).toMatchObject({ error: 'ToolConflictError', entry: 2, conflicts: [{ field: 'title', expected: 'b', actual: 'edited by someone else' }] });
    await call('undogen_undo', { seq: 2, force: true });
    expect(state.issues.get(n)!.title).toBe('a');
  });

  it('rolls back to a checkpoint', async () => {
    const { call, state, data } = await setup();
    const n = data(await call('create_issue', { repo: 'r', title: 'keep' })).number;
    const { checkpoint } = data(await call('undogen_checkpoint'));
    await call('update_issue', { repo: 'r', issue_number: n, title: 'task' });
    await call('star_repository', { repo: 'r' });
    const out = data(await call('undogen_undo_all', { to: checkpoint }));
    expect(out.undone.map((e: { tool: string }) => e.tool)).toEqual(['star_repository', 'update_issue']);
    expect(state.issues.get(n)).toMatchObject({ title: 'keep', state: 'open' });
  });

  it('puts irreversible and unknown calls to the human', async () => {
    const refused = await setup();
    const r = await refused.call('send_email', { to: 'a@example.com', body: 'hi' });
    expect(r.isError).toBe(true);
    expect(refused.data(r).message).toMatch(/cannot ask a human/);
    expect(refused.state.emails).toEqual([]);

    const prompts: string[] = [];
    const asked = await setup({ elicit: true, prompts });
    await asked.call('send_email', { to: 'a@example.com', api_key: 'sk_live_1', body: 'hi' });
    expect(asked.state.emails).toHaveLength(1);
    expect(prompts[0]).toBe('The agent wants to call send_email {"to":"a@example.com","api_key":"‹hidden›","body":"hi"}. It is irreversible: "send" has effects that can\'t be called back. Allow it?');

    const declined = await setup({ elicit: false });
    expect((await declined.call('create_or_update_file', { repo: 'r', path: 'a', content: 'x' })).isError).toBe(true);
    expect(declined.state.files.size).toBe(0);

    const allowed = await setup({ irreversible: 'allow' });
    const out = await allowed.call('create_or_update_file', { repo: 'r', path: 'a', content: 'x' });
    expect((out.content.at(-1) as { text: string }).text).toBe('undogen: journaled as #1; it cannot be undone (no inverse).');
  });

  it('asks again before repeating an identical irreversible call, even with --irreversible allow', async () => {
    // Without a way to ask, an exact repeat is refused, and the agent is told not to retry.
    const allowed = await setup({ irreversible: 'allow' });
    await allowed.call('send_email', { to: 'a@example.com', body: 'hi' });
    const again = await allowed.call('send_email', { body: 'hi', to: 'a@example.com' }); // same call, keys reordered
    expect(again.isError).toBe(true);
    expect(allowed.data(again)).toMatchObject({ error: 'ToolReplayBlockedError', replayOf: 1 });
    expect(allowed.data(again).message).toMatch(/identical irreversible call already ran as #1 .*Don't retry it/);
    expect(allowed.data(again).message).not.toMatch(/--irreversible allow/);
    expect(allowed.state.emails).toHaveLength(1);
    // Different arguments are a different call.
    expect((await allowed.call('send_email', { to: 'b@example.com', body: 'hi' })).isError).toBeFalsy();
    expect(allowed.state.emails).toHaveLength(2);
    expect(allowed.session.journal.map((e) => e.fingerprint)).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), expect.stringMatching(/^[0-9a-f]{32}$/)]);

    // With a way to ask, the human is told it would happen again, and decides.
    const prompts: string[] = [];
    const asked = await setup({ irreversible: 'allow', elicit: true, prompts });
    await asked.call('create_or_update_file', { repo: 'r', path: 'a', content: 'x' });
    expect(prompts).toEqual([]);
    await asked.call('create_or_update_file', { repo: 'r', path: 'a', content: 'x' });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/It is unknown: .*\. An identical call already ran as #1 at \S+; this would do it again\. Allow it\?$/);
    expect(asked.session.journal).toHaveLength(2);

    const declined = await setup({ elicit: false });
    // A human who declines the repeat gets the replay error, not a plain refusal.
    declined.session.journal.push({ ...allowed.session.journal[0]!, session: 'earlier' });
    const r = await declined.call('send_email', { to: 'a@example.com', body: 'hi' });
    expect(declined.data(r).error).toBe('ToolReplayBlockedError');
    expect(declined.state.emails).toEqual([]);
  });

  it('recognises a replay across restarts with a persisted journal', async () => {
    const journal = join(dir, 'wrap-replay.jsonl');
    const first = await setup({ irreversible: 'allow', journal });
    await first.call('send_email', { to: 'a@example.com', body: 'hi' });
    const restored = await setup({ irreversible: 'allow', journal });
    const r = await restored.call('send_email', { to: 'a@example.com', body: 'hi' });
    expect(restored.data(r)).toMatchObject({ error: 'ToolReplayBlockedError', replayOf: 1 });
    expect(restored.state.emails).toEqual([]);
  });

  /** Holds send_email on the wrapped server: `started` resolves once a call reaches it, `release()` lets them all finish. */
  const holdSends = (state: { beforeSend?: () => Promise<void> }) => {
    let release!: () => void;
    let entered!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const started = new Promise<void>((r) => (entered = r));
    state.beforeSend = async () => {
      entered();
      await released;
    };
    return { started, release };
  };

  it('treats an identical call that is still running as a repeat', async () => {
    const a = { to: 'a@example.com', body: 'hi' };
    const allowed = await setup({ irreversible: 'allow' });
    const hold = holdSends(allowed.state);
    const first = allowed.call('send_email', a); // e.g. timed out on the agent's side, still running upstream
    await hold.started;
    const retry = await allowed.call('send_email', a);
    expect(allowed.data(retry)).toMatchObject({ error: 'ToolReplayBlockedError', inProgress: true });
    expect(allowed.data(retry).message).toMatch(/identical irreversible call started at \S+ and hasn't finished yet.*wait for the first call's result/);
    // A different call isn't held up by it.
    allowed.state.beforeSend = undefined;
    expect((await allowed.call('send_email', { to: 'b@example.com', body: 'hi' })).isError).toBeFalsy();
    hold.release();
    expect((await first).isError).toBeFalsy();
    expect(allowed.state.emails.map((e) => e.to)).toEqual(['b@example.com', 'a@example.com']);
    // Once the first call is journaled, a repeat is a replay of that entry. (Numbered when it started: #1. The refused
    // retry's number, #2, is skipped.)
    expect(allowed.data(await allowed.call('send_email', a))).toMatchObject({ error: 'ToolReplayBlockedError', replayOf: 1 });
    expect(allowed.session.journal.map((e) => [e.seq, e.arguments.to])).toEqual([[1, 'a@example.com'], [3, 'b@example.com']]);

    // With a way to ask, the human is told and decides.
    const prompts: string[] = [];
    const asked = await setup({ irreversible: 'allow', elicit: true, prompts });
    const held = holdSends(asked.state);
    const one = asked.call('send_email', a);
    await held.started;
    const two = asked.call('send_email', a);
    await expect.poll(() => prompts.length).toBe(1);
    expect(prompts[0]).toMatch(/An identical call started at \S+ and hasn't finished yet; this would do it a second time\. Allow it\?$/);
    held.release();
    await Promise.all([one, two]);
    expect(asked.state.emails).toHaveLength(2); // approved: sent twice, as the human chose
  });

  it('journals a call the agent gave up on, so retrying it is caught even though it may have happened', async () => {
    const a = { to: 'a@example.com', body: 'hi' };
    const journal = join(dir, 'wrap-cut-off.jsonl');
    const w = await setup({ irreversible: 'allow', journal });
    const hold = holdSends(w.state);
    // The agent's request times out; the cancellation reaches the wrapped server, which may or may not have sent it.
    await expect(w.agent.callTool({ name: 'send_email', arguments: a }, undefined, { timeout: 150 })).rejects.toThrow(/timed out/i);
    await expect.poll(() => w.session.journal.length).toBe(1);
    expect(w.session.journal[0]).toMatchObject({ seq: 1, tool: 'send_email', outcome: 'unknown', status: 'active', fingerprint: expect.any(String) });
    expect(w.session.journal[0]!.inverseError).toMatch(/did not finish .*whether it happened is unknown/);

    const retry = await w.call('send_email', a);
    expect(w.data(retry)).toMatchObject({ error: 'ToolReplayBlockedError', replayOf: 1 });
    expect(w.data(retry).message).toMatch(/may already have run \(#1 at \S+ didn't finish\).*first call didn't finish and may already have happened/);
    expect(w.data(await w.call('undogen_journal')).entries[0]).toMatchObject({ seq: 1, outcome: 'unknown', undo: null });
    const undo = await w.call('undogen_undo', { seq: 1 });
    expect(w.data(undo).message).toMatch(/cannot be undone: the call did not finish/);
    hold.release();

    // Kept across restarts.
    const restored = await setup({ irreversible: 'allow', journal });
    expect(restored.data(await restored.call('send_email', a))).toMatchObject({ error: 'ToolReplayBlockedError', replayOf: 1 });
  });

  it('shares a journal between wrap sessions: numbers stay unique, and a call one is making is a repeat for the other', async () => {
    const journal = join(dir, 'wrap-shared.jsonl');
    const a = { to: 'a@example.com', body: 'hi' };
    const one = await setup({ irreversible: 'allow', journal });
    const two = await setup({ irreversible: 'allow', journal });
    await one.call('star_repository', { repo: 'x' });
    await two.call('star_repository', { repo: 'y' });
    const hold = holdSends(one.state);
    const first = one.call('send_email', a);
    await hold.started;
    // The other session (its own store, as another process would have) sees the pending call in the journal.
    const r = await two.call('send_email', a);
    expect(two.data(r)).toMatchObject({ error: 'ToolReplayBlockedError', replayOf: 3 });
    expect(two.data(r).message).toMatch(/was started as #3 at \S+ with no result recorded yet.*first call didn't finish and may already have happened/);
    expect(two.state.emails).toEqual([]);
    hold.release();
    await first;
    const entries = await new FileJournalStore<ToolEntry>(journal).load();
    expect(entries.map((e) => [e.seq, e.session === one.session.session ? 'one' : 'two', e.tool, e.outcome ?? 'ok'])).toEqual([
      [1, 'one', 'star_repository', 'ok'],
      [2, 'two', 'star_repository', 'ok'],
      [3, 'one', 'send_email', 'ok'],
    ]);
  });

  it('tells the agent a cut-off call may have happened, and under which entry', async () => {
    const { ToolSession, ToolCutOffError } = await import('../src/wrap/session.js');
    const session = await ToolSession.open({
      plans: planTools(issueTools as McpTool[]),
      call: async () => Promise.reject(new Error('MCP error -32001: Request timed out')),
      approve: async () => true,
    });
    const err = await session.call('send_email', { to: 'a@example.com', body: 'hi' }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ToolCutOffError);
    expect((err as Error).message).toBe(
      'MCP error -32001: Request timed out. send_email may or may not have happened: undogen journaled it as #1, so repeating it will ask first. Check whether it happened before retrying.',
    );
    expect(((err as InstanceType<typeof ToolCutOffError>).cause as Error).message).toBe('MCP error -32001: Request timed out');
    // A reversible write that is cut off has nothing to guard, and is not journaled.
    await expect(session.call('star_repository', { repo: 'r' })).rejects.toThrow('Request timed out');
    expect(session.journal).toHaveLength(1);
  });

  it('forgets a call the server refused, or the human did, so retrying it is not a repeat', async () => {
    const { ToolSession, ToolRefusedError } = await import('../src/wrap/session.js');
    const contexts: unknown[] = [];
    let outcome: 'error' | 'ok' = 'error';
    const session = await ToolSession.open({
      plans: planTools(issueTools as McpTool[]),
      call: async () => (outcome === 'error' ? { isError: true, content: [{ type: 'text', text: 'smtp down' }] } : { content: [{ type: 'text', text: '{"sent":true}' }] }),
      approve: async (_plan, _call, ctx) => (contexts.push(ctx), contexts.length !== 2),
    });
    const send = () => session.call('send_email', { to: 'a@example.com', body: 'hi' });
    expect((await send()).result.isError).toBe(true); // the server said no: nothing happened
    const refused = await send().catch((e: Error) => e);
    expect(refused).toBeInstanceOf(ToolRefusedError);
    expect((refused as Error).name).toBe('ToolRefusedError'); // a plain refusal, not a replay
    outcome = 'ok';
    expect((await send()).entry).toBeDefined();
    expect(contexts).toEqual([{}, {}, {}]); // no earlier or running identical call, each time
  });

  it("passes the server's errors through without journaling them", async () => {
    const { call, data } = await setup();
    // add_issue_labels doesn't depend on its pre-read, so the call reaches the server, which fails it.
    const r = await call('add_issue_labels', { repo: 'r', issue_number: 99, labels: ['x'] });
    expect(r).toMatchObject({ isError: true, content: [{ text: 'Issue 99 not found' }] });
    expect(data(await call('undogen_journal')).entries).toEqual([]);
  });

  it('refuses an update whose old values could not be read first', async () => {
    const { call, data } = await setup();
    const r = await call('update_issue', { repo: 'r', issue_number: 99, title: 'x' });
    expect(data(r)).toMatchObject({ error: 'ToolRefusedError' });
    expect(data(r).message).toMatch(/get_issue could not read the current state first \(Issue 99 not found\)/);
  });

  it('marks an undo whose inverse call fails, and undo_all reports it', async () => {
    const { call, state, data } = await setup();
    const n = data(await call('create_issue', { repo: 'r', title: 'a' })).number;
    await call('add_issue_labels', { repo: 'r', issue_number: n, labels: ['p1'] });
    state.issues.delete(n); // the labels' undo (remove_issue_labels) now fails
    const out = data(await call('undogen_undo_all'));
    expect(out.failed.map((f: { seq: number; error: string }) => [f.seq, f.error])).toEqual([
      [2, 'Undo of #2 (add_issue_labels) failed: remove_issue_labels failed: Issue 1 not found'],
      [1, expect.stringMatching(/refused: later calls use what it created \(#2 add_issue_labels\)/)], // #2 is still there
    ]);
    expect(data(await call('undogen_journal')).entries.map((e: { status: string }) => e.status)).toEqual(['active', 'failed']);
  });

  it('previews without calling', async () => {
    const { call, data, state } = await setup();
    expect(data(await call('undogen_preview', { tool: 'create_issue' }))).toMatchObject({ reversibility: 'compensable', undo: 'update_issue', needsApproval: false });
    expect(data(await call('undogen_preview', { tool: 'send_email' }))).toMatchObject({ needsApproval: true });
    expect(state.issues.size).toBe(0);
  });

  it('keeps a journal across restarts, and agents only undo their own session', async () => {
    const journal = join(dir, 'wrap.jsonl');
    const first = await setup({ journal });
    await first.call('star_repository', { repo: 'r' });
    const second = await setup({ journal });
    const r = await second.call('undogen_undo', { seq: 1 });
    expect(second.data(r).message).toMatch(/belongs to an earlier session/);
    expect(second.session.journal).toHaveLength(1);
    await second.session.undo(1); // a person can
    expect(second.session.journal[0]!.status).toBe('undone');
  });
});

describe('undogen wrap: reads that fail', () => {
  it("refuses to guess when the check can't read the resource", async () => {
    const { call, state, data } = await setup();
    const n = data(await call('create_issue', { repo: 'r', title: 'a' })).number;
    state.issues.delete(n); // gone, or an outage: a tool error can't say which
    const r = await call('undogen_undo');
    expect(data(r)).toMatchObject({ error: 'ToolUndoError', status: 'active' });
    expect(data(r).message).toMatch(/could not read the current state \(get_issue: Issue 1 not found\)/);
  });
});

describe('planTools with declared output schemas (shaped like the reference memory and filesystem servers)', () => {
  const arr = (items: object) => ({ type: 'array', items });
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object' as const, properties, required });
  const entity = { type: 'object', properties: { name: {}, entityType: {}, observations: {} } };
  const tools: McpTool[] = [
    { name: 'create_entities', inputSchema: obj({ entities: arr(entity) }), outputSchema: { type: 'object', properties: { entities: arr(entity), skipped: arr({}) } } },
    { name: 'add_observations', inputSchema: obj({ observations: arr({}) }), outputSchema: { type: 'object', properties: { results: arr({}) } } },
    { name: 'delete_entities', inputSchema: obj({ entityNames: arr({ type: 'string' }) }), annotations: { destructiveHint: true } },
    { name: 'delete_observations', inputSchema: obj({ deletions: arr({}) }), annotations: { destructiveHint: true } },
    { name: 'read_file', inputSchema: obj({ path: {} }), outputSchema: { type: 'object', properties: { content: {} } }, annotations: { readOnlyHint: true } },
    { name: 'edit_file', inputSchema: obj({ path: {}, edits: arr({}), dryRun: {} }, ['path', 'edits']), outputSchema: { type: 'object', properties: { content: {} } } },
    { name: 'move_file', inputSchema: obj({ source: {}, destination: {} }) },
  ];
  const plans = Object.fromEntries(planTools(tools).map((p) => [p.tool, p]));

  it('binds an array argument to a field of every created item', () => {
    expect(plans.create_entities).toMatchObject({ strategy: 'delete-created', inverse: { tool: 'delete_entities', arguments: { entityNames: { from: 'result', keys: ['entities[].name'] } } }, caveats: [] });
  });

  it("doesn't claim an inverse the declared outputs can't feed", () => {
    expect(plans.add_observations).toMatchObject({ reversibility: 'unknown' }); // delete_observations needs `deletions`, which nothing returns
    expect(plans.edit_file).toMatchObject({ reversibility: 'unknown', reasons: [expect.stringMatching(/read_file returns none of the values edit_file writes/)] });
  });

  it('undoes a move by moving back', () => {
    expect(plans.move_file).toMatchObject({ strategy: 'paired-action', inverse: { tool: 'move_file', arguments: { source: { from: 'args', key: 'destination' }, destination: { from: 'args', key: 'source' } } } });
  });
});

describe('undogen wrap: guesses disproved at runtime', () => {
  it('journals the call as not undoable and asks before the next one', async () => {
    const { ToolSession } = await import('../src/wrap/session.js');
    const calls: string[] = [];
    const approvals: string[] = [];
    const plans = planTools([
      { name: 'create_page', inputSchema: { type: 'object', properties: { title: {} }, required: ['title'] } },
      { name: 'delete_page', inputSchema: { type: 'object', properties: { page_id: {} }, required: ['page_id'] } },
    ]);
    expect(plans[0]!.caveats.join()).toMatch(/guessed from names/);
    const session = await ToolSession.open({
      plans,
      call: async (name) => (calls.push(name), { content: [{ type: 'text', text: '{"ok":true}' }] }), // no id in the result
      approve: async (plan) => (approvals.push(plan.tool), false),
    });
    const first = await session.call('create_page', { title: 'a' });
    expect(first.entry).toMatchObject({ inverseError: 'delete_page needs page_id, and the result (page_id / id) was not there' });
    expect(approvals).toEqual([]); // the first call looked undoable
    await expect(session.call('create_page', { title: 'b' })).rejects.toThrow(/its undo could not be worked out from a real call/);
    expect(approvals).toEqual(['create_page']);
    expect(calls).toEqual(['create_page']);
  });
});

describe('review fixes (wrap)', () => {
  const o = (props: string[], required = props) => ({ type: 'object' as const, properties: Object.fromEntries(props.map((p) => [p, {}])), required });

  it("doesn't take compound or resource-first names for reads", () => {
    const plans = Object.fromEntries(
      planTools([
        { name: 'get_or_create_label', inputSchema: o(['name']) },
        { name: 'shopping_list_add_item', inputSchema: o(['item']) },
        { name: 'saved_view_delete', inputSchema: o(['id']) },
        { name: 'list_items', inputSchema: o([]) },
      ]).map((p) => [p.tool, p]),
    );
    expect(plans.get_or_create_label).toMatchObject({ reversibility: 'unknown' });
    expect(plans.shopping_list_add_item!.strategy).not.toBe('no-side-effects');
    expect(plans.saved_view_delete).toMatchObject({ reversibility: 'irreversible' });
    expect(plans.list_items).toMatchObject({ strategy: 'no-side-effects' });
  });

  const issueApi = (calls: string[], getFails = () => false) => {
    const issues = new Map<number, Record<string, unknown>>([[1, { number: 1, title: 'a' }]]); // no milestone, no assignee
    let next = 2;
    const call = async (name: string, args: Record<string, unknown>) => {
      calls.push(name);
      const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
      if (name === 'get_issue') return getFails() || !issues.has(args.number as number) ? { isError: true, content: [{ type: 'text' as const, text: 'rate limited' }] } : ok(issues.get(args.number as number));
      if (name === 'delete_issue') return (issues.delete(args.number as number), ok({}));
      if (name === 'create_issue') return (issues.set(next, { ...args, number: next }), ok({ ...args, number: next++ }));
      if (name === 'update_issue') return (Object.assign(issues.get(args.number as number)!, args), ok(issues.get(args.number as number)));
      return { isError: true, content: [] };
    };
    const plans = planTools([
      { name: 'get_issue', inputSchema: o(['number']) },
      { name: 'create_issue', inputSchema: o(['title', 'milestone', 'assignee'], ['title']) },
      { name: 'update_issue', inputSchema: o(['number', 'title', 'assignee'], ['number']) },
      { name: 'delete_issue', inputSchema: o(['number']) },
    ]);
    return { issues, call, plans };
  };

  it('asks before writing when the snapshot read fails, instead of writing without a way back', async () => {
    const { ToolSession } = await import('../src/wrap/session.js');
    const calls: string[] = [];
    const asked: string[] = [];
    const { call, plans } = issueApi(calls, () => true);
    const session = await ToolSession.open({ call, plans, approve: async (plan) => (asked.push(plan.reasons[0]!), false) });
    await expect(session.call('delete_issue', { number: 1 })).rejects.toThrow(/get_issue could not read the current state first \(rate limited\)/);
    expect(asked).toHaveLength(1);
    expect(calls).toEqual(['get_issue']); // the delete never ran
    expect(session.planFor('delete_issue').reversibility).toBe('compensable'); // one failed read doesn't change the plan
  });

  it('re-creates a deleted item that lacks optional fields', async () => {
    const { ToolSession } = await import('../src/wrap/session.js');
    const { issues, call, plans } = issueApi([]);
    const session = await ToolSession.open({ call, plans });
    const { entry } = await session.call('delete_issue', { number: 1 });
    expect(entry!.inverse).toEqual({ tool: 'create_issue', arguments: { title: 'a' } });
    await session.undo();
    expect([...issues.values()]).toEqual([{ title: 'a', number: 2 }]);
  });

  it('says which sent fields undo cannot restore', async () => {
    const { ToolSession } = await import('../src/wrap/session.js');
    const { call, plans } = issueApi([]);
    const session = await ToolSession.open({ call, plans });
    const { entry } = await session.call('update_issue', { number: 1, title: 'b', assignee: 'bob' });
    expect(entry!.inverse!.arguments).toEqual({ number: 1, title: 'a' });
    expect(entry!.undoWarnings).toEqual(['undo will not restore assignee: get_issue returned no earlier value for it']);
  });

  it('journals a write even when the read after it fails', async () => {
    const { ToolSession } = await import('../src/wrap/session.js');
    const { call, plans } = issueApi([]);
    let reads = 0;
    const flaky = async (name: string, args: Record<string, unknown>) => {
      if (name === 'get_issue' && ++reads > 1) throw new Error('Request timed out');
      return call(name, args);
    };
    const session = await ToolSession.open({ call: flaky, plans });
    const { entry } = await session.call('update_issue', { number: 1, title: 'b' });
    expect(session.journal).toEqual([entry]);
    expect(entry!.check).toBeUndefined();
  });

  it('keeps wrap journals and HTTP journals apart', async () => {
    const { ToolSession } = await import('../src/wrap/session.js');
    const { UndoableClient, parseSpec } = await import('../src/index.js');
    const http = join(dir, 'http.jsonl');
    await new FileJournalStore(http).save({ seq: 1, session: 's' } as never);
    await expect(ToolSession.open({ call: async () => ({ content: [] }), plans: [], store: new FileJournalStore<ToolEntry>(http) })).rejects.toThrow(/give `undogen wrap` its own --journal/);
    const tools = join(dir, 'tools.jsonl');
    await new FileJournalStore(tools).save({ seq: 1, session: 's', kind: 'tool' } as never);
    const spec = parseSpec({ openapi: '3.0.3', info: { title: 'x', version: '1' }, paths: {} });
    await expect(UndoableClient.open({ spec, baseUrl: 'http://x', store: new FileJournalStore(tools) })).rejects.toThrow(/written by `undogen wrap`/);
  });
});

describe('undogen wrap: dependencies', () => {
  it('refuses to undo a create that later calls use, and cascades on request', async () => {
    const { call, state, data } = await setup();
    const n = data(await call('create_issue', { repo: 'r', title: 'a' })).number;
    await call('add_issue_labels', { repo: 'r', issue_number: n, labels: ['p1'] }); // uses issue #n
    await call('star_repository', { repo: 'r' }); // doesn't
    const refused = await call('undogen_undo', { seq: 1 });
    expect(data(refused)).toMatchObject({ error: 'ToolDependencyError', entry: 1, dependents: [2] });
    expect(state.issues.get(n)).toMatchObject({ state: 'open', labels: ['p1'] });

    const out = data(await call('undogen_undo', { seq: 1, cascade: true }));
    expect(out.undone).toMatchObject({ seq: 1, status: 'undone' });
    expect(state.issues.get(n)).toMatchObject({ state: 'closed', labels: [] });
    expect(state.starred.has('r')).toBe(true); // unrelated: left alone
    expect(data(await call('undogen_journal')).entries.map((e: { status: string }) => e.status)).toEqual(['undone', 'undone', 'active']);
  });

  it('matches long id-like strings anywhere, short values only by argument name', async () => {
    const { ToolSession } = await import('../src/wrap/session.js');
    const o = (props: string[]) => ({ type: 'object' as const, properties: Object.fromEntries(props.map((p) => [p, {}])), required: props });
    const plans = planTools([
      { name: 'create_board', inputSchema: o(['name']) },
      { name: 'delete_board', inputSchema: o(['board_id']) },
      { name: 'create_card', inputSchema: o(['title', 'parent']) },
      { name: 'delete_card', inputSchema: o(['card_id']) },
    ]);
    let n = 0;
    const session = await ToolSession.open({ plans, call: async () => ({ content: [{ type: 'text', text: JSON.stringify({ id: `obj_${++n}abc` }) }] }) });
    const board = await session.call('create_board', { name: 'b' });
    expect(board.entry!.created).toEqual([{ name: 'board_id', value: 'obj_1abc' }]);
    await session.call('create_card', { title: 'x', parent: 'obj_1abc' }); // the id under another name
    await session.call('create_card', { title: 'obj', parent: 'none' });
    expect(session.dependentsOf(board.entry!).map((e) => e.seq)).toEqual([2]);
  });
});

describe('undogen wrap: paired actions that changed nothing', () => {
  it("doesn't remove a label the issue already had", async () => {
    const { call, state, data } = await setup();
    const n = data(await call('create_issue', { repo: 'r', title: 'a' })).number;
    state.issues.get(n)!.labels = ['bug']; // already there, put by someone else
    await call('add_issue_labels', { repo: 'r', issue_number: n, labels: ['bug'] });
    await call('add_issue_labels', { repo: 'r', issue_number: n, labels: ['p1'] });
    await call('undogen_undo'); // p1: added by the agent, removed
    expect(state.issues.get(n)!.labels).toEqual(['bug']);
    const out = data(await call('undogen_undo')); // bug: the agent's call changed nothing
    expect(out.undone).toMatchObject({ seq: 2, status: 'undone', warnings: ['the call changed nothing, so there was nothing to undo'] });
    expect(state.issues.get(n)!.labels).toEqual(['bug']);
  });

  it('reads the parent resource for sub-resource actions', () => {
    const plans = Object.fromEntries(planTools(issueTools as McpTool[]).map((p) => [p.tool, p]));
    expect(plans.add_issue_labels).toMatchObject({ snapshot: { tool: 'get_issue' }, detectNoop: true, caveats: ['if get_issue shows the call changed nothing, undo does nothing'] });
    expect(plans.star_repository!.detectNoop).toBeUndefined(); // no way to read stars: undo calls unstar regardless
  });
});

describe('multi-action tools (shaped like GitHub\'s official MCP server)', () => {
  it('plans each action, and binds a created id from the result even when the shared schema has the field', async () => {
    const { githubTools } = await import('./fixtures/github-mcp-tools.js');
    const plans = Object.fromEntries(planTools(githubTools).map((p) => [p.dispatch ? `${p.tool}#${p.dispatch.value}` : p.tool, p]));
    expect(plans['issue_read#get']).toMatchObject({ strategy: 'no-side-effects' });
    expect(plans['issue_write#create']).toMatchObject({
      strategy: 'close-created',
      inverse: { tool: 'issue_write', arguments: { method: { value: 'update' }, issue_number: { from: 'result', keys: ['issue_number', 'number'] }, state: { value: 'closed' } } },
    });
    expect(plans['issue_write#update']).toMatchObject({ strategy: 'restore-snapshot', snapshot: { tool: 'issue_read', arguments: { method: { value: 'get' } } } });
    expect(plans['sub_issue_write#add']).toMatchObject({ strategy: 'paired-action', inverse: { tool: 'sub_issue_write', arguments: { method: { value: 'remove' } } } }); // options listed only in the description
    expect(plans['sub_issue_write#reprioritize']).toMatchObject({ reversibility: 'unknown' });
    expect(plans.update_pull_request).toMatchObject({ strategy: 'restore-snapshot', snapshot: { tool: 'pull_request_read', arguments: { method: { value: 'get' } } } });
    expect(plans.merge_pull_request).toMatchObject({ reversibility: 'irreversible' });
  });

  it('undoes them through the same tool with the right action', async () => {
    const { githubTools } = await import('./fixtures/github-mcp-tools.js');
    const { ToolSession } = await import('../src/wrap/session.js');
    const issues = new Map<number, Record<string, unknown>>();
    const calls: Array<[string, Record<string, unknown>]> = [];
    let next = 7;
    const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
    const call = async (name: string, a: Record<string, unknown>) => {
      calls.push([name, a]);
      const issue = issues.get(a.issue_number as number);
      if (name === 'issue_read') return issue ? ok(issue) : { isError: true, content: [{ type: 'text' as const, text: 'not found' }] };
      if (name === 'issue_write' && a.method === 'create') return issues.set(next, { number: next, title: a.title, state: 'open' }), ok(issues.get(next++));
      if (name === 'issue_write' && a.method === 'update') return Object.assign(issue!, Object.fromEntries(Object.entries(a).filter(([k]) => ['title', 'state'].includes(k)))), ok(issue);
      return ok({});
    };
    const asked: string[] = [];
    const session = await ToolSession.open({ call, plans: planTools(githubTools), approve: async (p) => (asked.push(p.reasons[0]!), false) });
    await session.call('issue_write', { method: 'create', owner: 'o', repo: 'r', title: 'Bug' });
    await session.call('issue_write', { method: 'update', owner: 'o', repo: 'r', issue_number: 7, title: 'Bug in login' });
    expect(calls.find(([n]) => n === 'issue_read')![1]).toEqual({ method: 'get', owner: 'o', repo: 'r', issue_number: 7 });
    await session.undoAll();
    expect(issues.get(7)).toEqual({ number: 7, title: 'Bug', state: 'closed' });
    expect(calls.at(-1)).toEqual(['issue_write', { method: 'update', owner: 'o', repo: 'r', issue_number: 7, state: 'closed' }]);

    await expect(session.call('issue_write', { method: 'transfer', owner: 'o', repo: 'r' })).rejects.toThrow(/not approved/);
    expect(asked).toEqual(['issue_write has no known action method: "transfer"']);
  });
});

describe('review fixes (wrap, round 2)', () => {
  const o = (props: string[], required = props) => ({ type: 'object' as const, properties: Object.fromEntries(props.map((p) => [p, {}])), required });
  const byKey = (plans: ReturnType<typeof planTools>) => Object.fromEntries(plans.map((p) => [p.dispatch ? `${p.tool}#${p.dispatch.value}` : p.tool, p]));

  it("keeps a parent id from the arguments; only the created resource's own id comes from the result", () => {
    const p = byKey(planTools([{ name: 'create_card', inputSchema: o(['title', 'board_id'], ['title']) }, { name: 'delete_card', inputSchema: o(['card_id', 'board_id']) }]));
    expect(p.create_card!.inverse!.arguments).toEqual({ card_id: { from: 'result', keys: ['card_id', 'id'] }, board_id: { from: 'args', key: 'board_id' } });
  });

  it("never treats a multi-action tool's action argument as a field to restore", async () => {
    const { githubTools } = await import('./fixtures/github-mcp-tools.js');
    const { ToolSession } = await import('../src/wrap/session.js');
    // The issue happens to have a field named like the action argument.
    const issue = { number: 7, title: 'a', method: 'email' };
    const session = await ToolSession.open({ plans: planTools(githubTools), call: async () => ({ content: [{ type: 'text', text: JSON.stringify(issue) }] }) });
    const { entry } = await session.call('issue_write', { method: 'update', owner: 'o', repo: 'r', issue_number: 7, title: 'b' });
    expect(entry!.inverse!.arguments).toEqual({ method: 'update', owner: 'o', repo: 'r', issue_number: 7, title: 'a' });
    expect(entry!.undoWarnings).toBeUndefined();
  });

  it("doesn't read a parent resource that can't show the change", () => {
    const tools = [
      { name: 'get_repository', inputSchema: o(['repo']) },
      { name: 'add_repository_collaborator', inputSchema: o(['repo', 'user']) },
      { name: 'remove_repository_collaborator', inputSchema: o(['repo', 'user']) },
    ];
    expect(byKey(planTools(tools)).add_repository_collaborator!.detectNoop).toBeUndefined();
  });

  it('only counts a later call as dependent when it is in the same scope (owner/repo)', async () => {
    const { call, data, session } = await setup();
    const n = data(await call('create_issue', { repo: 'A', title: 'a' })).number;
    await call('add_issue_labels', { repo: 'B', issue_number: n, labels: ['p1'] }); // same number, another repo
    expect(session.dependentsOf(session.journal[0]!)).toEqual([]);
  });

  it('cascades back an item this session created and then edited', async () => {
    const { call, state, data } = await setup();
    const n = data(await call('create_issue', { repo: 'r', title: 'a' })).number;
    await call('update_issue', { repo: 'r', issue_number: n, title: 'b' }); // same session
    await call('add_issue_labels', { repo: 'r', issue_number: n, labels: ['p1'] });
    const out = data(await call('undogen_undo', { seq: 1, cascade: true }));
    expect(out).toMatchObject({ undone: { seq: 1 }, alsoUndone: [{ seq: 3 }, { seq: 2 }] });
    expect(state.issues.get(n)).toMatchObject({ title: 'a', state: 'closed', labels: [] });
  });

  it('reports what a cascade undid', async () => {
    const { call, data } = await setup();
    const n = data(await call('create_issue', { repo: 'r', title: 'a' })).number;
    await call('add_issue_labels', { repo: 'r', issue_number: n, labels: ['p1'] });
    const out = data(await call('undogen_undo', { seq: 1, cascade: true }));
    expect(out).toMatchObject({ undone: { seq: 1 }, alsoUndone: [{ seq: 2, tool: 'add_issue_labels' }] });
  });

  it('asks before a call whose flag makes it replace what undo cannot restore', async () => {
    const { githubTools } = await import('./fixtures/github-mcp-tools.js');
    const { ToolSession } = await import('../src/wrap/session.js');
    const asked: string[] = [];
    const session = await ToolSession.open({ plans: planTools(githubTools), call: async () => ({ content: [] }), approve: async (p) => (asked.push(p.reasons[0]!), true) });
    await session.call('sub_issue_write', { method: 'add', owner: 'o', repo: 'r', issue_number: 2, sub_issue_id: 42 });
    expect(asked).toEqual([]);
    await session.call('sub_issue_write', { method: 'add', owner: 'o', repo: 'r', issue_number: 2, sub_issue_id: 42, replace_parent: true });
    expect(asked).toEqual(["with replace_parent: true, sub_issue_write replaces something its undo can't put back"]);
  });

  it('names actions the way they are called, and previews which action undoes', async () => {
    const { githubTools } = await import('./fixtures/github-mcp-tools.js');
    const texts = planTools(githubTools).flatMap((p) => [...p.reasons, ...p.caveats]);
    expect(texts.filter((t) => t.includes('#'))).toEqual([]);
    expect(texts).toContain('undo calls sub_issue_write {method: "remove"} even if this call changed nothing');
    const { call, data } = await setup();
    expect(data(await call('undogen_preview', { tool: 'create_issue' }))).toMatchObject({ undo: 'update_issue', undoWith: { state: 'closed' } });
  });
});

describe('undogen wrap: getters that do not return what an update writes', () => {
  it('journals the call as not undoable and asks before the next one', async () => {
    const { ToolSession } = await import('../src/wrap/session.js');
    const o = (props: string[], required = props) => ({ type: 'object' as const, properties: Object.fromEntries(props.map((p) => [p, {}])), required });
    const plans = planTools([
      { name: 'get_doc', inputSchema: o(['id']) },
      { name: 'update_doc', inputSchema: o(['id', 'content'], ['id']) },
    ]);
    const asked: string[] = [];
    const session = await ToolSession.open({ plans, call: async () => ({ content: [{ type: 'text', text: '{"id":"d1","title":"t"}' }] }), approve: async (p) => (asked.push(p.tool), false) });
    const { entry } = await session.call('update_doc', { id: 'd1', content: 'new' });
    expect(entry).toMatchObject({ inverseError: 'the old values of content were not in what get_doc returned' });
    await expect(session.call('update_doc', { id: 'd1', content: 'newer' })).rejects.toThrow(/not approved/);
    expect(asked).toEqual(['update_doc']);
  });
});

describe('undogen wrap: resources and prompts', () => {
  it('passes them through unchanged', async () => {
    const { agent, call, state } = await setup();
    await call('create_issue', { repo: 'r', title: 'a' });
    expect(agent.getServerCapabilities()).toMatchObject({ tools: {}, resources: {}, prompts: {} });
    expect((await agent.listResources()).resources).toEqual([{ uri: 'issues://all', name: 'All issues', mimeType: 'application/json' }]);
    const read = await agent.readResource({ uri: 'issues://all' });
    expect(JSON.parse((read.contents[0] as { text: string }).text)).toEqual([...state.issues.values()]);
    expect((await agent.listPrompts()).prompts.map((p) => p.name)).toEqual(['triage']);
    expect((await agent.getPrompt({ name: 'triage', arguments: { issue_number: '1' } })).messages[0]!.content).toEqual({ type: 'text', text: 'Triage issue 1' });
  });
});

describe('undogen wrap: changes on the wrapped server, progress', () => {
  it('plans tools the server adds later, and tells the agent', async () => {
    const { agent, addTools, call, data } = await setup();
    const changed = new Promise<void>((resolve) => agent.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
    const ids = { type: 'object', properties: { repo: { type: 'string' }, issue_number: { type: 'integer' } }, required: ['repo', 'issue_number'] };
    await addTools([{ name: 'pin_issue', inputSchema: ids }, { name: 'unpin_issue', inputSchema: ids }]);
    await changed;
    const pin = (await agent.listTools()).tools.find((t) => t.name === 'pin_issue');
    expect(pin?.description).toMatch(/Can be undone with undogen_undo: unpin reverses pin/);
    expect(data(await call('undogen_preview', { tool: 'pin_issue' }))).toMatchObject({ strategy: 'paired-action', undo: 'unpin_issue' });
  });

  it('relays resource list changes and progress', async () => {
    const { agent, addTools, upstreamServer } = await setup();
    const listChanged = new Promise<void>((resolve) => agent.setNotificationHandler(ResourceListChangedNotificationSchema, () => resolve()));
    await upstreamServer.sendResourceListChanged();
    await listChanged;

    const toolsChanged = new Promise<void>((resolve) => agent.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()));
    await addTools([{ name: 'count', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }]);
    await toolsChanged; // the wrapper has planned the new tool
    const progress: number[] = [];
    await agent.callTool({ name: 'count', arguments: {} }, undefined, { onprogress: (p) => progress.push(p.progress) });
    expect(progress).toEqual([1, 2, 3]);
  });
});

describe('expandHeaders', () => {
  it('fills ${VAR} from the environment and refuses unset ones', async () => {
    const { expandHeaders } = await import('../src/wrap/cli.js');
    expect(expandHeaders({ authorization: 'Bearer ${TOKEN}' }, { TOKEN: 'abc' })).toEqual({ authorization: 'Bearer abc' });
    expect(() => expandHeaders({ authorization: 'Bearer ${MISSING}' }, {})).toThrow(/uses \$\{MISSING\}, which is not set/);
  });
});

describe('undogen wrap --verify', () => {
  async function upstream(breakRemove = false) {
    const { server, state } = createIssuesServer();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'verify', version: '1' });
    await client.connect(b);
    const call = async (name: string, args: Record<string, unknown>) =>
      // A planted bug: removing labels silently does nothing.
      breakRemove && name === 'remove_issue_labels' ? { content: [{ type: 'text' as const, text: '[]' }] } : ((await client.callTool({ name, arguments: args })) as CallToolResult);
    return { call, state, plans: planTools(issueTools as McpTool[]) };
  }
  const fixtures = {
    probe: { tool: 'list_issues', arguments: { repo: 'r' } },
    setup: [{ tool: 'create_issue', arguments: { repo: 'r', title: 'base' } }],
    steps: [
      { tool: 'update_issue', arguments: { repo: 'r', issue_number: '${setup.0.number}', title: 'changed', state: 'closed' } },
      { tool: 'add_issue_labels', arguments: { repo: 'r', issue_number: '${setup.0.number}', labels: ['p1'] } },
      { tool: 'star_repository', arguments: { repo: 'r' } }, // list_issues can't show stars
      { tool: 'create_issue', arguments: { repo: 'r', title: 'new' } },
      { tool: 'send_email', arguments: { to: 'a@example.com', body: 'hi' } },
      { tool: 'get_issue', arguments: { repo: 'r', issue_number: '${setup.0.number}' } },
    ],
  };

  it('proves each undo against the probes, and cleans up its setup', async () => {
    const { verifyTools } = await import('../src/wrap/verify.js');
    const { call, state, plans } = await upstream();
    const report = await verifyTools({ call, plans, fixtures });
    expect(report.results.map((r) => [r.tool, r.outcome])).toEqual([
      ['update_issue', 'verified'],
      ['add_issue_labels', 'verified'],
      ['star_repository', 'inconclusive'],
      ['create_issue', 'compensated'], // closed, not deleted: the list still shows it
      ['send_email', 'gated'],
      ['get_issue', 'verified'],
    ]);
    expect(report.results[3]!.diffs.length).toBeGreaterThan(0);
    expect(state.emails).toEqual([]); // never called
    expect(state.issues.get(1)).toMatchObject({ title: 'base', state: 'closed' }); // the setup issue was undone (closed)
    expect(report.cleanup).toEqual([]);
    expect(report.summary).toMatchObject({ verified: 3, compensated: 1, inconclusive: 1, gated: 1, failed: 0, total: 6 });
  });

  it('fails an undo that does not restore the state', async () => {
    const { verifyTools } = await import('../src/wrap/verify.js');
    const { call, plans } = await upstream(true);
    const report = await verifyTools({ call, plans, fixtures: { ...fixtures, steps: [fixtures.steps[1]!] } });
    expect(report.results[0]).toMatchObject({ tool: 'add_issue_labels', outcome: 'failed', diffs: [{ path: '$[0].labels[0]', before: undefined, after: 'p1' }] });
  });

  it('reports fixture problems as errors, not failures', async () => {
    const { verifyTools } = await import('../src/wrap/verify.js');
    const { call, plans } = await upstream();
    const r1 = await verifyTools({ call, plans, fixtures: { steps: [{ tool: 'star_repository', arguments: { repo: 'r' } }] } });
    expect(r1.results[0]).toMatchObject({ outcome: 'error', detail: expect.stringMatching(/no probe/) });
    const r2 = await verifyTools({ call, plans, fixtures: { ...fixtures, setup: [{ tool: 'create_issue', arguments: { repo: 'r' } }] } }); // no title
    expect(r2.results.every((r) => r.outcome === 'error' && /setup call 0 \(create_issue\)/.test(r.detail))).toBe(true);
  });
});

describe('undogen wrap --verify: review fixes', () => {
  async function upstream(tweak?: (name: string, args: Record<string, unknown>) => CallToolResult | undefined) {
    const { server, state } = createIssuesServer();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: 'verify', version: '1' });
    await client.connect(b);
    const call = async (name: string, args: Record<string, unknown>) => tweak?.(name, args) ?? ((await client.callTool({ name, arguments: args })) as CallToolResult);
    return { call, state };
  }
  const probe = { tool: 'list_issues', arguments: { repo: 'r' } };

  it('fails a compensating undo that changed nothing', async () => {
    const { verifyTools } = await import('../src/wrap/verify.js');
    // update_issue ignores state: closing the created issue does nothing.
    const { call } = await upstream((name, args) => (name === 'update_issue' && args.state ? { content: [{ type: 'text', text: '{}' }] } : undefined));
    const report = await verifyTools({ call, plans: planTools(issueTools as McpTool[]), fixtures: { probe, steps: [{ tool: 'create_issue', arguments: { repo: 'r', title: 'x' } }] } });
    expect(report.results[0]).toMatchObject({ outcome: 'failed', detail: expect.stringMatching(/^the undo changed nothing/) });
  });

  it('calls read-only steps and fails one that writes', async () => {
    const { verifyTools } = await import('../src/wrap/verify.js');
    const { call } = await upstream();
    const plans = planTools(issueTools as McpTool[], { add_issue_labels: { reversibility: 'no-side-effects' } }); // a wrong plan
    const fixtures = { probe, setup: [{ tool: 'create_issue', arguments: { repo: 'r', title: 'x' } }], steps: [{ tool: 'add_issue_labels', arguments: { repo: 'r', issue_number: '${setup.0.number}', labels: ['p1'] } }, { tool: 'list_issues', arguments: { repo: 'r' } }] };
    const report = await verifyTools({ call, plans, fixtures });
    expect(report.results.map((r) => r.outcome)).toEqual(['failed', 'verified']);
    expect(report.results[0]!.detail).toMatch(/planned as read-only, but it changed the state/);
  });

  it('gates by the filled arguments (unsafe flags) and reports a broken probe as an error', async () => {
    const { verifyTools } = await import('../src/wrap/verify.js');
    const { githubTools } = await import('./fixtures/github-mcp-tools.js');
    const calls: string[] = [];
    const call = async (name: string) => (calls.push(name), { content: [{ type: 'text' as const, text: '{}' }] });
    const step = { tool: 'sub_issue_write', arguments: { method: 'add', owner: 'o', repo: 'r', issue_number: 1, sub_issue_id: 2, replace_parent: true } };
    const r = await verifyTools({ call, plans: planTools(githubTools), fixtures: { probe: { tool: 'issue_read', arguments: { method: 'get_sub_issues', owner: 'o', repo: 'r', issue_number: 1 } }, steps: [step] } });
    expect(r.results[0]).toMatchObject({ outcome: 'gated', action: 'add', detail: expect.stringMatching(/replace_parent: true/) });
    expect(calls).toEqual([]);

    const { call: real } = await upstream();
    const broken = await verifyTools({ call: real, plans: planTools(issueTools as McpTool[]), fixtures: { probe: { tool: 'list_issue', arguments: {} }, steps: [{ tool: 'star_repository', arguments: { repo: 'r' } }] } });
    expect(broken.results[0]).toMatchObject({ outcome: 'error', detail: expect.stringMatching(/probe list_issue is not in the server's validated tool plans/) });
  });
});

describe('hardening fixes (wrap)', () => {
  const o = (props: string[], required = props) => ({ type: 'object' as const, properties: Object.fromEntries(props.map((p) => [p, {}])), required });
  const byTool = (tools: McpTool[], overrides?: Parameters<typeof planTools>[1]) => Object.fromEntries(planTools(tools, overrides).map((p) => [p.tool, p]));

  it('never classifies mutating or unknown leading verbs as read-only unless non-contradictory readOnlyHint or explicit override is set', () => {
    const mutating = [
      'write_query', 'sql_query', 'run_query', 'apply_diff', 'clear_list', 'reset_view', 'save_view',
      'overwrite_file', 'truncate_table', 'import_list', 'execute_query', 'list_clear', 'view_delete',
      'query_write', 'diff_apply', 'get_and_update_issue', 'read_and_write_file',
      'get_user_delete_account', 'read_file_reset_permissions', 'get_record_update',
    ];
    const plans = byTool(mutating.map((name) => ({ name, inputSchema: o(['id']) })));
    for (const name of mutating) {
      expect(plans[name]!.strategy, name).not.toBe('no-side-effects');
    }
    expect(plans.execute_query!.reversibility).toBe('irreversible');
    // Non-contradictory opaque name with readOnlyHint: true is trusted; contradictory write_query + readOnlyHint is gated unless overridden.
    expect(byTool([{ name: 'sql_query', inputSchema: o(['sql']), annotations: { readOnlyHint: true } }]).sql_query).toMatchObject({ strategy: 'no-side-effects' });
    expect(byTool([{ name: 'write_query', inputSchema: o(['sql']), annotations: { readOnlyHint: true } }]).write_query).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    expect(
      byTool(
        [{ name: 'write_query', inputSchema: o(['sql']), annotations: { readOnlyHint: true } }],
        { write_query: { reversibility: 'no-side-effects', reason: 'explicitly trusted read query' } },
      ).write_query,
    ).toMatchObject({ strategy: 'no-side-effects' });
  });

  it('keeps leading-read nouns and update_email from being misclassified as irreversible', () => {
    const reads = ['list_emails', 'get_charge', 'list_transfers', 'get_block', 'list_open_issues'];
    const plans = byTool([
      ...reads.map((name) => ({ name, inputSchema: o([]) })),
      { name: 'update_email', inputSchema: o(['id', 'subject']) },
      { name: 'get_email', inputSchema: o(['id']) },
      { name: 'create_and_send_email', inputSchema: o(['to', 'body']) },
    ]);
    for (const name of reads) {
      expect(plans[name], name).toMatchObject({ reversibility: 'reversible', strategy: 'no-side-effects' });
    }
    expect(plans.update_email).toMatchObject({ reversibility: 'reversible', strategy: 'restore-snapshot', snapshot: { tool: 'get_email' } });
    expect(byTool([{ name: 'update_email', inputSchema: o(['id', 'subject']) }]).update_email).toMatchObject({ reversibility: 'unknown' });
    expect(plans.create_and_send_email).toMatchObject({ reversibility: 'irreversible' });
  });

  it('resolves the show/hide collision by pairing show only when a matching hide exists', () => {
    const plans = byTool([
      { name: 'show_user', inputSchema: o(['id']) },
      { name: 'show_comment', inputSchema: o(['id']) },
      { name: 'hide_comment', inputSchema: o(['id']) },
    ]);
    expect(plans.show_user).toMatchObject({ strategy: 'no-side-effects' });
    expect(plans.show_comment).toMatchObject({ reversibility: 'reversible', strategy: 'paired-action', inverse: { tool: 'hide_comment' } });
    expect(plans.hide_comment).toMatchObject({ reversibility: 'reversible', strategy: 'paired-action', inverse: { tool: 'show_comment' } });
  });

  it('supports snapshot, check, and compensable in ToolOverrides so before.<path> works end-to-end', async () => {
    const { ToolSession, ToolConflictError } = await import('../src/wrap/session.js');
    const items = new Map<string, { id: string; title: string }>([['a', { id: 'a', title: 'before-title' }]]);
    const plans = planTools(
      [
        { name: 'fetch_doc', inputSchema: o(['id']) },
        { name: 'custom_op', inputSchema: o(['id', 'title']) },
        { name: 'revert_doc', inputSchema: o(['id', 'title']) },
      ],
      {
        custom_op: {
          inverse: 'revert_doc',
          snapshot: { tool: 'fetch_doc', arguments: { id: 'args.id' } },
          check: { tool: 'fetch_doc', arguments: { id: 'args.id' } },
          compensable: true,
          arguments: { id: 'args.id', title: 'before.title' },
        },
      },
    );
    expect(plans.find((p) => p.tool === 'custom_op')).toMatchObject({
      reversibility: 'compensable',
      strategy: 'declared',
      snapshot: { tool: 'fetch_doc', arguments: { id: { from: 'args', key: 'id' } } },
      check: { tool: 'fetch_doc', arguments: { id: { from: 'args', key: 'id' } } },
      inverse: { tool: 'revert_doc', arguments: { id: { from: 'args', key: 'id' }, title: { from: 'before', key: 'title' } } },
    });
    const session = await ToolSession.open({
      plans,
      call: async (name, args) => {
        const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
        if (name === 'fetch_doc') return ok(items.get(args.id as string));
        if (name === 'custom_op' || name === 'revert_doc') {
          items.set(args.id as string, { id: args.id as string, title: args.title as string });
          return ok(items.get(args.id as string));
        }
        return { isError: true, content: [] };
      },
    });
    const { entry } = await session.call('custom_op', { id: 'a', title: 'after-title' });
    expect(entry!.before).toEqual({ id: 'a', title: 'before-title' });
    expect(entry!.inverse).toEqual({ tool: 'revert_doc', arguments: { id: 'a', title: 'before-title' } });
    // check detects concurrent modifications before running the override inverse.
    items.set('a', { id: 'a', title: 'external-edit' });
    await expect(session.undo(entry!)).rejects.toBeInstanceOf(ToolConflictError);
    await session.undo(entry!, { force: true });
    expect(items.get('a')!.title).toBe('before-title');
  });

  it('deep-masks secret-looking keys (objects and arrays) in undogen_journal and elicitation prompts', async () => {
    const prompts: string[] = [];
    const { call, data } = await setup({ elicit: true, prompts });
    await call('send_email', {
      to: 'a@example.com',
      body: 'hi',
      credentials: { user: 'alice', pass: 'hunter2', nested: { code: '9999' } },
      tokens: ['tok_1', 'tok_2'],
    });
    expect(prompts[0]).not.toContain('alice');
    expect(prompts[0]).not.toContain('hunter2');
    expect(prompts[0]).not.toContain('9999');
    expect(prompts[0]).not.toContain('tok_1');
    expect(prompts[0]).not.toContain('tok_2');
    const entry = data(await call('undogen_journal')).entries[0];
    expect(entry.arguments).toEqual({
      to: 'a@example.com',
      body: 'hi',
      credentials: { user: '‹hidden›', pass: '‹hidden›', nested: { code: '‹hidden›' } },
      tokens: ['‹hidden›', '‹hidden›'],
    });

    // Also verify inverse arguments in undogen_journal are deep-masked.
    const { server: up } = createIssuesServer();
    const [u1, u2] = InMemoryTransport.createLinkedPair();
    await up.connect(u1);
    const upstream = new Client({ name: 'u', version: '1' });
    await upstream.connect(u2);
    const { server: wrap } = await createWrapServer({
      upstream,
      overrides: {
        star_repository: {
          inverse: 'unstar_repository',
          arguments: { repo: 'args.repo', credentials: { user: 'bob', pass: 's3cr3t' }, tokens: ['inv_tok'] },
        },
      },
    });
    const agent = new Client({ name: 'a', version: '1' });
    const [a1, a2] = InMemoryTransport.createLinkedPair();
    await wrap.connect(a1);
    await agent.connect(a2);
    await agent.callTool({ name: 'star_repository', arguments: { repo: 'r', api_key: 'sk_123' } });
    const j = JSON.parse((((await agent.callTool({ name: 'undogen_journal', arguments: {} })) as CallToolResult).content[0] as { text: string }).text);
    expect(j.entries[0].arguments).toEqual({ repo: 'r', api_key: '‹hidden›' });
    expect(j.entries[0].undo).not.toContain('bob');
    expect(j.entries[0].undo).not.toContain('s3cr3t');
    expect(j.entries[0].undo).not.toContain('inv_tok');
    expect(j.entries[0].undo).toContain('‹hidden›');
  });

  it('rejects --verify with --analyze and masks secret arguments in --undo output', async () => {
    const { runWrap, WrapUsageError } = await import('../src/wrap/cli.js');
    const { startIssuesHttpServer } = await import('./fixtures/issues-mcp-server.js');
    const http = await startIssuesHttpServer();
    try {
      await expect(runWrap({ verify: 'fixtures.json', analyze: true, url: http.url }, [])).rejects.toBeInstanceOf(WrapUsageError);
      const journal = join(dir, 'cli-undo-mask.jsonl');
      await new FileJournalStore<ToolEntry>(journal).save({
        kind: 'tool',
        seq: 1,
        session: 's1',
        at: new Date().toISOString(),
        tool: 'star_repository',
        arguments: { repo: 'r', token: 'top-secret' },
        reversibility: 'reversible',
        strategy: 'paired-action',
        inverse: {
          tool: 'unstar_repository',
          arguments: { repo: 'r', credentials: { user: 'alice', pass: 'pw123' }, tokens: ['t1'] },
        },
        status: 'active',
      });
      const lines: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => lines.push(args.join(' '));
      try {
        const code = await runWrap({ undo: true, seq: '1', journal, url: http.url }, []);
        expect(code).toBe(0);
      } finally {
        console.log = origLog;
      }
      const printed = lines.join('\n');
      expect(printed).not.toContain('alice');
      expect(printed).not.toContain('pw123');
      expect(printed).not.toContain('t1');
      expect(printed).toContain('‹hidden›');
    } finally {
      await http.close();
    }
  });

  it('does not execute or mark unknown when cancelled while awaiting elicitation', async () => {
    const journal = join(dir, 'wrap-cancel-elicit.jsonl');
    const { server: upstreamServer, state } = createIssuesServer();
    const [up1, up2] = InMemoryTransport.createLinkedPair();
    await upstreamServer.connect(up1);
    const upstream = new Client({ name: 'undogen', version: '1' });
    await upstream.connect(up2);
    const { server, session } = await createWrapServer({ upstream, store: new FileJournalStore<ToolEntry>(journal) });
    let elicitStarted!: () => void;
    let resolveElicit!: (v: { action: 'accept'; content: { approve: boolean } }) => void;
    const started = new Promise<void>((r) => (elicitStarted = r));
    const agent = new Client({ name: 'agent', version: '1' }, { capabilities: { elicitation: { form: {} } } });
    agent.setRequestHandler(ElicitRequestSchema, async () => {
      elicitStarted();
      return new Promise((r) => (resolveElicit = r));
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await agent.connect(b);

    const ac = new AbortController();
    const callPromise = agent.callTool({ name: 'send_email', arguments: { to: 'a@example.com', body: 'hi' } }, undefined, { signal: ac.signal });
    await started;
    ac.abort(new Error('client cancelled'));
    // Resolve approval late as accepted; it must still not execute upstream.
    resolveElicit({ action: 'accept', content: { approve: true } });
    await expect(callPromise).rejects.toThrow();
    await expect.poll(() => new FileJournalStore<ToolEntry>(journal).load()).toEqual([]);
    expect(state.emails).toEqual([]);
    expect(session.journal).toEqual([]);

    // Also verify a direct ToolSession abort while approve is pending voids (not unknown).
    const { ToolSession } = await import('../src/wrap/session.js');
    let upstreamCalls = 0;
    const s2 = await ToolSession.open({
      plans: planTools(issueTools as McpTool[]),
      store: new FileJournalStore<ToolEntry>(join(dir, 'session-cancel.jsonl')),
      call: async () => (upstreamCalls++, { content: [{ type: 'text', text: '{"sent":true}' }] }),
      approve: async () => new Promise<boolean>(() => undefined),
    });
    const ac2 = new AbortController();
    const p2 = s2.call('send_email', { to: 'b@example.com', body: 'hi' }, { signal: ac2.signal });
    await Promise.resolve();
    ac2.abort(new Error('cancelled while waiting'));
    await expect(p2).rejects.toThrow('cancelled while waiting');
    expect(upstreamCalls).toBe(0);
    expect(s2.journal).toEqual([]);
    expect(await new FileJournalStore<ToolEntry>(join(dir, 'session-cancel.jsonl')).load()).toEqual([]);
  });

  it('merges external updates to the same session and re-resolves entries in undo() and undoAll()', async () => {
    const journal = join(dir, 'wrap-ext-undo.jsonl');
    const one = await setup({ journal });
    await one.call('star_repository', { repo: 'r1' });
    await one.call('star_repository', { repo: 'r2' });
    const staleEntry1 = one.session.journal[0]!;
    expect(staleEntry1.status).toBe('active');

    // Simulate an external `undogen wrap --undo --seq 1` updating entry #1 (same session id).
    const external = await setup({ journal });
    await external.session.undo(1);
    expect(external.session.journal[0]!.status).toBe('undone');

    // Calling undo() with the stale caller reference must re-resolve by seq and refuse double-undo.
    await expect(one.session.undo(staleEntry1)).rejects.toThrow(/already undone/);
    expect(one.session.journal[0]!.status).toBe('undone');

    // External undo of #2, then undoAll() on `one` must refresh and do nothing (no double-undo).
    await external.session.undo(2);
    const { undone, failed } = await one.session.undoAll();
    expect(undone).toEqual([]);
    expect(failed).toEqual([]);
    expect(one.data(await one.call('undogen_journal')).entries.map((e: { status: string }) => e.status)).toEqual(['undone', 'undone']);
  });

  it('checks post-undo state strictly for compensable tools (recreate and close-created)', async () => {
    const { verifyTools } = await import('../src/wrap/verify.js');
    const makeApi = (opts: { dropBody?: boolean; cascadeDelete?: boolean; dropExistingOnClose?: boolean; corruptTitleOnClose?: boolean; ignoreCloseState?: boolean }) => {
      const issues = new Map<number, Record<string, unknown>>([
        [1, { number: 1, title: 'base', body: 'keep-me', state: 'open', labels: ['bug'] }],
        [2, { number: 2, title: 'other', body: 'other-body', state: 'open', labels: [] }],
      ]);
      const comments = new Map<number, Record<string, unknown>>([[10, { id: 10, issue_number: 1, body: 'c1' }]]);
      let next = 3;
      const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
      const call = async (name: string, a: Record<string, unknown>) => {
        if (name === 'list_issues') return ok([...issues.values()]);
        if (name === 'list_comments') return ok([...comments.values()]);
        if (name === 'get_issue') return issues.has(a.issue_number as number) ? ok(issues.get(a.issue_number as number)) : { isError: true, content: [] };
        if (name === 'delete_issue') {
          issues.delete(a.issue_number as number);
          if (opts.cascadeDelete) comments.delete(10);
          return ok({});
        }
        if (name === 'create_issue') {
          const item = { number: next++, title: a.title, body: opts.dropBody ? '' : (a.body ?? ''), state: 'open', labels: a.labels ?? [] };
          issues.set(item.number, item);
          return ok(item);
        }
        if (name === 'update_issue') {
          const item = issues.get(a.issue_number as number);
          if (!item) return { isError: true, content: [] };
          if (a.state !== undefined) {
            if (!opts.ignoreCloseState) item.state = a.state;
            if (opts.dropExistingOnClose) issues.delete(1);
            if (opts.corruptTitleOnClose) item.title = 'corrupted';
          }
          return ok(item);
        }
        return { isError: true, content: [] };
      };
      return call;
    };
    const recreatePlans = planTools([
      { name: 'list_issues', inputSchema: o(['repo']) },
      { name: 'list_comments', inputSchema: o(['repo']) },
      { name: 'get_issue', inputSchema: o(['repo', 'issue_number']) },
      { name: 'create_issue', inputSchema: o(['repo', 'title', 'body', 'labels'], ['repo', 'title']) },
      { name: 'delete_issue', inputSchema: o(['repo', 'issue_number']) },
    ]);
    const probes = [{ tool: 'list_issues', arguments: { repo: 'r' } }, { tool: 'list_comments', arguments: { repo: 'r' } }];
    const delStep = { tool: 'delete_issue', arguments: { repo: 'r', issue_number: 1 } };

    // Valid recreate (only id changed: 1 -> 3) -> compensated.
    const good = await verifyTools({ call: makeApi({}), plans: recreatePlans, fixtures: { probe: probes, steps: [delStep] } });
    expect(good.results[0]).toMatchObject({ outcome: 'compensated', strategy: 'recreate-from-snapshot' });
    // Dropped body field -> failed.
    const dropped = await verifyTools({ call: makeApi({ dropBody: true }), plans: recreatePlans, fixtures: { probe: probes, steps: [delStep] } });
    expect(dropped.results[0]).toMatchObject({ outcome: 'failed', strategy: 'recreate-from-snapshot' });
    expect(dropped.results[0]!.diffs.some((d) => d.path.endsWith('.body'))).toBe(true);
    // Cascading delete of comment -> failed.
    const cascaded = await verifyTools({ call: makeApi({ cascadeDelete: true }), plans: recreatePlans, fixtures: { probe: probes, steps: [delStep] } });
    expect(cascaded.results[0]).toMatchObject({ outcome: 'failed', strategy: 'recreate-from-snapshot' });
    expect(cascaded.results[0]!.diffs.some((d) => d.resource.includes('list_comments'))).toBe(true);

    // Close-created checks: dropping an existing issue or corrupting a non-status field on the created issue fails.
    const closePlans = planTools(issueTools as McpTool[]);
    const createStep = { tool: 'create_issue', arguments: { repo: 'r', title: 'new', body: 'b' } };
    const dropExisting = await verifyTools({ call: makeApi({ dropExistingOnClose: true }), plans: closePlans, fixtures: { probe: probes[0], steps: [createStep] } });
    expect(dropExisting.results[0]).toMatchObject({ outcome: 'failed', strategy: 'close-created' });
    const corruptTitle = await verifyTools({ call: makeApi({ corruptTitleOnClose: true }), plans: closePlans, fixtures: { probe: probes[0], steps: [createStep] } });
    expect(corruptTitle.results[0]).toMatchObject({ outcome: 'failed', strategy: 'close-created' });
  });

  it('keeps singular noun-ending read tools read-only, honors override.reversibility=irreversible, and gates unmappable show_*', () => {
    const singularReads = [
      'list_email', 'validate_email', 'search_charge', 'list_transfer', 'list_refund',
      'list_post', 'view_post', 'list_run', 'validate_patch', 'download_archive',
    ];
    const plans = byTool(singularReads.map((name) => ({ name, inputSchema: o(['id']) })));
    for (const name of singularReads) {
      expect(plans[name], name).toMatchObject({ reversibility: 'reversible', strategy: 'no-side-effects' });
    }
    const overridden = byTool([{ name: 'danger_op', inputSchema: o(['id']) }], {
      danger_op: { reversibility: 'irreversible', inverse: 'undo_danger_op', reason: 'cannot undo' },
    });
    expect(overridden.danger_op).toMatchObject({ reversibility: 'irreversible', strategy: 'none' });
    const unmappableShow = byTool([
      { name: 'show_comment', inputSchema: o(['id']) },
      { name: 'hide_comment', inputSchema: o(['id', 'reason']) },
    ]);
    expect(unmappableShow.show_comment).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
  });

  it('fails compensable verify when parent IDs drift or inverse literal fields are dropped/wrong', async () => {
    const { verifyTools } = await import('../src/wrap/verify.js');
    const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });

    // Parent ID (issue_id) on delete_comment must NOT be stripped by idKeysFor.
    const comments = new Map<number, Record<string, unknown>>([[10, { id: 10, issue_id: 1, body: 'hi' }]]);
    let nextId = 11;
    const commentPlans = planTools([
      { name: 'list_comments', inputSchema: o(['repo']) },
      { name: 'get_comment', inputSchema: o(['repo', 'issue_id', 'comment_id']) },
      { name: 'create_comment', inputSchema: o(['repo', 'issue_id', 'body']) },
      { name: 'delete_comment', inputSchema: o(['repo', 'issue_id', 'comment_id']) },
    ]);
    const wrongParent = await verifyTools({
      plans: commentPlans,
      fixtures: { probe: { tool: 'list_comments', arguments: { repo: 'r' } }, steps: [{ tool: 'delete_comment', arguments: { repo: 'r', issue_id: 1, comment_id: 10 } }] },
      call: async (name, a) => {
        if (name === 'list_comments') return ok([...comments.values()]);
        if (name === 'get_comment') return comments.has(a.comment_id as number) ? ok(comments.get(a.comment_id as number)) : { isError: true, content: [] };
        if (name === 'delete_comment') return (comments.delete(a.comment_id as number), ok({}));
        if (name === 'create_comment') {
          const item = { id: nextId++, issue_id: 999, body: a.body }; // corrupted parent id
          comments.set(item.id, item);
          return ok(item);
        }
        return { isError: true, content: [] };
      },
    });
    expect(wrongParent.results[0]).toMatchObject({ outcome: 'failed', strategy: 'recreate-from-snapshot' });
    expect(wrongParent.results[0]!.diffs.some((d) => d.path.endsWith('.issue_id'))).toBe(true);

    // Array probe: dropping literal `state` from created item fails close-created check.
    const closePlans = planTools(issueTools as McpTool[]);
    const listIssues = new Map<number, Record<string, unknown>>();
    let nextIssue = 1;
    const droppedState = await verifyTools({
      plans: closePlans,
      fixtures: { probe: { tool: 'list_issues', arguments: { repo: 'r' } }, steps: [{ tool: 'create_issue', arguments: { repo: 'r', title: 'new' } }] },
      call: async (name, a) => {
        if (name === 'list_issues') return ok([...listIssues.values()]);
        if (name === 'get_issue') return listIssues.has(a.issue_number as number) ? ok(listIssues.get(a.issue_number as number)) : { isError: true, content: [] };
        if (name === 'create_issue') {
          const item = { number: nextIssue++, title: a.title, state: 'open' };
          listIssues.set(item.number, item);
          return ok(item);
        }
        if (name === 'update_issue') {
          const item = listIssues.get(a.issue_number as number)!;
          delete item.state;
          return ok(item);
        }
        return { isError: true, content: [] };
      },
    });
    expect(droppedState.results[0]).toMatchObject({ outcome: 'failed', strategy: 'close-created' });
    expect(droppedState.results[0]!.diffs.some((d) => d.path.endsWith('.state'))).toBe(true);

    // Single-object probe: setting wrong literal value (`deleted` instead of `closed`) fails close-created check.
    let singleObj: Record<string, unknown> = { count: 0, state: 'open' };
    const wrongSingleLiteral = await verifyTools({
      plans: closePlans,
      fixtures: { probe: { tool: 'get_issue', arguments: { repo: 'r', issue_number: 1 } }, steps: [{ tool: 'create_issue', arguments: { repo: 'r', title: 'new' } }] },
      call: async (name) => {
        if (name === 'get_issue') return ok({ ...singleObj });
        if (name === 'create_issue') return ((singleObj = { count: 1, state: 'open' }), ok({ number: 1, title: 'new', state: 'open' }));
        if (name === 'update_issue') return ((singleObj = { count: 1, state: 'deleted' }), ok({ number: 1, title: 'new', state: 'deleted' }));
        return { isError: true, content: [] };
      },
    });
    expect(wrongSingleLiteral.results[0]).toMatchObject({ outcome: 'failed', strategy: 'close-created' });
    expect(wrongSingleLiteral.results[0]!.diffs.some((d) => d.path === '$.state')).toBe(true);
  });

  it('guards in-flight undo() against concurrent refresh() and double-undo', async () => {
    const { ToolSession, ToolUndoError } = await import('../src/wrap/session.js');
    const journal = join(dir, 'wrap-concurrent-undo.jsonl');
    const store = new FileJournalStore<ToolEntry>(journal);
    let inverseCalls = 0;
    let inverseStarted!: () => void;
    let releaseInverse!: () => void;
    const started = new Promise<void>((r) => (inverseStarted = r));
    const release = new Promise<void>((r) => (releaseInverse = r));
    const session = await ToolSession.open({
      plans: planTools(issueTools as McpTool[]),
      store,
      call: async (name) => {
        if (name === 'unstar_repository') {
          inverseCalls++;
          inverseStarted();
          await release;
        }
        return { content: [{ type: 'text', text: '{"ok":true}' }] };
      },
    });
    await session.call('star_repository', { repo: 'r' });
    const first = session.undo(1);
    await started;
    await session.refresh();
    await expect(session.undo(1)).rejects.toBeInstanceOf(ToolUndoError);
    releaseInverse();
    await first;
    expect(inverseCalls).toBe(1);
    expect(session.journal[0]!.status).toBe('undone');
  });

  it('handles circular references and toJSON() values in redactSecrets', async () => {
    const { redactSecrets } = await import('../src/wrap/server.js');
    const when = new Date('2026-01-01T00:00:00.000Z');
    const cyclic: Record<string, unknown> = { ok: 1, when, token: when };
    cyclic.self = cyclic;
    const secretCyclic: Record<string, unknown> = { user: 'alice' };
    secretCyclic.self = secretCyclic;
    cyclic.credentials = secretCyclic;
    expect(redactSecrets(cyclic)).toEqual({
      ok: 1,
      when: '2026-01-01T00:00:00.000Z',
      token: '‹hidden›',
      self: '[Circular]',
      credentials: { user: '‹hidden›', self: '‹circular›' },
    });
    // L3: unhidden custom object whose toJSON() yields secret keys is still redacted!
    const custom = { toJSON: () => ({ ok: true, api_key: 'sk_live_secret' }) };
    expect(redactSecrets(custom)).toEqual({ ok: true, api_key: '‹hidden›' });
  });

  it('C5+H10+H11: never picks mutating show_* or destructive tools as snapshots, gates mid-name writes, and validates overrides', async () => {
    // C5: show_comment paired with hide_comment MUST NOT become snapshot/noop getter of hide_comment!
    const pairTools: McpTool[] = [
      { name: 'show_comment', inputSchema: o(['id']) },
      { name: 'hide_comment', inputSchema: o(['id']) },
    ];
    const pairPlans = planTools(pairTools);
    const hidePlan = pairPlans.find((p) => p.tool === 'hide_comment')!;
    expect(hidePlan.snapshot).toBeUndefined();
    const called: string[] = [];
    const { ToolSession } = await import('../src/wrap/session.js');
    const s = await ToolSession.open({
      plans: pairPlans,
      call: async (name) => (called.push(name), { content: [{ type: 'text', text: '{"ok":true}' }] }),
    });
    await s.call('hide_comment', { id: 'c1' });
    expect(called).toEqual(['hide_comment']); // zero automatic show_comment calls!

    // C5: destructiveHint getter is never selected as snapshot
    const destPlans = byTool([
      { name: 'get_item', inputSchema: o(['id']), annotations: { destructiveHint: true } },
      { name: 'update_item', inputSchema: o(['id', 'title']) },
    ]);
    expect(destPlans.update_item!.snapshot).toBeUndefined();
    expect(destPlans.update_item!.reversibility).toBe('unknown');

    // C5: verifyTools refuses mutating tool as probe without calling it
    const { verifyTools } = await import('../src/wrap/verify.js');
    const probeCalls: string[] = [];
    const probeRep = await verifyTools({
      plans: planTools(issueTools as McpTool[]),
      call: async (name) => (probeCalls.push(name), { content: [{ type: 'text', text: '{}' }] }),
      fixtures: { probe: { tool: 'send_email', arguments: { to: 'a@b.com', body: 'hi' } }, steps: [{ tool: 'star_repository', arguments: { repo: 'r' } }] },
    });
    expect(probeRep.results[0]!.outcome).toBe('error');
    expect(probeRep.results[0]!.detail).toMatch(/not read-only/);
    expect(probeCalls).toEqual([]);

    // H10: mid-name / compound writes after leading read words are gated (NOT no-side-effects)
    const compoundWrites = ['list_add_item', 'list_delete_item', 'query_update_record', 'get_then_send_email', 'read_delete_file'];
    const compPlans = byTool(compoundWrites.map((name) => ({ name, inputSchema: o(['id']) })));
    for (const name of compoundWrites) {
      expect(compPlans[name]!.strategy, name).not.toBe('no-side-effects');
    }
    expect(compPlans.get_then_send_email!.reversibility).toBe('irreversible');

    // H11: invalid overrides cannot suppress approval without a valid inverse/snapshot
    const ovTools: McpTool[] = [
      { name: 'send_email', inputSchema: o(['to']) },
      { name: 'update_page', inputSchema: o(['id', 'title']) },
      { name: 'delete_page', inputSchema: o(['id']) },
      { name: 'get_page', inputSchema: o(['id']) },
    ];
    const badNoInv = byTool(ovTools, { send_email: { reversibility: 'reversible' } });
    expect(badNoInv.send_email).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    const badNoSnap = byTool(ovTools, { update_page: { inverse: 'update_page', arguments: { id: 'args.id', title: 'before.title' } } });
    expect(badNoSnap.update_page).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    const badMutSnap = byTool(ovTools, { update_page: { inverse: 'update_page', snapshot: { tool: 'delete_page', arguments: { id: 'args.id' } }, arguments: { id: 'args.id', title: 'before.title' } } });
    expect(badMutSnap.update_page).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    expect(badMutSnap.update_page!.snapshot).toBeUndefined();
    const badMissingArg = byTool(ovTools, { send_email: { inverse: 'delete_page', arguments: {} } });
    expect(badMissingArg.send_email).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
  });

  it('C1+H1+H12+M2+M8+M9+M10: wrap dry-run rejection, cross-session undo claim, preview redaction, late-check race, nested id verify, close-state & malformed selectors', async () => {
    const { runWrap, WrapUsageError } = await import('../src/wrap/cli.js');
    // C1: wrap --dry-run rejects BEFORE connecting to upstream!
    await expect(runWrap({ undo: true, all: true, dryRun: true, journal: join(dir, 'none.jsonl'), url: 'http://127.0.0.1:1' }, [])).rejects.toBeInstanceOf(WrapUsageError);

    // M10 + H12: malformed selectors rejected (not coerced to full rollback) and preview redacts literal secrets
    const { server: up } = createIssuesServer();
    const [u1, u2] = InMemoryTransport.createLinkedPair();
    await up.connect(u1);
    const upstream = new Client({ name: 'u', version: '1' });
    await upstream.connect(u2);
    const { server: wrap } = await createWrapServer({
      upstream,
      overrides: {
        star_repository: { inverse: 'unstar_repository', arguments: { repo: 'args.repo', api_key: 'sk_preview_secret' } },
      },
    });
    const agent = new Client({ name: 'a', version: '1' });
    const [a1, a2] = InMemoryTransport.createLinkedPair();
    await wrap.connect(a1);
    await agent.connect(a2);
    const prev = JSON.parse((((await agent.callTool({ name: 'undogen_preview', arguments: { tool: 'star_repository' } })) as CallToolResult).content[0] as { text: string }).text);
    expect(prev.undoWith.api_key).toBe('‹hidden›');

    await agent.callTool({ name: 'star_repository', arguments: { repo: 'r1' } });
    const badTo = (await agent.callTool({ name: 'undogen_undo_all', arguments: { to: 'not-a-number' as unknown as number } })) as CallToolResult;
    expect(badTo.isError).toBe(true);
    const badSeq = (await agent.callTool({ name: 'undogen_undo', arguments: { seq: 0 } })) as CallToolResult;
    expect(badSeq.isError).toBe(true);
    const jAfter = JSON.parse((((await agent.callTool({ name: 'undogen_journal', arguments: {} })) as CallToolResult).content[0] as { text: string }).text);
    expect(jAfter.entries[0].status).toBe('active'); // NOT rolled back by malformed selector!

    // H1 + M2: cross-session double-undo claim + late post-write check never resurrects an external undo
    const { ToolSession } = await import('../src/wrap/session.js');
    const jRace = join(dir, 'wrap-m2-h1.jsonl');
    let checkStarted!: () => void;
    let releaseCheck!: () => void;
    const checkIn = new Promise<void>((r) => (checkStarted = r));
    const checkHold = new Promise<void>((r) => (releaseCheck = r));
    let getCount = 0;
    const s1 = await ToolSession.open({
      plans: planTools(issueTools as McpTool[]),
      store: new FileJournalStore<ToolEntry>(jRace),
      call: async (name) => {
        if (name === 'get_issue') {
          getCount++;
          if (getCount === 2) {
            checkStarted();
            await checkHold;
          }
          return { content: [{ type: 'text', text: JSON.stringify({ number: 1, title: getCount === 1 ? 'old' : 'new' }) }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify({ number: 1, title: 'new' }) }] };
      },
    });
    const callP = s1.call('update_issue', { repo: 'r', issue_number: 1, title: 'new' });
    await checkIn;
    // External session undoes #1 while s1's post-write check is still in flight!
    const s2 = await ToolSession.open({
      plans: planTools(issueTools as McpTool[]),
      store: new FileJournalStore<ToolEntry>(jRace),
      call: async () => ({ content: [{ type: 'text', text: JSON.stringify({ number: 1, title: 'old' }) }] }),
    });
    await s2.undo(1, { force: true });
    releaseCheck();
    await callP;
    const loaded = await new FileJournalStore<ToolEntry>(jRace).load();
    expect(loaded[0]!.status).toBe('undone'); // late check did NOT resurrect entry as active!

    // M8 + M9: recreate catches nested owner.id corruption; close-created without literal rejects bogus open->pending transition & accepts dispatch control args
    const { verifyTools } = await import('../src/wrap/verify.js');
    const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
    let items: Array<Record<string, unknown>> = [{ id: 1, title: 't', owner: { id: 100 }, tags: ['a', 'b'] }];
    let nextId = 2;
    const m8Plans = planTools([
      { name: 'list_items', inputSchema: o([]) },
      { name: 'get_item', inputSchema: o(['id']) },
      { name: 'create_item', inputSchema: o(['title']) },
      { name: 'delete_item', inputSchema: o(['id']) },
    ]);
    const nestedIdDrift = await verifyTools({
      plans: m8Plans,
      fixtures: { probe: { tool: 'list_items', arguments: {} }, steps: [{ tool: 'delete_item', arguments: { id: 1 } }] },
      call: async (name, a) => {
        if (name === 'list_items') return ok(items);
        if (name === 'get_item') return ok(items.find((x) => x.id === a.id));
        if (name === 'delete_item') return ((items = items.filter((x) => x.id !== a.id)), ok({}));
        if (name === 'create_item') {
          const created = { id: nextId++, title: a.title, owner: { id: 999 }, tags: ['a', 'b'] }; // nested owner.id corrupted!
          items.push(created);
          return ok(created);
        }
        return { isError: true, content: [] };
      },
    });
    expect(nestedIdDrift.results[0]!.outcome).toBe('failed');

    // M9: close_ticket with NO literal state arg fails when state changes open -> pending (not closed)
    let tickets: Array<Record<string, unknown>> = [];
    let nextTicket = 1;
    const m9Plans = planTools([
      { name: 'list_tickets', inputSchema: o([]) },
      { name: 'create_ticket', inputSchema: o(['title']) },
      { name: 'close_ticket', inputSchema: o(['id']) },
    ]);
    const bogusClose = await verifyTools({
      plans: m9Plans,
      fixtures: { probe: { tool: 'list_tickets', arguments: {} }, steps: [{ tool: 'create_ticket', arguments: { title: 't' } }] },
      call: async (name, a) => {
        if (name === 'list_tickets') return ok(tickets);
        if (name === 'create_ticket') {
          const t = { id: nextTicket++, title: a.title, state: 'open' };
          tickets.push(t);
          return ok(t);
        }
        if (name === 'close_ticket') {
          const t = tickets.find((x) => x.id === a.id)!;
          t.state = 'pending'; // NOT closed!
          return ok(t);
        }
        return { isError: true, content: [] };
      },
    });
    expect(bogusClose.results[0]!.outcome).toBe('failed');
  });

  it('P0-2+P0-4 (CR-2+CR-3 wrap): stale undo claim refused, operator forward resolution survives late outcomes, and unified registry blocks resolve', async () => {
    const { ToolSession } = await import('../src/wrap/session.js');
    const plans = planTools(issueTools as McpTool[]);
    const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });

    // 1. Stale wrap undo owner cannot overwrite replacement claim
    const pUndo = join(dir, 'wrap-cr2-undo.jsonl');
    const w = await ToolSession.open({ plans, store: new FileJournalStore<ToolEntry>(pUndo), call: async () => ok({ ok: true }) });
    await w.call('star_repository', { repo: 'r1' });
    let aIn!: () => void;
    let aRel!: () => void;
    const pAIn = new Promise<void>((r) => (aIn = r));
    const pAHold = new Promise<void>((r) => (aRel = r));
    let bIn!: () => void;
    let bRel!: () => void;
    const pBIn = new Promise<void>((r) => (bIn = r));
    const pBHold = new Promise<void>((r) => (bRel = r));

    const sA = await ToolSession.open({
      plans,
      store: new FileJournalStore<ToolEntry>(pUndo),
      call: async () => { aIn(); await pAHold; return ok({ ok: true }); },
    });
    const sB = await ToolSession.open({
      plans,
      store: new FileJournalStore<ToolEntry>(pUndo),
      call: async () => { bIn(); await pBHold; return ok({ ok: true }); },
    });
    const undoA = sA.undo(1);
    await pAIn;
    // Unified live-attempt registry: resolve() refuses live wrap undo unless force: true!
    await expect(new FileJournalStore<ToolEntry>(pUndo).resolve(1, 'confirmed')).rejects.toThrow(/currently being undone/);
    await new FileJournalStore<ToolEntry>(pUndo).resolve(1, 'confirmed', { force: true });
    const undoB = sB.undo(1);
    await pBIn;
    const claimB = (await new FileJournalStore<ToolEntry>(pUndo).load())[0]!.undoClaim!.attemptId;
    aRel();
    await expect(undoA).rejects.toThrow(/lost claim ownership|superseded/i);
    expect((await new FileJournalStore<ToolEntry>(pUndo).load())[0]!.undoClaim?.attemptId).toBe(claimB);
    bRel();
    await undoB;
    expect((await new FileJournalStore<ToolEntry>(pUndo).load())[0]!.status).toBe('undone');

    // 2. Unified registry blocks resolve on live wrap pending call + forced resolution survives late success/error/exception
    for (const resAs of ['void', 'confirmed', 'undone'] as const) {
      for (const delivery of ['success', 'error', 'throw'] as const) {
        const pFwd = join(dir, `wrap-cr3-${resAs}-${delivery}.jsonl`);
        let sentIn!: () => void;
        let sentRel!: () => void;
        const pSentIn = new Promise<void>((r) => (sentIn = r));
        const pSentHold = new Promise<void>((r) => (sentRel = r));
        const sFwd = await ToolSession.open({
          plans,
          store: new FileJournalStore<ToolEntry>(pFwd),
          approve: async () => true,
          call: async () => {
            sentIn();
            await pSentHold;
            if (delivery === 'success') return ok({ sent: true });
            if (delivery === 'error') return { isError: true, content: [{ type: 'text', text: 'failed' }] };
            throw new Error('transport dropped');
          },
        });
        const callP = sFwd.call('send_email', { to: 'a@b.com', body: 'hi' });
        await pSentIn;
        await expect(new FileJournalStore<ToolEntry>(pFwd).resolve(1, resAs)).rejects.toThrow(/currently in progress/);
        await new FileJournalStore<ToolEntry>(pFwd).resolve(1, resAs, { force: true });
        sentRel();
        if (delivery === 'throw') await expect(callP).rejects.toThrow();
        else await callP;
        const loaded = await new FileJournalStore<ToolEntry>(pFwd).load();
        if (resAs === 'void') {
          expect(loaded).toEqual([]);
        } else {
          expect(loaded).toHaveLength(1);
          expect(loaded[0]!.resolution?.as).toBe(resAs);
          expect(loaded[0]!.status).toBe(resAs === 'undone' ? 'undone' : 'active');
        }
      }
    }
  });

  it('P0-5+P0-6 (CR-4+CR-5+HI-8 wrap): rejects malformed/unknown selectors, unknown probes, deep compound writes, contradictory hints, and invalid overrides', async () => {
    // P0-5: unknown keys, null, and non-safe ints rejected on wrap MCP undo tools with zero rollbacks
    const { call, data } = await setup();
    await call('star_repository', { repo: 'r-sel' });
    for (const bad of [
      ['undogen_undo', { seq: null }],
      ['undogen_undo', { seq: 9007199254740992 }],
      ['undogen_undo', { checkpoint: 1 }],
      ['undogen_undo_all', { to: null }],
      ['undogen_undo_all', { to: 9007199254740992 }],
      ['undogen_undo_all', { checkpoint: 1 }],
    ] as const) {
      const res = await call(bad[0], bad[1] as Record<string, unknown>);
      expect(res.isError, JSON.stringify(bad)).toBe(true);
    }
    expect(data(await call('undogen_journal', {})).entries[0].status).toBe('active');

    // P0-6a: unknown but callable verification probe MUST NOT be called!
    const { verifyTools } = await import('../src/wrap/verify.js');
    const probeCalls: string[] = [];
    const unknownProbe = await verifyTools({
      plans: planTools(issueTools as McpTool[]),
      call: async (name) => (probeCalls.push(name), { content: [{ type: 'text', text: '{}' }] }),
      fixtures: { probe: { tool: 'mystery_probe_not_in_plans', arguments: {} }, steps: [{ tool: 'star_repository', arguments: { repo: 'r' } }] },
    });
    expect(unknownProbe.results[0]!.outcome).toBe('error');
    expect(probeCalls).toEqual([]);

    // P0-6b: deeper compound writes & contradictory readOnlyHint: true MUST be gated (zero upstream calls!)
    const deepTools: McpTool[] = [
      { name: 'get_user_delete_account', inputSchema: o(['id']) },
      { name: 'read_file_reset_permissions', inputSchema: o(['path']) },
      { name: 'get_record_update', inputSchema: o(['id']) },
      { name: 'write_query', inputSchema: o(['sql']), annotations: { readOnlyHint: true } },
      { name: 'get_secret', inputSchema: o(['id']), annotations: { readOnlyHint: true, destructiveHint: true } },
    ];
    const deepPlans = planTools(deepTools);
    for (const p of deepPlans) {
      expect(p.strategy, p.tool).not.toBe('no-side-effects');
    }
    const { ToolSession } = await import('../src/wrap/session.js');
    let deepCalled = 0;
    const deepSess = await ToolSession.open({
      plans: deepPlans,
      call: async () => (deepCalled++, { content: [{ type: 'text', text: '{}' }] }),
    });
    for (const t of deepTools) {
      await expect(deepSess.call(t.name, { id: '1', path: '/a', sql: 'DROP TABLE x' })).rejects.toThrow();
    }
    expect(deepCalled).toBe(0);

    // P0-6c (HI-8): invalid overrides (nonexistent source arg, optional->required, bare multi-action dispatch, conflicting dispatch literal)
    const dispatchTools: McpTool[] = [
      { name: 'send_email', inputSchema: { type: 'object', properties: { to: { type: 'string' }, opt_id: { type: 'string' } }, required: ['to'] } },
      { name: 'delete_page', inputSchema: o(['id']) },
      {
        name: 'manage_item',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['create', 'delete'] },
            id: { type: 'string' },
          },
          required: ['action', 'id'],
        },
      },
    ];
    const p1 = byTool(dispatchTools, { send_email: { inverse: 'delete_page', arguments: { id: 'args.nonexistent' } } });
    expect(p1.send_email).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    const p2 = byTool(dispatchTools, { send_email: { inverse: 'delete_page', arguments: { id: 'args.opt_id' } } });
    expect(p2.send_email).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    const p3 = byTool(dispatchTools, { send_email: { inverse: 'manage_item', arguments: { id: 'args.to' } } });
    expect(p3.send_email).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    const p4 = byTool(dispatchTools, { send_email: { inverse: 'manage_item#delete', arguments: { id: 'args.to', action: 'create' } } });
    expect(p4.send_email).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    expect(p4.send_email!.reasons.join(' ')).toMatch(/conflicts with override argument/);

    // P3-C4: expanded compound tail/medial write verbs are gated, while legitimate noun-bearing reads stay read-only
    const compoundReadWrite = byTool([
      { name: 'get_user_grant_access', inputSchema: o(['id']) },
      { name: 'read_project_deploy', inputSchema: o(['id']) },
      { name: 'get_file_set_permissions', inputSchema: o(['id']) },
      { name: 'list_commits', inputSchema: o([]) },
      { name: 'get_commit_status', inputSchema: o(['sha']) },
      { name: 'get_permission_set', inputSchema: o(['id']) },
      { name: 'list_runs', inputSchema: o([]) },
    ]);
    expect(compoundReadWrite.get_user_grant_access).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    expect(compoundReadWrite.read_project_deploy).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    expect(compoundReadWrite.get_file_set_permissions).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    expect(compoundReadWrite.list_commits).toMatchObject({ strategy: 'no-side-effects' });
    expect(compoundReadWrite.get_commit_status).toMatchObject({ strategy: 'no-side-effects' });
    expect(compoundReadWrite.get_permission_set).toMatchObject({ strategy: 'no-side-effects' });
    expect(compoundReadWrite.list_runs).toMatchObject({ strategy: 'no-side-effects' });

    // P3-C4: nominally read-only tool with unsafe boolean flag (overwrite: true) is refused in ToolSession.call AND verifyTools probes!
    const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
    const unsafeReadTools: McpTool[] = [
      {
        name: 'get_cache',
        inputSchema: { type: 'object', properties: { key: { type: 'string' }, overwrite: { type: 'boolean' } }, required: ['key'] },
      },
      { name: 'star_repo', inputSchema: o(['repo']) },
      { name: 'unstar_repo', inputSchema: o(['repo']) },
    ];
    let unsafeProbeCalls = 0;
    const unsafePlans = planTools(unsafeReadTools);
    const unsafeSess = await ToolSession.open({
      plans: unsafePlans,
      approve: async () => false,
      call: async () => {
        unsafeProbeCalls++;
        return ok({ ok: true });
      },
    });
    await expect(unsafeSess.call('get_cache', { key: 'k', overwrite: true })).rejects.toThrow();
    expect(unsafeProbeCalls).toBe(0);
    const unsafeVerify = await verifyTools({
      plans: unsafePlans,
      fixtures: {
        probe: { tool: 'get_cache', arguments: { key: 'k', overwrite: true } },
        steps: [{ tool: 'star_repo', arguments: { repo: 'r' } }],
      },
      call: async () => {
        unsafeProbeCalls++;
        return ok({ ok: true });
      },
    });
    expect(unsafeVerify.results[0]!.outcome).toBe('error');
    expect(unsafeVerify.results[0]!.detail).toMatch(/overwrite/);
    expect(unsafeProbeCalls).toBe(0);

    // P3-H5: result.* and before.* schema/phase validation + pre-transmission snapshot value gating
    const schemaOvTools: McpTool[] = [
      {
        name: 'send_email',
        inputSchema: o(['to']),
        outputSchema: { type: 'object', properties: { message_id: { type: 'string' }, optional_tag: { type: 'string' } }, required: ['message_id'] },
      },
      {
        name: 'get_record',
        inputSchema: o(['id']),
        outputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
      },
      { name: 'get_untyped', inputSchema: o(['id']) },
      { name: 'update_record', inputSchema: o(['id']) },
      { name: 'delete_record', inputSchema: o(['id']) },
      { name: 'restore_record', inputSchema: o(['id', 'title']) },
    ];
    // Nonexistent result field rejected against declared outputSchema
    const h5BadResult = byTool(schemaOvTools, { send_email: { inverse: 'delete_record', arguments: { id: 'result.nonexistent' } } });
    expect(h5BadResult.send_email).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    expect(h5BadResult.send_email!.reasons.join(' ')).toMatch(/nonexistent result\.nonexistent/);
    // Optional result field mapped to required inverse arg rejected
    const h5OptResult = byTool(schemaOvTools, { send_email: { inverse: 'delete_record', arguments: { id: 'result.optional_tag' } } });
    expect(h5OptResult.send_email).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    // Snapshot referencing result.* rejected (unavailable at snapshot phase)
    const h5BadSnapPhase = byTool(schemaOvTools, {
      update_record: {
        snapshot: { tool: 'get_record', arguments: { id: 'result.id' } },
        inverse: 'restore_record',
        arguments: { id: 'args.id', title: 'before.title' },
      },
    });
    expect(h5BadSnapPhase.update_record).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    expect(h5BadSnapPhase.update_record!.reasons.join(' ')).toMatch(/snapshot argument/);
    // Nonexistent before.* field rejected against snapshot outputSchema
    const h5BadBefore = byTool(schemaOvTools, {
      update_record: {
        snapshot: { tool: 'get_record', arguments: { id: 'args.id' } },
        inverse: 'restore_record',
        arguments: { id: 'args.id', title: 'before.nonexistent' },
      },
    });
    expect(h5BadBefore.update_record).toMatchObject({ reversibility: 'unknown', strategy: 'none' });
    expect(h5BadBefore.update_record!.reasons.join(' ')).toMatch(/nonexistent before\.nonexistent/);
    // Untyped snapshot returning missing required before.title gates BEFORE forward call runs!
    const h5RuntimePlans = planTools(schemaOvTools, {
      update_record: {
        snapshot: { tool: 'get_untyped', arguments: { id: 'args.id' } },
        inverse: 'restore_record',
        arguments: { id: 'args.id', title: 'before.title' },
      },
    });
    let forwardWrites = 0;
    const h5Sess = await ToolSession.open({
      plans: h5RuntimePlans,
      approve: async () => false,
      call: async (name) => {
        if (name === 'get_untyped') return ok({ id: '1' }); // missing `title`!
        forwardWrites++;
        return ok({ ok: true });
      },
    });
    await expect(h5Sess.call('update_record', { id: '1' })).rejects.toThrow();
    expect(forwardWrites).toBe(0);
  });

  it('P1-5+P1-6+P1-7+P1-8 (HI-7+HI-9+HI-10+ME-6+ME-7+ME-8 wrap): legacy wrap fingerprint, cross-session cascade, verify drift, redaction, and dual elicitation', async () => {
    const { ToolSession, ToolDependencyError } = await import('../src/wrap/session.js');
    const { verifyTools } = await import('../src/wrap/verify.js');
    const { createHash } = await import('node:crypto');
    const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });

    // P1-5: legacy pre-v2 wrap journal entry (numeric key sorted first by V8) still blocks replay
    const legacyArgs = { to: 'a@b.com', body: 'hi', meta: { '2': 'b', '10': 'a' } };
    const legacyV8String = '{"arguments":{"body":"hi","meta":{"2":"b","10":"a"},"to":"a@b.com"},"tool":"send_email"}';
    const legacyFp = createHash('sha256').update(legacyV8String).digest('hex').slice(0, 32);
    const jLegacy = join(dir, 'wrap-legacy-fp.jsonl');
    await new FileJournalStore<ToolEntry>(jLegacy).save({
      kind: 'tool',
      seq: 1,
      session: 'old',
      at: '2026-01-01T00:00:00.000Z',
      tool: 'send_email',
      arguments: legacyArgs,
      reversibility: 'irreversible',
      strategy: 'none',
      fingerprint: legacyFp,
      status: 'active',
    });
    const sLeg = await ToolSession.open({
      plans: planTools(issueTools as McpTool[]),
      store: new FileJournalStore<ToolEntry>(jLegacy),
      approve: async () => false,
      call: async () => ok({ ok: true }),
    });
    await expect(sLeg.call('send_email', { to: 'a@b.com', body: 'hi', meta: { '10': 'a', '2': 'b' } })).rejects.toThrow(/Refusing to repeat/);

    // P1-6 (HI-10 + P3-H4): concurrent cross-session dependent inserted AFTER observing parent claim AND right before parent inverse send
    const jCasc = join(dir, 'wrap-hi10-cascade.jsonl');
    const plans = planTools(issueTools as McpTool[]);
    const issueMock = async (n: string, a: Record<string, unknown>) => {
      if (n === 'create_issue') return ok({ number: 7, title: a.title });
      if (n === 'get_issue') return ok({ number: 7, title: 'parent', state: 'open' });
      return ok({ number: 7, title: a.title ?? 'parent', state: a.state ?? 'open' });
    };
    const sA = await ToolSession.open({ plans, store: new FileJournalStore<ToolEntry>(jCasc), session: 'sess-a', call: issueMock });
    const sB = await ToolSession.open({ plans, store: new FileJournalStore<ToolEntry>(jCasc), session: 'sess-b', call: issueMock });
    await sA.call('create_issue', { repo: 'r', title: 'parent' });
    await sA.call('update_issue', { repo: 'r', issue_number: 7, title: 'child-a' });
    const rawStore = new FileJournalStore<ToolEntry>(jCasc);
    let parentClaimObserved = false;
    let bInjected = false;
    let bSeq = 0;
    const raceStore: typeof rawStore = Object.create(rawStore);
    raceStore.updateFor = async (consumer, fn) => {
      if (parentClaimObserved && !bInjected) {
        bInjected = true;
        const res = await sB.call('update_issue', { repo: 'r', issue_number: 7, title: 'child-b' });
        bSeq = res.entry!.seq;
      }
      return rawStore.updateFor(consumer, (newer, append, meta) =>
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
    let parentCloseCalls = 0;
    const sRace = await ToolSession.open({
      plans,
      store: raceStore,
      session: 'sess-a',
      call: async (n, a) => {
        if (n === 'update_issue' && a.state === 'closed') parentCloseCalls++;
        return ok({ number: 7, title: 'parent', state: 'open' });
      },
    });
    await expect(sRace.undo(1, { cascade: true, cascadeWithin: 'sess-a' })).rejects.toThrow(ToolDependencyError);
    expect(parentClaimObserved).toBe(true);
    expect(bInjected).toBe(true);
    expect(parentCloseCalls).toBe(0);
    expect((await new FileJournalStore<ToolEntry>(jCasc).load()).find((e) => e.seq === bSeq)!.status).toBe('active');

    // P3-C2 (wrap): superseded undo paused in conflict check MUST NOT invoke upstream inverse tool!
    const jC2w = join(dir, 'wrap-p3-c2-presend.jsonl');
    const wA = await ToolSession.open({ plans, store: new FileJournalStore<ToolEntry>(jC2w), session: 'sess-a', call: issueMock });
    await wA.call('create_issue', { repo: 'r', title: 'parent' });
    let wCheckPaused!: () => void;
    let wCheckRelease!: () => void;
    const pWIn = new Promise<void>((r) => (wCheckPaused = r));
    const pWHold = new Promise<void>((r) => (wCheckRelease = r));
    let staleInvokes = 0;
    const wStale = await ToolSession.open({
      plans,
      store: new FileJournalStore<ToolEntry>(jC2w),
      call: async (n, a) => {
        if (n === 'get_issue') {
          wCheckPaused();
          await pWHold;
          return ok({ number: 7, title: 'parent', state: 'open' });
        }
        staleInvokes++;
        return ok({ number: 7, state: a.state ?? 'closed' });
      },
    });
    const pWStale = wStale.undo(1);
    await pWIn;
    await new FileJournalStore<ToolEntry>(jC2w).resolve(1, 'confirmed', { force: true });
    let winnerInvokes = 0;
    const wWinner = await ToolSession.open({
      plans,
      store: new FileJournalStore<ToolEntry>(jC2w),
      call: async (n, a) => {
        if (n === 'get_issue') return ok({ number: 7, title: 'parent', state: 'open' });
        winnerInvokes++;
        return ok({ number: 7, state: a.state ?? 'closed' });
      },
    });
    await wWinner.undo(1);
    expect(winnerInvokes).toBe(1);
    wCheckRelease();
    await expect(pWStale).rejects.toThrow(/lost claim ownership before sending/);
    expect(staleInvokes).toBe(0);

    // P1-7 (ME-6 + ME-7 + P3-M5 + P3-M6): unrelated sibling ID corruption, modified-in-place ID corruption,
    // nested owner.state corruption, unchanged contradictory close status (with & without literals)
    let items: Array<Record<string, unknown>> = [
      { id: 1, title: 'target' },
      { id: 2, title: 'sibling' },
    ];
    let nextId = 10;
    const recPlans = planTools([
      { name: 'list_items', inputSchema: o([]) },
      { name: 'get_item', inputSchema: o(['id']) },
      { name: 'create_item', inputSchema: o(['title']) },
      { name: 'delete_item', inputSchema: o(['id']) },
    ]);
    const siblingDrift = await verifyTools({
      plans: recPlans,
      fixtures: { probe: { tool: 'list_items', arguments: {} }, steps: [{ tool: 'delete_item', arguments: { id: 1 } }] },
      call: async (name, a) => {
        if (name === 'list_items') return ok(items);
        if (name === 'get_item') return ok(items.find((x) => x.id === a.id));
        if (name === 'delete_item') return ((items = items.filter((x) => x.id !== a.id)), ok({}));
        if (name === 'create_item') {
          const created = { id: nextId++, title: a.title };
          items.push(created);
          items[0]!.id = 999; // CORRUPTED sibling top-level ID!
          return ok(created);
        }
        return { isError: true, content: [] };
      },
    });
    expect(siblingDrift.results[0]!.outcome).toBe('failed');

    // P3-M5 (wrap): item temporarily modified in place (NOT deleted!) whose top-level ID changes in restored MUST FAIL!
    let modItems: Array<Record<string, unknown>> = [
      { id: 1, title: 'target' },
      { id: 2, title: 'sibling-temp' },
    ];
    const modifiedSiblingDrift = await verifyTools({
      plans: recPlans,
      fixtures: { probe: { tool: 'list_items', arguments: {} }, steps: [{ tool: 'delete_item', arguments: { id: 1 } }] },
      call: async (name, a) => {
        if (name === 'list_items') return ok(modItems);
        if (name === 'get_item') return ok(modItems.find((x) => x.id === a.id));
        if (name === 'delete_item') {
          // Delete id:1, AND temporarily modify sibling id:2's title (sibling was NOT deleted!)
          modItems = [{ id: 2, title: 'sibling-temp-during-delete' }];
          return ok({});
        }
        if (name === 'create_item') {
          // Restore id:1 as id:11, restore sibling's title, BUT corrupt sibling's ID 2 -> 222!
          modItems = [
            { id: 222, title: 'sibling-temp' },
            { id: 11, title: a.title },
          ];
          return ok(modItems[1]);
        }
        return { isError: true, content: [] };
      },
    });
    expect(modifiedSiblingDrift.results[0]!.outcome).toBe('failed');

    // ME-7: nested owner.state corruption AND unchanged contradictory close status (with & without literals!)
    const closePlans = planTools([
      { name: 'list_tickets', inputSchema: o([]) },
      { name: 'create_ticket', inputSchema: o(['title']) },
      { name: 'close_ticket', inputSchema: o(['id']) },
    ]);
    let tickets1: Array<Record<string, unknown>> = [];
    const nestedStateDrift = await verifyTools({
      plans: closePlans,
      fixtures: { probe: { tool: 'list_tickets', arguments: {} }, steps: [{ tool: 'create_ticket', arguments: { title: 't' } }] },
      call: async (name, a) => {
        if (name === 'list_tickets') return ok(tickets1);
        if (name === 'create_ticket') return ((tickets1 = [{ id: 1, title: a.title, state: 'open', owner: { state: 'active' } }]), ok(tickets1[0]));
        if (name === 'close_ticket') {
          tickets1[0] = { id: 1, title: 't', state: 'closed', owner: { state: 'disabled' } }; // nested owner.state corrupted!
          return ok(tickets1[0]);
        }
        return { isError: true, content: [] };
      },
    });
    expect(nestedStateDrift.results[0]!.outcome).toBe('failed');

    // P3-M6: unchanged contradictory status { state: "open", active: true } -> { state: "closed", active: true } fails BOTH without and with literals!
    let ticketsUnchanged: Array<Record<string, unknown>> = [];
    const unchangedContradiction = await verifyTools({
      plans: closePlans,
      fixtures: { probe: { tool: 'list_tickets', arguments: {} }, steps: [{ tool: 'create_ticket', arguments: { title: 't' } }] },
      call: async (name, a) => {
        if (name === 'list_tickets') return ok(ticketsUnchanged);
        if (name === 'create_ticket') return ((ticketsUnchanged = [{ id: 1, title: a.title, state: 'open', active: true }]), ok(ticketsUnchanged[0]));
        if (name === 'close_ticket') {
          ticketsUnchanged[0] = { id: 1, title: 't', state: 'closed', active: true }; // active stayed true!
          return ok(ticketsUnchanged[0]);
        }
        return { isError: true, content: [] };
      },
    });
    expect(unchangedContradiction.results[0]!.outcome).toBe('failed');

    const closeLiteralPlans = planTools(
      [
        { name: 'list_tickets', inputSchema: o([]) },
        { name: 'create_ticket', inputSchema: o(['title']) },
        { name: 'update_ticket', inputSchema: { type: 'object', properties: { id: { type: 'number' }, state: { type: 'string', enum: ['open', 'closed'] } }, required: ['id'] } },
      ],
    );
    let ticketsLit: Array<Record<string, unknown>> = [];
    const literalContradiction = await verifyTools({
      plans: closeLiteralPlans,
      fixtures: { probe: { tool: 'list_tickets', arguments: {} }, steps: [{ tool: 'create_ticket', arguments: { title: 't' } }] },
      call: async (name, a) => {
        if (name === 'list_tickets') return ok(ticketsLit);
        if (name === 'create_ticket') return ((ticketsLit = [{ id: 1, title: a.title, state: 'open', active: true }]), ok(ticketsLit[0]));
        if (name === 'update_ticket') {
          ticketsLit[0] = { id: 1, title: 't', state: a.state, active: true }; // literal state='closed' matched, but active is still true!
          return ok(ticketsLit[0]);
        }
        return { isError: true, content: [] };
      },
    });
    expect(literalContradiction.results[0]!.outcome).toBe('failed');

    // P1-8 (HI-9 + P3-H6 + P3-H7): wrap verify genuinely executes update, detects diff & upstream error secrets,
    // AND distinct probes differing only in secret-named args NEVER collapse!
    const secCanary1 = 'WRAP_PROBE_SECRET_111';
    const secCanary2 = 'WRAP_DIFF_PW_222';
    const secCanary3 = 'WRAP_PROBE_SECRET_333';
    let secState = { id: 1, password: 'initial_pw' };
    let secUpdateCalls = 0;
    const secVerify = await verifyTools({
      plans: planTools([
        { name: 'get_secret_item', inputSchema: o(['id', 'api_key']) },
        { name: 'update_secret_item', inputSchema: o(['id', 'api_key', 'password']) },
      ]),
      fixtures: {
        probe: { tool: 'get_secret_item', arguments: { id: 1, api_key: secCanary1 } },
        steps: [{ tool: 'update_secret_item', arguments: { id: 1, api_key: secCanary1, password: secCanary2 } }],
      },
      call: async (name, a) => {
        if (name === 'get_secret_item') return ok(secState);
        if (name === 'update_secret_item') {
          secUpdateCalls++;
          // Undo drifts password instead of restoring initial_pw -> real failure diff on password field!
          secState = { id: 1, password: secUpdateCalls === 1 ? String(a.password) : `${secCanary2}_LEAKED_AFTER_UNDO` };
          return ok(secState);
        }
        return { isError: true, content: [] };
      },
    });
    expect(secUpdateCalls).toBe(2); // forward + undo both genuinely ran!
    expect(secVerify.results[0]!.outcome).toBe('failed');
    expect(secVerify.results[0]!.diffs.some((d) => d.path.includes('password'))).toBe(true);
    const secVerifyJson = JSON.stringify(secVerify);
    expect(secVerifyJson).not.toContain(secCanary1);
    expect(secVerifyJson).not.toContain(secCanary2);

    // P3-H6: upstream tool error text echoing secret canary is scrubbed from verifyTools report & ToolSession.undo!
    const errLeakVerify = await verifyTools({
      plans: planTools([
        { name: 'get_secret_item', inputSchema: o(['id', 'api_key']) },
        { name: 'update_secret_item', inputSchema: o(['id', 'api_key', 'password']) },
      ]),
      fixtures: {
        probe: { tool: 'get_secret_item', arguments: { id: 1, api_key: secCanary1 } },
        steps: [{ tool: 'update_secret_item', arguments: { id: 1, api_key: secCanary1, password: secCanary2 } }],
      },
      call: async (name) => {
        if (name === 'get_secret_item') return ok({ id: 1, password: 'orig' });
        return { isError: true, content: [{ type: 'text', text: `auth failed for api_key=${secCanary1} password=${secCanary2}` }] };
      },
    });
    expect(errLeakVerify.results[0]!.outcome).toBe('error');
    expect(JSON.stringify(errLeakVerify)).not.toContain(secCanary1);
    expect(JSON.stringify(errLeakVerify)).not.toContain(secCanary2);

    // P3-H7: two distinct probes differing ONLY in secret-named `api_key` MUST NOT overwrite each other!
    const accounts: Record<string, { balance: number }> = {
      [secCanary1]: { balance: 100 },
      [secCanary3]: { balance: 200 },
    };
    const multiProbeVerify = await verifyTools({
      plans: planTools([
        { name: 'get_account', inputSchema: o(['api_key']) },
        { name: 'star_repo', inputSchema: o(['repo']) },
        { name: 'unstar_repo', inputSchema: o(['repo']) },
      ]),
      fixtures: {
        probe: [
          { tool: 'get_account', arguments: { api_key: secCanary1 } },
          { tool: 'get_account', arguments: { api_key: secCanary3 } },
        ],
        steps: [{ tool: 'star_repo', arguments: { repo: 'acme' } }],
      },
      call: async (name, a) => {
        if (name === 'get_account') return ok({ ...accounts[String(a.api_key)] });
        if (name === 'star_repo') {
          accounts[secCanary1]!.balance = 50; // account 1 mutated
          return ok({ ok: true });
        }
        if (name === 'unstar_repo') {
          accounts[secCanary1]!.balance = 75; // account 1 NOT restored (drifted!), while account 2 stays 200!
          return ok({ ok: true });
        }
        return { isError: true, content: [] };
      },
    });
    expect(multiProbeVerify.results[0]!.outcome).toBe('failed');
    expect(multiProbeVerify.results[0]!.diffs.some((d) => d.path === '$.balance' && d.before === 100 && d.after === 75)).toBe(true);
    expect(JSON.stringify(multiProbeVerify)).not.toContain(secCanary1);
    expect(JSON.stringify(multiProbeVerify)).not.toContain(secCanary3);

    // Truthy coerced unsafeFlags ("true", 1) are treated as unsafe in read-auth, calls, and probes!
    const { isAuthorizedReadCall } = await import('../src/wrap/plans.js');
    const [coercedPlan] = planTools([
      {
        name: 'get_report',
        inputSchema: { type: 'object', properties: { id: { type: 'string' }, overwrite: { type: 'boolean' } }, required: ['id'] },
        annotations: { readOnlyHint: true },
      },
    ]);
    expect(isAuthorizedReadCall(coercedPlan!, { id: 'r1', overwrite: false }).ok).toBe(true);
    expect(isAuthorizedReadCall(coercedPlan!, { id: 'r1', overwrite: 'true' }).ok).toBe(false);
    expect(isAuthorizedReadCall(coercedPlan!, { id: 'r1', overwrite: 1 }).ok).toBe(false);
    let coercedCalled = 0;
    const coercedSession = await ToolSession.open({
      plans: [coercedPlan!],
      call: async () => {
        coercedCalled++;
        return ok({ ok: true });
      },
    });
    await expect(coercedSession.call('get_report', { id: 'r1', overwrite: 'true' })).rejects.toThrow(/overwrite: "true"/);
    await expect(coercedSession.call('get_report', { id: 'r1', overwrite: 1 })).rejects.toThrow(/overwrite: 1/);
    expect(coercedCalled).toBe(0);

    // P3-M8 (wrap CLI): incompatible wrap flag modes & malformed selectors rejected BEFORE connecting upstream!
    const { runWrap, WrapUsageError } = await import('../src/wrap/cli.js');
    const unreachable = 'http://127.0.0.1:1/never-connect';
    await expect(runWrap({ analyze: true, undo: true, journal: jCasc, url: unreachable }, [])).rejects.toBeInstanceOf(WrapUsageError);
    await expect(runWrap({ analyze: true, seq: '1', url: unreachable }, [])).rejects.toBeInstanceOf(WrapUsageError);
    await expect(runWrap({ undo: true, seq: 'abc', journal: jCasc, url: unreachable }, [])).rejects.toBeInstanceOf(WrapUsageError);
    await expect(runWrap({ undo: true, all: true, json: true, journal: jCasc, url: unreachable }, [])).rejects.toBeInstanceOf(WrapUsageError);

    // P1-8 (ME-8): wrap MCP elicitation prompt displays BOTH inProgress and replayOf (inProgress first)
    const prompts: string[] = [];
    let firstElicitEntered!: () => void;
    let releaseFirstElicit!: () => void;
    const pFirstElicit = new Promise<void>((r) => (firstElicitEntered = r));
    const pHoldFirstElicit = new Promise<void>((r) => (releaseFirstElicit = r));
    const { server: upDual } = createIssuesServer();
    const [du1, du2] = InMemoryTransport.createLinkedPair();
    await upDual.connect(du1);
    const upClientDual = new Client({ name: 'u-dual', version: '1' });
    await upClientDual.connect(du2);
    const { server: wrapDual } = await createWrapServer({ upstream: upClientDual, irreversible: 'ask' });
    const agentDual = new Client({ name: 'a-dual', version: '1' }, { capabilities: { elicitation: { form: {} } } });
    let elicitCount = 0;
    agentDual.setRequestHandler(ElicitRequestSchema, async (req) => {
      elicitCount++;
      prompts.push((req.params as { message: string }).message);
      if (elicitCount === 1) return { action: 'accept', content: { approve: true } };
      if (elicitCount === 2) {
        firstElicitEntered();
        await pHoldFirstElicit;
        return { action: 'accept', content: { approve: false } };
      }
      return { action: 'accept', content: { approve: false } };
    });
    const [da1, da2] = InMemoryTransport.createLinkedPair();
    await wrapDual.connect(da1);
    await agentDual.connect(da2);
    // 1st call completes -> historical replayOf #1
    await agentDual.callTool({ name: 'send_email', arguments: { to: 'dual@x.com', body: 'same' } });
    // 2nd call pauses in elicitation -> creates live inProgress #2
    const p2 = agentDual.callTool({ name: 'send_email', arguments: { to: 'dual@x.com', body: 'same' } });
    await pFirstElicit;
    // 3rd call sees BOTH inProgress (#2) and replayOf (#1)!
    await agentDual.callTool({ name: 'send_email', arguments: { to: 'dual@x.com', body: 'same' } });
    releaseFirstElicit();
    await p2;
    const thirdPrompt = prompts[2]!;
    expect(thirdPrompt).toContain("hasn't finished yet");
    expect(thirdPrompt).toContain('#1');
    expect(thirdPrompt.indexOf("hasn't finished yet")).toBeLessThan(thirdPrompt.indexOf('#1'));
  });
});
