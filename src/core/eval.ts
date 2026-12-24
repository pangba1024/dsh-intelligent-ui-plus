/**
 * Safe evaluator for normalized IR expressions (`Expr`).
 *
 * Pure: no React, DOM, storage or singletons. Never uses `eval`/`Function`;
 * only the whitelisted builtin functions run, member/prototype keys are
 * blocked, and values stay JSON-like. A failed lookup yields `undefined` so
 * the renderer can degrade one node without throwing into the message stream.
 */
import {
  ALLOWED_FUNCTIONS, UNSAFE_KEYS, type Expr,
} from './expr';
import { parseExprSource } from './expr-source';
import type { ComputedEntry, CatalogProgram } from '../shared/types';

export class EvalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalError';
  }
}

/** Read-only DataRef value exposed to `@Data("tool:<callId>")`. */
export interface DataRefValue {
  readonly id?: string;
  readonly columns?: readonly string[];
  readonly rows: readonly unknown[];
}

export interface EvalContext {
  /** State values keyed by the declared name (`$name`). */
  readonly state?: Readonly<Record<string, unknown>>;
  /** Statement refs / computed values available to `ref` expressions. */
  readonly refs?: Readonly<Record<string, unknown>>;
  /** Registered read-only dataRefs keyed by `tool:<callId>`. */
  readonly dataRefs?: ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>;
  /** `@Each` loop variable bindings. */
  readonly scope?: Readonly<Record<string, unknown>>;
}

/** Result of evaluating an `@Each` template expression. */
export interface EachExpansion {
  readonly kind: 'each';
  readonly items: readonly unknown[];
  readonly varName: string;
  readonly body: Expr;
  readonly scope: Readonly<Record<string, unknown>>;
}

export function isEachExpansion(value: unknown): value is EachExpansion {
  return value !== null && typeof value === 'object'
    && (value as { kind?: unknown }).kind === 'each'
    && Array.isArray((value as { items?: unknown }).items)
    && typeof (value as { varName?: unknown }).varName === 'string'
    && typeof (value as { body?: unknown }).body === 'object';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(target: unknown, key: string): unknown {
  if (target === null || target === undefined) return undefined;
  if (UNSAFE_KEYS.has(key)) return undefined;
  if (typeof target === 'string' || Array.isArray(target)) {
    if (key === 'length') return (target as { length: number }).length;
    return undefined;
  }
  if (!isPlainRecord(target)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(target, key)) return undefined;
  const value = (target as Record<string, unknown>)[key];
  return typeof value === 'function' ? undefined : value;
}

function lookupDataRef(ctx: EvalContext, id: string): unknown {
  const refs = ctx.dataRefs;
  if (!refs) return undefined;
  if (typeof (refs as { get?: unknown }).get === 'function') {
    return (refs as ReadonlyMap<string, unknown>).get(id);
  }
  return own(refs, id);
}

function collectionItems(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}

function fieldOf(item: unknown, field: unknown): unknown {
  if (field === undefined || field === null) return item;
  return own(item, String(field));
}

function numeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function compareValues(a: unknown, b: unknown): number {
  const na = numeric(a);
  const nb = numeric(b);
  if (na !== null && nb !== null) return na - nb;
  return String(a ?? '').localeCompare(String(b ?? ''));
}

function evaluateBuiltin(name: string, args: readonly unknown[]): unknown {
  switch (name) {
    case 'Count': {
      const value = args[0];
      if (Array.isArray(value)) return value.length;
      if (typeof value === 'string') return value.length;
      if (isPlainRecord(value)) return Object.keys(value).length;
      return 0;
    }
    case 'First': return collectionItems(args[0])[0] ?? null;
    case 'Last': {
      const items = collectionItems(args[0]);
      return items[items.length - 1] ?? null;
    }
    case 'Sum': {
      let sum = 0;
      for (const item of collectionItems(args[0])) {
        const n = numeric(fieldOf(item, args[1]));
        if (n !== null) sum += n;
      }
      return sum;
    }
    case 'Avg': {
      let sum = 0;
      let count = 0;
      for (const item of collectionItems(args[0])) {
        const n = numeric(fieldOf(item, args[1]));
        if (n !== null) { sum += n; count++; }
      }
      return count === 0 ? 0 : sum / count;
    }
    case 'Min': {
      let best: number | null = null;
      for (const item of collectionItems(args[0])) {
        const n = numeric(fieldOf(item, args[1]));
        if (n !== null && (best === null || n < best)) best = n;
      }
      return best;
    }
    case 'Max': {
      let best: number | null = null;
      for (const item of collectionItems(args[0])) {
        const n = numeric(fieldOf(item, args[1]));
        if (n !== null && (best === null || n > best)) best = n;
      }
      return best;
    }
    case 'Sort': {
      const field = args[1];
      return [...collectionItems(args[0])].sort((a, b) => compareValues(fieldOf(a, field), fieldOf(b, field)));
    }
    case 'Filter': {
      const items = collectionItems(args[0]);
      if (args.length >= 3) {
        const key = String(args[1]);
        return items.filter(item => fieldOf(item, key) === args[2]);
      }
      const target = args[1];
      return items.filter(item => item === target || (isPlainRecord(item) && isPlainRecord(target)
        && Object.keys(target).every(key => own(item, key) === own(target, key))));
    }
    case 'Round': {
      const n = numeric(args[0]);
      if (n === null) return null;
      const digits = Math.max(0, Math.min(10, Math.trunc(numeric(args[1]) ?? 0)));
      const factor = 10 ** digits;
      return Math.round(n * factor) / factor;
    }
    case 'Abs': {
      const n = numeric(args[0]);
      return n === null ? null : Math.abs(n);
    }
    case 'Floor': {
      const n = numeric(args[0]);
      return n === null ? null : Math.floor(n);
    }
    case 'Ceil': {
      const n = numeric(args[0]);
      return n === null ? null : Math.ceil(n);
    }
    default:
      throw new EvalError(`function @${name} is not allowed`);
  }
}

/** Evaluate one normalized expression. Throws `EvalError` for disallowed calls/operators. */
export function evaluateExpr(expr: Expr, ctx: EvalContext = {}): unknown {
  return evalNode(expr, ctx);
}

function evalNode(expr: Expr, ctx: EvalContext): unknown {
  switch (expr.k) {
    case 'lit': return expr.v;
    case 'state': {
      const state = ctx.state ?? {};
      if (Object.prototype.hasOwnProperty.call(state, expr.name)) return state[expr.name];
      const bare = expr.name.startsWith('$') ? expr.name.slice(1) : `$${expr.name}`;
      return own(state, bare);
    }
    case 'ref': {
      if (ctx.scope && Object.prototype.hasOwnProperty.call(ctx.scope, expr.name)) return ctx.scope[expr.name];
      if (ctx.refs && Object.prototype.hasOwnProperty.call(ctx.refs, expr.name)) return ctx.refs[expr.name];
      const state = ctx.state ?? {};
      if (Object.prototype.hasOwnProperty.call(state, expr.name)) return state[expr.name];
      return own(state, `$${expr.name}`);
    }
    case 'arr': return expr.items.map(item => evalNode(item, ctx));
    case 'obj': {
      const out: Record<string, unknown> = {};
      for (const [key, value] of expr.entries) {
        if (UNSAFE_KEYS.has(key)) throw new EvalError(`object key "${key}" is not allowed`);
        Object.defineProperty(out, key, { value: evalNode(value, ctx), enumerable: true, configurable: true, writable: true });
      }
      return out;
    }
    case 'member': {
      if (UNSAFE_KEYS.has(expr.field)) throw new EvalError(`member access ".${expr.field}" is not allowed`);
      return own(evalNode(expr.obj, ctx), expr.field);
    }
    case 'index': {
      const obj = evalNode(expr.obj, ctx);
      const index = evalNode(expr.index, ctx);
      if (typeof index === 'string' && UNSAFE_KEYS.has(index)) throw new EvalError(`index key "${index}" is not allowed`);
      if (Array.isArray(obj) && typeof index === 'number') {
        return Number.isInteger(index) && index >= 0 && index < obj.length ? obj[index] : undefined;
      }
      if (typeof index === 'string' || typeof index === 'number') return own(obj, String(index));
      return undefined;
    }
    case 'unary': {
      const value = evalNode(expr.operand, ctx);
      switch (expr.op) {
        case '!': return !value;
        case '-': {
          const n = numeric(value);
          return n === null ? null : -n;
        }
        case '+': return numeric(value);
        default: throw new EvalError(`operator "${expr.op}" is not allowed`);
      }
    }
    case 'binary': {
      if (expr.op === '&&') {
        const left = evalNode(expr.left, ctx);
        return left ? evalNode(expr.right, ctx) : left;
      }
      if (expr.op === '||') {
        const left = evalNode(expr.left, ctx);
        return left ? left : evalNode(expr.right, ctx);
      }
      if (expr.op === '??') {
        const left = evalNode(expr.left, ctx);
        return left === null || left === undefined ? evalNode(expr.right, ctx) : left;
      }
      const left = evalNode(expr.left, ctx);
      const right = evalNode(expr.right, ctx);
      switch (expr.op) {
        case '+':
          if (typeof left === 'string' || typeof right === 'string') return `${String(left ?? '')}${String(right ?? '')}`;
          return (numeric(left) ?? 0) + (numeric(right) ?? 0);
        case '-': return (numeric(left) ?? 0) - (numeric(right) ?? 0);
        case '*': return (numeric(left) ?? 0) * (numeric(right) ?? 0);
        case '/': {
          const d = numeric(right);
          return d === null || d === 0 ? null : (numeric(left) ?? 0) / d;
        }
        case '%': {
          const d = numeric(right);
          return d === null || d === 0 ? null : (numeric(left) ?? 0) % d;
        }
        case '==':
        case '===': return left === right;
        case '!=':
        case '!==': return left !== right;
        case '<': return compareValues(left, right) < 0;
        case '<=': return compareValues(left, right) <= 0;
        case '>': return compareValues(left, right) > 0;
        case '>=': return compareValues(left, right) >= 0;
        default: throw new EvalError(`operator "${expr.op}" is not allowed`);
      }
    }
    case 'ternary': return evalNode(expr.cond, ctx) ? evalNode(expr.then, ctx) : evalNode(expr.otherwise, ctx);
    case 'call': {
      if (!ALLOWED_FUNCTIONS.includes(expr.name)) throw new EvalError(`function @${expr.name} is not allowed`);
      const args = expr.args.map(arg => evalNode(arg, ctx));
      if (expr.name === 'Data') {
        const id = args[0];
        if (typeof id !== 'string') return null;
        const data = lookupDataRef(ctx, id) as DataRefValue | readonly unknown[] | undefined;
        if (data && typeof data === 'object' && !Array.isArray(data) && Array.isArray((data as DataRefValue).rows)) {
          return (data as DataRefValue).rows;
        }
        return data ?? [];
      }
      if (expr.name === 'Each') {
        const [collection, varName] = args;
        const template = expr.args[2];
        const name = typeof varName === 'string' ? varName : 'item';
        const fallback: Expr = { k: 'lit', v: null };
        if (!template || template.k !== 'template') {
          return { kind: 'each', items: collectionItems(collection), varName: name, body: template ?? fallback, scope: { ...(ctx.scope ?? {}) } };
        }
        return evalNode(template, ctx);
      }
      return evaluateBuiltin(expr.name, args);
    }
    case 'template': {
      const empty: Expr = { k: 'lit', v: null };
      const collection = evalNode(expr.args[0] ?? empty, ctx);
      return {
        kind: 'each',
        items: collectionItems(collection),
        varName: expr.varName,
        body: expr.body,
        scope: { ...(ctx.scope ?? {}) },
      } satisfies EachExpansion;
    }
  }
}

/**
 * Evaluate `CatalogProgram.computed` entries in order; later entries can
 * reference earlier ones by name. Invalid expressions degrade to `undefined`
 * rather than throwing into the message stream.
 */
export function evaluateComputed(
  program: Pick<CatalogProgram, 'computed'>,
  ctx: EvalContext = {},
): Record<string, unknown> {
  const refs: Record<string, unknown> = { ...(ctx.refs ?? {}) };
  for (const entry of program.computed ?? []) {
    let expr: Expr;
    try {
      expr = parseComputedExpr(entry);
    } catch {
      refs[entry.id] = undefined;
      continue;
    }
    try {
      refs[entry.id] = evaluateExpr(expr, { ...ctx, refs });
    } catch {
      refs[entry.id] = undefined;
    }
  }
  return refs;
}

const computedCache = new Map<string, Expr | null>();

/** Parse one computed entry source with a small bounded cache. */
export function parseComputedExpr(entry: Pick<ComputedEntry, 'expr'>): Expr {
  const key = entry.expr;
  const cached = computedCache.get(key);
  if (cached !== undefined) {
    if (cached === null) throw new EvalError('invalid computed expression');
    return cached;
  }
  try {
    const parsed = parseExprSource(entry.expr);
    if (computedCache.size > 512) computedCache.clear();
    computedCache.set(key, parsed);
    return parsed;
  } catch (error) {
    if (computedCache.size > 512) computedCache.clear();
    computedCache.set(key, null);
    throw error;
  }
}
