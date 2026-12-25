/**
 * Compiler: normalized DSL parse result / JSON tree -> canonical IR
 * (`CatalogProgram`), design 6.1.
 *
 * Two inputs, one IR:
 * - a lang-core `ParseResult` (DSL path, already rewritten by ParseGuard), and
 * - a JSON tree `{ type, props?, children? }` or a named form
 *   `{ root, nodes: { name: { type, props?, children? } } }` with `"name"` /
 *   `{ "$ref": "name" }` references (IR / fallback / programmatic path).
 *
 * Normalization is deterministic and lossless:
 * - node ids are Host-generated (`n_<n>` preorder); the source statement name
 *   is kept separately as `statementId` for diagnostics only;
 * - props follow the component's propsSchema order, schema defaults are
 *   filled, `null` values are kept for required props (so the validator
 *   reports MISSING_PROP) and dropped for optional props;
 * - literal AST values become plain JSON; non-literal expressions become
 *   normalized `Expr` objects (`{ k: ... }`, see expr.ts).
 *
 * Structural errors found while compiling (unknown component, missing root)
 * are returned as `errors`; semantic checks happen in the validator.
 *
 * Pure: no React, DOM, storage or singletons.
 */
import type { ElementNode, ParseResult } from '@openuidev/lang-core';
import type { CatalogNode, CatalogProgram, ComputedEntry } from '../shared/types';
import type { Diagnostic } from '../shared/errors';
import type { ComponentSpec, JsonSchema } from './registry-types';
import { componentByName } from './registry';
import {
  exprToSource, isMarkerAst, markerTemplateSource, normalizeExpr, type Expr,
} from './expr';
import { isPlainObject, typeNameOf } from './canonical';
import { LIMITS } from './limits';

/** Key under which a bare lazy-template marker is carried in props (`@Each` arg 3). */
export const TEMPLATE_SOURCE_KEY = '__iuiTemplateSource';

/** A child slot that refers to a statement/node name (resolved by the validator; `@ref:` prefix). */
export { REF_PREFIX, isRefMarker } from './ref';
import { REF_PREFIX } from './ref';

/** Child node type for a dynamic child expression (e.g. `@Each(rows, "r", @Text(r.a))`). */
export const DYNAMIC_CHILD_TYPE = '__dynamic__';

/** One compiled node (superset of the IR node with diagnostics-only fields). */
export interface CompiledNode {
  readonly id: string;
  readonly type: string;
  readonly componentVersion?: string;
  /** Normalized props (before schema validation). */
  readonly props: Record<string, unknown>;
  /** Child node ids for children-bearing components. */
  readonly children?: string[];
  /** Source statement name (DSL only, for diagnostics). */
  readonly statementId?: string;
  /**
   * Component references nested inside prop values (Tabs `tabs[].content`,
   * Accordion `items[].content`, Choice `options[]`): prop key -> reference
   * entries. A plain ref becomes `@ref:<statement name>` (resolved by the
   * validator, like `children`); an inline element becomes the id of the
   * element compiled as its own node (`elements`). The validator checks the
   * field schema, resolves the reference and walks the element for cycles,
   * reachability and limits.
   */
  readonly propRefs?: Readonly<Record<string, readonly PropRef[]>>;
  /** Props holding child elements dropped from the program view (nodes still live in `nodes`). */
  readonly refElements?: ReadonlySet<string>;
}

/** One entry of a ref-typed prop: a `@ref:` marker string, or an element node id (`element: true`). */
export interface PropRef {
  readonly value: string;
  readonly element?: boolean;
}

export interface CompileResult {
  readonly program: CatalogProgram | null;
  readonly errors: readonly Diagnostic[];
  readonly warnings: readonly Diagnostic[];
  readonly fixes: readonly string[];
  /** True when normalization changed the input deterministically (warnings carry details). */
  readonly normalized: boolean;
  /** Every compiled node keyed by id (includes `@ref:` markers). */
  readonly nodes: ReadonlyMap<string, CompiledNode>;
  /** `$var` declared defaults (DSL `stateDeclarations` or JSON `state`). */
  readonly state: Record<string, unknown>;
  /** Computed entries (DSL lazy statements / JSON `computed`). */
  readonly computed: readonly ComputedEntry[];
  /** Statement ids that were parsed as components or lazy statements (DSL only). */
  readonly statementIds: readonly string[];
}

export interface CompileOptions {
  readonly components: readonly ComponentSpec[];
}

interface Ctx {
  counter: { value: number };
  readonly nodes: Map<string, CompiledNode>;
  readonly errors: Diagnostic[];
  readonly warnings: Diagnostic[];
  readonly fixes: string[];
  readonly specs: Map<string, ComponentSpec>;
  readonly lazy: Map<string, Expr>;
  readonly statementIds: Set<string>;
  /** Per-node nested prop refs, keyed by node id then prop key (filled by compileElement/compileJsonNode). */
  readonly propRefs: Map<string, Record<string, PropRef[]>>;
  /** Element node ids that live under a prop ref (kept out of the program view; walked via propRefs). */
  readonly refElements: Set<string>;
  /** Named-node resolver installed while compiling a named JSON tree (`root` + `nodes`). */
  namedRef?: (name: string) => string;
  /** True when the named JSON tree defines a node with this name. */
  namedHas?: (name: string) => boolean;
  /** True when deterministic loose normalization changed the input (design 6.4). */
  normalized: boolean;
}

function makeCtx(options: CompileOptions): Ctx {
  return {
    counter: { value: 0 },
    nodes: new Map(),
    errors: [],
    warnings: [],
    fixes: [],
    specs: new Map(options.components.map(spec => [spec.name, spec])),
    lazy: new Map(),
    statementIds: new Set(),
    propRefs: new Map(),
    refElements: new Set(),
    normalized: false,
  };
}

/** Record one deterministic loose normalization warning (design 6.4). */
function markNormalized(ctx: Ctx, code: Diagnostic['code'], path: string, message: string): void {
  ctx.normalized = true;
  ctx.warnings.push({ code, path, message: `normalized: ${message}` });
}

/** Lossless numeric string per the target schema (`"42"` -> 42, `"0.50"` stays string). */
function losslessNumber(text: string, integer: boolean): number | null {
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  if (integer && !Number.isInteger(value)) return null;
  if (String(value) !== text) return null;
  return value;
}

/** `YYYY/MM/DD` -> `YYYY-MM-DD` only for a valid calendar date. */
function normalizeDate(text: string): string | null {
  const match = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(text);
  if (!match) return null;
  const iso = `${match[1]}-${match[2]}-${match[3]}`;
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

/** True when the schema slot holds a component reference (`x-dsl: hidden` string, nodeRef). */
function isRefSlot(schema: JsonSchema | undefined): boolean {
  return schema !== undefined && schema['x-dsl'] === 'hidden' && schema.type === 'string';
}

/** Statement-ref shape: an identifier (`T2`, `head`, `root.0`) — not a quoted phrase. */
function looksLikeNodeRef(text: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z0-9_]+)*$/.test(text);
}

/** Normalize a lang-core AST expression for the IR and surface depth overflow as a diagnostic. */
function normalizeIrExpr(ctx: Ctx, raw: unknown): Expr {
  const { expr, issues } = normalizeExpr(raw as never, {});
  for (const issue of issues) {
    if (issue.kind !== 'tooLong') continue;
    ctx.errors.push({
      code: 'LIMIT_EXCEEDED', path: 'expr', message: issue.message,
      expected: 'expression nesting <= 64 levels', got: 'nested expression',
    });
  }
  return expr;
}

function nextNodeId(ctx: Ctx): string {
  ctx.counter.value += 1;
  return `n_${ctx.counter.value.toString(36)}`;
}

function specOf(ctx: Ctx, type: string): ComponentSpec | undefined {
  return ctx.specs.get(type) ?? componentByName(type);
}

/** Prop key holding child references: `children` on child-bearing components. */
export function childPropKey(spec: ComponentSpec): string | null {
  return spec.children && 'children' in (spec.propsSchema.properties ?? {}) ? 'children' : null;
}

const DROP = Symbol('drop');
const MAX_PROPS_DEPTH = 32;
const AST_KEYS = new Set([
  'Comp', 'Str', 'Num', 'Bool', 'Null', 'Arr', 'Obj', 'Ref', 'Ph', 'StateRef', 'RuntimeRef',
  'BinOp', 'UnaryOp', 'Ternary', 'Member', 'Index', 'Assign',
]);

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Define an own enumerable key; never invokes setters (`__proto__` stays data for the validator to flag). */
function defineSafe(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** True for a lang-core AST node / expression object (carries a known `k` discriminant). */
function isAstLike(value: unknown): value is { k: string; [key: string]: unknown } {
  return isPlainObject(value) && typeof value.k === 'string' && AST_KEYS.has(value.k);
}

function isPureLiteral(node: { k: string; [key: string]: unknown }): boolean {
  switch (node.k) {
    case 'Str':
    case 'Num':
    case 'Bool':
    case 'Null':
      return true;
    case 'Arr':
      return Array.isArray(node.els) && node.els.every(item => isAstLike(item) && isPureLiteral(item));
    case 'Obj':
      return Array.isArray(node.entries) && node.entries.every(entry => Array.isArray(entry) && isAstLike(entry[1]) && isPureLiteral(entry[1]));
    default:
      return false;
  }
}

function literalValue(node: { k: string; [key: string]: unknown }): unknown {
  switch (node.k) {
    case 'Str':
    case 'Num':
    case 'Bool':
      return node.v;
    case 'Null':
      return null;
    case 'Arr':
      return (node.els as { k: string }[]).map(item => literalValue(item as never));
    case 'Obj': {
      const out: Record<string, unknown> = {};
      for (const [key, value] of node.entries as [string, { k: string }][]) {
        defineSafe(out, key, literalValue(value as never));
      }
      return out;
    }
    default:
      return null;
  }
}

/** Convert a raw prop value (lang-core materialized AST or JSON value) into the IR form. */
function convertProp(ctx: Ctx, raw: unknown, schema: JsonSchema, depth = 0, propRefs?: PropRef[], component?: string): unknown {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (depth > MAX_PROPS_DEPTH) {
    ctx.errors.push({ code: 'LIMIT_EXCEEDED', path: 'props', message: `prop nesting exceeds ${MAX_PROPS_DEPTH} levels`, fix: 'flatten the object' });
    return DROP;
  }
  if (isRefSlot(schema)) {
    // Component reference in a nested ref slot (Tabs tabs[].content, Accordion
    // items[].content, Choice options[]): record it in propRefs and keep a
    // `@ref:` marker in the prop value so the IR shape stays a string.
    const addSynthetic = (type: 'Text' | 'Markdown', value: string): string => {
      const id = nextNodeId(ctx);
      ctx.nodes.set(id, { id, type, props: type === 'Text' ? { text: value } : { content: value } });
      propRefs?.push({ value: id, element: true });
      markNormalized(ctx, 'TYPE_MISMATCH', `${component ?? 'component'}.props`, `plain string in a component reference slot to a ${type} node`);
      return REF_PREFIX + id;
    };
    const convertRef = (item: unknown): unknown => {
      if (isElement(item)) {
        const id = compileElement(ctx, item, '');
        propRefs?.push({ value: id, element: true });
        return REF_PREFIX + id;
      }
      if (isPlainObject(item)) {
        const record = item as Record<string, unknown>;
        if (typeof record.__ref === 'string') {
          const resolved = ctx.namedRef?.(record.__ref);
          if (resolved) {
            propRefs?.push({ value: resolved, element: true });
            return resolved;
          }
          propRefs?.push({ value: record.__ref });
          return REF_PREFIX + record.__ref;
        }
        if (typeof record.type === 'string') {
          // JSON inline node inside a ref slot (`tabs: [{ content: { type: "Text", ... } }]`).
          const id = compileJsonNode(ctx, item, 0, ctx.namedRef);
          propRefs?.push({ value: id, element: true });
          return REF_PREFIX + id;
        }
        // Option objects such as `{ label: "A", value: "a" }` in Choice.
        const label = typeof record.label === 'string' ? record.label
          : typeof record.text === 'string' ? record.text
            : typeof record.content === 'string' ? record.content
              : undefined;
        if (label !== undefined) return addSynthetic(component === 'Choice' ? 'Text' : 'Markdown', label);
        return item;
      }
      if (typeof item === 'string') {
        // A bare statement-ref string from lang-core (e.g. `Choice([O1])`
        // inside an object/array held loosely by lang-core) or an intra-literal
        // field like `Tabs.tabs[].label` that happens to fall under a ref slot.
        // Choice option strings are display labels unless they name a known
        // node in a named JSON tree (`"optA"`).
        const bare = item.startsWith(REF_PREFIX) ? item.slice(REF_PREFIX.length) : item;
        const refLike = looksLikeNodeRef(bare) && (component !== 'Choice' || ctx.namedHas?.(bare) === true);
        if (refLike) {
          const resolved = ctx.namedRef?.(bare);
          if (resolved) {
            propRefs?.push({ value: resolved, element: true });
            return resolved;
          }
          propRefs?.push({ value: bare });
          return REF_PREFIX + bare;
        }
        // A plain string where a component reference is expected: Choice
        // option labels become Text nodes, Tabs/Accordion content becomes a
        // Markdown node. Empty strings stay literals for the validator.
        if (item.startsWith(REF_PREFIX) || item.trim().length === 0) return item;
        return addSynthetic(component === 'Choice' ? 'Text' : 'Markdown', item);
      }
      return item;
    };
    if (Array.isArray(raw)) {
      return raw.map(convertRef).filter(item => item !== undefined);
    }
    return convertRef(raw);
  }
  if (typeof raw === 'string') {
    if (schema.format === 'date') {
      const iso = normalizeDate(raw);
      if (iso !== null) {
        markNormalized(ctx, 'TYPE_MISMATCH', 'props', `date "${raw}" to "${iso}"`);
        return iso;
      }
    }
    if (schema.type === 'number' || schema.type === 'integer') {
      const value = losslessNumber(raw, schema.type === 'integer');
      if (value !== null) {
        markNormalized(ctx, 'TYPE_MISMATCH', 'props', `numeric string ${JSON.stringify(raw)} to ${value}`);
        return value;
      }
    }
    return raw;
  }
  if (isElement(raw)) return { __element: compileElement(ctx, raw, undefined) };
  if (isAstLike(raw)) {
    if (isMarkerAst(raw as never)) return { [TEMPLATE_SOURCE_KEY]: markerTemplateSource(raw as never) ?? '' };
    if (isPureLiteral(raw)) return literalValue(raw);
    return normalizeIrExpr(ctx, raw);
  }
  if (Array.isArray(raw)) {
    return raw
      .map(item => convertProp(ctx, item, schema.items ?? {}, depth + 1, propRefs, component))
      .filter(item => item !== DROP && item !== undefined);
  }
  if (isPlainObject(raw)) {
    // Materialized plain object (JSON objects, call-step values, inline AST literals).
    // Untyped objects (e.g. Table rows / Chart data items) still recurse so
    // expressions nested in them are normalized and validated (not left as raw
    // lang-core AST nodes).
    const branch = pickBranch(schema, raw);
    const properties = branch?.properties;
    // Form field objects carry their type on the sibling `type` prop
    // (`"date"`, `"number"`, `"slider"`).
    const fieldKind = properties !== undefined && 'type' in properties && 'value' in properties
      ? raw.type
      : undefined;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (properties && !(key in properties)) {
        defineSafe(out, key, value === undefined ? null : value);
        continue;
      }
      let childSchema = properties ? properties[key]! : {};
      if (key === 'value' && fieldKind === 'date') childSchema = { ...childSchema, format: 'date' };
      if (key === 'value' && (fieldKind === 'number' || fieldKind === 'slider')) childSchema = { type: 'number' };
      const converted = convertProp(ctx, value, childSchema, depth + 1, propRefs, component);
      if (converted !== DROP && converted !== undefined) defineSafe(out, key, converted);
    }
    fillDefaults(out, branch ?? schema);
    return out;
  }
  return raw;
}

/** Pick the anyOf branch matching an object (required keys present, most known keys). */
function pickBranch(schema: JsonSchema, value: Record<string, unknown>): JsonSchema | undefined {
  if (!schema.anyOf) return schema;
  let best: JsonSchema | undefined;
  let bestScore = -1;
  for (const branch of schema.anyOf) {
    if (branch.type !== 'object') continue;
    const props = branch.properties ?? {};
    if (!(branch.required ?? []).every(key => key in value)) continue;
    const known = Object.keys(value).filter(key => key in props).length;
    if (known > bestScore) {
      best = branch;
      bestScore = known;
    }
  }
  return best ?? schema.anyOf.find(branch => branch.type === 'object');
}

/** Fill schema defaults into a plain object. */
function fillDefaults(target: Record<string, unknown>, schema: JsonSchema): void {
  for (const [key, prop] of Object.entries(schema.properties ?? {})) {
    const current = target[key];
    if (current === undefined && prop.default !== undefined) {
      defineSafe(target, key, structuredClone(prop.default));
      continue;
    }
    if (prop.default !== undefined && prop.type === 'object' && isPlainObject(current)) {
      fillDefaults(current as Record<string, unknown>, prop);
    }
  }
}

/** True when `key` names a prop of `spec` (own keys only; `__proto__` and friends are never props). */
function isDeclaredProp(spec: ComponentSpec, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(spec.propsSchema.properties ?? {}, key);
}

const TEXT_WEIGHTS = new Set(['normal', 'medium', 'semibold', 'bold']);
const TEXT_TONES = new Set(['default', 'muted', 'accent', 'success', 'warning', 'danger']);
const TEXT_VARIANTS = new Set(['body', 'title', 'subtitle', 'caption', 'label', 'code', 'muted']);
const CHART_KINDS: Record<string, string> = {
  line: 'line', bar: 'bar', area: 'area', pie: 'pie', doughnut: 'pie', donut: 'pie',
};
const TOOL_DATA_REF = /^tool:[A-Za-z0-9_.:-]+$/;

function compareSortValues(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (a === null || a === undefined) return b === null || b === undefined ? 0 : 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

/**
 * Deterministic loose normalization of common real-model shape mistakes
 * (design 6.4 style): keeps the intended artifact and records a warning.
 * Runs on a mutable copy of the raw props before the compiler's prop loop, so
 * it can also consume undeclared convenience props (`Table.title`,
 * `Table.defaultSort`, Chart.js `type`/`options`) rather than flagging them.
 */
/** Materialize pure literal AST values (lang-core leaves some nested literals as AST nodes). */
function literalOrValue(value: unknown): unknown {
  if (isAstLike(value) && isPureLiteral(value)) return literalValue(value);
  if (Array.isArray(value)) return value.map(literalOrValue);
  return value;
}

function normalizeComponentProps(ctx: Ctx, spec: ComponentSpec, rawProps: Record<string, unknown>, basePath: string): void {
  if (spec.name === 'Text' || spec.name === 'Card' || spec.name === 'Table' || spec.name === 'Chart' || spec.name === 'Choice' || spec.name === 'Tabs' || spec.name === 'Accordion') {
    for (const key of Object.keys(rawProps)) {
      const value = rawProps[key];
      const materialized = literalOrValue(value);
      if (materialized !== value) rawProps[key] = materialized;
    }
  }
  switch (spec.name) {
    case 'Text': {
      const weight = rawProps.weight;
      if (typeof weight === 'string' && !TEXT_WEIGHTS.has(weight) && TEXT_TONES.has(weight)) {
        if (rawProps.tone === undefined || rawProps.tone === 'default') rawProps.tone = weight;
        delete rawProps.weight;
        markNormalized(ctx, 'TYPE_MISMATCH', basePath, `Text.weight ${JSON.stringify(weight)} to tone`);
      }
      const variant = rawProps.variant;
      if (typeof variant === 'string' && !TEXT_VARIANTS.has(variant) && TEXT_TONES.has(variant)) {
        if (rawProps.tone === undefined || rawProps.tone === 'default') rawProps.tone = variant;
        delete rawProps.variant;
        markNormalized(ctx, 'TYPE_MISMATCH', basePath, `Text.variant ${JSON.stringify(variant)} to tone`);
      }
      return;
    }
    case 'Card': {
      if (typeof rawProps.children === 'string' && Array.isArray(rawProps.title)) {
        const children = rawProps.children;
        rawProps.children = rawProps.title;
        rawProps.title = children;
        markNormalized(ctx, 'TYPE_MISMATCH', basePath, 'Card(title, children) argument order swapped');
      }
      return;
    }
    case 'Table': {
      let columns: string[] | undefined;
      if (Array.isArray(rawProps.columns)) {
        const original = rawProps.columns;
        const normalized = original.map((item) => {
          if (typeof item === 'string') return item;
          if (isPlainObject(item)) {
            const record = item as Record<string, unknown>;
            for (const key of ['key', 'name', 'field', 'id', 'label', 'header', 'title']) {
              if (typeof record[key] === 'string' && (record[key] as string).length > 0) return record[key] as string;
            }
          }
          return item;
        });
        if (normalized.some((item, index) => item !== original[index])) {
          rawProps.columns = normalized;
          markNormalized(ctx, 'TYPE_MISMATCH', basePath, 'Table column objects to column-key strings');
        }
        if (normalized.every((item): item is string => typeof item === 'string')) columns = normalized;
      } else if (rawProps.columns === undefined && Array.isArray(rawProps.rows)) {
        const first = rawProps.rows.find(isPlainObject) as Record<string, unknown> | undefined;
        if (first) {
          const keys = Object.keys(first);
          if (keys.length > 0) {
            rawProps.columns = keys;
            columns = keys;
            markNormalized(ctx, 'SHAPE_MISMATCH', basePath, 'derived Table.columns from row keys');
          }
        }
      }
      if (Array.isArray(rawProps.rows) && rawProps.rows.length > 0 && rawProps.rows.every(Array.isArray) && columns && columns.length > 0) {
        rawProps.rows = (rawProps.rows as unknown[][]).map((row) => {
          const out: Record<string, unknown> = {};
          columns!.forEach((column, index) => defineSafe(out, column, row[index] === undefined ? null : row[index]));
          return out;
        });
        markNormalized(ctx, 'TYPE_MISMATCH', basePath, 'Table row arrays to row objects keyed by column');
      }
      if (typeof rawProps.title === 'string' && rawProps.caption === undefined) {
        rawProps.caption = rawProps.title;
        delete rawProps.title;
        markNormalized(ctx, 'UNKNOWN_PROP', basePath, 'Table.title to caption');
      } else if (rawProps.title !== undefined) {
        delete rawProps.title;
        markNormalized(ctx, 'UNKNOWN_PROP', basePath, 'dropped unsupported Table.title (caption already set)');
      }
      const applyDefaultSort = (spec: unknown, label: string): void => {
        const sortSpec = isPlainObject(spec) ? spec as Record<string, unknown> : undefined;
        const key = sortSpec && typeof sortSpec.key === 'string' ? sortSpec.key : undefined;
        if (key && Array.isArray(rawProps.rows) && rawProps.rows.every(isPlainObject)) {
          const direction = sortSpec?.direction === 'desc' ? -1 : 1;
          const rows = [...(rawProps.rows as Record<string, unknown>[])];
          rows.sort((a, b) => direction * compareSortValues(a[key], b[key]));
          rawProps.rows = rows;
        }
        markNormalized(ctx, 'UNKNOWN_PROP', basePath, `${label} applied to rows and removed`);
      };
      if (isPlainObject(rawProps.sortable)) {
        const spec = rawProps.sortable;
        delete rawProps.sortable;
        applyDefaultSort(spec, 'Table.defaultSort');
      }
      if (rawProps.defaultSort !== undefined) {
        const spec = rawProps.defaultSort;
        delete rawProps.defaultSort;
        applyDefaultSort(spec, 'Table.defaultSort');
      }
      if (rawProps.dataRef !== undefined && typeof rawProps.dataRef === 'string' && !TOOL_DATA_REF.test(rawProps.dataRef) && Array.isArray(rawProps.rows) && rawProps.rows.length > 0) {
        const label = rawProps.dataRef;
        const caption = rawProps.caption;
        const filterable = rawProps.filterable;
        delete rawProps.dataRef;
        if (caption === undefined) {
          rawProps.caption = label;
        } else if (typeof caption === 'boolean') {
          rawProps.caption = label;
          rawProps.filterable = caption;
          if (typeof filterable === 'boolean') rawProps.sortable = filterable;
        }
        markNormalized(ctx, 'EXPR_UNSAFE', basePath, `moved non-tool Table.dataRef ${JSON.stringify(label)} out of dataRef (inline rows present)`);
      }
      return;
    }
    case 'Chart': {
      if (typeof rawProps.type === 'string') {
        const mapped = CHART_KINDS[rawProps.type.toLowerCase()];
        if (mapped !== undefined && rawProps.kind === undefined) {
          rawProps.kind = mapped;
          delete rawProps.type;
          markNormalized(ctx, 'TYPE_MISMATCH', basePath, `Chart.type ${JSON.stringify(rawProps.type)} to kind ${JSON.stringify(mapped)}`);
        } else if (rawProps.kind !== undefined) {
          delete rawProps.type;
          markNormalized(ctx, 'UNKNOWN_PROP', basePath, 'dropped Chart.type (kind already set)');
        }
      }
      if (typeof rawProps.kind === 'string') {
        const mapped = CHART_KINDS[rawProps.kind.toLowerCase()];
        if (mapped !== undefined && mapped !== rawProps.kind) {
          const original = rawProps.kind;
          rawProps.kind = mapped;
          markNormalized(ctx, 'TYPE_MISMATCH', basePath, `Chart.kind ${JSON.stringify(original)} to ${JSON.stringify(mapped)}`);
        }
      }
      const data = rawProps.data;
      if (isPlainObject(data)) {
        const record = data as Record<string, unknown>;
        if (Array.isArray(record.labels) && Array.isArray(record.datasets)) {
          const labels = record.labels;
          const datasets = record.datasets.filter(isPlainObject) as Record<string, unknown>[];
          if (labels.length > 0 && datasets.length > 0) {
            const xKey = typeof rawProps.x === 'string' && rawProps.x.length > 0 ? rawProps.x : 'label';
            const series = datasets.map((entry, index) => typeof entry.label === 'string' && entry.label.length > 0 ? entry.label : `series${index + 1}`);
            const rows = labels.map((label, rowIndex) => {
              const row: Record<string, unknown> = {};
              defineSafe(row, xKey, label);
              datasets.forEach((entry, datasetIndex) => {
                const values = Array.isArray(entry.data) ? entry.data : [];
                defineSafe(row, series[datasetIndex]!, values[rowIndex] === undefined ? null : values[rowIndex]);
              });
              return row;
            });
            rawProps.data = rows;
            if (rawProps.x === undefined || rawProps.x === null) rawProps.x = xKey;
            if (rawProps.series === undefined || rawProps.series === null) rawProps.series = series;
            markNormalized(ctx, 'SHAPE_MISMATCH', basePath, `Chart.js labels/datasets object to ${rows.length} row(s)`);
          }
        }
      }
      if (isPlainObject(rawProps.options)) {
        const options = rawProps.options as Record<string, unknown>;
        if (rawProps.title === undefined && typeof options.title === 'string') rawProps.title = options.title;
        delete rawProps.options;
        markNormalized(ctx, 'SHAPE_MISMATCH', basePath, 'moved Chart options object into chart props');
      }
      if (isPlainObject(rawProps.title)) {
        const options = rawProps.title as Record<string, unknown>;
        if (typeof options.title === 'string') rawProps.title = options.title;
        else delete rawProps.title;
        markNormalized(ctx, 'SHAPE_MISMATCH', basePath, 'moved Chart options object into chart props');
      }
      if (Array.isArray(rawProps.data) && rawProps.data.length > 0 && typeof rawProps.dataRef === 'string' && !TOOL_DATA_REF.test(rawProps.dataRef)) {
        const label = rawProps.dataRef;
        delete rawProps.dataRef;
        if (rawProps.title === undefined) rawProps.title = label;
        markNormalized(ctx, 'EXPR_UNSAFE', basePath, `moved non-tool Chart.dataRef ${JSON.stringify(label)} to title (inline data present)`);
      }
      return;
    }
    default:
      return;
  }
}

/** Wrap a lone non-container root (Code, Chart, Table, Text, ...) in a Stack. */
function wrapNonContainerRoot(ctx: Ctx, rootId: string): string {
  const node = ctx.nodes.get(rootId);
  if (!node) return rootId;
  const spec = specOf(ctx, node.type);
  if (!spec || spec.children) return rootId;
  if (!specOf(ctx, 'Stack')) return rootId;
  const id = nextNodeId(ctx);
  ctx.nodes.set(id, { id, type: 'Stack', props: {}, children: [rootId] });
  markNormalized(ctx, 'TYPE_MISMATCH', 'root', `non-container root ${node.type} wrapped in Stack`);
  return id;
}

// ---------------------------------------------------------------------------
// DSL parse result -> IR
// ---------------------------------------------------------------------------

function isElement(value: unknown): value is ElementNode {
  return isPlainObject(value) && value.type === 'element' && typeof value.typeName === 'string';
}

/** Compile a lang-core parse result into normalized nodes. */
export function compileParseResult(parsed: ParseResult, options: CompileOptions): CompileResult {
  const ctx = makeCtx(options);
  const lazyStatements = (parsed as ParseResult & {
    lazyStatements?: readonly { statementId: string; ast: unknown; templateSource: string }[];
  }).lazyStatements ?? [];
  for (const entry of lazyStatements) {
    ctx.statementIds.add(entry.statementId);
    ctx.lazy.set(entry.statementId, normalizeIrExpr(ctx, entry.ast));
  }

  const hasRootValue = parsed.root !== null && parsed.root !== undefined;
  const rootIsElement = hasRootValue && isElement(parsed.root);
  const rawRootId = rootIsElement ? compileElement(ctx, parsed.root as ElementNode, undefined) : null;
  const rootId = rawRootId ? wrapNonContainerRoot(ctx, rawRootId) : null;

  // lang-core issues that are not attached to a materialized node. A
  // missing-required / null-required for a ref-typed prop (`Choice([a, b])`
  // leaves `options` as loose string refs that lang-core cannot resolve) is
  // re-checked by the validator from propRefs instead.
  for (const issue of parsed.meta.errors ?? []) {
    const raw = { ...(issue as unknown as Record<string, unknown>) };
    if ((raw.code === 'missing-required' || raw.code === 'null-required') && isRefPropIssue(ctx, raw)) continue;
    translateLangIssue(ctx, raw, rootIsElement);
  }

  if (!rootIsElement && !ctx.errors.some(err => err.code === 'PARSE_ERROR')) {
    ctx.errors.unshift({
      code: 'PARSE_ERROR',
      path: 'root',
      message: hasRootValue
        ? 'root must be a container component such as Stack(...)'
        : 'program has no root component: start with `root = Stack([...])`',
      fix: 'root = Stack([Text("…")])',
    });
  }

  for (const orphan of parsed.meta.orphaned ?? []) {
    ctx.warnings.push({
      code: 'UNREACHABLE_STATEMENT',
      path: `statement:${orphan}`,
      message: `statement "${orphan}" is not reachable from root`,
      statementId: orphan,
    });
  }
  // lang-core drops unresolved references from the output. On complete input
  // they are either cycles (the name is a defined statement) or dangling
  // references; on truncated input they may just be content still streaming,
  // so the preview keeps the safe prefix without errors.
  if (!parsed.meta.incomplete) {
    for (const name of parsed.meta.unresolved ?? []) {
      if (ctx.statementIds.has(name)) {
        ctx.errors.push({
          code: 'CYCLE', path: `statement:${name}`, message: `component reference cycle through "${name}"`,
          got: name, fix: 'break the cycle so children form a tree',
        });
      } else {
        ctx.errors.push({
          code: 'DANGLING_REF', path: 'references', message: `reference "${name}" does not resolve to a component`,
          got: name, fix: 'define the statement or reference an existing component id',
        });
      }
    }
  }
  return finalize(ctx, rootId, { ...(parsed.stateDeclarations ?? {}) }, []);
}

function compileElement(ctx: Ctx, element: ElementNode, statementId: string | undefined): string {
  const id = nextNodeId(ctx);
  const type = element.typeName;
  // `''` suppresses the inherited statementId for elements compiled inside a
  // nested ref slot (they are inline nodes, not top-level statements).
  const sid = statementId === '' ? undefined : statementId ?? element.statementId;
  const spec = specOf(ctx, type);
  if (!spec) {
    // lang-core already reported unknown-component; keep a marker node so
    // enclosing children lists and ids stay stable.
    ctx.nodes.set(id, { id, type, props: {}, ...(sid ? { statementId: sid } : {}) });
    return id;
  }
  if (sid) ctx.statementIds.add(sid);
  const props: Record<string, unknown> = {};
  const childKey = childPropKey(spec);
  const children: string[] = [];
  const propSchema = spec.propsSchema.properties ?? {};
  const rawProps: Record<string, unknown> = { ...((element.props ?? {}) as Record<string, unknown>) };
  normalizeComponentProps(ctx, spec, rawProps, `${sid ? `statement:${sid}` : 'root'}.props`);
  const keys = [...Object.keys(propSchema), ...Object.keys(rawProps).filter(key => !(key in propSchema))];
  let propRefs: Record<string, PropRef[]> | undefined;
  for (const key of keys) {
    if (!(key in rawProps)) continue;
    const raw = rawProps[key];
    if (raw === undefined) continue;
    if (!isDeclaredProp(spec, key)) {
      // lang-core drops arguments past the last declared prop before they
      // reach the element; a key that is still here came from a tolerant
      // parse and is reported like a JSON unknown prop.
      ctx.errors.push({
        code: 'UNKNOWN_PROP', path: `${sid ? `statement:${sid}` : 'root'}.props.${key}`, component: spec.name,
        message: `${spec.name} has no prop "${key}"`, got: key, expected: Object.keys(propSchema).join(' | '),
        fix: `available props: ${Object.keys(propSchema).join(', ')}`,
        ...(sid ? { statementId: sid } : {}),
      });
      continue;
    }
    if (key === childKey) {
      const list = Array.isArray(raw) ? raw : raw === null ? [] : [raw];
      list.forEach((entry, index) => {
        if (isElement(entry)) {
          children.push(compileElement(ctx, entry, undefined));
        } else if (typeof entry === 'string') {
          // lang-core leaves unresolved statement refs as strings; the
          // validator reports DANGLING_REF.
          children.push(REF_PREFIX + entry);
        } else if (entry === null) {
          // Empty positional placeholder for an optional slot: drop.
        } else if (isAstLike(entry)) {
          // Dynamic child expression (e.g. `@Each(rows, "r", @Text(r.a))`):
          // keep the normalized expression as an executable child node that
          // the renderer expands and the validator checks for safety.
          const cid = nextNodeId(ctx);
          ctx.nodes.set(cid, { id: cid, type: DYNAMIC_CHILD_TYPE, props: { value: normalizeIrExpr(ctx, entry) } });
          children.push(cid);
        } else {
          ctx.errors.push({
            code: 'TYPE_MISMATCH', path: `${sid ? `statement:${sid}` : 'root'}.children.${index}`, component: spec.name,
            message: `${spec.name}.children entries must be component references or @Each(...) expressions`,
            expected: 'component reference | @Each(...)', got: typeNameOf(entry),
            fix: `children: [Text("…")] or children: [@Each(items, "item", @Text(item))]`,
          });
        }
      });
      continue;
    }
    const slotSchema = propSchema[key] ?? {};
    const collected: PropRef[] = [];
    const converted = convertProp(ctx, raw, slotSchema, 0, collected, spec.name);
    if (collected.length > 0) {
      propRefs ??= {};
      propRefs[key] = collected;
    }
    if (converted !== DROP && converted !== undefined) defineSafe(props, key, converted);
  }
  if (propRefs) ctx.propRefs.set(id, propRefs);
  const record: CompiledNode = {
    id,
    type,
    ...(spec.version ? { componentVersion: spec.version } : {}),
    props,
    ...(childKey ? { children } : {}),
    ...(sid ? { statementId: sid } : {}),
    ...(propRefs ? { propRefs } : {}),
  };
  ctx.nodes.set(id, record);
  return id;
}

/** True when a lang-core missing/null-required issue is about a ref-typed prop (e.g. Choice.options). */
function isRefPropIssue(ctx: Ctx, issue: Record<string, unknown>): boolean {
  const comp = typeof issue.component === 'string' ? issue.component : undefined;
  const path = typeof issue.path === 'string' ? issue.path : '';
  if (!comp) return false;
  const spec = ctx.specs.get(comp) ?? componentByName(comp);
  const m = /\/([^/]+)$/.exec(path);
  if (!m) return false;
  const propSchema = spec?.propsSchema.properties?.[m[1]!];
  if (!propSchema) return false;
  return isRefSlot(propSchema) || (propSchema.type === 'array' && isRefSlot(propSchema.items));
}

/** Translate a lang-core parse issue into an IUI+ diagnostic. */
function translateLangIssue(
  ctx: Ctx,
  issue: { code?: string; component?: string; path?: string; message?: string; statementId?: string; available?: readonly string[]; [key: string]: unknown },
  rootIsElement: boolean,
): void {
  const code = issue.code ?? '';
  const base = issue.statementId ? `statement:${issue.statementId}` : 'root';
  const path = `${base}${issue.path ?? ''}`;
  const stmt = issue.statementId ? { statementId: issue.statementId } : {};
  switch (code) {
    case 'unknown-component': {
      const available = issue.available ?? [...ctx.specs.keys()];
      ctx.errors.push({
        code: 'UNKNOWN_COMPONENT',
        path,
        message: `unknown component "${issue.component}"`,
        component: issue.component,
        got: issue.component,
        expected: available.join(' | '),
        available,
        fix: `use one of: ${available.join(', ')}`,
        ...stmt,
      });
      return;
    }
    case 'unknown-function': {
      const name = /@([A-Za-z_][A-Za-z0-9_]*)/.exec(issue.message ?? '')?.[1] ?? issue.component ?? '?';
      ctx.errors.push({
        code: 'UNKNOWN_FUNCTION',
        path,
        message: issue.message ?? `unknown function @${name}`,
        component: issue.component,
        got: `@${name}`,
        fix: 'only @Data, @Each and the builtin list functions may be called',
        ...stmt,
      });
      return;
    }
    case 'missing-required':
    case 'null-required':
      ctx.errors.push({
        code: 'MISSING_PROP',
        path,
        message: issue.message ?? 'missing required prop',
        component: issue.component,
        ...stmt,
      });
      return;
    case 'excess-args':
      // Too many positional args: lang-core dropped the extras (positional
      // arguments past the last declared prop are otherwise ignored silently).
      // Report the overflow as an error so a model does not ship a program
      // whose fifth argument vanished; `got`/`expected` describe the count.
      ctx.errors.push({
        code: 'UNKNOWN_PROP',
        path,
        message: issue.message ?? 'too many positional arguments',
        component: issue.component,
        got: issue.got === undefined ? undefined : String(issue.got),
        expected: issue.declared === undefined ? undefined : String(issue.declared),
        fix: 'remove the extra positional argument(s) or use the trailing { prop: value } form',
        ...stmt,
      });
      return;
    case 'type-mismatch':
      ctx.errors.push({
        code: 'TYPE_MISMATCH',
        path,
        message: issue.message ?? 'type mismatch',
        component: issue.component,
        ...stmt,
      });
      return;
    case 'inline-reserved':
    case 'query-cycle':
      ctx.errors.push({
        code: 'EXPR_UNSAFE',
        path,
        message: issue.message ?? code,
        component: issue.component,
        ...stmt,
      });
      return;
    case 'no-root':
      if (!rootIsElement && !ctx.errors.some(err => err.code === 'PARSE_ERROR')) {
        ctx.errors.push({
          code: 'PARSE_ERROR',
          path: 'root',
          message: 'program has no root component: start with `root = Stack([...])`',
          fix: 'root = Stack([Text("…")])',
        });
      }
      return;
    default:
      ctx.warnings.push({
        code: 'PARSE_ERROR',
        path,
        message: issue.message ?? `lang-core issue: ${code}`,
        ...stmt,
      });
  }
}

function finalize(ctx: Ctx, rootId: string | null, state: Record<string, unknown>, computedOverride: readonly ComputedEntry[] | null): CompileResult {
  const nodes: CatalogNode[] = [];
  const seen = new Set<string>();
  const collect = (id: string): void => {
    if (seen.has(id)) return;
    const node = ctx.nodes.get(id);
    if (!node) return;
    seen.add(id);
    if (node.type !== '__value__') {
      nodes.push({
        id: node.id,
        type: node.type,
        ...(node.componentVersion ? { componentVersion: node.componentVersion } : {}),
        props: node.props,
        ...(node.children ? { children: node.children } : {}),
      });
    }
    if (node.children) for (const child of node.children) collect(child);
    // Inline elements nested inside prop values (Tabs tabs[].content,
    // Accordion items[].content, Choice options[]) are part of the program.
    const refs = ctx.propRefs.get(id);
    if (refs) {
      for (const entries of Object.values(refs)) {
        for (const entry of entries) if (entry.element) collect(entry.value);
      }
    }
    const collectInline = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) collectInline(item);
        return;
      }
      if (!isPlainObject(value)) return;
      const element = (value as Record<string, unknown>).__element;
      if (typeof element === 'string') collect(element);
      for (const nested of Object.values(value)) collectInline(nested);
    };
    collectInline(node.props);
  };
  if (rootId) collect(rootId);

  const computed: ComputedEntry[] = computedOverride !== null
    ? [...computedOverride]
    : [...ctx.lazy].map(([name, expr]) => ({ id: name, expr: exprToSource(expr) }));
  const stateKeys = Object.keys(state);
  const program: CatalogProgram | null = rootId
    ? {
      kind: 'catalog',
      root: rootId,
      nodes,
      ...(computed.length > 0 ? { computed } : {}),
      ...(stateKeys.length > 0 ? { state } : {}),
    }
    : null;
  return {
    program,
    errors: ctx.errors,
    warnings: ctx.warnings,
    fixes: ctx.fixes,
    normalized: ctx.normalized,
    nodes: ctx.nodes,
    state,
    computed,
    statementIds: [...ctx.statementIds],
  };
}

// ---------------------------------------------------------------------------
// JSON tree -> IR
// ---------------------------------------------------------------------------

interface JsonTree {
  type?: unknown;
  props?: unknown;
  children?: unknown;
  root?: unknown;
  nodes?: unknown;
  state?: unknown;
  computed?: unknown;
  statementId?: unknown;
  [key: string]: unknown;
}

function jsonTreeErrors(input: unknown): Diagnostic[] {
  if (!isPlainObject(input)) {
    return [{ code: 'PARSE_ERROR', path: '', message: 'JSON program must be an object', got: typeNameOf(input), fix: '{ "type": "Stack", "children": [{ "type": "Text", "props": { "text": "hi" } }] }' }];
  }
  if (typeof input.type !== 'string' && input.root === undefined) {
    return [{ code: 'PARSE_ERROR', path: '', message: 'JSON program needs a "type" (root component) or a "root" node reference', fix: '{ "type": "Stack", "children": [{ "type": "Text", "props": { "text": "hi" } }] }' }];
  }
  if (input.root !== undefined && (!isPlainObject(input.nodes) || typeof input.root !== 'string')) {
    return [{ code: 'PARSE_ERROR', path: 'nodes', message: 'named JSON programs need "root": "<name>" and "nodes": { "<name>": {...} }', got: typeNameOf(input.nodes) }];
  }
  return [];
}

/** Compile a JSON tree into the IR (same normalization as the DSL path). */
export function compileJsonTree(input: unknown, options: CompileOptions): CompileResult {
  const ctx = makeCtx(options);
  const structural = jsonTreeErrors(input);
  if (structural.length > 0) {
    return {
      program: null, errors: structural, warnings: [], fixes: [], normalized: false,
      nodes: ctx.nodes, state: {}, computed: [], statementIds: [],
    };
  }
  const tree = input as JsonTree;
  let rootId: string | null = null;
  if (tree.root !== undefined && tree.nodes !== undefined) {
    rootId = compileNamed(ctx, tree);
  } else {
    rootId = compileJsonNode(ctx, tree, 0);
  }
  if (rootId) rootId = wrapNonContainerRoot(ctx, rootId);
  const state = isPlainObject(tree.state) ? { ...tree.state } : {};
  const computed: ComputedEntry[] = Array.isArray(tree.computed)
    ? tree.computed.filter(isPlainObject).map((entry, index) => ({
      id: typeof entry.id === 'string' ? entry.id : `c_${index}`,
      expr: typeof entry.expr === 'string' ? entry.expr : exprToSource(convertJsonExpr(entry.expr)),
      ...(isPlainObject(entry.format) ? { format: entry.format } : {}),
    }))
    : [];
  return finalize(ctx, rootId, state, computed);
}

/** Named form: compile each node once, resolving `"name"` / `{ "$ref": "name" }` references (cycle-safe). */
function compileNamed(ctx: Ctx, tree: JsonTree): string {
  const raw = tree.nodes as Record<string, unknown>;
  const ids = new Map<string, string>();
  const compiling = new Set<string>();
  const namedRef: (name: string) => string = (name) => {
    if (!(name in raw)) {
      const id = nextNodeId(ctx);
      ctx.nodes.set(id, { id, type: '__value__', props: { value: null } });
      ctx.errors.push({ code: 'DANGLING_REF', path: `nodes.${name}`, message: `unknown node "${name}"`, available: Object.keys(raw).filter(key => key !== name) });
      return id;
    }
    // A reference back to a node still being compiled is a cycle: leave a
    // reference marker (unresolved by the validator -> CYCLE / DANGLING_REF).
    if (compiling.has(name)) return REF_PREFIX + name;
    return compileRef(name);
  };
  const compileRef = (name: string): string => {
    const done = ids.get(name);
    if (done) return done;
    const node = raw[name];
    if (!isPlainObject(node)) {
      const id = nextNodeId(ctx);
      ctx.nodes.set(id, { id, type: '__value__', props: { value: null } });
      ctx.errors.push({ code: 'DANGLING_REF', path: `nodes.${name}`, message: `unknown node "${name}"`, available: Object.keys(raw).filter(key => key !== name) });
      return id;
    }
    compiling.add(name);
    const sourceNode: Record<string, unknown> = { statementId: name };
    for (const [key, value] of Object.entries(node)) {
      if (key === 'statementId') continue;
      if (key === 'children' && Array.isArray(value)) {
        sourceNode.children = value.map(entry => materialize(entry, true));
      } else if (key === 'props' && isPlainObject(value)) {
        sourceNode.props = materialize(value);
      } else {
        sourceNode[key] = value;
      }
    }
    const id = compileJsonNode(ctx, sourceNode, 0, namedRef);
    compiling.delete(name);
    ids.set(name, id);
    return id;
  };
  const materialize = (value: unknown, childSlot = false): unknown => {
    if (typeof value === 'string' && childSlot && value in raw && isPlainObject(raw[value])) return refNode(value);
    if (isPlainObject(value) && typeof value.$ref === 'string' && typeof value.type !== 'string') return refNode(value.$ref);
    if (Array.isArray(value)) return value.map(item => materialize(item, childSlot));
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(value)) defineSafe(out, key, materialize(v, false));
      return out;
    }
    return value;
  };
  /** A named reference inside props/children: resolved to the node id, or left for the validator to resolve/report. */
  const refNode = (name: string): { __ref: string } => ({ __ref: name });
  void namedRef;
  if (typeof tree.root !== 'string' || !(tree.root in raw)) {
    ctx.errors.push({ code: 'DANGLING_REF', path: 'root', message: `root node "${String(tree.root)}" is not defined`, available: Object.keys(raw) });
    return nextNodeId(ctx);
  }
  ctx.namedRef = namedRef;
  ctx.namedHas = (name) => name in raw;
  try {
    return compileRef(tree.root);
  } finally {
    ctx.namedRef = undefined;
    ctx.namedHas = undefined;
  }
}

function compileJsonNode(ctx: Ctx, node: unknown, depth: number, namedRef?: (name: string) => string): string {
  if (!isPlainObject(node) || typeof node.type !== 'string') {
    const id = nextNodeId(ctx);
    ctx.nodes.set(id, { id, type: '__value__', props: { value: null } });
    ctx.errors.push({ code: 'PARSE_ERROR', path: 'nodes', message: 'every JSON node needs a string "type"', got: typeNameOf(node), fix: '{ "type": "Text", "props": { "text": "..." } }' });
    return id;
  }
  if (depth > LIMITS.maxDepth + 1) {
    const id = nextNodeId(ctx);
    ctx.nodes.set(id, { id, type: '__value__', props: { value: null } });
    ctx.errors.push({ code: 'LIMIT_EXCEEDED', path: 'nodes', message: `node depth exceeds ${LIMITS.maxDepth}`, fix: 'flatten the tree' });
    return id;
  }
  const id = nextNodeId(ctx);
  const type = node.type;
  const spec = specOf(ctx, type);
  const sid = typeof node.statementId === 'string' ? node.statementId : undefined;
  if (!spec) {
    ctx.nodes.set(id, { id, type, props: {}, ...(sid ? { statementId: sid } : {}) });
    const available = [...ctx.specs.keys()];
    ctx.errors.push({
      code: 'UNKNOWN_COMPONENT', path: sid ? `statement:${sid}` : 'nodes', message: `unknown component "${type}"`,
      component: type, got: type, available, fix: `use one of: ${available.join(', ')}`,
    });
    return id;
  }
  if (sid) ctx.statementIds.add(sid);
  const childKey = childPropKey(spec);
  const propSchema = spec.propsSchema.properties ?? {};
  const rawProps: Record<string, unknown> = { ...(isPlainObject(node.props) ? node.props : {}) };
  // Top-level keys other than node metadata are props too (design 6.4 loose normalization).
  const looseKeys: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'props' || key === 'children' || key === 'statementId') continue;
    if (!(key in rawProps)) {
      defineSafe(rawProps, key, value);
      looseKeys.push(key);
    }
  }
  if (looseKeys.length > 0) {
    markNormalized(ctx, 'SHAPE_MISMATCH', `${sid ?? 'nodes'}.props`, `moved top-level prop(s) ${looseKeys.join(', ')} into props`);
  }
  if (!isPlainObject(node.props) && node.props !== undefined) {
    ctx.errors.push({ code: 'TYPE_MISMATCH', path: `${sid ?? 'nodes'}.props`, message: 'node "props" must be an object', got: typeNameOf(node.props) });
  }
  if (node.children !== undefined && !Array.isArray(node.children)) {
    ctx.errors.push({ code: 'TYPE_MISMATCH', path: `${sid ?? 'nodes'}.children`, message: 'node "children" must be an array of nodes', got: typeNameOf(node.children), fix: '"children": [{ "type": "Text", ... }]' });
  }
  normalizeComponentProps(ctx, spec, rawProps, `${sid ?? 'nodes'}.props`);
  const props: Record<string, unknown> = {};
  const children: string[] = [];
  const keys = [...Object.keys(propSchema), ...Object.keys(rawProps).filter(key => !(key in propSchema))];
  let propRefs: Record<string, PropRef[]> | undefined;
  for (const key of keys) {
    if (!(key in rawProps)) continue;
    const raw = rawProps[key];
    if (raw === undefined) continue;
    if (key === childKey) {
      // `node.children` takes precedence over a `props.children` copy.
      if (Array.isArray(node.children)) continue;
      const list = Array.isArray(raw) ? raw : raw === null ? [] : [raw];
      for (const entry of list) {
        const child = childFromJson(ctx, entry, 1, namedRef, spec.name);
        if (child !== null) children.push(child);
      }
      continue;
    }
    const slotSchema = propSchema[key] ?? {};
    const collected: PropRef[] = [];
    const converted = convertProp(ctx, raw, slotSchema, 0, collected, spec.name);
    if (collected.length > 0) {
      propRefs ??= {};
      propRefs[key] = collected;
    }
    if (converted !== DROP && converted !== undefined) defineSafe(props, key, converted);
  }
  if (propRefs) ctx.propRefs.set(id, propRefs);
  if (childKey && Array.isArray(node.children)) {
    for (const entry of node.children) {
      const child = childFromJson(ctx, entry, 1, namedRef, spec.name);
      if (child !== null) children.push(child);
    }
  }
  ctx.nodes.set(id, {
    id,
    type,
    ...(spec.version ? { componentVersion: spec.version } : {}),
    props,
    ...(childKey ? { children } : {}),
    ...(sid ? { statementId: sid } : {}),
    ...(propRefs ? { propRefs } : {}),
  });
  return id;
}

function childFromJson(ctx: Ctx, entry: unknown, depth: number, namedRef?: (name: string) => string, parent?: string): string | null {
  if (typeof entry === 'string') {
    if (namedRef && ctx.namedHas?.(entry)) return namedRef(entry);
    // `children: ["Text", "Card"]` (component type names) -> generated node
    // ids in order, design 6.4 loose normalization.
    if (ctx.specs.has(entry)) {
      markNormalized(ctx, 'SHAPE_MISMATCH', `${parent ?? 'nodes'}.children`, `component type name "${entry}" to a node`);
      return compileJsonNode(ctx, { type: entry }, depth, namedRef);
    }
    return namedRef ? namedRef(entry) : REF_PREFIX + entry;
  }
  if (isPlainObject(entry)) {
    if (typeof entry.type !== 'string') {
      if (typeof entry.__ref === 'string' && namedRef) {
        // Cycle-safe reference to another named node (or a dangling one).
        const name = entry.__ref;
        return namedRef(name);
      }
      if (typeof entry.$ref === 'string') return namedRef ? namedRef(entry.$ref) : REF_PREFIX + entry.$ref;
      if (typeof entry.ref === 'string') return namedRef ? namedRef(entry.ref) : REF_PREFIX + entry.ref;
      if (typeof entry.k === 'string' && AST_KEYS.has(entry.k)) {
        const id = nextNodeId(ctx);
        ctx.nodes.set(id, { id, type: DYNAMIC_CHILD_TYPE, props: { value: normalizeIrExpr(ctx, entry) } });
        return id;
      }
    }
    return compileJsonNode(ctx, entry, depth, namedRef);
  }
  ctx.errors.push({
    code: 'TYPE_MISMATCH', path: `${parent ?? 'nodes'}.children`, component: parent,
    message: 'children entries must be component nodes, references or dynamic expressions',
    expected: 'node | string reference | @Each(...) expression', got: typeNameOf(entry),
    fix: '"children": [{ "type": "Text", "props": { "text": "…" } }]',
  });
  return null;
}

/** JSON prop values that are expression objects `{ k: 'call' | ... }` are kept as Expr; plain JSON stays as-is. */
function convertJsonExpr(value: unknown): Expr {
  if (isPlainObject(value) && typeof value.k === 'string') return value as unknown as Expr;
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return { k: 'lit', v: value };
  if (Array.isArray(value)) return { k: 'arr', items: value.map(convertJsonExpr) };
  if (isPlainObject(value)) return { k: 'obj', entries: Object.entries(value).map(([key, v]) => [key, convertJsonExpr(v)] as const) };
  return { k: 'lit', v: null };
}
