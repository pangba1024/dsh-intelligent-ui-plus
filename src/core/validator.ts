/**
 * Validator: compiled IR -> diagnostics (design 6.4 pipeline steps 2–5).
 *
 * Checks, in order:
 * 1. references: every child / `@ref:` resolves, no cycles, no duplicate ids;
 * 2. component profile membership is checked by the compile entry (NOT_IN_PROFILE
 *    with available + suggestedProfile) before the validator runs;
 * 3. props against the component's JSON Schema subset (unknown props,
 *    required, types, enums, bounds, array items, nested objects, anyOf);
 * 4. semantic rules: component `rules` (Table/Chart exactlyOne), Chart shape
 *    (x + series present in data rows), Button action shape + https-only URL;
 * 5. expressions: function whitelist, unsafe member keys, `@Data` dataRef
 *    validity (`tool:<id>`), references to declared statements / `$state`,
 *    `@Data` usage in Table/Chart rows/data;
 * 6. limits: node count, depth, text length, rows/columns/series, expression
 *    length, canonical program size.
 *
 * `normalizeProgram` fills defaults and orders props (already done by the
 * compiler); the validator returns `Skipped` markers for dynamic expressions
 * so they are not flagged as type errors.
 */
import type { Diagnostic } from '../shared/errors';
import type { CatalogNode, CatalogProgram } from '../shared/types';
import type { ComponentSpec, JsonSchema } from './registry-types';
import { componentByName } from './registry';
import { isPlainObject, typeNameOf } from './canonical';
import type { CompiledNode, CompileResult } from './compiler';
import { DYNAMIC_CHILD_TYPE, TEMPLATE_SOURCE_KEY } from './compiler';
import { REF_PREFIX, isRefMarker } from './ref';
import {
  exprMaxText, exprRefs, exprSize, exprToSource, normalizeExpr, setTemplateNodeParser, type Expr, type ExprIssue,
} from './expr';
import { LIMITS } from './limits';
import { parseTemplateAst } from './parser';

setTemplateNodeParser(parseTemplateAst);

/** Marker for a prop value that is a dynamic expression (validated for safety, not for static type). */
export const DYNAMIC = Symbol('dynamic');

export interface ValidateOptions {
  readonly components: readonly ComponentSpec[];
  /** dataRef ids the Host has registered for this session (`tool:call_123`); undefined = skip the registry check (shape only). */
  readonly dataRefs?: ReadonlySet<string> | 'any';
  /** Declared `$state` names (from the compiler). */
  readonly stateNames?: ReadonlySet<string>;
  /** Container component names allowed for `root` (defaults: every `children: true` component). */
  readonly rootTypes?: readonly string[];
}

export interface ValidateOutcome {
  readonly errors: Diagnostic[];
  readonly warnings: Diagnostic[];
  readonly fixes: string[];
}

interface Vctx {
  readonly errors: Diagnostic[];
  readonly warnings: Diagnostic[];
  readonly fixes: string[];
  readonly nodes: ReadonlyMap<string, CompiledNode>;
  readonly specs: ReadonlyMap<string, ComponentSpec>;
  readonly statementIds: ReadonlySet<string>;
  readonly options: ValidateOptions;
  /** Statement id -> component node (for error paths). */
  nodeIds: Set<string>;
}

const MAX_DATA_REF = /^tool:[A-Za-z0-9_.:-]{1,120}$/;

/** Validate a compiled run (DSL or JSON). Pure. */
export function validateCompiled(compiled: CompileResult, options: ValidateOptions): ValidateOutcome {
  const specs = new Map(options.components.map(spec => [spec.name, spec]));
  const ctx: Vctx = {
    errors: [], warnings: [], fixes: [],
    nodes: compiled.nodes,
    specs,
    statementIds: new Set(compiled.statementIds),
    options,
    nodeIds: new Set(),
  };
  const program = compiled.program;
  if (!program) {
    // Structural errors (PARSE_ERROR / empty program) already reported by the compiler.
    const out = dedupe(compiled.errors, compiled.warnings, compiled.fixes);
    return out;
  }
  // 1. Root checks.
  const root = program.nodes.find(node => node.id === program.root);
  const rootSpec = root ? specOf(ctx, root.type) : undefined;
  const rootAllowed = options.rootTypes ?? options.components.filter(spec => spec.children).map(spec => spec.name);
  if (root && rootSpec && !rootAllowed.includes(root.type)) {
    ctx.errors.push({
      code: 'TYPE_MISMATCH', path: 'root', component: root.type,
      message: `root must be a container (${rootAllowed.join(', ')}), got ${root.type}`,
      expected: rootAllowed.join(' | '), got: root.type,
      fix: `root = Stack([${root.type}(...)])`,
    });
  }
  // 2. Reference graph: children, refs, duplicates, cycles.
  checkReferences(ctx, program);
  // 3. Props per node.
  for (const node of program.nodes) checkNode(ctx, node, program);
  // 4. Limits.
  checkLimits(ctx, compiled, program);
  const limits = dedupe(compiled.errors, compiled.warnings, compiled.fixes, ctx);
  return limits;
}

function dedupe(errors: readonly Diagnostic[], warnings: readonly Diagnostic[], fixes: readonly string[], ctx?: Vctx): ValidateOutcome {
  const all = [...errors, ...(ctx?.errors ?? [])];
  const seen = new Set<string>();
  const out: Diagnostic[] = [];
  for (const err of all) {
    const key = `${err.code}|${err.path ?? ''}|${err.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(err);
  }
  const wseen = new Set<string>();
  const wout: Diagnostic[] = [];
  for (const w of [...warnings, ...(ctx?.warnings ?? [])]) {
    const key = `${w.code}|${w.path ?? ''}|${w.message}`;
    if (wseen.has(key)) continue;
    wseen.add(key);
    wout.push(w);
  }
  const fout = [...new Set([...fixes, ...(ctx?.fixes ?? [])])];
  return { errors: out, warnings: wout, fixes: fout };
}

function specOf(ctx: Vctx, type: string): ComponentSpec | undefined {
  return ctx.specs.get(type) ?? componentByName(type);
}

function nodePath(ctx: Vctx, node: { id: string; statementId?: string }): string {
  const n = ctx.nodes.get(node.id);
  const sid = node.statementId ?? n?.statementId;
  return sid ? `statement:${sid}` : `nodes.${node.id}`;
}

function checkReferences(ctx: Vctx, program: CatalogProgram): void {
  const ids = new Set(program.nodes.map(node => node.id));
  const statementNodes = new Map<string, string>();
  for (const node of program.nodes) {
    const raw = ctx.nodes.get(node.id);
    if (raw?.statementId) {
      if (statementNodes.has(raw.statementId)) {
        ctx.errors.push({ code: 'DUPLICATE_ID', path: `statement:${raw.statementId}`, message: `duplicate statement id "${raw.statementId}"`, fix: 'rename one of the statements' });
      }
      statementNodes.set(raw.statementId, node.id);
    }
  }
  const inDegree = new Map<string, number>();
  const edges = new Map<string, string[]>();
  for (const node of program.nodes) edges.set(node.id, []);
  const addEdge = (from: string, to: string): void => {
    edges.get(from)!.push(to);
    inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
  };
  const reportRef = (from: string, rawRef: string, where = 'children'): void => {
    // A ref to a known statement resolves; anything else is dangling.
    const target = statementNodes.get(rawRef);
    if (target) {
      addEdge(from, target);
      return;
    }
    const valid = [...statementNodes.keys(), ...ids].filter(key => key !== rawRef);
    ctx.errors.push({
      code: 'DANGLING_REF', path: `${nodePath(ctx, { id: from })}.${where}`, message: `reference "${rawRef}" does not resolve to a component`, got: rawRef,
      available: valid.slice(0, 20), fix: valid.length > 0 ? `use one of: ${valid.slice(0, 10).join(', ')}` : undefined,
    });
  };
  for (const node of program.nodes) {
    const raw = ctx.nodes.get(node.id);
    if (!raw) continue;
    for (const child of raw.children ?? []) {
      if (isRefMarker(child)) reportRef(node.id, child.slice(REF_PREFIX.length));
      else if (ids.has(child)) addEdge(node.id, child);
      else reportRef(node.id, child);
    }
    // Nested component references inside props (Tabs `tabs[].content`,
    // Accordion `items[].content`, Choice `options[]`): a `@ref:` marker
    // resolves by statement name; an inline element is already a node id.
    for (const [key, entries] of Object.entries(raw.propRefs ?? {})) {
      for (const entry of entries) {
        if (entry.element) {
          if (ids.has(entry.value)) addEdge(node.id, entry.value);
        } else {
          reportRef(node.id, entry.value, `props.${key}`);
        }
      }
    }
  }
  // Duplicate node ids in the IR program.
  const seenIds = new Set<string>();
  for (const node of program.nodes) {
    if (seenIds.has(node.id)) {
      ctx.errors.push({ code: 'DUPLICATE_ID', path: `nodes.${node.id}`, message: `duplicate node id "${node.id}"`, fix: 'give every node a unique id' });
    }
    seenIds.add(node.id);
  }
  // Cycle detection (Kahn over the node graph).
  const start = program.root;
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): void => {
    const st = state.get(id);
    if (st === 2) return;
    if (st === 1) {
      const at = stack.indexOf(id);
      const cycle = [...stack.slice(at), id].map(key => key).join(' -> ');
      ctx.errors.push({ code: 'CYCLE', path: `nodes.${id}`, message: `component reference cycle: ${cycle}`, fix: 'break the cycle so children form a tree' });
      return;
    }
    state.set(id, 1);
    stack.push(id);
    for (const next of edges.get(id) ?? []) if (ids.has(next)) visit(next);
    stack.pop();
    state.set(id, 2);
  };
  if (start) visit(start);
  // Nodes not reachable from root in the IR.
  for (const node of program.nodes) {
    if (!state.has(node.id)) {
      ctx.warnings.push({ code: 'UNREACHABLE_STATEMENT', path: `nodes.${node.id}`, message: `node "${node.id}" is not reachable from root` });
    }
  }
}

/** Validate one node's props against its schema and semantic rules. */
function checkNode(ctx: Vctx, node: CatalogNode, program: CatalogProgram): void {
  if (node.type === DYNAMIC_CHILD_TYPE) {
    // Dynamic child expression (`@Each(...)`): validated for safety / whitelist
    // / dataRef / limits, not for a static component type.
    const value = node.props.value;
    if (isExprObject(value)) checkExpr(ctx, value, nodePath(ctx, node), DYNAMIC_CHILD_TYPE, true);
    return;
  }
  const spec = specOf(ctx, node.type);
  if (!spec) {
    // Unknown components are reported by the compiler; keep going.
    return;
  }
  const path = nodePath(ctx, node);
  if (typeof node.props.dataRef === 'string' && !MAX_DATA_REF.test(node.props.dataRef)) {
    ctx.errors.push({
      code: 'EXPR_UNSAFE', path: `${path}.props.dataRef`, component: spec.name,
      message: `invalid dataRef "${node.props.dataRef}": expected tool:<toolCallId>`,
      got: node.props.dataRef, fix: 'dataRef: "tool:<toolCallId>"',
    });
  }
  const schema = spec.propsSchema;
  const props = node.props;
  const properties = schema.properties ?? {};
  const required = new Set(schema.required ?? []);
  const childKey = spec.children && 'children' in properties ? 'children' : null;
  void childKey;
  // Unknown props.
  for (const key of Object.keys(props)) {
    if (!(key in properties)) {
      // DSL positional overflow was already warned by the compiler; JSON/IR unknown props are errors.
      ctx.errors.push({
        code: 'UNKNOWN_PROP', path: `${path}.props.${key}`, component: spec.name,
        message: `${spec.name} has no prop "${key}"`, got: key, expected: Object.keys(properties).join(' | '),
        fix: `available props: ${Object.keys(properties).join(', ')}`,
      });
    }
  }
  // Required props + per-prop schema.
  for (const [key, propSchema] of Object.entries(properties)) {
    const value = props[key];
    const keyPath = `${path}.props.${key}`;
    if (value === undefined) {
      // `children` live in the node's children list (not in props): a
      // container whose children were all dropped still counts as present;
      // the dropped child itself is the error the model has to fix.
      if (required.has(key) && spec.children && key === 'children' && node.children !== undefined) continue;
      if (required.has(key)) {
        ctx.errors.push({
          code: 'MISSING_PROP', path: keyPath, component: spec.name,
          message: `${spec.name}.${key} is required`, expected: describeSchema(propSchema),
          fix: `${key}: ${exampleFor(propSchema)}`,
        });
      }
      continue;
    }
    if (value === null) {
      if (required.has(key)) {
        ctx.errors.push({
          code: 'MISSING_PROP', path: keyPath, component: spec.name,
          message: `${spec.name}.${key} is required but was null`, expected: describeSchema(propSchema),
          fix: `${key}: ${exampleFor(propSchema)}`,
        });
      }
      // null optional: dropped by the compiler normally; ignore.
      continue;
    }
    const childCheck = spec.children && key === 'children';
    if (childCheck && Array.isArray(value)) {
      checkChildrenProperty(ctx, spec, keyPath, value, node);
      continue;
    }
    checkValue(ctx, value, propSchema, keyPath, spec.name, {});
  }
  // Component rules (exactlyOne / atLeastOne / requires).
  for (const rule of spec.rules ?? []) {
    const present = (key: string): boolean => props[key] !== undefined && props[key] !== null;
    if (rule.kind === 'exactlyOne') {
      const given = rule.props.filter(present);
      if (given.length !== 1) {
        ctx.errors.push({
          code: given.length === 0 ? 'MISSING_PROP' : 'TYPE_MISMATCH', path, component: spec.name,
          message: rule.message, expected: `exactly one of: ${rule.props.join(', ')}`, got: given.join(', ') || 'none',
          fix: `${rule.props[0]}: ${exampleFor(properties[rule.props[0]!] ?? {})}`,
        });
      }
    } else if (rule.kind === 'atLeastOne') {
      if (!rule.props.some(present)) {
        ctx.errors.push({ code: 'MISSING_PROP', path, component: spec.name, message: rule.message, expected: `at least one of: ${rule.props.join(', ')}` });
      }
    } else if (rule.kind === 'requires') {
      if (present(rule.when) && !rule.props.some(present)) {
        ctx.errors.push({ code: 'MISSING_PROP', path, component: spec.name, message: rule.message, expected: `when ${rule.when} is set: ${rule.props.join(' | ')}` });
      }
    }
  }
  // Component-specific semantic checks.
  if (spec.name === 'Chart') checkChart(ctx, props, path);
  if (spec.name === 'Button') checkButton(ctx, props, path);
  if (spec.name === 'Table') checkTable(ctx, props, path);
  // Expression-level issues are collected per prop inside checkValue; nothing else here.
  void program;
  void ctx.nodeIds;
}

function checkChildrenProperty(ctx: Vctx, spec: ComponentSpec, path: string, value: readonly unknown[], node: CatalogNode): void {
  const items = ((spec.propsSchema.properties?.children as JsonSchema | undefined)?.items) ?? {};
  const maxItems = (spec.propsSchema.properties?.children as JsonSchema | undefined)?.maxItems;
  if (maxItems !== undefined && value.length > maxItems) {
    ctx.errors.push({ code: 'LIMIT_EXCEEDED', path, component: spec.name, message: `${spec.name}.children has ${value.length} items (max ${maxItems})` });
  }
  value.forEach((entry, index) => {
    if (typeof entry !== 'string') {
      ctx.errors.push({ code: 'TYPE_MISMATCH', path: `${path}.${index}`, component: spec.name, message: 'children entries must be component references', got: typeNameOf(entry) });
    }
  });
  void items; void node;
}

interface CheckCtx {
  readonly dataConsumer?: string;
  readonly inData?: boolean;
}

/** Validate a prop value against a JSON Schema subset. Dynamic expressions are checked for safety but not statically typed. */
function checkValue(ctx: Vctx, value: unknown, schema: JsonSchema, path: string, component: string, c: CheckCtx, depth = 0): void {
  if (depth > 40) return;
  if (isExprObject(value)) {
    checkExpr(ctx, value as Expr, path, component, true);
    return;
  }
  if (isPlainObject(value) && typeof (value as Record<string, unknown>)[TEMPLATE_SOURCE_KEY] === 'string') {
    // Bare template marker outside `@Each`: invalid placement.
    ctx.errors.push({
      code: 'EXPR_UNSAFE', path, component,
      message: '@Each template is only valid as the third argument of @Each(collection, "var", template)',
      fix: 'wrap it in @Each(items, "row", @Text(row.field))',
    });
    return;
  }
  if (isPlainObject(value) && typeof (value as Record<string, unknown>).__element === 'string') {
    // Inline element in a non-children prop: the compiler keeps it as a
    // `propRefs` entry (resolved by checkReferences), never as a prop value.
    if (isRefLikeSchema(schema)) return;
    ctx.errors.push({ code: 'TYPE_MISMATCH', path, component, message: `expected ${describeSchema(schema)} but got an inline component`, expected: describeSchema(schema), got: 'component' });
    return;
  }
  if (schema.anyOf) {
    const matched = schema.anyOf.some(branch => matchesSchema(value, branch));
    if (!matched && !schema.anyOf.some(branch => isExprObject(value))) {
      checkAnyOfFailure(ctx, value, schema, path, component);
    }
    // Also validate nested structure with the best branch for deeper diagnostics only when no branch matched.
    if (matched) {
      const branch = schema.anyOf.find(b => matchesSchema(value, b))!;
      checkValue(ctx, value, branch, path, component, c, depth + 1);
    }
    return;
  }
  const t = schema.type;
  if (isRefLikeSchema(schema)) {
    // A `@ref:` marker inside a prop value (e.g. `Choice([O1])`): resolved by
    // checkReferences via `propRefs`; an inline element is an element id.
    if (typeof value === 'string' && (isRefMarker(value) || ctx.nodes.has(value))) return;
    ctx.errors.push({ code: 'TYPE_MISMATCH', path, component, message: `${path} must be a component reference`, expected: 'reference', got: typeNameOf(value) });
    return;
  }
  switch (t) {
    case 'string': {
      if (typeof value !== 'string') return mismatch(ctx, value, schema, path, component);
      if (schema.enum && !schema.enum.includes(value)) {
        ctx.errors.push({
          code: 'TYPE_MISMATCH', path, component, message: `${path} must be one of ${schema.enum.map(v => JSON.stringify(v)).join(' | ')}; got ${JSON.stringify(value)}`,
          expected: schema.enum.join(' | '), got: JSON.stringify(value), fix: `${JSON.stringify(schema.enum[0])}`,
        });
        return;
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        ctx.errors.push({ code: 'LIMIT_EXCEEDED', path, component, message: `${path} must be at least ${schema.minLength} characters` });
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        ctx.errors.push({ code: 'LIMIT_EXCEEDED', path, component, message: `${path} is ${value.length} characters (max ${schema.maxLength})`, expected: `string ≤ ${schema.maxLength}`, got: `${value.length} chars`, fix: 'shorten the text or move long prose to Markdown' });
      }
      if (c.inData && value.length > 20000) return;
      return;
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return mismatch(ctx, value, schema, path, component);
      if (t === 'integer' && !Number.isInteger(value)) {
        ctx.errors.push({ code: 'TYPE_MISMATCH', path, component, message: `${path} must be an integer; got ${value}`, expected: 'integer', got: String(value) });
        return;
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        ctx.errors.push({ code: 'TYPE_MISMATCH', path, component, message: `${path} must be ≥ ${schema.minimum}; got ${value}`, expected: `>= ${schema.minimum}`, got: String(value), fix: String(schema.minimum) });
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        ctx.errors.push({ code: 'TYPE_MISMATCH', path, component, message: `${path} must be ≤ ${schema.maximum}; got ${value}`, expected: `<= ${schema.maximum}`, got: String(value), fix: String(schema.maximum) });
      }
      return;
    }
    case 'boolean':
      if (typeof value !== 'boolean') return mismatch(ctx, value, schema, path, component);
      return;
    case 'array': {
      if (!Array.isArray(value)) return mismatch(ctx, value, schema, path, component);
      const isData = c.inData || /\.(rows|data)$/.test(path);
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        ctx.errors.push({ code: 'LIMIT_EXCEEDED', path, component, message: `${path} needs at least ${schema.minItems} item(s); got ${value.length}`, expected: `array (min ${schema.minItems})`, got: `array(${value.length})` });
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        const code = isData ? (value.length > LIMITS.maxRows ? 'LIMIT_EXCEEDED' : 'SHAPE_MISMATCH') : 'LIMIT_EXCEEDED';
        ctx.errors.push({
          code, path, component, message: `${path} has ${value.length} items (max ${schema.maxItems})`,
          expected: `≤ ${schema.maxItems} items`, got: `${value.length} items`,
          fix: isData ? 'aggregate or use a dataRef (rows ≤ 500)' : 'split into smaller parts',
        });
      }
      const itemSchema = schema.items ?? {};
      value.forEach((item, index) => checkValue(ctx, item, itemSchema, `${path}.${index}`, component, { ...c, inData: isData }, depth + 1));
      return;
    }
    case 'object': {
      if (!isPlainObject(value)) return mismatch(ctx, value, schema, path, component);
      const props = schema.properties ?? {};
      const required = new Set(schema.required ?? []);
      const additional = schema.additionalProperties;
      for (const key of Object.keys(value)) {
        if (!(key in props)) {
          if (additional === false) {
            ctx.errors.push({
              code: 'UNKNOWN_PROP', path: `${path}.${key}`, component, message: `${path} has no property "${key}"`,
              got: key, expected: Object.keys(props).join(' | '), fix: `available: ${Object.keys(props).join(', ')}`,
            });
          } else {
            // Untyped/open object values (Table rows, Chart data items):
            // validate nested expressions and unsafe prototype keys.
            checkUntyped(ctx, (value as Record<string, unknown>)[key], `${path}.${key}`, component, c, depth + 1);
          }
          if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
            ctx.errors.push({ code: 'EXPR_UNSAFE', path: `${path}.${key}`, component, message: `property name "${key}" is not allowed`, got: key });
          }
        }
      }
      for (const [key, propSchema] of Object.entries(props)) {
        const v = (value as Record<string, unknown>)[key];
        const keyPath = `${path}.${key}`;
        if (v === undefined) {
          if (required.has(key)) {
            ctx.errors.push({
              code: 'MISSING_PROP', path: keyPath, component, message: `${keyPath} is required`, expected: describeSchema(propSchema),
              fix: `${key}: ${exampleFor(propSchema)}`,
            });
            continue;
          }
          continue;
        }
        if (v === null) {
          if (required.has(key)) {
            ctx.errors.push({ code: 'MISSING_PROP', path: keyPath, component, message: `${keyPath} is required but was null`, expected: describeSchema(propSchema) });
          }
          continue;
        }
        // Ref-like slots (Tabs content, Accordion content, Choice options):
        // the compiler keeps them as `@ref:` markers (props) or ids of
        // element nodes (`propRefs`), and checkReferences resolves them.
        if (isRefLikeSchema(propSchema)) continue;
        checkValue(ctx, v, propSchema, keyPath, component, c, depth + 1);
      }
      return;
    }
    default:
      return;
  }
}

/** Validate values under an untyped schema: expression safety, nested expressions, unsafe keys. */
function checkUntyped(ctx: Vctx, value: unknown, path: string, component: string, c: CheckCtx, depth: number): void {
  if (depth > 40) return;
  if (isExprObject(value)) {
    checkExpr(ctx, value, path, component, true);
    return;
  }
  if (isPlainObject(value) && typeof (value as Record<string, unknown>)[TEMPLATE_SOURCE_KEY] === 'string') {
    ctx.errors.push({
      code: 'EXPR_UNSAFE', path, component,
      message: '@Each template is only valid as the third argument of @Each(collection, "var", template)',
      fix: 'wrap it in @Each(items, "row", @Text(row.field))',
    });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkUntyped(ctx, item, `${path}.${index}`, component, c, depth + 1));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, nested] of Object.entries(value)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
        ctx.errors.push({ code: 'EXPR_UNSAFE', path: `${path}.${key}`, component, message: `property name "${key}" is not allowed`, got: key });
      }
      checkUntyped(ctx, nested, `${path}.${key}`, component, c, depth + 1);
    }
  }
}

function mismatch(ctx: Vctx, value: unknown, schema: JsonSchema, path: string, component: string): void {
  const expected = describeSchema(schema);
  ctx.errors.push({
    code: 'TYPE_MISMATCH', path, component,
    message: `${path} expects ${expected} but got ${typeNameOf(value)}`,
    expected, got: typeNameOf(value), fix: exampleFor(schema),
  });
}

function checkAnyOfFailure(ctx: Vctx, value: unknown, schema: JsonSchema, path: string, component: string): void {
  const branches = schema.anyOf ?? [];
  const expected = branches.map(describeSchema).join(' | ');
  const first = branches[0] ?? {};
  ctx.errors.push({
    code: 'TYPE_MISMATCH', path, component,
    message: `${path} must be ${expected}; got ${typeNameOf(value)}`,
    expected, got: typeNameOf(value), fix: exampleFor(first),
  });
}

function isRefLikeSchema(schema: JsonSchema): boolean {
  return schema['x-dsl'] === 'hidden' && schema.type === 'string';
}

/** Runtime match test used for anyOf branch selection (not for diagnostics). */
function matchesSchema(value: unknown, schema: JsonSchema): boolean {
  if (isExprObject(value)) return true;
  if (schema.anyOf) return schema.anyOf.some(branch => matchesSchema(value, branch));
  switch (schema.type) {
    case 'string':
      return typeof value === 'string' && (!schema.enum || schema.enum.includes(value));
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    default:
      return true;
  }
}

/** Normalized expressions are plain objects with `k` in the Expr union. */
export function isExprObject(value: unknown): value is Expr {
  if (!isPlainObject(value) || typeof value.k !== 'string') return false;
  return EXPR_KINDS.has(value.k);
}
const EXPR_KINDS = new Set(['lit', 'arr', 'obj', 'ref', 'state', 'member', 'index', 'unary', 'binary', 'ternary', 'call', 'template']);

/** Check an expression object: whitelist, safety, dataRef, references, limits. */
function checkExpr(ctx: Vctx, expr: Expr, path: string, component: string, topLevel: boolean): void {
  void topLevel;
  // Re-run the normalizer's static analysis over the normalized expression by
  // converting it back to the lang-core AST shape it came from is unnecessary:
  // do the checks directly on the Expr union.
  const refs = exprRefs(expr);
  const size = exprSize(expr);
  if (size > 512) {
    ctx.errors.push({ code: 'LIMIT_EXCEEDED', path, component, message: `expression in ${path} has ${size} nodes (max 512)` });
  }
  const codeLen = exprToSource(expr).length;
  if (codeLen > LIMITS.maxExprLength) {
    ctx.errors.push({ code: 'LIMIT_EXCEEDED', path, component, message: `expression in ${path} is ${codeLen} characters (max ${LIMITS.maxExprLength})`, expected: `≤ ${LIMITS.maxExprLength} chars`, got: `${codeLen}` });
  }
  const maxText = exprMaxText(expr);
  if (maxText > LIMITS.maxText) {
    ctx.errors.push({ code: 'LIMIT_EXCEEDED', path, component, message: `string literal in ${path} is ${maxText} characters (max ${LIMITS.maxText})` });
  }
  const isComponent = (name: string): boolean => ctx.specs.has(name);
  walkExpr(expr, (node, where, inTemplate) => {
    switch (node.k) {
      case 'call': {
        if (!ALLOWED_FN.has(node.name) && !(inTemplate && isComponent(node.name))) {
          ctx.errors.push({
            code: 'UNKNOWN_FUNCTION', path, component,
            message: `function @${node.name} is not allowed; available: ${[...ALLOWED_FN].join(', ')}`,
            got: `@${node.name}`, expected: [...ALLOWED_FN].join(' | '),
            fix: 'use only whitelisted @functions',
          });
        } else if (node.name === 'Data') {
          const arg = node.args[0];
          if (node.args.length !== 1 || !arg || arg.k !== 'lit' || typeof arg.v !== 'string') {
            ctx.errors.push({
              code: 'TYPE_MISMATCH', path, component,
              message: '@Data takes exactly one string literal: @Data("tool:call_123")',
              expected: '@Data("tool:<toolCallId>")', got: exprToSource(node),
            });
          } else {
            checkDataRefId(ctx, arg.v, where);
          }
        }
        return;
      }
      case 'member':
        if (node.field === '__proto__' || node.field === 'prototype' || node.field === 'constructor') {
          ctx.errors.push({ code: 'EXPR_UNSAFE', path, component, message: `member access ".${node.field}" is not allowed`, got: node.field, fix: 'read only data fields' });
        }
        return;
      case 'index':
        if (node.index.k === 'lit' && typeof node.index.v === 'string' && ['__proto__', 'prototype', 'constructor'].includes(node.index.v)) {
          ctx.errors.push({ code: 'EXPR_UNSAFE', path, component, message: `index key "${node.index.v}" is not allowed`, got: node.index.v });
        }
        return;
      case 'obj':
        for (const [key] of node.entries) {
          if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
            ctx.errors.push({ code: 'EXPR_UNSAFE', path, component, message: `object key "${key}" is not allowed`, got: key });
          }
        }
        return;
      case 'template':
        return;
      default:
        return;
    }
  });
  // Refs in expressions must resolve to declared statement names or state variables.
  for (const name of refs.refs) {
    if (ctx.statementIds.has(name)) continue;
    if (ctx.statementIds.size === 0) continue;
    // Unknown identifier: a forward ref that never resolved or a typo.
    ctx.errors.push({
      code: 'DANGLING_REF', path, component, message: `identifier "${name}" is not defined`, got: name,
      available: [...ctx.statementIds].slice(0, 20),
      fix: 'define it as a statement (`name = ...`) or pass it as an @Each variable',
    });
  }
  for (const name of refs.states) {
    const declared = ctx.options.stateNames;
    if (declared && !declared.has(name)) {
      ctx.errors.push({
        code: 'DANGLING_REF', path, component, message: `state variable ${name} is not declared`, got: name,
        available: [...declared], fix: `declare it first: ${name} = <literal>`,
      });
    }
  }
}

const ALLOWED_FN = new Set<string>([
  'Count', 'First', 'Last', 'Sum', 'Avg', 'Min', 'Max', 'Sort', 'Filter', 'Round', 'Abs', 'Floor', 'Ceil', 'Data',
]);

function walkExpr(expr: Expr, visit: (node: Expr, where: string, inTemplate: boolean) => void, where = 'expr', inTemplate = false): void {
  visit(expr, where, inTemplate);
  switch (expr.k) {
    case 'arr': expr.items.forEach((item, i) => walkExpr(item, visit, `${where}[${i}]`, inTemplate)); return;
    case 'obj': expr.entries.forEach(([k, v]) => walkExpr(v, visit, `${where}.${k}`, inTemplate)); return;
    case 'member': walkExpr(expr.obj, visit, `${where}.${expr.field}`, inTemplate); return;
    case 'index': walkExpr(expr.obj, visit, where, inTemplate); walkExpr(expr.index, visit, `${where}.index`, inTemplate); return;
    case 'unary': walkExpr(expr.operand, visit, where, inTemplate); return;
    case 'binary': walkExpr(expr.left, visit, where, inTemplate); walkExpr(expr.right, visit, where, inTemplate); return;
    case 'ternary': walkExpr(expr.cond, visit, where, inTemplate); walkExpr(expr.then, visit, where, inTemplate); walkExpr(expr.otherwise, visit, where, inTemplate); return;
    case 'call': expr.args.forEach((arg, i) => walkExpr(arg, visit, `${where}.args[${i}]`, inTemplate)); return;
    case 'template':
      expr.args.forEach((arg, i) => walkExpr(arg, visit, `${where}.args[${i}]`, inTemplate));
      walkExpr(expr.body, visit, where, true);
      return;
    default: return;
  }
}

function checkDataRefId(ctx: Vctx, ref: string, where: string): void {
  if (!MAX_DATA_REF.test(ref)) {
    ctx.errors.push({
      code: 'EXPR_UNSAFE', path: where, message: `invalid dataRef "${ref}": expected tool:<toolCallId>`, got: ref,
      fix: '@Data("tool:<toolCallId>")',
    });
    return;
  }
  const registered = ctx.options.dataRefs;
  if (registered === undefined || registered === 'any') return;
  if (!registered.has(ref)) {
    ctx.errors.push({
      code: 'DANGLING_REF', path: where, message: `dataRef "${ref}" is not registered for this session`, got: ref,
      available: [...registered].slice(0, 20), fix: 'use a dataRef id provided in the tool output summary',
    });
  }
}

/** If a prop value is a `@Data("...")` call expression, return it (used to bind Table/Chart dataRef). */
function asDataRefExpr(value: unknown): (Expr & { k: 'call' }) | null {
  if (isExprObject(value) && value.k === 'call' && value.name === 'Data') return value;
  return null;
}

function checkTable(ctx: Vctx, props: Record<string, unknown>, path: string): void {
  const columns = props.columns;
  if (!Array.isArray(columns)) return;
  const rows = props.rows;
  if (Array.isArray(rows)) {
    checkRowKeys(ctx, 'Table', columns, rows, `${path}.props.rows`, true);
  }
  // A dataRef string (JSON form) is accepted; a dynamic @Data(...) is accepted too.
  const dataRef = props.dataRef;
  if (typeof dataRef === 'string' && !/^[A-Za-z0-9_.:-]+$/.test(dataRef) && !/^\$\w+$/.test(dataRef)) {
    // Free-form names are allowed in JSON trees (compared with dataRef values in @Data calls below).
  }
  const rowsDynamic = isExprObject(rows);
  const refStatic = typeof dataRef === 'string';
  if (rowsDynamic && refStatic) {
    ctx.errors.push({ code: 'TYPE_MISMATCH', path, message: 'Table needs either rows or dataRef (not both).' });
  }
  const dataRefExpr = asDataRefExpr(rows);
  const staticRef = typeof dataRef === 'string' ? dataRef : dataRefExpr?.args[0]?.k === 'lit' ? String(dataRefExpr.args[0].v) : null;
  if (staticRef && MAX_DATA_REF.test(staticRef) && ctx.options.dataRefs !== undefined && ctx.options.dataRefs !== 'any' && !ctx.options.dataRefs.has(staticRef)) {
    // @Data(...) refs are checked by checkExpr; JSON-string dataRef values are checked here.
    if (dataRefExpr === null) {
      ctx.errors.push({ code: 'DANGLING_REF', path: `${path}.props.dataRef`, component: 'Table', message: `dataRef "${staticRef}" is not registered for this session`, got: staticRef, available: [...ctx.options.dataRefs].slice(0, 20) });
    }
  }
}

function checkChart(ctx: Vctx, props: Record<string, unknown>, path: string): void {
  const data = props.data;
  const rowsDynamic = isExprObject(data);
  const refStatic = typeof props.dataRef === 'string';
  if (rowsDynamic && refStatic) {
    ctx.errors.push({ code: 'TYPE_MISMATCH', path, component: 'Chart', message: 'Chart needs either data or dataRef (not both).' });
  }
  const x = props.x;
  const series = props.series;
  if (Array.isArray(data)) {
    if (!Array.isArray(series) || series.length === 0) {
      ctx.errors.push({ code: 'SHAPE_MISMATCH', path: `${path}.props.series`, component: 'Chart', message: 'Chart with inline data needs a non-empty series array of field names', expected: 'string[] (1..12)', got: typeNameOf(series), fix: 'series: ["amount"]' });
    }
    if (x !== undefined && typeof x !== 'string' && !isExprObject(x)) {
      ctx.errors.push({ code: 'TYPE_MISMATCH', path: `${path}.props.x`, component: 'Chart', message: 'Chart.x must be a field name string', expected: 'string', got: typeNameOf(x), fix: 'x: "month"' });
    }
    if (typeof x === 'string' && series !== undefined) {
      if (!Array.isArray(series)) return;
      checkSeriesShape(ctx, data, x, series as unknown[], path);
    }
  }
  const dataRefExpr = asDataRefExpr(data);
  if (typeof props.dataRef === 'string' && MAX_DATA_REF.test(props.dataRef) && !rowsDynamic && !dataRefExpr && ctx.options.dataRefs !== undefined && ctx.options.dataRefs !== 'any' && !ctx.options.dataRefs.has(props.dataRef)) {
    ctx.errors.push({ code: 'DANGLING_REF', path: `${path}.props.dataRef`, component: 'Chart', message: `dataRef "${props.dataRef}" is not registered for this session`, got: props.dataRef, available: [...ctx.options.dataRefs].slice(0, 20) });
  }
}

/** Chart data rows must be objects; with `x` + `series`, each row must carry the x field and every series key as a number. */
function checkSeriesShape(ctx: Vctx, data: readonly unknown[], x: string, series: readonly unknown[], path: string): void {
  const names = series.filter((s): s is string => typeof s === 'string');
  const nonString = series.find(s => typeof s !== 'string');
  if (nonString !== undefined) {
    ctx.errors.push({ code: 'TYPE_MISMATCH', path: `${path}.props.series`, component: 'Chart', message: 'Chart.series must be an array of strings', expected: 'string[]', got: typeNameOf(nonString) });
  }
  const sample = data.find(isPlainObject) as Record<string, unknown> | undefined;
  if (!sample) return;
  if (!(x in sample)) {
    ctx.errors.push({
      code: 'SHAPE_MISMATCH', path: `${path}.props.data`, component: 'Chart',
      message: `Chart x field "${x}" is missing from data rows`, expected: `rows keyed by "${x}"`, got: Object.keys(sample).slice(0, 10).join(', '),
      fix: `add "${x}" to each row or set x to one of: ${Object.keys(sample).slice(0, 10).join(', ')}`,
    });
  }
  for (const name of names) {
    const row = data.find(r => isPlainObject(r) && name in r);
    if (!row) {
      ctx.errors.push({
        code: 'SHAPE_MISMATCH', path: `${path}.props.series`, component: 'Chart',
        message: `Chart series "${name}" is not a field of the data rows`, expected: Object.keys(sample).slice(0, 10).join(' | '), got: name,
        fix: `series: [${Object.keys(sample).filter(k => k !== x && typeof sample[k] === 'number').map(k => JSON.stringify(k)).join(', ')}]`,
      });
    } else if (typeof (row as Record<string, unknown>)[name] !== 'number' && !isExprObject((row as Record<string, unknown>)[name])) {
      ctx.errors.push({
        code: 'SHAPE_MISMATCH', path: `${path}.props.series`, component: 'Chart',
        message: `Chart series "${name}" must be numeric in data rows`, got: typeNameOf((row as Record<string, unknown>)[name]),
        fix: 'use numeric fields for series (aggregate first)',
      });
    }
  }
}

function checkRowKeys(ctx: Vctx, component: string, columns: readonly unknown[], rows: readonly unknown[], path: string, sampleOnly: boolean): void {
  const cols = columns.filter((c): c is string => typeof c === 'string');
  rows.forEach((row, index) => {
    if (!isPlainObject(row)) {
      if (!sampleOnly || index < 5) {
        ctx.errors.push({ code: 'SHAPE_MISMATCH', path: `${path}.${index}`, component, message: `${component} rows must be objects keyed by column names`, expected: '{ ' + cols.join('?: ..., ') + ' }', got: typeNameOf(row) });
      }
      return;
    }
    for (const column of cols) {
      if (!(column in row) && !isExprObject(row)) {
        if (index < 1) {
          ctx.errors.push({
            code: 'SHAPE_MISMATCH', path: `${path}.${index}`, component,
            message: `row is missing column "${column}"`, expected: cols.join(', '), got: Object.keys(row).slice(0, 10).join(', '),
            fix: `add "${column}" to every row`,
          });
        }
      }
    }
    for (const key of Object.keys(row)) {
      if (cols.length > 0 && !cols.includes(key)) {
        ctx.errors.push({
          code: 'SHAPE_MISMATCH', path: `${path}.${index}.${key}`, component,
          message: `row key "${key}" is not a declared column`, expected: cols.join(', '), got: key,
          fix: 'drop the key or add it to columns',
        });
        break;
      }
    }
  });
}

function checkButton(ctx: Vctx, props: Record<string, unknown>, path: string): void {
  const action = props.action;
  if (!isPlainObject(action) || isExprObject(action)) return;
  const type = (action as Record<string, unknown>).type;
  const act = action as Record<string, unknown>;
  if (type === 'set') {
    if (typeof act.name !== 'string' || !/^\$?[A-Za-z_]\w*$/.test(act.name)) {
      ctx.errors.push({ code: 'MISSING_PROP', path: `${path}.props.action.name`, component: 'Button', message: 'Button action type "set" needs a state variable name', fix: 'action: { type: "set", name: "$window", value: "30d" }' });
    }
  } else if (type === 'prompt') {
    if (typeof act.text !== 'string' || act.text.trim().length === 0) {
      ctx.errors.push({ code: 'MISSING_PROP', path: `${path}.props.action.text`, component: 'Button', message: 'Button action type "prompt" needs prompt text', fix: 'action: { type: "prompt", text: "Explain this chart" }' });
    }
  } else if (type === 'link') {
    if (typeof act.url !== 'string') {
      ctx.errors.push({ code: 'MISSING_PROP', path: `${path}.props.action.url`, component: 'Button', message: 'Button action type "link" needs a url', fix: 'action: { type: "link", url: "https://example.com" }' });
    } else if (!isAllowedUrl(act.url)) {
      ctx.errors.push({
        code: 'URL_NOT_ALLOWED', path: `${path}.props.action.url`, component: 'Button',
        message: `URL is not allowed: ${act.url}`, expected: 'https:// URL without credentials', got: act.url,
        fix: 'use an https:// link without user:pass@',
      });
    }
  }
}

/** Links must be absolute https URLs and must not embed credentials (appendix D URL_NOT_ALLOWED). */
export function isAllowedUrl(url: string): boolean {
  if (url.length > 2048 || /[\s\u0000-\u001f]/.test(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '';
}

function checkLimits(ctx: Vctx, compiled: CompileResult, program: CatalogProgram): void {
  if (program.nodes.length > LIMITS.maxNodes) {
    ctx.errors.push({ code: 'LIMIT_EXCEEDED', path: 'nodes', message: `program has ${program.nodes.length} nodes (max ${LIMITS.maxNodes})`, expected: `≤ ${LIMITS.maxNodes} nodes`, got: `${program.nodes.length}`, fix: 'split into multiple artifacts' });
  }
  // Depth of the tree from root.
  const byId = new Map(program.nodes.map(node => [node.id, node]));
  const raw = (id: string): CompiledNode | undefined => compiled.nodes.get(id);
  const visited = new Set<string>();
  const walk = (id: string, depth: number): void => {
    if (visited.has(id)) return;
    visited.add(id);
    if (depth > LIMITS.maxDepth) {
      ctx.errors.push({ code: 'LIMIT_EXCEEDED', path: `nodes.${id}`, message: `nesting depth exceeds ${LIMITS.maxDepth}`, expected: `≤ ${LIMITS.maxDepth}`, got: `${depth}`, fix: 'split into multiple artifacts' });
      return;
    }
    const node = raw(id);
    const children = node?.children ?? [];
    for (const child of children) {
      if (!isRefMarker(child) && byId.has(child)) walk(child, depth + 1);
    }
    // Nested prop refs: inline elements under Tabs/Accordion/Choice count for depth too.
    for (const entries of Object.values(node?.propRefs ?? {})) {
      for (const entry of entries) {
        if (entry.element && byId.has(entry.value)) walk(entry.value, depth + 1);
      }
    }
  };
  if (program.root) walk(program.root, 0);
  for (const node of program.nodes) {
    for (const [key, value] of Object.entries(node.props)) {
      const len = textLikeLength(value);
      if (len > LIMITS.maxText) {
        ctx.errors.push({ code: 'LIMIT_EXCEEDED', path: `nodes.${node.id}.props.${key}`, component: node.type, message: `${node.type}.${key} is ${len} characters (max ${LIMITS.maxText})`, expected: `≤ ${LIMITS.maxText} chars`, got: `${len}`, fix: 'shorten the text or move long prose to Markdown' });
      }
    }
  }
  // Expression length: normalized program must stay within the source budget.
  const bytes = new TextEncoder().encode(JSON.stringify(program)).length;
  if (bytes > LIMITS.maxProgramBytes) {
    ctx.errors.push({ code: 'LIMIT_EXCEEDED', path: 'program', message: `program is ${bytes} bytes (max ${LIMITS.maxProgramBytes})`, expected: `≤ ${LIMITS.maxProgramBytes} bytes`, got: `${bytes}` });
  }
}

function textLikeLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((max, item) => Math.max(max, textLikeLength(item)), 0);
  if (isPlainObject(value)) return Object.values(value).reduce((max: number, item) => Math.max(max, textLikeLength(item)), 0);
  return 0;
}

/** Helper used by error `fix` hints: a short example literal for a schema. */
export function exampleFor(schema: JsonSchema): string {
  if (schema.default !== undefined) return JSON.stringify(schema.default);
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.anyOf) return exampleFor(schema.anyOf[0] ?? {});
  switch (schema.type) {
    case 'string':
      if (schema.enum && schema.enum.length > 0) return JSON.stringify(schema.enum[0]);
      return '"text"';
    case 'number':
    case 'integer':
      return schema.minimum !== undefined ? String(schema.minimum) : '0';
    case 'boolean':
      return 'false';
    case 'array': {
      const item = schema.items ? exampleFor(schema.items) : 'null';
      return `[${item}]`;
    }
    case 'object': {
      const required = new Set(schema.required ?? []);
      const pairs = Object.entries(schema.properties ?? {})
        .filter(([key]) => required.has(key))
        .map(([key, prop]) => `${key}: ${exampleFor(prop)}`);
      return `{ ${pairs.join(', ')} }`;
    }
    default:
      return 'null';
  }
}

/** Compact human description of a JSON Schema subset for `expected`. */
export function describeSchema(schema: JsonSchema): string {
  if (schema.anyOf) return schema.anyOf.map(describeSchema).join(' | ');
  const base = (() => {
    switch (schema.type) {
      case 'string':
        return schema.enum ? schema.enum.map(v => JSON.stringify(v)).join(' | ') : 'string';
      case 'number':
        return 'number';
      case 'integer':
        return 'integer';
      case 'boolean':
        return 'boolean';
      case 'array':
        return `array<${schema.items ? describeSchema(schema.items) : 'any'}>`;
      case 'object':
        return '{ ' + Object.entries(schema.properties ?? {}).map(([key, prop]) => `${key}${schema.required?.includes(key) ? '' : '?'}: ${describeSchema(prop)}`).join(', ') + ' }';
      default:
        return 'any';
    }
  })();
  if (schema.type === 'array' && schema.maxItems !== undefined) return `${base} (max ${schema.maxItems})`;
  if (schema.type === 'string' && schema.maxLength !== undefined && !schema.enum) return `${base} (max ${schema.maxLength})`;
  return base;
}

/** Expose the static expr normalizer for callers that hold a raw AST. */
export { normalizeExpr };

/** Marker export for cases where a prop is a dynamic expression rather than a literal. */
export const DYNAMIC_VALUE = DYNAMIC;

/* ---------------------------------------------------- IR-native validation */

/**
 * Validate an already-normalized catalog program (IR) WITHOUT recompiling it,
 * so node ids and `@ref:`/`children` references stay exactly as edited
 * (M2 re-validation after deterministic/block/patch edits). Runs the same
 * reference graph, props, semantic and limit checks as `validateCompiled`.
 */
export function validateCatalogProgram(
  program: CatalogProgram,
  options: ValidateOptions,
): ValidateOutcome {
  const specs = new Map(options.components.map(spec => [spec.name, spec]));
  const nodes = new Map<string, CompiledNode>();
  const nodeIds = new Set<string>();
  for (const node of program.nodes) {
    nodes.set(node.id, {
      id: node.id,
      type: node.type,
      ...(node.componentVersion !== undefined ? { componentVersion: node.componentVersion } : {}),
      props: node.props as Record<string, unknown>,
      ...(node.children !== undefined ? { children: [...node.children] } : {}),
    });
    nodeIds.add(node.id);
  }
  const statementIds = new Set<string>();
  for (const node of program.nodes) statementIds.add(node.id);
  const ctx: Vctx = {
    errors: [], warnings: [], fixes: [],
    nodes, specs, statementIds, options, nodeIds: new Set(nodeIds),
  };
  // 1. Root checks.
  const root = program.nodes.find(node => node.id === program.root);
  const rootSpec = root ? specOf(ctx, root.type) : undefined;
  const rootAllowed = options.rootTypes ?? options.components.filter(spec => spec.children).map(spec => spec.name);
  if (!root) {
    ctx.errors.push({ code: 'DANGLING_REF', path: 'root', message: `root node "${program.root}" does not exist` });
  } else if (rootSpec && !rootAllowed.includes(root.type)) {
    ctx.errors.push({
      code: 'TYPE_MISMATCH', path: 'root', component: root.type,
      message: `root must be a container (${rootAllowed.join(', ')}), got ${root.type}`,
      expected: rootAllowed.join(' | '), got: root.type,
      fix: `root = Stack([${root.type}(...)])`,
    });
  }
  // 2. Reference graph: children, prop refs, cycles, reachability, duplicates.
  checkIrReferences(ctx, program);
  // 3. Unknown components + per-node props/semantic checks.
  for (const node of program.nodes) {
    if (node.type === DYNAMIC_CHILD_TYPE) { checkNode(ctx, node, program); continue; }
    if (!specOf(ctx, node.type)) {
      const available = [...new Set([...specs.keys(), ...options.components.map(spec => spec.name)])];
      ctx.errors.push({ code: 'UNKNOWN_COMPONENT', path: `nodes.${node.id}`, component: node.type, message: `unknown component "${node.type}"`, got: node.type, available, fix: `use one of: ${available.join(', ')}` });
      continue;
    }
    // Ref-like prop slots hold `@ref:<id>` markers in the IR; skip the schema
    // check for those entries (the reference graph resolves them above).
    const spec = specOf(ctx, node.type)!;
    const properties = spec.propsSchema.properties ?? {};
    const sanitized: CatalogNode = {
      ...node,
      props: sanitizeRefSlots(node.props, properties),
    };
    checkNode(ctx, sanitized, program);
    // checkNode validated the IR id, but diagnostics for this node should use the real node id path.
  }
  // 4. Limits.
  checkIrLimits(ctx, program);
  return dedupe(ctx.errors, ctx.warnings, ctx.fixes);
}

/** Replace `@ref:<id>` markers in ref-like prop slots with their target id (a valid ref string for checkValue). */
function sanitizeRefSlots(props: Readonly<Record<string, unknown>>, properties: Readonly<Record<string, JsonSchema>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    const schema = properties[key];
    if (!schema || !isRefLikeSchema(schema) && !(schema.type === 'array' && schema.items && isRefLikeSchema(schema.items))) {
      out[key] = value;
      continue;
    }
    out[key] = stripRefMarkers(value);
  }
  return out;
}

function stripRefMarkers(value: unknown): unknown {
  if (typeof value === 'string' && isRefMarker(value)) return value.slice(REF_PREFIX.length);
  if (Array.isArray(value)) return value.map(stripRefMarkers);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = stripRefMarkers(item);
    return out;
  }
  return value;
}

function checkIrReferences(ctx: Vctx, program: CatalogProgram): void {
  const ids = new Set(program.nodes.map(node => node.id));
  const edges = new Map<string, string[]>();
  for (const node of program.nodes) edges.set(node.id, []);
  const addEdge = (from: string, to: string): void => {
    if (to === from) return;
    edges.get(from)?.push(to);
  };
  const resolveRef = (from: string, rawRef: string, where: string): void => {
    const target = ids.has(rawRef) ? rawRef : null;
    if (target) {
      addEdge(from, target);
      return;
    }
    ctx.errors.push({
      code: 'DANGLING_REF', path: `nodes.${from}.${where}`, message: `reference "${rawRef}" does not resolve to a component`, got: rawRef,
      available: [...ids].filter(id => id !== rawRef).slice(0, 20),
      fix: 'reference an existing node id or remove the reference',
    });
  };
  for (const node of program.nodes) {
    for (const child of node.children ?? []) {
      if (isRefMarker(child)) resolveRef(node.id, child.slice(REF_PREFIX.length), 'children');
      else if (ids.has(child)) addEdge(node.id, child);
      else resolveRef(node.id, child, 'children');
    }
    // Ref-like prop slots: `@ref:<id>` markers (Choice options, Tabs/Accordion content).
    const spec = specOf(ctx, node.type);
    const properties = spec?.propsSchema.properties ?? {};
    for (const [key, value] of Object.entries(node.props)) {
      const schema = properties[key];
      if (!schema) continue;
      const refSlot = isRefLikeSchema(schema) || (schema.type === 'array' && schema.items ? isRefLikeSchema(schema.items) : false);
      if (!refSlot) continue;
      const visit = (entry: unknown): void => {
        if (typeof entry === 'string' && isRefMarker(entry)) resolveRef(node.id, entry.slice(REF_PREFIX.length), `props.${key}`);
        else if (Array.isArray(entry)) for (const item of entry) visit(item);
        else if (isPlainObject(entry)) {
          for (const [field, fieldValue] of Object.entries(entry)) {
            if (typeof fieldValue === 'string' && isRefMarker(fieldValue)) resolveRef(node.id, fieldValue.slice(REF_PREFIX.length), `props.${key}.${field}`);
          }
        }
      };
      visit(value);
    }
  }
  // Duplicate node ids.
  const seenIds = new Set<string>();
  for (const node of program.nodes) {
    if (seenIds.has(node.id)) ctx.errors.push({ code: 'DUPLICATE_ID', path: `nodes.${node.id}`, message: `duplicate node id "${node.id}"`, fix: 'give every node a unique id' });
    seenIds.add(node.id);
  }
  // Cycle detection + reachability (BFS from root over edges).
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visitCycle = (id: string): void => {
    const st = state.get(id);
    if (st === 2) return;
    if (st === 1) {
      const at = stack.indexOf(id);
      const cycle = [...stack.slice(at), id].join(' -> ');
      ctx.errors.push({ code: 'CYCLE', path: `nodes.${id}`, message: `component reference cycle: ${cycle}`, fix: 'break the cycle so children form a tree' });
      return;
    }
    state.set(id, 1);
    stack.push(id);
    for (const next of edges.get(id) ?? []) if (ids.has(next)) visitCycle(next);
    stack.pop();
    state.set(id, 2);
  };
  if (program.root && ids.has(program.root)) visitCycle(program.root);
  const reachable = new Set<string>([program.root]);
  const queue = [program.root];
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const next of edges.get(id) ?? []) {
      if (reachable.has(next)) continue;
      reachable.add(next);
      queue.push(next);
    }
  }
  for (const node of program.nodes) {
    if (!reachable.has(node.id)) {
      ctx.warnings.push({ code: 'UNREACHABLE_STATEMENT', path: `nodes.${node.id}`, message: `node "${node.id}" is not reachable from root` });
    }
  }
}

function checkIrLimits(ctx: Vctx, program: CatalogProgram): void {
  if (program.nodes.length > LIMITS.maxNodes) {
    ctx.errors.push({ code: 'LIMIT_EXCEEDED', path: 'nodes', message: `program has ${program.nodes.length} nodes (max ${LIMITS.maxNodes})`, expected: `≤ ${LIMITS.maxNodes} nodes`, got: `${program.nodes.length}`, fix: 'split into multiple artifacts' });
  }
  const byId = new Map(program.nodes.map(node => [node.id, node]));
  const visited = new Set<string>();
  const walk = (id: string, depth: number): void => {
    if (visited.has(id)) return;
    visited.add(id);
    if (depth > LIMITS.maxDepth) {
      ctx.errors.push({ code: 'LIMIT_EXCEEDED', path: `nodes.${id}`, message: `nesting depth exceeds ${LIMITS.maxDepth}`, expected: `≤ ${LIMITS.maxDepth}`, got: `${depth}`, fix: 'split into multiple artifacts' });
      return;
    }
    const node = byId.get(id);
    for (const child of node?.children ?? []) {
      if (!isRefMarker(child) && byId.has(child)) walk(child, depth + 1);
    }
  };
  if (program.root) walk(program.root, 0);
  for (const node of program.nodes) {
    for (const [key, value] of Object.entries(node.props)) {
      const len = textLikeLength(value);
      if (len > LIMITS.maxText) {
        ctx.errors.push({ code: 'LIMIT_EXCEEDED', path: `nodes.${node.id}.props.${key}`, component: node.type, message: `${node.type}.${key} is ${len} characters (max ${LIMITS.maxText})`, expected: `≤ ${LIMITS.maxText} chars`, got: `${len}`, fix: 'shorten the text or move long prose to Markdown' });
      }
    }
  }
  const bytes = new TextEncoder().encode(JSON.stringify(program)).length;
  if (bytes > LIMITS.maxProgramBytes) {
    ctx.errors.push({ code: 'LIMIT_EXCEEDED', path: 'program', message: `program is ${bytes} bytes (max ${LIMITS.maxProgramBytes})`, expected: `≤ ${LIMITS.maxProgramBytes} bytes`, got: `${bytes}` });
  }
}
