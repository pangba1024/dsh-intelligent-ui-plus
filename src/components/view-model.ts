/**
 * Pure IR -> view-model resolution for the 14 native components.
 *
 * Keeps all prop/expression/ref resolution out of the React layer so the
 * rendering contract is testable in Node. No React, DOM, storage or
 * singletons; never evaluates code (`eval.ts` owns whitelisted evaluation).
 */
import type { CatalogNode, CatalogProgram } from '../shared/types';
import { REF_PREFIX } from '../core/ref';
import { NATIVE_COMPONENTS } from './definitions';
import type { ComponentSpec } from '../core/registry-types';
import { evaluateComputed, evaluateExpr, isEachExpansion, type DataRefValue, type EvalContext } from '../core/eval';
import type { Expr } from '../core/expr';

const EXPR_KINDS = new Set(['lit', 'arr', 'obj', 'ref', 'state', 'member', 'index', 'unary', 'binary', 'ternary', 'call', 'template']);

export interface ResolvedFormField {
  readonly name: string;
  readonly label: string;
  readonly type: 'text' | 'textarea' | 'number' | 'checkbox' | 'select' | 'slider' | 'date';
  readonly value: unknown;
  readonly placeholder?: string;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly required?: boolean;
  /** State variable this field edits (e.g. `$name`). */
  readonly stateName: string;
}

export interface ResolvedChoiceOption {
  readonly label: string;
  readonly value: string;
  readonly content: ViewNode;
}

export interface ViewNode {
  readonly id: string;
  readonly type: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children: readonly ViewNode[];
  /** Present when a prop expression failed to evaluate; renderer degrades gracefully. */
  readonly error?: string;
}

export interface ViewModelInput {
  /** Business/local interaction state keyed by declared name (`$name`). */
  readonly state?: Readonly<Record<string, unknown>>;
  /** Registered read-only dataRefs for `@Data` and Table/Chart. */
  readonly dataRefs?: ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>;
  /** Extra refs (tests / renderers). */
  readonly refs?: Readonly<Record<string, unknown>>;
}

export interface ViewModelResult {
  readonly root: ViewNode | null;
  readonly computed: Readonly<Record<string, unknown>>;
  /** Non-fatal evaluation errors attached to nodes (for diagnostics). */
  readonly errors: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** True for a normalized IR expression object `{ k: ... }`. */
export function isExprObject(value: unknown): value is Expr {
  if (!isPlainRecord(value)) return false;
  const k = value.k;
  if (typeof k !== 'string' || !EXPR_KINDS.has(k)) return false;
  switch (k) {
    case 'lit': return 'v' in value;
    case 'arr': return Array.isArray(value.items);
    case 'obj': return Array.isArray(value.entries);
    case 'ref':
    case 'state': return typeof value.name === 'string';
    case 'member': return isExprObject(value.obj) && typeof value.field === 'string';
    case 'index': return isExprObject(value.obj) && isExprObject(value.index);
    case 'unary': return typeof value.op === 'string' && isExprObject(value.operand);
    case 'binary': return typeof value.op === 'string' && isExprObject(value.left) && isExprObject(value.right);
    case 'ternary': return isExprObject(value.cond) && isExprObject(value.then) && isExprObject(value.otherwise);
    case 'call': return typeof value.name === 'string' && Array.isArray(value.args);
    case 'template': return typeof value.varName === 'string' && isExprObject(value.body) && Array.isArray(value.args);
    default: return false;
  }
}

function componentByName(name: string): (ComponentSpec & { readonly dsl: { readonly positional: readonly string[] } }) | undefined {
  return (NATIVE_COMPONENTS as readonly (ComponentSpec & { readonly dsl: { readonly positional: readonly string[] } })[])
    .find(spec => spec.name === name);
}

class Resolver {
  readonly errors: string[] = [];
  private readonly nodes: ReadonlyMap<string, CatalogNode>;
  readonly computed: Readonly<Record<string, unknown>>;
  private readonly baseCtx: EvalContext;

  constructor(
    private readonly program: CatalogProgram,
    input: ViewModelInput,
  ) {
    this.nodes = new Map(program.nodes.map(node => [node.id, node]));
    const base: EvalContext = {
      state: { ...defaultState(program), ...(input.state ?? {}) },
      dataRefs: input.dataRefs,
      refs: input.refs ?? {},
    };
    this.computed = evaluateComputed(program, base);
    this.baseCtx = { ...base, refs: { ...(input.refs ?? {}), ...this.computed } };
  }

  resolveRoot(): ViewNode | null {
    return this.resolveNode(this.program.root, [], this.baseCtx, new Set());
  }

  private evalExpr(expr: Expr, ctx: EvalContext): unknown {
    try {
      return evaluateExpr(expr, ctx);
    } catch (error) {
      this.errors.push(error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  private resolveValue(value: unknown, ctx: EvalContext): unknown {
    if (isExprObject(value)) return this.evalExpr(value, ctx);
    if (Array.isArray(value)) return value.map(item => this.resolveValue(item, ctx));
    if (isPlainRecord(value)) {
      if (typeof value.__element === 'string') return this.resolveNode(value.__element, [], ctx, new Set());
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
        Object.defineProperty(out, key, { value: this.resolveValue(item, ctx), enumerable: true, configurable: true, writable: true });
      }
      return out;
    }
    return value;
  }

  private resolveNode(id: string, scopePath: readonly string[], ctx: EvalContext, seen: Set<string>): ViewNode | null {
    const node = this.nodes.get(id);
    if (!node) return null;
    if (node.type === '__dynamic__') {
      // Dynamic children are expanded by the caller (`resolveChildren`).
      return null;
    }
    if (seen.has(id)) {
      this.errors.push(`cycle detected at node ${id}`);
      return null;
    }
    const nextSeen = new Set(seen);
    nextSeen.add(id);
    const props: Record<string, unknown> = {};
    let firstError: string | undefined;
    const beforeErrors = this.errors.length;
    for (const [key, raw] of Object.entries(node.props)) {
      props[key] = this.resolveValue(raw, ctx);
    }
    if (this.errors.length > beforeErrors) firstError = this.errors[beforeErrors];

    const children: ViewNode[] = [];
    for (const childId of node.children ?? []) children.push(...this.resolveChildren(childId, ctx, nextSeen));

    switch (node.type) {
      case 'Tabs': {
        const tabs = Array.isArray(props.tabs) ? props.tabs : [];
        props.tabs = tabs.map((tab) => {
          if (!isPlainRecord(tab)) return { label: '', content: null };
          const contentRef = typeof tab.content === 'string' ? tab.content : null;
          const content = contentRef ? this.resolveRef(contentRef, ctx, nextSeen) : null;
          return { ...tab, label: String(tab.label ?? ''), content };
        });
        break;
      }
      case 'Accordion': {
        const items = Array.isArray(props.items) ? props.items : [];
        props.items = items.map((item) => {
          if (!isPlainRecord(item)) return { title: '', content: null, defaultOpen: false };
          const contentRef = typeof item.content === 'string' ? item.content : null;
          const content = contentRef ? this.resolveRef(contentRef, ctx, nextSeen) : null;
          return { ...item, title: String(item.title ?? ''), content, defaultOpen: item.defaultOpen === true };
        });
        break;
      }
      case 'Choice': {
        const options = Array.isArray(props.options) ? props.options : [];
        const resolved: ResolvedChoiceOption[] = [];
        options.forEach((entry, index) => {
          if (typeof entry === 'string') {
            const content = this.resolveRef(entry, ctx, nextSeen);
            if (content) resolved.push(choiceOption(content, index));
          } else if (isViewNode(entry)) {
            resolved.push(choiceOption(entry, index));
          }
        });
        props.options = resolved;
        props.multiple = props.multiple === true;
        break;
      }
      case 'Form': {
        const fields = Array.isArray(props.fields) ? props.fields : [];
        const rawFields = Array.isArray(node.props.fields) ? node.props.fields : [];
        props.fields = fields.map((field, index) => {
          const resolved = resolveFormField(field);
          const rawValue = isPlainRecord(rawFields[index]) ? rawFields[index].value : undefined;
          if (isExprObject(rawValue) && rawValue.k === 'state') return { ...resolved, stateName: rawValue.name };
          return resolved;
        });
        break;
      }
      case 'Table': {
        const rows = resolveRows(props.rows, typeof props.dataRef === 'string' ? this.lookupDataRef(props.dataRef, ctx) : undefined);
        props.rows = rows;
        props.filterable = props.filterable !== false;
        props.sortable = props.sortable !== false;
        break;
      }
      case 'Chart': {
        const data = resolveRows(props.data, typeof props.dataRef === 'string' ? this.lookupDataRef(props.dataRef, ctx) : undefined);
        props.data = data;
        props.series = Array.isArray(props.series) ? props.series : [];
        break;
      }
      case 'Button': {
        props.disabled = props.disabled === true;
        break;
      }
      case 'Stack': {
        props.direction = props.direction ?? 'vertical';
        props.gap = props.gap ?? 'md';
        props.align = props.align ?? 'stretch';
        break;
      }
      case 'Grid': {
        props.columns = typeof props.columns === 'number' ? props.columns : 2;
        props.gap = props.gap ?? 'md';
        break;
      }
      case 'Card': {
        props.tone = props.tone ?? 'default';
        break;
      }
      case 'Text': {
        props.variant = props.variant ?? 'body';
        props.weight = props.weight ?? 'normal';
        props.tone = props.tone ?? 'default';
        break;
      }
      case 'Markdown': {
        props.tone = props.tone ?? 'default';
        break;
      }
      case 'Code': {
        props.lineNumbers = props.lineNumbers === true;
        break;
      }
      case 'Timeline': {
        props.items = Array.isArray(props.items) ? props.items.filter(isPlainRecord) : [];
        break;
      }
      default:
        break;
    }

    return {
      id: node.id,
      type: node.type,
      props,
      children,
      ...(firstError ? { error: firstError } : {}),
    };
  }

  private lookupDataRef(id: string, ctx: EvalContext): unknown {
    const refs = ctx.dataRefs;
    if (!refs) return undefined;
    if (typeof (refs as { get?: unknown }).get === 'function') return (refs as ReadonlyMap<string, unknown>).get(id);
    return isPlainRecord(refs) ? refs[id] : undefined;
  }

  private resolveRef(ref: string, ctx: EvalContext, seen: Set<string>): ViewNode | null {
    const id = ref.startsWith(REF_PREFIX) ? ref.slice(REF_PREFIX.length) : ref;
    return this.resolveNode(id, [], ctx, seen);
  }

  private resolveChildren(childId: string, ctx: EvalContext, seen: Set<string>): ViewNode[] {
    const child = this.nodes.get(childId);
    if (!child) return [];
    if (child.type === '__dynamic__') {
      const template = child.props.value;
      if (!isExprObject(template)) return [];
      const value = this.evalExpr(template, ctx);
      if (!isEachExpansion(value)) return [];
      const out: ViewNode[] = [];
      value.items.forEach((item, index) => {
        const scope = { ...(ctx.scope ?? {}), [value.varName]: item };
        const itemCtx: EvalContext = { ...ctx, scope };
        const expanded = expandTemplateBody(value.body, itemCtx, `${child.id}[${index}]`, this, seen);
        out.push(...expanded);
      });
      return out;
    }
    const node = this.resolveNode(childId, [], ctx, seen);
    return node ? [node] : [];
  }

  /** Exposed for template expansion. */
  resolveSynthetic(type: string, rawProps: Record<string, unknown>, ctx: EvalContext, id: string): ViewNode {
    const spec = componentByName(type);
    const props: Record<string, unknown> = {};
    let firstError: string | undefined;
    const before = this.errors.length;
    for (const [key, raw] of Object.entries(rawProps)) {
      props[key] = this.resolveValue(raw, ctx);
    }
    if (this.errors.length > before) firstError = this.errors[before];
    if (type === 'Text') {
      return {
        id,
        type,
        props: { ...props, variant: props.variant ?? 'body', weight: props.weight ?? 'normal', tone: props.tone ?? 'default' },
        children: [],
        ...(firstError ? { error: firstError } : {}),
      };
    }
    void spec;
    return { id, type, props, children: [], ...(firstError ? { error: firstError } : {}) };
  }
}

function isViewNode(value: unknown): value is ViewNode {
  return isPlainRecord(value) && typeof value.type === 'string' && typeof value.id === 'string' && Array.isArray(value.children);
}

function textOf(node: ViewNode): string {
  if (node.type === 'Text') return String(node.props.text ?? '');
  if (node.type === 'Markdown') return String(node.props.content ?? '');
  return node.type;
}

function choiceOption(content: ViewNode, index: number): ResolvedChoiceOption {
  const label = textOf(content) || `Option ${index + 1}`;
  return { label, value: label, content };
}

function resolveFormField(raw: unknown): ResolvedFormField {
  const field = isPlainRecord(raw) ? raw : {};
  const stateName = typeof field.stateName === 'string' && field.stateName.length > 0
    ? field.stateName
    : typeof field.name === 'string' && field.name.startsWith('$')
      ? field.name
      : `$${typeof field.name === 'string' ? field.name : 'field'}`;
  const type = typeof field.type === 'string' && ['text', 'textarea', 'number', 'checkbox', 'select', 'slider', 'date'].includes(field.type)
    ? field.type as ResolvedFormField['type']
    : 'text';
  return {
    name: typeof field.name === 'string' ? field.name : stateName.replace(/^\$/, ''),
    label: typeof field.label === 'string' ? field.label : typeof field.name === 'string' ? field.name : '',
    type,
    value: field.value,
    stateName,
    ...(typeof field.placeholder === 'string' ? { placeholder: field.placeholder } : {}),
    ...(Array.isArray(field.options) ? { options: field.options.map(String) } : {}),
    ...(typeof field.min === 'number' ? { min: field.min } : {}),
    ...(typeof field.max === 'number' ? { max: field.max } : {}),
    ...(typeof field.step === 'number' ? { step: field.step } : {}),
    ...(field.required === true ? { required: true } : {}),
  };
}

function resolveRows(primary: unknown, dataRef: unknown): readonly Record<string, unknown>[] {
  const value = Array.isArray(primary) && primary.length > 0 ? primary : dataRef ?? primary;
  if (Array.isArray(value)) return value.filter(isPlainRecord);
  if (value && typeof value === 'object' && Array.isArray((value as DataRefValue).rows)) {
    return ((value as DataRefValue).rows).filter(isPlainRecord);
  }
  return [];
}

function expandTemplateBody(
  body: Expr,
  ctx: EvalContext,
  id: string,
  resolver: Resolver,
  seen: Set<string>,
): ViewNode[] {
  if (body.k === 'call') {
    const spec = componentByName(body.name);
    if (spec) {
      const positional = spec.dsl.positional;
      const rawProps: Record<string, unknown> = {};
      body.args.forEach((arg, index) => {
        const key = positional[index];
        if (key) rawProps[key] = arg;
      });
      return [resolver.resolveSynthetic(spec.name, rawProps, ctx, id)];
    }
  }
  let text: unknown;
  try {
    text = evaluateExpr(body, ctx);
  } catch {
    text = '';
  }
  return [{
    id,
    type: 'Text',
    props: { text: text === null || text === undefined ? '' : String(text), variant: 'body', weight: 'normal', tone: 'default' },
    children: [],
  }];
}

/** Resolve one compiled catalog program into a render tree. Pure. */
export function buildViewModel(program: CatalogProgram | null | undefined, input: ViewModelInput = {}): ViewModelResult {
  if (!program || program.kind !== 'catalog') return { root: null, computed: {}, errors: [] };
  const resolver = new Resolver(program, input);
  const root = resolver.resolveRoot();
  return { root, computed: resolver.computed, errors: resolver.errors };
}

/** Evaluate one expression prop in a context (helper for interaction code/tests). */
export function evalProp(raw: unknown, ctx: EvalContext): unknown {
  if (isExprObject(raw)) return evaluateExpr(raw, ctx);
  if (Array.isArray(raw)) return raw.map(item => evalProp(item, ctx));
  if (isPlainRecord(raw)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) out[key] = evalProp(value, ctx);
    return out;
  }
  return raw;
}

/** Default business state from a program's declared `$var` literals. */
export function defaultState(program: CatalogProgram | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!program || program.kind !== 'catalog' || !program.state) return out;
  for (const [key, value] of Object.entries(program.state)) {
    const name = key.startsWith('$') ? key : `$${key}`;
    out[name] = value;
  }
  return out;
}
