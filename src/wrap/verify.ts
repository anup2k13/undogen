/**
 * `undogen wrap --verify`: prove a wrapped server's undo plans against a sandbox (experimental).
 *
 * For each step: read the probes (tools that show the state, e.g. list_issues), make the call through
 * the journal, undo it, read the probes again, and diff. Setup calls run first (their results can be
 * used by later arguments as "${setup.0.number}") and are undone at the end. Irreversible and unknown
 * tools are never called.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { SOFT_DELETE_STATES, tokenize } from '../analyze.js';
import { collectSecretStrings, redactFieldValue, redactFreeText, redactSecrets } from '../redact.js';
import { getPath, stableStringify } from '../runtime.js';
import { DEFAULT_IGNORED_FIELDS, diffStates, type StateDiff } from '../verify.js';
import { isAuthorizedReadCall, isUnsafeFlagEnabled, namesOwnId, resultKeysFor, type ToolPlan } from './plans.js';
import { resultData, ToolRefusedError, ToolSession, type CallUpstream, type ToolCall } from './session.js';

export interface WrapFixtures {
  /** Reads that show the state the steps change, compared before each call and after its undo. */
  probe?: ToolCall | ToolCall[];
  /** Calls that set up what the steps need; undone at the end. */
  setup?: ToolCall[];
  /** The calls whose undo is checked, each with its own probes if the shared ones don't show it. */
  steps: Array<ToolCall & { probe?: ToolCall | ToolCall[] }>;
  /** Fields to ignore when comparing (timestamps are ignored by default). */
  ignore?: string[];
}

export type WrapOutcome = 'verified' | 'compensated' | 'failed' | 'inconclusive' | 'gated' | 'error';

export interface WrapResult {
  tool: string;
  /** The action of a multi-action tool, e.g. "update" for issue_write. */
  action?: string;
  reversibility: ToolPlan['reversibility'];
  strategy: ToolPlan['strategy'];
  outcome: WrapOutcome;
  detail: string;
  diffs: StateDiff[];
}

export interface WrapVerifyReport {
  results: WrapResult[];
  /** Problems undoing the setup calls at the end. */
  cleanup: string[];
  summary: Record<WrapOutcome, number> & { total: number };
}

class FixtureError extends Error {}

/** Replace "${setup.N.path}" strings (whole values) with that setup call's result field. */
function fill(value: unknown, setup: unknown[]): unknown {
  if (typeof value === 'string') {
    const m = /^\$\{setup\.(\d+)\.(.+)\}$/.exec(value);
    if (!m) return value;
    const found = getPath(setup[Number(m[1])], m[2]!);
    if (found === undefined) throw new FixtureError(`${value}: setup call ${m[1]} returned no ${m[2]}`);
    return found;
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, setup));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, setup)]));
  return value;
}

const textOf = (r: CallToolResult) =>
  (r.content ?? [])
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join(' ')
    .slice(0, 200);

const SOFT_STATUS_FIELDS = ['state', 'status', 'closed', 'archived', 'active', 'enabled', 'disabled', 'cancelled', 'canceled'];

type ProbeState = Map<string, { status: number; data: unknown }>;

const stem = (t: string) => (t.length > 3 && t.endsWith('ies') ? t.slice(0, -3) + 'y' : t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t);

/** Only the recreated resource's own ID field(s) (never parent IDs like `issue_id` on `delete_comment` or content fields). */
function idKeysFor(plan: ToolPlan): Set<string> {
  const keys = new Set<string>(['id']);
  const sourceTool = plan.snapshot?.tool ?? plan.tool;
  const words = tokenize(sourceTool);
  const noun = words.slice(1).map(stem).join(' ');
  const snapKeys = Object.keys(plan.snapshot?.arguments ?? {});
  const exact = snapKeys.filter((k) => {
    const w = tokenize(k).map(stem);
    if (!['id', 'number', 'uuid', 'gid'].includes(w.at(-1)!)) return false;
    const rest = w.slice(0, -1).join(' ');
    return rest === '' || rest === noun;
  });
  const own = exact.length ? exact : snapKeys.filter((k) => namesOwnId(k, noun));
  for (const k of own) {
    for (const rk of resultKeysFor(k, noun)) keys.add(rk);
  }
  return keys;
}

function stripFields(value: unknown, skip: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => stripFields(v, skip));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k]) => !skip.has(k)).map(([k, v]) => [k, stripFields(v, skip)]));
  }
  return value;
}

/** Strip keys in `skip` ONLY on the top-level object (never recursing into nested objects). */
function stripTopLevelKeys(value: unknown, skip: Set<string>): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([k]) => !skip.has(k)));
  }
  return value;
}

const CLOSED_STATE_VALUES = new Set([...SOFT_DELETE_STATES, 'canceled', 'deleted', 'trashed', 'revoked', 'inactive', 'disabled', 'archived']);
const OPEN_STATE_VALUES = new Set(['open', 'opened', 'active', 'enabled', 'live', 'published', 'pending', 'in_progress', 'running', 'reopened']);
const CLOSED_TRUE_FIELDS = new Set(['closed', 'archived', 'disabled', 'cancelled', 'canceled', 'deleted']);
const CLOSED_FALSE_FIELDS = new Set(['active', 'enabled']);

/**
 * Whether `rItem` has ANY top-level status contradiction (changed OR unchanged!) — e.g.
 * `{ state: "closed", active: true }`, `{ state: "closed", closed: false }`, or a status field
 * that moved toward an open/active state.
 */
function hasContradictoryFinalStatus(aItem: unknown, rItem: unknown): boolean {
  if (!rItem || typeof rItem !== 'object' || Array.isArray(rItem)) return false;
  const rObj = rItem as Record<string, unknown>;
  const aObj = aItem && typeof aItem === 'object' && !Array.isArray(aItem) ? (aItem as Record<string, unknown>) : {};
  const stateValues = new Set<string>();
  for (const k of ['state', 'status'] as const) {
    if (typeof rObj[k] === 'string') stateValues.add(rObj[k]!.toLowerCase());
  }
  for (const s of stateValues) {
    if (OPEN_STATE_VALUES.has(s)) return true;
  }
  if (rObj.active === true || rObj.enabled === true) return true;
  if (rObj.closed === false && (stateValues.has('closed') || rObj.active === false || rObj.enabled === false)) return true;
  if (rObj.archived === false && stateValues.has('archived')) return true;
  if (rObj.disabled === false && (stateValues.has('disabled') || rObj.enabled === false)) return true;
  if ((rObj.cancelled === false || rObj.canceled === false) && (stateValues.has('cancelled') || stateValues.has('canceled'))) return true;

  // Also reject any status field that actively changed away from closed/inactive.
  for (const field of SOFT_STATUS_FIELDS) {
    if (!(field in rObj) && !(field in aObj)) continue;
    const beforeVal = aObj[field];
    const afterVal = rObj[field];
    if (stableStringify(beforeVal) === stableStringify(afterVal)) continue;
    const isClosedTransition =
      (typeof afterVal === 'string' && CLOSED_STATE_VALUES.has(afterVal.toLowerCase())) ||
      (CLOSED_TRUE_FIELDS.has(field) && afterVal === true) ||
      (CLOSED_FALSE_FIELDS.has(field) && afterVal === false);
    if (!isClosedTransition) return true;
  }
  return false;
}

/**
 * Whether `rItem` transitioned at least one top-level soft-delete status field from `aItem` into a
 * recognized closed/inactive value, WITHOUT any changed or unchanged top-level status contradiction.
 */
function transitionedToClosedState(aItem: unknown, rItem: unknown): boolean {
  if (!rItem || typeof rItem !== 'object' || Array.isArray(rItem)) return false;
  if (hasContradictoryFinalStatus(aItem, rItem)) return false;
  const rObj = rItem as Record<string, unknown>;
  const aObj = aItem && typeof aItem === 'object' && !Array.isArray(aItem) ? (aItem as Record<string, unknown>) : {};
  for (const field of SOFT_STATUS_FIELDS) {
    if (!(field in rObj) && !(field in aObj)) continue;
    const beforeVal = aObj[field];
    const afterVal = rObj[field];
    if (stableStringify(beforeVal) === stableStringify(afterVal)) continue;
    const isClosedTransition =
      (typeof afterVal === 'string' && CLOSED_STATE_VALUES.has(afterVal.toLowerCase())) ||
      (CLOSED_TRUE_FIELDS.has(field) && afterVal === true) ||
      (CLOSED_FALSE_FIELDS.has(field) && afterVal === false);
    if (isClosedTransition) return true;
  }
  return false;
}

/** Extract the top-level identity signature of an object for `idKeys` (empty string if none present). */
function topIdentitySignature(item: unknown, idKeys: Set<string>): string {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return '';
  const rec = item as Record<string, unknown>;
  const pairs: Array<[string, unknown]> = [];
  for (const k of [...idKeys].sort()) {
    if (Object.prototype.hasOwnProperty.call(rec, k) && rec[k] !== undefined && rec[k] !== null) {
      pairs.push([k, rec[k]]);
    }
  }
  return pairs.length ? stableStringify(pairs) : '';
}

/**
 * For recreate-from-snapshot compensating undos:
 * - Untouched probes (where `before === after`) are compared strictly with all identities intact.
 * - In list probes, both untouched items AND items modified in place (still present in `after` with the
 *   same top-level identity!) must survive in `restored` with their exact original identity; ONLY items
 *   genuinely deleted between `before` and `after` have their own top-level `idKeys` normalized.
 */
function checkRecreateFromSnapshot(
  before: ProbeState,
  after: ProbeState,
  restored: ProbeState,
  ignore: Set<string>,
  idKeys: Set<string>,
): StateDiff[] {
  const diffs: StateDiff[] = [];
  const resources = new Set([...before.keys(), ...restored.keys()]);
  for (const resource of resources) {
    const b = before.get(resource);
    const a = after.get(resource);
    const r = restored.get(resource);
    if (!b || !a || !r) {
      diffs.push({ resource, path: !r ? 'restored' : !a ? 'after' : 'before', before: b?.status, after: r?.status });
      continue;
    }
    if (b.status !== r.status) {
      diffs.push({ resource, path: 'status', before: b.status, after: r.status });
      continue;
    }
    if (Array.isArray(b.data) && Array.isArray(a.data) && Array.isArray(r.data)) {
      const bNorm = b.data.map((x) => stripFields(x, ignore));
      const aNorm = a.data.map((x) => stripFields(x, ignore));
      const rNorm = r.data.map((x) => stripFields(x, ignore));
      const takeExact = (pool: unknown[], item: unknown): boolean => {
        const key = stableStringify(item);
        const idx = pool.findIndex((p) => stableStringify(p) === key);
        if (idx === -1) return false;
        pool.splice(idx, 1);
        return true;
      };
      const takeByIdentity = (pool: unknown[], item: unknown): boolean => {
        const sig = topIdentitySignature(item, idKeys);
        if (!sig) return false;
        const idx = pool.findIndex((p) => topIdentitySignature(p, idKeys) === sig);
        if (idx === -1) return false;
        pool.splice(idx, 1);
        return true;
      };
      // Partition `before` into:
      // 1) exact-match untouched items,
      // 2) items modified in place (still present in `after` with the same top-level ID — NOT deleted!),
      // 3) genuinely deleted items (their top-level ID vanished from `after`).
      const aPool = [...aNorm];
      const mustKeepIdentity: Array<{ index: number; item: unknown }> = [];
      const changedOrDeleted: Array<{ index: number; item: unknown }> = [];
      for (const [i, item] of bNorm.entries()) {
        if (takeExact(aPool, item)) mustKeepIdentity.push({ index: i, item });
        else changedOrDeleted.push({ index: i, item });
      }
      const deleted: Array<{ index: number; item: unknown }> = [];
      for (const cand of changedOrDeleted) {
        if (takeByIdentity(aPool, cand.item)) mustKeepIdentity.push(cand);
        else deleted.push(cand);
      }
      // Every untouched or modified-in-place item MUST remain in `restored` with its exact original identity intact.
      const rPool = [...rNorm];
      for (const u of mustKeepIdentity) {
        if (!takeExact(rPool, u.item)) {
          diffs.push({ resource, path: `$[${u.index}]`, before: u.item, after: undefined });
        }
      }
      // Remaining items in `deleted` vs `rPool` are the recreated resource(s): normalize ONLY top-level `idKeys`.
      const unmatchedDeleted: Array<{ index: number; item: unknown }> = [];
      for (const d of deleted) {
        const dKey = stableStringify(stripTopLevelKeys(d.item, idKeys));
        const idx = rPool.findIndex((x) => stableStringify(stripTopLevelKeys(x, idKeys)) === dKey);
        if (idx >= 0) rPool.splice(idx, 1);
        else unmatchedDeleted.push(d);
      }
      if (unmatchedDeleted.length === 1 && rPool.length === 1) {
        const sB = new Map([[resource, { status: 200, data: stripTopLevelKeys(unmatchedDeleted[0]!.item, idKeys) }]]);
        const sR = new Map([[resource, { status: 200, data: stripTopLevelKeys(rPool[0], idKeys) }]]);
        diffs.push(...diffStates(sB, sR, { ignore }));
      } else {
        for (const u of unmatchedDeleted) diffs.push({ resource, path: `$[${u.index}]`, before: u.item, after: undefined });
        for (const [i, extra] of rPool.entries()) diffs.push({ resource, path: `$[extra:${i}]`, before: undefined, after: extra });
      }
    } else {
      const singleB = new Map([[resource, b]]);
      const singleA = new Map([[resource, a]]);
      const singleR = new Map([[resource, r]]);
      const bSig = topIdentitySignature(b.data, idKeys);
      const aSig = topIdentitySignature(a.data, idKeys);
      const actuallyDeleted = a.status === 404 || a.status === 410 || a.data == null || (bSig !== '' && aSig !== bSig);
      if (!actuallyDeleted) {
        // Untouched or modified-in-place single-object probe: compare strictly with all identity fields preserved.
        diffs.push(...diffStates(singleB, singleR, { ignore }));
      } else {
        const bData = stripTopLevelKeys(stripFields(b.data, ignore), idKeys);
        const rData = stripTopLevelKeys(stripFields(r.data, ignore), idKeys);
        const sB = new Map([[resource, { status: b.status, data: bData }]]);
        const sR = new Map([[resource, { status: r.status, data: rData }]]);
        diffs.push(...diffStates(sB, sR, { ignore }));
      }
    }
  }
  return diffs;
}

/**
 * For close-created compensating undos: every pre-existing resource must remain intact, no untouched
 * probe may change, no extra resources may be dropped/added, and newly created items may differ from
 * `after` ONLY in top-level observable literal/status fields (never ignoring nested object status changes
 * such as `owner.state`), and must transition cleanly into a closed/inactive state without contradictions.
 */
function checkCloseCreated(before: ProbeState, after: ProbeState, restored: ProbeState, ignore: Set<string>, plan: ToolPlan): StateDiff[] {
  const diffs: StateDiff[] = [];
  const controlArgs = new Set<string>(['method', 'action', 'operation', 'op', ...(plan.dispatch ? [plan.dispatch.arg] : [])]);
  const literals = Object.entries(plan.inverse?.arguments ?? {}).flatMap(([k, src]) =>
    'value' in src && !controlArgs.has(k) ? [[k, src.value] as const] : [],
  );
  const allowedTopLevel = literals.length ? new Set(literals.map(([k]) => k)) : new Set(SOFT_STATUS_FIELDS);

  for (const [resource, b] of before) {
    const a = after.get(resource);
    const r = restored.get(resource);
    if (!a || !r) {
      diffs.push({ resource, path: !r ? 'restored' : 'after', before: b.status, after: undefined });
      continue;
    }
    if (b.status !== r.status) {
      diffs.push({ resource, path: 'status', before: b.status, after: r.status });
      continue;
    }
    if (Array.isArray(b.data) && Array.isArray(a.data) && Array.isArray(r.data)) {
      const bNorm = b.data.map((x) => stripFields(x, ignore));
      const aNorm = a.data.map((x) => stripFields(x, ignore));
      const rNorm = r.data.map((x) => stripFields(x, ignore));
      const takeMatch = (pool: unknown[], item: unknown): boolean => {
        const key = stableStringify(item);
        const idx = pool.findIndex((p) => stableStringify(p) === key);
        if (idx === -1) return false;
        pool.splice(idx, 1);
        return true;
      };
      const rLeft = [...rNorm];
      const aLeft = [...aNorm];
      for (const [i, item] of bNorm.entries()) {
        if (!takeMatch(rLeft, item)) diffs.push({ resource, path: `$[${i}]`, before: item, after: undefined });
        takeMatch(aLeft, item);
      }
      if (rLeft.length !== aLeft.length) {
        diffs.push({ resource, path: '$.length', before: aNorm.length, after: rNorm.length });
        continue;
      }
      const aMatchPool = [...aLeft];
      for (const [i, rItem] of rLeft.entries()) {
        for (const [field, expected] of literals) {
          const isObj = !!rItem && typeof rItem === 'object' && !Array.isArray(rItem);
          const actual = isObj ? (rItem as Record<string, unknown>)[field] : undefined;
          if (!isObj || !(field in rItem) || stableStringify(actual) !== stableStringify(expected)) {
            diffs.push({ resource, path: `$[created:${i}].${field}`, before: expected, after: actual });
          }
        }
        // Only strip allowed status/literal keys at the TOP LEVEL of the created item, preserving all nested fields!
        const rStripped = stableStringify(stripTopLevelKeys(rItem, allowedTopLevel));
        const idx = aMatchPool.findIndex((aItem) => stableStringify(stripTopLevelKeys(aItem, allowedTopLevel)) === rStripped);
        if (idx === -1) {
          if (rLeft.length === 1 && aLeft.length === 1) {
            const singleBefore = new Map([[resource, { status: 200, data: stripTopLevelKeys(aLeft[0], allowedTopLevel) }]]);
            const singleAfter = new Map([[resource, { status: 200, data: stripTopLevelKeys(rItem, allowedTopLevel) }]]);
            diffs.push(...diffStates(singleBefore, singleAfter, { ignore }));
          } else {
            diffs.push({ resource, path: `$[created:${i}]`, before: aMatchPool[0], after: rItem });
          }
        } else {
          const matchedA = aMatchPool[idx];
          if ((!literals.length && !transitionedToClosedState(matchedA, rItem)) || (literals.length > 0 && hasContradictoryFinalStatus(matchedA, rItem))) {
            diffs.push({ resource, path: `$[created:${i}].state`, before: 'closed/inactive', after: rItem });
          }
          aMatchPool.splice(idx, 1);
        }
      }
    } else {
      const singleB = new Map([[resource, b]]);
      const singleA = new Map([[resource, a]]);
      const singleR = new Map([[resource, r]]);
      const actionChanged = diffStates(singleB, singleA, { ignore }).length > 0;
      if (actionChanged) {
        for (const [field, expected] of literals) {
          const isObj = !!r.data && typeof r.data === 'object' && !Array.isArray(r.data);
          const actual = isObj ? (r.data as Record<string, unknown>)[field] : undefined;
          if (!isObj || !(field in (r.data as Record<string, unknown>)) || stableStringify(actual) !== stableStringify(expected)) {
            diffs.push({ resource, path: `$.${field}`, before: expected, after: actual });
          }
        }
        if ((!literals.length && !transitionedToClosedState(a.data, r.data)) || (literals.length > 0 && hasContradictoryFinalStatus(a.data, r.data))) {
          diffs.push({ resource, path: '$.state', before: 'closed/inactive', after: r.data });
        }
        const aTop = new Map([[resource, { status: a.status, data: stripTopLevelKeys(stripFields(a.data, ignore), allowedTopLevel) }]]);
        const rTop = new Map([[resource, { status: r.status, data: stripTopLevelKeys(stripFields(r.data, ignore), allowedTopLevel) }]]);
        diffs.push(...diffStates(aTop, rTop, { ignore }));
      } else {
        diffs.push(...diffStates(singleB, singleR, { ignore }));
      }
    }
  }
  return diffs;
}

function redactStateDiffs(diffs: StateDiff[], labels?: Map<string, string>, secretPool?: Set<string>): StateDiff[] {
  return diffs.map((d) => {
    const resource = labels?.get(d.resource) ?? d.resource;
    const before = redactFieldValue(d.path, d.before);
    const after = redactFieldValue(d.path, d.after);
    return {
      ...d,
      resource: secretPool ? redactFreeText(resource, secretPool) : resource,
      before: typeof before === 'string' && secretPool ? redactFreeText(before, secretPool) : before,
      after: typeof after === 'string' && secretPool ? redactFreeText(after, secretPool) : after,
    };
  });
}

export async function verifyTools(options: {
  call: CallUpstream;
  plans: ToolPlan[];
  fixtures: WrapFixtures;
  onResult?: (r: WrapResult) => void;
}): Promise<WrapVerifyReport> {
  const { fixtures } = options;
  const ignore = new Set([...DEFAULT_IGNORED_FIELDS, ...(fixtures.ignore ?? [])]);
  // Nothing irreversible or unknown is ever approved here.
  const session = await ToolSession.open({ call: options.call, plans: options.plans, approve: async () => false });
  const results: WrapResult[] = [];
  const cleanup: string[] = [];
  const secretPool = collectSecretStrings(fixtures);
  const addSecrets = (v: unknown) => {
    for (const s of collectSecretStrings(v)) secretPool.add(s);
  };
  const safeMsg = (msg: string) => redactFreeText(msg, secretPool);
  const safeToolError = (r: CallToolResult) => {
    const raw = textOf(r);
    return raw ? redactFreeText(raw, secretPool) : 'upstream tool returned an error';
  };
  let currentLabels = new Map<string, string>();
  const record = (r: WrapResult) => {
    const safeResult: WrapResult = {
      ...r,
      detail: safeMsg(r.detail),
      diffs: redactStateDiffs(r.diffs, currentLabels, secretPool),
    };
    results.push(safeResult);
    options.onResult?.(safeResult);
  };

  const setupData: unknown[] = [];
  let setupError: string | undefined;
  for (const [i, s] of (fixtures.setup ?? []).entries()) {
    try {
      const filledArgs = fill(s.arguments ?? {}, setupData) as Record<string, unknown>;
      addSecrets(filledArgs);
      const { result } = await session.call(s.tool, filledArgs);
      if (result.isError) throw new FixtureError(`${s.tool} failed: ${safeToolError(result)}`);
      const data = resultData(result);
      addSecrets(data);
      setupData.push(data);
    } catch (err) {
      setupError = safeMsg(`setup call ${i} (${s.tool}): ${(err as Error).message}`);
      break;
    }
  }

  /**
   * Read the probes; every probe MUST be affirmatively authorized as read-only (including actual arguments
   * so `unsafeFlags` like overwrite/force cannot bypass gating). Uses stable fixture-index keys internally so
   * distinct probes differing only in secret-named arguments never overwrite each other.
   */
  const read = async (probes: ToolCall[], labels: Map<string, string>) => {
    const state = new Map<string, { status: number; data: unknown }>();
    for (const [idx, p] of probes.entries()) {
      const args = fill(p.arguments ?? {}, setupData) as Record<string, unknown>;
      addSecrets(args);
      const known = options.plans.some((pl) => pl.tool === p.tool);
      const probePlan = session.planFor(p.tool, args);
      const auth = isAuthorizedReadCall(probePlan, args, known);
      if (!auth.ok) {
        const msg = !known
          ? `probe ${p.tool} is not in the server's validated tool plans; refusing to execute unvalidated probe`
          : `probe ${p.tool} is not authorized as read-only (${auth.reason}); refusing to execute it as a probe`;
        throw new FixtureError(msg);
      }
      const r = await options.call(p.tool, args);
      if (r.isError) throw new FixtureError(`probe ${p.tool} failed: ${safeToolError(r)}`);
      const data = resultData(r);
      addSecrets(data);
      const internalKey = `probe#${idx}:${p.tool}`;
      labels.set(internalKey, `${p.tool} ${JSON.stringify(redactSecrets(args))}`);
      state.set(internalKey, { status: 200, data });
    }
    return state;
  };

  for (const step of fixtures.steps) {
    currentLabels = new Map<string, string>();
    if (setupError) {
      const plan = session.planFor(step.tool, step.arguments ?? {});
      record({ tool: step.tool, reversibility: plan.reversibility, strategy: plan.strategy, diffs: [], outcome: 'error', detail: setupError });
      continue;
    }
    let args: Record<string, unknown>;
    try {
      args = fill(step.arguments ?? {}, setupData) as Record<string, unknown>;
      addSecrets(args);
    } catch (err) {
      const plan = session.planFor(step.tool, step.arguments ?? {});
      record({ tool: step.tool, reversibility: plan.reversibility, strategy: plan.strategy, diffs: [], outcome: 'error', detail: safeMsg((err as Error).message) });
      continue;
    }
    // The plan for these arguments: the action of a multi-action tool, and flags that make a call unsafe to undo.
    const plan = session.planFor(step.tool, args);
    const unsafe = plan.unsafeFlags?.find((f) => isUnsafeFlagEnabled(args[f]));
    const base = { tool: step.tool, ...(plan.dispatch ? { action: plan.dispatch.value } : {}), reversibility: plan.reversibility, strategy: plan.strategy, diffs: [] as StateDiff[] };
    if (plan.reversibility === 'irreversible' || plan.reversibility === 'unknown' || unsafe) {
      record({ ...base, outcome: 'gated', detail: `never called: ${unsafe ? `${unsafe}: ${JSON.stringify(args[unsafe])} makes it replace what undo can't put back` : plan.reasons[0]}` });
      continue;
    }
    const probes = [step.probe ?? fixtures.probe ?? []].flat();
    if (!probes.length) {
      record({ ...base, outcome: 'error', detail: 'no probe: add "probe" (a read that shows what this call changes) to the fixtures' });
      continue;
    }
    try {
      const before = await read(probes, currentLabels);
      const { result, entry } = await session.call(step.tool, args);
      if (result.isError) {
        record({ ...base, outcome: 'error', detail: `the call failed: ${safeToolError(result)} (fix its arguments in the fixtures)` });
        continue;
      }
      const after = await read(probes, currentLabels);
      const changes = diffStates(before, after, { ignore });
      if (plan.strategy === 'no-side-effects' || !entry) {
        // Taken for a read: prove it changed nothing (a write mistaken for a read would never be journaled).
        record(
          changes.length
            ? { ...base, outcome: 'failed', detail: `planned as read-only, but it changed the state (${changes.length} difference(s)): it would run without a journal entry`, diffs: changes }
            : { ...base, outcome: 'verified', detail: 'read-only: the probes showed no change' },
        );
        continue;
      }
      try {
        await session.undo(entry);
      } catch (err) {
        record({ ...base, outcome: 'failed', detail: `undo failed: ${safeMsg((err as Error).message)}` });
        continue;
      }
      const restored = await read(probes, currentLabels);
      const diffs = diffStates(before, restored, { ignore });
      const undoChanged = diffStates(after, restored, { ignore }).length > 0;
      if (plan.strategy === 'recreate-from-snapshot' && Object.values(step.arguments ?? {}).some((v) => typeof v === 'string' && v.startsWith('${setup.'))) {
        cleanup.push(`${step.tool} re-created a setup resource under a new id: the setup cleanup can't follow it, so check the sandbox for a leftover`);
      }
      if (!diffs.length) {
        record({ ...base, outcome: changes.length ? 'verified' : 'inconclusive', detail: changes.length ? 'state restored exactly' : 'the probes showed no change, so the undo was not tested: pick a probe that shows it' });
      } else if (plan.reversibility === 'compensable' && undoChanged) {
        const closeStyle = plan.strategy === 'close-created' || (plan.strategy === 'declared' && !plan.snapshot && !!entry.created?.length);
        const unexpected = closeStyle
          ? checkCloseCreated(before, after, restored, ignore, plan)
          : checkRecreateFromSnapshot(before, after, restored, ignore, idKeysFor(plan));
        if (!unexpected.length) {
          record({ ...base, outcome: 'compensated', detail: `${diffs.length} difference(s) remain, as expected for a compensating undo (${plan.caveats[0] ?? plan.reasons[0]})`, diffs });
        } else {
          record({ ...base, outcome: 'failed', detail: `${unexpected.length} unexpected difference(s) remain after compensating undo`, diffs: unexpected });
        }
      } else {
        record({ ...base, outcome: 'failed', detail: undoChanged ? `${diffs.length} difference(s) remain after undo` : `the undo changed nothing (${diffs.length} difference(s) remain)`, diffs });
      }
    } catch (err) {
      record({ ...base, outcome: err instanceof ToolRefusedError ? 'gated' : 'error', detail: err instanceof ToolRefusedError ? `never called: ${err.plan.reasons[0]}` : safeMsg((err as Error).message) });
    }
  }

  // Undo the setup calls (the steps were undone one by one).
  const { failed } = await session.undoAll({ session: session.session });
  for (const f of failed) cleanup.push(safeMsg(`#${f.entry.seq} ${f.entry.tool}: ${f.error.message}`));

  const summary = { verified: 0, compensated: 0, failed: 0, inconclusive: 0, gated: 0, error: 0, total: results.length };
  for (const r of results) summary[r.outcome]++;
  return { results, cleanup, summary };
}
