/**
 * Expression AST helpers shared by the compiler and the validator: walk
 * lang-core AST nodes, map them to the normalized JSON expression form kept
 * in the IR, and check them against the function whitelist and the unsafe
 * member-key rules (appendix C).
 *
 * Pure: no React, DOM, storage or singletons.
 */
import type { ASTNode } from '@openuidev/lang-core';
import { LIMITS } from './limits';

/** Key of a ParseGuard lazy-template marker object: `{"__iuiTemplate": "...", "source": "..."}`. */
export const TEMPLATE_MARK = '__iuiTemplate';

/**
 * Functions an IUI+ program may call. The builtins come from the lang-core
 * subset the design relies on; `Data` is the Host-registered dataRef reader
 * and `Each` is the lazy list renderer. Anything else is UNKNOWN_FUNCTION.
 */
export const ALLOWED_FUNCTIONS: readonly string[] = Object.freeze([
  'Count', 'First', 'Last', 'Sum', 'Avg', 'Min', 'Max', 'Sort', 'Filter', 'Round', 'Abs', 'Floor', 'Ceil',
  'Data', 'Each',
]);

/** Prototype keys never allowed in member access or bracket keys (appendix C). */
export const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor']);

/** Normalized expression JSON kept in the IR (replaces raw lang-core AST nodes). */
export type Expr =
  | { readonly k: 'lit'; readonly v: string | number | boolean | null }
  | { readonly k: 'arr'; readonly items: readonly Expr[] }
  | { readonly k: 'obj'; readonly entries: readonly (readonly [string, Expr])[] }
  | { readonly k: 'ref'; readonly name: string }
  | { readonly k: 'state'; readonly name: string }
  | { readonly k: 'member'; readonly obj: Expr; readonly field: string }
  | { readonly k: 'index'; readonly obj: Expr; readonly index: Expr }
  | { readonly k: 'unary'; readonly op: string; readonly operand: Expr }
  | { readonly k: 'binary'; readonly op: string; readonly left: Expr; readonly right: Expr }
  | { readonly k: 'ternary'; readonly cond: Expr; readonly then: Expr; readonly otherwise: Expr }
  | { readonly k: 'call'; readonly name: string; readonly args: readonly Expr[] }
  | { readonly k: 'template'; readonly name: string; readonly args: readonly Expr[]; readonly varName: string; readonly body: Expr };

/** True for a ParseGuard lazy-template marker object (`{"__iuiTemplate": "...", "source": "..."}`) that survived parsing. */
export function isTemplateMarker(value: unknown): value is { readonly [TEMPLATE_MARK]: string; readonly source?: string } {
  return (
    value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as Record<string, unknown>)[TEMPLATE_MARK] === 'string'
    && Object.keys(value).every(key => key === TEMPLATE_MARK || key === 'source')
  );
}

/** Recover template source text from a ParseGuard marker AST object node. */
export function markerTemplateSource(node: ASTNode): string | null {
  if (node.k !== 'Obj') return null;
  const fields = new Map(node.entries);
  const inner = fields.get(TEMPLATE_MARK);
  if (!inner || inner.k !== 'Str') return null;
  return inner.v;
}

/** True for a lang-core AST node produced from a lazy template marker. */
export function isMarkerAst(node: ASTNode): boolean {
  return node.k === 'Obj' && node.entries.length > 0 && node.entries.every(([key]) => key === TEMPLATE_MARK || key === 'source')
    && node.entries.some(([key, value]) => key === TEMPLATE_MARK && value.k === 'Str');
}

export type ExprIssue = {
  readonly kind: 'unsafe' | 'unknownFunction' | 'tooLong' | 'badShape';
  readonly message: string;
  readonly token?: string;
};

export interface ExprOptions {
  /** Name of the `@Each` loop variable currently in scope (member access roots from it stay refs). */
  readonly scope?: ReadonlySet<string>;
  /** Called for `@Data("...")` calls with the literal ref; returns an issue message when invalid. */
  readonly checkDataRef?: (ref: string) => string | null;
  /** Depth budget for nested expressions. */
  readonly maxDepth?: number;
  /** True while normalizing the body of an `@Each` template, where `@Component(...)` calls are allowed. */
  readonly template?: boolean;
}

export interface ExprResult {
  readonly expr: Expr;
  readonly issues: readonly ExprIssue[];
}

/**
 * Convert a lang-core AST expression to the normalized IR form while
 * collecting whitelist / safety / limit issues. Never throws; unknown node
 * kinds become a `lit` null with a `badShape` issue.
 */
export function normalizeExpr(node: ASTNode, options: ExprOptions = {}): ExprResult {
  const issues: ExprIssue[] = [];
  const maxDepth = options.maxDepth ?? 64;
  const scope = options.scope;
  const visit = (current: ASTNode, depth: number): Expr => {
    if (depth > maxDepth) {
      issues.push({ kind: 'tooLong', message: `expression nesting exceeds ${maxDepth} levels` });
      return { k: 'lit', v: null };
    }
    switch (current.k) {
      case 'Str':
      case 'Num':
      case 'Bool':
        return { k: 'lit', v: current.v };
      case 'Null':
        return { k: 'lit', v: null };
      case 'Arr':
        return { k: 'arr', items: current.els.map(item => visit(item, depth + 1)) };
      case 'Obj':
        if (isMarkerAst(current)) {
          const source = markerTemplateSource(current);
          issues.push({ kind: 'badShape', message: `lazy template marker left unresolved${source ? `: ${source}` : ''}` });
          return { k: 'lit', v: source ?? null };
        }
        return {
          k: 'obj',
          entries: current.entries.map(([key, value]) => {
            if (UNSAFE_KEYS.has(key)) issues.push({ kind: 'unsafe', message: `object key "${key}" is not allowed`, token: key });
            return [key, visit(value, depth + 1)] as const;
          }),
        };
      case 'Ref':
        return { k: 'ref', name: current.n };
      case 'StateRef':
        return { k: 'state', name: current.n };
      case 'Ph':
        // An unresolved forward reference: keep it visible so the validator reports DANGLING_REF.
        return { k: 'ref', name: current.n };
      case 'Member': {
        if (UNSAFE_KEYS.has(current.field)) {
          issues.push({ kind: 'unsafe', message: `member access ".${current.field}" is not allowed`, token: current.field });
        }
        return { k: 'member', obj: visit(current.obj, depth + 1), field: current.field };
      }
      case 'Index': {
        const index = visit(current.index, depth + 1);
        if (current.index.k === 'Str' && UNSAFE_KEYS.has(current.index.v)) {
          issues.push({ kind: 'unsafe', message: `index key "${current.index.v}" is not allowed`, token: current.index.v });
        }
        return { k: 'index', obj: visit(current.obj, depth + 1), index };
      }
      case 'UnaryOp':
        return { k: 'unary', op: current.op, operand: visit(current.operand, depth + 1) };
      case 'BinOp':
        return { k: 'binary', op: current.op, left: visit(current.left, depth + 1), right: visit(current.right, depth + 1) };
      case 'Ternary':
        return {
          k: 'ternary',
          cond: visit(current.cond, depth + 1),
          then: visit(current.then, depth + 1),
          otherwise: visit(current.else, depth + 1),
        };
      case 'Comp': {
        // lang-core marks runtime function calls (e.g. `@Data(...)`) with
        // `fn: true`, while builtins like `@Sum(...)`/`@Each(...)` and
        // component calls keep it unset. Both builtins and functions are
        // handled here; component calls are only valid inside an `@Each` template.
        if (!ALLOWED_FUNCTIONS.includes(current.name)) {
          if (options.template && current.fn) {
            return { k: 'call', name: current.name, args: current.args.map(arg => visit(arg, depth + 1)) };
          }
          issues.push({
            kind: 'unknownFunction',
            message: `function @${current.name} is not allowed; available: ${ALLOWED_FUNCTIONS.join(', ')}`,
            token: current.name,
          });
          return { k: 'call', name: current.name, args: current.args.map(arg => visit(arg, depth + 1)) };
        }
        if (current.name === 'Data') {
          const arg = current.args[0];
          if (!arg || arg.k !== 'Str' || current.args.length !== 1) {
            issues.push({ kind: 'badShape', message: '@Data takes exactly one string literal: @Data("tool:call_123")' });
          } else {
            const problem = options.checkDataRef?.(arg.v) ?? null;
            if (problem) issues.push({ kind: 'badShape', message: problem, token: arg.v });
          }
        }
        if (current.name === 'Each') {
          return visitEach(current, depth);
        }
        return { k: 'call', name: current.name, args: current.args.map(arg => visit(arg, depth + 1)) };
      }
      case 'Assign':
        issues.push({ kind: 'unsafe', message: 'assignment is not allowed inside expressions' });
        return { k: 'lit', v: null };
      case 'RuntimeRef':
        issues.push({ kind: 'unsafe', message: `runtime call ${current.n} is not available in IUI+ programs` });
        return { k: 'lit', v: null };
      default: {
        const unknown = current as { k?: string };
        issues.push({ kind: 'badShape', message: `unsupported expression node "${String(unknown.k)}"` });
        return { k: 'lit', v: null };
      }
    }
  };
  const visitEach = (node: Extract<ASTNode, { k: 'Comp' }>, depth: number): Expr => {
    const [, varNode, template] = node.args;
    const varName = varNode && varNode.k === 'Str' ? varNode.v : varNode && varNode.k === 'Ref' ? varNode.n : null;
    if (!varName || node.args.length !== 3) {
      issues.push({ kind: 'badShape', message: '@Each takes (collection, "varName", template)' });
      return { k: 'call', name: 'Each', args: node.args.map(arg => visit(arg, depth + 1)) };
    }
    const collection = visit(node.args[0]!, depth + 1);
    if (!template) {
      issues.push({ kind: 'badShape', message: '@Each needs a template as its third argument' });
      return { k: 'call', name: 'Each', args: [collection] };
    }
    const markerSource = markerTemplateSource(template);
    let bodyNode: ASTNode | null = markerSource === null ? template : null;
    if (bodyNode === null && markerSource !== null) {
      // Template bodies are written as `@Component(...)` or a plain expression.
      bodyNode = parseTemplateNode(markerSource.startsWith('@') ? markerSource : `@${markerSource}`, options);
    }
    if (!bodyNode) {
      issues.push({ kind: 'badShape', message: markerSource === null ? '@Each template must be a literal, a variable or @Component(...)' : `cannot parse @Each template: ${markerSource}` });
      return { k: 'call', name: 'Each', args: [collection] };
    }
    const innerScope = new Set(scope ?? []);
    innerScope.add(varName);
    const body = normalizeExpr(bodyNode, { ...options, scope: innerScope, maxDepth: maxDepth - depth - 1, template: true });
    issues.push(...body.issues);
    return { k: 'template', name: 'Each', args: [collection], varName, body: body.expr };
  };
  const expr = visit(node, 0);
  return { expr, issues };
}

/** Parse a template source (`@Text(row.a)`) into an AST through the injected parser. */
let templateNodeParser: ((source: string) => ASTNode | null) | null = null;

/** The parser module registers its lazy template parser here to avoid a circular import. */
export function setTemplateNodeParser(parser: (source: string) => ASTNode | null): void {
  templateNodeParser = parser;
}

function parseTemplateNode(source: string, options: ExprOptions): ASTNode | null {
  void options;
  if (!templateNodeParser) throw new Error('IUI+: template node parser is not registered');
  return templateNodeParser(source);
}

/** Count expression nodes (for LIMIT_EXCEEDED / complexity budgets). */
export function exprSize(expr: Expr): number {
  switch (expr.k) {
    case 'lit':
    case 'ref':
    case 'state':
      return 1;
    case 'arr':
      return 1 + expr.items.reduce((sum, item) => sum + exprSize(item), 0);
    case 'obj':
      return 1 + expr.entries.reduce((sum, [, value]) => sum + exprSize(value), 0);
    case 'member':
      return 1 + exprSize(expr.obj);
    case 'index':
      return 1 + exprSize(expr.obj) + exprSize(expr.index);
    case 'unary':
      return 1 + exprSize(expr.operand);
    case 'binary':
      return 1 + exprSize(expr.left) + exprSize(expr.right);
    case 'ternary':
      return 1 + exprSize(expr.cond) + exprSize(expr.then) + exprSize(expr.otherwise);
    case 'call':
      return 1 + expr.args.reduce((sum, arg) => sum + exprSize(arg), 0);
    case 'template':
      return 1 + expr.args.reduce((sum, arg) => sum + exprSize(arg), 0) + exprSize(expr.body);
  }
}

/** Collect names referenced by an expression (`ref` and `state`). */
export function exprRefs(expr: Expr): { refs: Set<string>; states: Set<string>; dataRefs: Set<string>; templates: Expr[] } {
  const refs = new Set<string>();
  const states = new Set<string>();
  const dataRefs = new Set<string>();
  const templates: Expr[] = [];
  const walk = (e: Expr, bound: ReadonlySet<string>): void => {
    switch (e.k) {
      case 'lit': return;
      case 'ref': if (!bound.has(e.name)) refs.add(e.name); return;
      case 'state': states.add(e.name); return;
      case 'arr': e.items.forEach(item => walk(item, bound)); return;
      case 'obj': e.entries.forEach(([, value]) => walk(value, bound)); return;
      case 'member': walk(e.obj, bound); return;
      case 'index': walk(e.obj, bound); walk(e.index, bound); return;
      case 'unary': walk(e.operand, bound); return;
      case 'binary': walk(e.left, bound); walk(e.right, bound); return;
      case 'ternary': walk(e.cond, bound); walk(e.then, bound); walk(e.otherwise, bound); return;
      case 'call':
        if (e.name === 'Data' && e.args[0]?.k === 'lit' && typeof e.args[0].v === 'string') dataRefs.add(e.args[0].v);
        e.args.forEach(arg => walk(arg, bound));
        return;
      case 'template': {
        templates.push(e);
        e.args.forEach(arg => walk(arg, bound));
        const inner = new Set(bound);
        inner.add(e.varName);
        walk(e.body, inner);
        return;
      }
    }
  };
  walk(expr, new Set());
  return { refs, states, dataRefs, templates };
}

/** Longest text-like literal in an expression (for LIMIT_EXCEEDED). */
export function exprMaxText(expr: Expr): number {
  switch (expr.k) {
    case 'lit': return typeof expr.v === 'string' ? expr.v.length : 0;
    case 'arr': return expr.items.reduce((max, item) => Math.max(max, exprMaxText(item)), 0);
    case 'obj': return expr.entries.reduce((max, [, value]) => Math.max(max, exprMaxText(value)), 0);
    case 'member': return exprMaxText(expr.obj);
    case 'index': return Math.max(exprMaxText(expr.obj), exprMaxText(expr.index));
    case 'unary': return exprMaxText(expr.operand);
    case 'binary': return Math.max(exprMaxText(expr.left), exprMaxText(expr.right));
    case 'ternary': return Math.max(exprMaxText(expr.cond), exprMaxText(expr.then), exprMaxText(expr.otherwise));
    case 'call': return expr.args.reduce((max, arg) => Math.max(max, exprMaxText(arg)), 0);
    case 'template': return Math.max(exprMaxText(expr.body), ...expr.args.map(exprMaxText));
    case 'ref':
    case 'state':
      return 0;
  }
}

/** Serialize a normalized expression back to DSL-ish source for diagnostics. */
export function exprToSource(expr: Expr): string {
  switch (expr.k) {
    case 'lit': return JSON.stringify(expr.v);
    case 'arr': return `[${expr.items.map(exprToSource).join(', ')}]`;
    case 'obj': return `{ ${expr.entries.map(([k, v]) => `${JSON.stringify(k)}: ${exprToSource(v)}`).join(', ')} }`;
    case 'ref': return expr.name;
    case 'state': return expr.name;
    case 'member': return `${exprToSource(expr.obj)}.${expr.field}`;
    case 'index': return `${exprToSource(expr.obj)}[${exprToSource(expr.index)}]`;
    case 'unary': return `${expr.op}${exprToSource(expr.operand)}`;
    case 'binary': return `${exprToSource(expr.left)} ${expr.op} ${exprToSource(expr.right)}`;
    case 'ternary': return `${exprToSource(expr.cond)} ? ${exprToSource(expr.then)} : ${exprToSource(expr.otherwise)}`;
    case 'call': return `@${expr.name}(${expr.args.map(exprToSource).join(', ')})`;
    case 'template': return `@Each(${exprToSource(expr.args[0]!)}, ${JSON.stringify(expr.varName)}, ${exprToSource(expr.body)})`;
  }
}

/** True when a normalized expression is a plain literal. */
export function isLiteralExpr(expr: Expr): boolean {
  return expr.k === 'lit';
}

/** Maximum DSL expression length in characters (design appendix O.3 / limits). */
export const MAX_EXPR_LENGTH = LIMITS.maxExprLength;
