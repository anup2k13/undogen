import { AsyncLocalStorage } from 'node:async_hooks';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { redactConflicts, redactSecrets, SECRET_KEY } from './redact.js';
import {
  ConflictError,
  DependencyError,
  fillPath,
  IrreversibleOperationError,
  ReplayBlockedError,
  ReplayInProgressError,
  RequestCutOffError,
  UndoableClient,
  UndoError,
  withRequestSignal,
  type CallInput,
  type ClientOptions,
  type IrreversibleContext,
} from './runtime.js';
import { toolDefinitions, type ToolOptions } from './tools.js';
import type { InversePlan, Operation } from './types.js';
import { VERSION } from './version.js';

export interface McpServerOptions extends Omit<ClientOptions, 'allowIrreversible'>, ToolOptions {
  /**
   * How irreversible (and unknown) calls are approved:
   * - 'ask' (default): ask the human through MCP elicitation; refuse if the client can't ask
   * - 'allow': allow, except exact repeats of an earlier irreversible call (or of one still running), which are still asked about
   * - 'deny': always refuse
   */
  irreversible?: 'ask' | 'allow' | 'deny';
}

/** JSON for a human to read: values under secret-looking keys hidden, long output cut. */
export function maskedJson(value: unknown, max = 400): string {
  const masked = JSON.stringify(redactSecrets(value)) ?? 'undefined';
  return masked.length > max ? `${masked.slice(0, max)}…` : masked;
}

/** The concrete request, as the human approving it should see it: resolved path, query, and body (all secrets masked, truncated). */
export function describeCall(op: Operation, input: CallInput): string {
  let path: string;
  try {
    fillPath(op.path, input.params ?? {});
    path = op.path.replace(/\{([^}]+)\}/g, (_, name: string) =>
      SECRET_KEY.test(name) ? '‹hidden›' : encodeURIComponent(String(input.params?.[name])),
    );
  } catch (err) {
    path = `${op.path} (${(err as Error).message})`;
  }
  const query =
    input.query && Object.keys(input.query).length
      ? `?${Object.entries(input.query)
          .map(([k, v]) => `${encodeURIComponent(k)}=${SECRET_KEY.test(k) ? '‹hidden›' : encodeURIComponent(String(v))}`)
          .join('&')}`
      : '';
  const body = input.body !== undefined ? ` with body ${maskedJson(input.body)}` : '';
  return `${op.method.toUpperCase()} ${path}${query}${body}`;
}

/** How a model should use these tools; MCP clients pass server instructions to the model. */
export function instructionsFor(title: string): string {
  return [
    `These tools call the ${title} API. Every write is journaled with the request that undoes it.`,
    '- Before a multi-step task, call undogen_checkpoint and keep the number. If the task goes wrong, undogen_undo_all with { to: checkpoint } rolls back only that task.',
    "- Each tool's description says whether it can be undone. When unsure, call undogen_preview first. IRREVERSIBLE tools (sending, paying, deleting for good) need a human's approval; don't retry them after a refusal.",
    '- undogen_undo refuses (ConflictError) when someone else changed the data since; tell the user instead of forcing it. It also refuses to orphan later writes that depend on it (cascade: true undoes those first).',
    '- undogen_journal lists what you changed in this session.',
  ].join('\n');
}

const abortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error ? signal.reason : new Error(typeof signal.reason === 'string' && signal.reason ? signal.reason : 'Request cancelled');

async function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw abortError(signal);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * An MCP server that exposes an OpenAPI-described API as tools, journals every
 * write with its inverse, and adds undo tools. Connect it to any transport,
 * e.g. `await server.connect(new StdioServerTransport())`.
 */
export async function createMcpServer(options: McpServerOptions): Promise<{ server: Server; client: UndoableClient }> {
  const mode = options.irreversible ?? 'ask';
  const server = new Server({ name: 'undogen', version: VERSION }, { capabilities: { tools: {} }, instructions: instructionsFor(options.spec.title) });
  const callSignal = new AsyncLocalStorage<AbortSignal | undefined>();

  const approve = async (op: Operation, plan: InversePlan, input: CallInput, ctx: IrreversibleContext): Promise<boolean> => {
    const signal = callSignal.getStore();
    if (mode === 'deny' || signal?.aborted) return false;
    // Exact repeats are still put to the human: an agent retrying, running calls in parallel or restored from a checkpoint would do it twice.
    if (mode === 'allow' && !ctx.replayOf && !ctx.inProgress) return true;
    const refuse = () => {
      // Say why, so the agent isn't told to switch on --irreversible allow, which wouldn't help.
      if (ctx.inProgress) throw new ReplayInProgressError(op.id, plan, ctx.inProgress.at);
      if (ctx.replayOf) throw new ReplayBlockedError(op.id, plan, ctx.replayOf);
      return false;
    };
    if (!server.getClientCapabilities()?.elicitation) return refuse();
    const reason = plan.reasons[0] ?? 'it cannot be undone';
    const notices: string[] = [];
    if (ctx.inProgress) {
      notices.push(`An identical call started at ${ctx.inProgress.at} and hasn't finished yet; this would do it a second time.`);
    }
    if (ctx.replayOf) {
      notices.push(
        ctx.replayOf.outcome === 'unknown'
          ? `An identical call (#${ctx.replayOf.seq} at ${ctx.replayOf.at}) didn't finish and may already have happened; this could do it again.`
          : ctx.replayOf.outcome === 'pending'
            ? `An identical call (#${ctx.replayOf.seq}, started at ${ctx.replayOf.at}) has no result recorded yet: it may still be running, or its process stopped; this could do it again.`
            : `An identical call already ran as #${ctx.replayOf.seq} at ${ctx.replayOf.at}; this would do it again.`,
      );
    }
    const replay = notices.length ? ` ${notices.join(' ')}` : '';
    const res = await waitWithSignal(
      server.elicitInput(
        {
          mode: 'form',
          message: `The agent wants to call ${op.id}: ${describeCall(op, input)}. It is ${plan.reversibility}: ${reason}.${replay} Allow it?`,
          requestedSchema: {
            type: 'object',
            properties: { approve: { type: 'boolean', title: 'Allow this call', description: 'It cannot be undone' } },
            required: ['approve'],
          },
        },
        signal ? { signal } : undefined,
      ),
      signal,
    );
    if (signal?.aborted) return false;
    return (res.action === 'accept' && res.content?.approve === true) || refuse();
  };

  const client = await UndoableClient.open({ ...options, allowIrreversible: approve, allowReplays: false });
  const tools = toolDefinitions(client, options.spec.operations, options);
  const byName = new Map(tools.map((t) => [t.name, t]));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, handlerExtra): Promise<CallToolResult> => {
    const tool = byName.get(req.params.name);
    if (!tool) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${req.params.name}` }] };
    const rawArgs = req.params.arguments;
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'Error', message: 'Tool arguments must be a JSON object' }) }] };
    }
    try {
      const out = await callSignal.run(handlerExtra?.signal, () =>
        withRequestSignal(handlerExtra?.signal, () => tool.execute((rawArgs ?? {}) as Record<string, unknown>)),
      );
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out as Record<string, unknown> };
    } catch (err) {
      const e = err as Error;
      let text = e.message;
      const canAsk = !!server.getClientCapabilities()?.elicitation;
      if ((err instanceof ReplayBlockedError || err instanceof ReplayInProgressError) && mode !== 'deny' && !canAsk) {
        const next =
          err instanceof ReplayInProgressError
            ? "Don't retry it: wait for the first call's result."
            : err.previous.outcome === 'unknown' || err.previous.outcome === 'pending'
              ? "Don't retry it; tell the user the first call didn't finish and may already have happened."
              : "Don't retry it; tell the user it already ran.";
        text += ` Repeating an irreversible call always needs a human's approval, and this MCP client cannot ask for it. ${next}`;
      } else if (err instanceof IrreversibleOperationError && mode === 'ask' && !canAsk) {
        text += ' This MCP client cannot ask a human for approval, so undogen refused. Start the server with --irreversible allow to permit these calls.';
      }
      const extra =
        err instanceof ConflictError
          ? { entry: err.entry.seq, status: err.entry.status, conflicts: redactConflicts(err.conflicts) }
          : err instanceof DependencyError
            ? {
                entry: err.entry.seq,
                status: err.entry.status,
                dependents: err.dependents.map((d) => ({ seq: d.seq, operationId: d.operationId, session: d.session })),
              }
            : err instanceof UndoError
              ? { entry: err.entry.seq, status: err.entry.status }
              : err instanceof RequestCutOffError
                ? { entry: err.entry.seq, outcome: 'unknown' }
                : err instanceof ReplayBlockedError
                  ? { replayOf: err.previous.seq }
                  : err instanceof ReplayInProgressError
                    ? { inProgress: true }
                    : {};
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: e.name, message: text, ...extra }) }] };
    }
  });

  return { server, client };
}
