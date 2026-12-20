/**
 * `undogen wrap`: an MCP server in front of another MCP server (experimental).
 * Every tool of the wrapped server is passed through; writes are journaled
 * with the call that undoes them, irreversible and unknown calls are put to
 * the human, and undogen_undo / _undo_all / _journal / _checkpoint / _preview
 * are added.
 */
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import {
  CallToolRequestSchema,
  CompleteRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  PromptListChangedNotificationSchema,
  ReadResourceRequestSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  SubscribeRequestSchema,
  ToolListChangedNotificationSchema,
  UnsubscribeRequestSchema,
  type CallToolResult,
  type ServerNotification,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { collectSecretStrings, redactConflicts, redactFreeText, redactSecrets } from '../redact.js';
import type { JournalStore } from '../runtime.js';
import { VERSION } from '../version.js';
import { describePlan, planTools, type McpTool, type ToolOverrides, type ToolPlan } from './plans.js';
import { ToolConflictError, ToolCutOffError, ToolDependencyError, ToolRefusedError, ToolReplayBlockedError, ToolSession, ToolUndoError, type ToolEntry } from './session.js';

export { redactSecrets };

export interface WrapOptions {
  /** A client already connected to the server being wrapped. */
  upstream: Client;
  overrides?: ToolOverrides;
  store?: JournalStore<ToolEntry>;
  /**
   * How irreversible and unknown calls are approved (as in `undogen mcp`). Default 'ask'.
   * 'allow' still asks about exact repeats of an earlier call, and refuses them when the client can't ask.
   */
  irreversible?: 'ask' | 'allow' | 'deny';
}

const UNDO_TOOLS = ['undogen_undo', 'undogen_undo_all', 'undogen_journal', 'undogen_checkpoint', 'undogen_preview'];

/** Every tool of a server, following pagination. */
export async function listAllTools(client: Client): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

function maskedWrapJson(value: unknown, max = 400): string {
  const masked = JSON.stringify(redactSecrets(value)) ?? 'undefined';
  return masked.length > max ? `${masked.slice(0, max)}…` : masked;
}

function describeEntry(e: ToolEntry) {
  return {
    seq: e.seq,
    tool: e.tool,
    arguments: redactSecrets(e.arguments),
    status: e.status,
    ...(e.outcome ? { outcome: e.outcome } : {}),
    reversibility: e.reversibility,
    undo: e.inverse ? `${e.inverse.tool} ${maskedWrapJson(e.inverse.arguments, 200)}` : null,
    ...(e.inverseError ? { cannotUndo: e.inverseError } : {}),
    ...(e.undoError ? { undoError: e.undoError } : {}),
    ...(e.undoWarnings?.length ? { warnings: e.undoWarnings } : {}),
  };
}

const json = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value as Record<string, unknown> });

export async function createWrapServer(options: WrapOptions): Promise<{ server: Server; session: ToolSession; plans: ToolPlan[]; tools: Tool[] }> {
  const upstreamInfo = options.upstream.getServerVersion();
  const title = upstreamInfo?.name ?? 'wrapped';
  let tools = await listAllTools(options.upstream);
  const clash = tools.find((t) => UNDO_TOOLS.includes(t.name));
  if (clash) throw new Error(`The wrapped server already has a tool named ${clash.name}`);
  let plans = planTools(tools as McpTool[], options.overrides);
  const upstreamCaps = options.upstream.getServerCapabilities();
  const plansOf = new Map<string, ToolPlan[]>();
  const indexPlans = () => {
    plansOf.clear();
    for (const p of plans) plansOf.set(p.tool, [...(plansOf.get(p.tool) ?? []), p]);
  };
  indexPlans();
  /** One line per plan; per action for a multi-action tool. */
  const describeTool = (name: string) =>
    plansOf
      .get(name)!
      .map((p) => (p.dispatch ? `${p.dispatch.arg} "${p.dispatch.value}": ${describePlan(p)}` : describePlan(p)))
      .join('\n');
  const mode = options.irreversible ?? 'ask';

  const server = new Server(
    { name: `undogen-wrap(${title})`, version: VERSION },
    {
      // Resources and prompts are reads: they pass through unchanged when the wrapped server has them.
      capabilities: {
        tools: { listChanged: true },
        ...(upstreamCaps?.resources ? { resources: { subscribe: !!upstreamCaps.resources.subscribe, listChanged: !!upstreamCaps.resources.listChanged } } : {}),
        ...(upstreamCaps?.prompts ? { prompts: { listChanged: !!upstreamCaps.prompts.listChanged } } : {}),
        ...(upstreamCaps?.completions ? { completions: {} } : {}),
      },
      instructions: [
        `These are the tools of ${title}, wrapped by undogen: every write is journaled with the call that undoes it.`,
        '- Before a multi-step task, call undogen_checkpoint and keep the number; undogen_undo_all with { to: checkpoint } rolls back only that task.',
        "- Each tool's description says whether it can be undone; undogen_preview tells you before you call. IRREVERSIBLE and unknown tools need a human's approval; don't retry them after a refusal.",
        '- undogen_undo refuses when someone else changed the data since; tell the user instead of forcing it.',
        ...(upstreamInfo && options.upstream.getInstructions() ? ['', `Instructions from ${title}:`, options.upstream.getInstructions()!] : []),
      ].join('\n'),
    },
  );

  const session = await ToolSession.open({
    call: async (name, args, opts) => (await options.upstream.callTool({ name, arguments: args }, undefined, opts)) as CallToolResult,
    plans,
    store: options.store,
    approve: async (plan, call, { replayOf, inProgress, signal }) => {
      if (mode === 'deny') return false;
      // Exact repeats are still put to the human: an agent retrying, running calls in parallel or restored from a checkpoint would do it twice.
      if (mode === 'allow' && !replayOf && !inProgress) return true;
      if (!server.getClientCapabilities()?.elicitation) return false;
      const throwIfAborted = () => {
        if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Request cancelled');
      };
      throwIfAborted();
      const notices: string[] = [];
      if (inProgress) {
        notices.push(`An identical call started at ${inProgress.at} and hasn't finished yet; this would do it a second time.`);
      }
      if (replayOf) {
        notices.push(
          replayOf.outcome === 'unknown'
            ? `An identical call (#${replayOf.seq} at ${replayOf.at}) didn't finish and may already have happened; this could do it again.`
            : replayOf.outcome === 'pending'
              ? `An identical call (#${replayOf.seq}, started at ${replayOf.at}) has no result recorded yet: it may still be running, or its process stopped; this could do it again.`
              : `An identical call already ran as #${replayOf.seq} at ${replayOf.at}; this would do it again.`,
        );
      }
      const replay = notices.length ? ` ${notices.join(' ')}` : '';
      const res = await server.elicitInput(
        {
          mode: 'form',
          message: `The agent wants to call ${call.tool} ${maskedWrapJson(call.arguments)}. It is ${plan.reversibility}: ${plan.reasons[0]}.${replay} Allow it?`,
          requestedSchema: {
            type: 'object',
            properties: { approve: { type: 'boolean', title: 'Allow this call', description: 'undogen cannot undo it' } },
            required: ['approve'],
          },
        },
        signal ? { signal } : undefined,
      );
      throwIfAborted();
      return res.action === 'accept' && res.content?.approve === true;
    },
  });

  const mine = () => session.journal.filter((e) => e.session === session.session);
  const undoTools: Tool[] = [
    {
      name: 'undogen_undo',
      description:
        'Undo one of your writes in this session (default: the most recent). Refuses if someone changed the data since (force overrides), or if later writes use what it created (cascade undoes those too).',
      inputSchema: {
        type: 'object',
        properties: {
          seq: { type: 'integer', description: 'Entry number from undogen_journal' },
          force: { type: 'boolean' },
          cascade: { type: 'boolean', description: 'Also undo later writes that use what this one created' },
        },
      },
      annotations: { title: 'Undo a write', destructiveHint: true, openWorldHint: true },
    },
    {
      name: 'undogen_undo_all',
      description: 'Undo every write of this session, newest first, or only those after a checkpoint ({ to }). Reports what could not be undone.',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'integer', description: 'A checkpoint from undogen_checkpoint' },
          force: { type: 'boolean' },
          cascade: { type: 'boolean', description: 'Also undo later writes of this session that use what these created' },
        },
      },
      annotations: { title: 'Undo all', destructiveHint: true, openWorldHint: true },
    },
    {
      name: 'undogen_journal',
      description: 'List the writes made in this session and how each would be undone.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { title: 'Journal', readOnlyHint: true },
    },
    {
      name: 'undogen_checkpoint',
      description: 'Mark this point before a task; undogen_undo_all { to } later rolls back only what was done since.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { title: 'Checkpoint', readOnlyHint: true },
    },
    {
      name: 'undogen_preview',
      description: 'Before calling a tool: can it be undone, how, and does it need approval? Makes no calls. For a tool with several actions, pass the arguments you would call it with.',
      inputSchema: { type: 'object', properties: { tool: { type: 'string' }, arguments: { type: 'object' } }, required: ['tool'] },
      annotations: { title: 'Preview undo', readOnlyHint: true },
    },
  ];

  /**
   * The agent's request, as the wrapper sends it on: its progress token is replaced by our own (progress is relayed
   * back under the agent's token), and its cancellation applies upstream too.
   */
  const relay = <P extends { _meta?: { progressToken?: string | number } } | undefined>(
    params: P,
    extra: { signal: AbortSignal; sendNotification: (n: ServerNotification) => Promise<void> },
  ): [P, RequestOptions] => {
    const token = params?._meta?.progressToken;
    const { _meta, ...rest } = (params ?? {}) as NonNullable<P>;
    void _meta;
    return [
      rest as P,
      {
        signal: extra.signal,
        resetTimeoutOnProgress: true,
        ...(token !== undefined
          ? { onprogress: (p) => void extra.sendNotification({ method: 'notifications/progress', params: { ...p, progressToken: token } }).catch(() => undefined) }
          : {}),
      },
    ];
  };

  // Resources and prompts are reads: requests and change notifications pass through unchanged.
  if (upstreamCaps?.resources) {
    server.setRequestHandler(ListResourcesRequestSchema, (req, extra) => options.upstream.listResources(...relay(req.params, extra)));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, (req, extra) => options.upstream.listResourceTemplates(...relay(req.params, extra)));
    server.setRequestHandler(ReadResourceRequestSchema, (req, extra) => options.upstream.readResource(...relay(req.params, extra)));
    if (upstreamCaps.resources.subscribe) {
      server.setRequestHandler(SubscribeRequestSchema, (req, extra) => options.upstream.subscribeResource(...relay(req.params, extra)));
      server.setRequestHandler(UnsubscribeRequestSchema, (req, extra) => options.upstream.unsubscribeResource(...relay(req.params, extra)));
    }
    options.upstream.setNotificationHandler(ResourceListChangedNotificationSchema, () => server.sendResourceListChanged());
    options.upstream.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => server.sendResourceUpdated(n.params));
  }
  if (upstreamCaps?.prompts) {
    server.setRequestHandler(ListPromptsRequestSchema, (req, extra) => options.upstream.listPrompts(...relay(req.params, extra)));
    server.setRequestHandler(GetPromptRequestSchema, (req, extra) => options.upstream.getPrompt(...relay(req.params, extra)));
    options.upstream.setNotificationHandler(PromptListChangedNotificationSchema, () => server.sendPromptListChanged());
  }
  if (upstreamCaps?.completions) {
    server.setRequestHandler(CompleteRequestSchema, (req, extra) => options.upstream.complete(...relay(req.params, extra)));
  }
  // New or changed tools on the wrapped server: plan them, then tell the agent.
  options.upstream.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    try {
      const next = await listAllTools(options.upstream);
      if (next.some((t) => UNDO_TOOLS.includes(t.name))) return;
      tools = next;
      plans = planTools(tools as McpTool[], options.overrides);
      indexPlans();
      session.replacePlans(plans);
      await server.sendToolListChanged();
    } catch {
      /* keep the tools we have */
    }
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...tools.map((t) => {
        return { ...t, description: `${t.description ?? ''}${t.description ? '\n\n' : ''}${describeTool(t.name)}`.trim() };
      }),
      ...undoTools,
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra): Promise<CallToolResult> => {
    const name = req.params.name;
    const rawArgs = req.params.arguments;
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'Error', message: 'Tool arguments must be a JSON object' }) }] };
    }
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    try {
      switch (name) {
        case 'undogen_undo': {
          const allowedKeys = new Set(['seq', 'force', 'cascade']);
          const unknownKeys = Object.keys(args).filter((k) => !allowedKeys.has(k));
          if (unknownKeys.length) throw new Error(`Unknown argument(s) for undogen_undo: ${unknownKeys.join(', ')}`);
          if (
            Object.prototype.hasOwnProperty.call(args, 'seq') &&
            args.seq !== undefined &&
            (typeof args.seq !== 'number' || !Number.isSafeInteger(args.seq) || args.seq < 1)
          ) {
            throw new Error('"seq" must be a positive safe integer');
          }
          if (Object.prototype.hasOwnProperty.call(args, 'force') && args.force !== undefined && typeof args.force !== 'boolean') {
            throw new Error('"force" must be a boolean');
          }
          if (Object.prototype.hasOwnProperty.call(args, 'cascade') && args.cascade !== undefined && typeof args.cascade !== 'boolean') {
            throw new Error('"cascade" must be a boolean');
          }
          await session.refresh();
          const seq = args.seq as number | undefined;
          const entry = seq !== undefined ? mine().find((e) => e.seq === seq) : [...mine()].reverse().find((e) => e.status !== 'undone');
          if (!entry) {
            const other = seq !== undefined ? session.journal.find((e) => e.seq === seq) : undefined;
            throw new Error(
              other
                ? `Entry #${seq} belongs to an earlier session (${other.session}); a person can undo it with \`undogen wrap --journal <file> --undo --session ${other.session}\``
                : seq !== undefined
                  ? `No journal entry #${seq} in this session`
                  : 'Nothing to undo in this session',
            );
          }
          const undone: ToolEntry[] = [];
          const undoneEntry = await session.undo(entry, { force: args.force === true, cascade: args.cascade === true, cascadeWithin: session.session, undone });
          const also = undone.filter((e) => e !== undoneEntry);
          return json({ undone: describeEntry(undoneEntry), ...(also.length ? { alsoUndone: also.map(describeEntry) } : {}) });
        }
        case 'undogen_undo_all': {
          const allowedKeys = new Set(['to', 'force', 'cascade']);
          const unknownKeys = Object.keys(args).filter((k) => !allowedKeys.has(k));
          if (unknownKeys.length) throw new Error(`Unknown argument(s) for undogen_undo_all: ${unknownKeys.join(', ')}`);
          if (
            Object.prototype.hasOwnProperty.call(args, 'to') &&
            args.to !== undefined &&
            (typeof args.to !== 'number' || !Number.isSafeInteger(args.to) || args.to < 0)
          ) {
            throw new Error('"to" must be a non-negative safe integer checkpoint');
          }
          if (Object.prototype.hasOwnProperty.call(args, 'force') && args.force !== undefined && typeof args.force !== 'boolean') {
            throw new Error('"force" must be a boolean');
          }
          if (Object.prototype.hasOwnProperty.call(args, 'cascade') && args.cascade !== undefined && typeof args.cascade !== 'boolean') {
            throw new Error('"cascade" must be a boolean');
          }
          const { undone, failed } = await session.undoAll({
            force: args.force === true,
            cascade: args.cascade === true,
            after: args.to as number | undefined,
            session: session.session,
          });
          return json({
            undone: undone.map(describeEntry),
            failed: failed.map((f) => ({
              ...describeEntry(f.entry),
              error: redactFreeText(f.error.message, collectSecretStrings(f.entry)),
            })),
          });
        }
        case 'undogen_journal': {
          const unknownKeys = Object.keys(args);
          if (unknownKeys.length) throw new Error(`Unknown argument(s) for undogen_journal: ${unknownKeys.join(', ')}`);
          await session.refresh();
          return json({ entries: mine().map(describeEntry) });
        }
        case 'undogen_checkpoint': {
          const unknownKeys = Object.keys(args);
          if (unknownKeys.length) throw new Error(`Unknown argument(s) for undogen_checkpoint: ${unknownKeys.join(', ')}`);
          return json({ checkpoint: session.checkpoint() });
        }
        case 'undogen_preview': {
          const allowedKeys = new Set(['tool', 'arguments']);
          const unknownKeys = Object.keys(args).filter((k) => !allowedKeys.has(k));
          if (unknownKeys.length) throw new Error(`Unknown argument(s) for undogen_preview: ${unknownKeys.join(', ')}`);
          if (typeof args.tool !== 'string' || !plansOf.has(args.tool)) throw new Error(`No tool named ${String(args.tool)}`);
          if (args.arguments !== undefined && (typeof args.arguments !== 'object' || args.arguments === null || Array.isArray(args.arguments))) {
            throw new Error('"arguments" must be a JSON object');
          }
          const plan = session.planFor(args.tool, (args.arguments ?? {}) as Record<string, unknown>);
          return json({
            tool: plan.tool,
            ...(plan.dispatch ? { [plan.dispatch.arg]: plan.dispatch.value } : {}),
            reversibility: plan.reversibility,
            strategy: plan.strategy,
            undo: plan.inverse?.tool ?? null,
            // Fixed arguments of the undo call (secret-redacted): for a multi-action tool, which action undoes this one.
            ...(plan.inverse
              ? {
                  undoWith: redactSecrets(
                    Object.fromEntries(Object.entries(plan.inverse.arguments).flatMap(([k, src]) => ('value' in src ? [[k, src.value]] : []))),
                  ),
                }
              : {}),
            needsApproval: plan.reversibility === 'irreversible' || plan.reversibility === 'unknown',
            reasons: plan.reasons,
            caveats: plan.caveats,
          });
        }
      }
      if (!plansOf.has(name)) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}` }] };
      const [, callOptions] = relay(req.params, extra);
      const { result, entry } = await session.call(name, args, callOptions);
      if (!entry) return result;
      const note = entry.inverse
        ? `undogen: journaled as #${entry.seq}; undogen_undo { "seq": ${entry.seq} } undoes it with ${entry.inverse.tool}.${entry.undoWarnings?.length ? ` Note: ${entry.undoWarnings.join('; ')}.` : ''}`
        : `undogen: journaled as #${entry.seq}; it cannot be undone (${entry.inverseError ?? 'no inverse'}).`;
      return { ...result, content: [...(result.content ?? []), { type: 'text', text: note }] };
    } catch (err) {
      const e = err as Error;
      const errSecrets = collectSecretStrings(args);
      if (err instanceof ToolUndoError || err instanceof ToolConflictError || err instanceof ToolCutOffError || err instanceof ToolDependencyError) {
        for (const s of collectSecretStrings(err.entry)) errSecrets.add(s);
      }
      let text = redactFreeText(e.message, errSecrets);
      const canAsk = !!server.getClientCapabilities()?.elicitation;
      if (err instanceof ToolReplayBlockedError && mode !== 'deny' && !canAsk) {
        const next = !err.previous
          ? "Don't retry it: wait for the first call's result."
          : err.previous.outcome === 'unknown' || err.previous.outcome === 'pending'
            ? "Don't retry it; tell the user the first call didn't finish and may already have happened."
            : "Don't retry it; tell the user it already ran.";
        text += ` Repeating an irreversible or unknown call always needs a human's approval, and this MCP client cannot ask for it. ${next}`;
      } else if (err instanceof ToolRefusedError && mode === 'ask' && !canAsk) {
        text += ' This MCP client cannot ask a human for approval, so undogen refused. Start undogen wrap with --irreversible allow to permit these calls.';
      }
      const extra =
        err instanceof ToolCutOffError
          ? { entry: err.entry.seq, outcome: 'unknown' }
          : err instanceof ToolReplayBlockedError
            ? err.previous
              ? { replayOf: err.previous.seq }
              : { inProgress: true }
            : err instanceof ToolConflictError
              ? { entry: err.entry.seq, conflicts: redactConflicts(err.conflicts) }
              : err instanceof ToolDependencyError
                ? { entry: err.entry.seq, dependents: err.dependents.map((d) => d.seq) }
                : err instanceof ToolUndoError
                  ? { entry: err.entry.seq, status: err.entry.status }
                  : {};
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: e.name, message: text, ...extra }) }] };
    }
  });

  return { server, session, plans, tools };
}
