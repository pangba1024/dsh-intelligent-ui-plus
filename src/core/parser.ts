/**
 * lang-core adapter: builds lang-core libraries from the component registry via
 * the runtime zod-4 codec, runs guarded parses, and pre-rewrites the one DSL
 * convenience lang-core does not materialize natively: a trailing `{named}`
 * object for optional props (design appendix C).
 *
 * ParseGuard rewrites `Comp(pos..., { named })` into a positional call with
 * `null` placeholders before parsing so the grammar stays lang-core's and the
 * IR is identical to JSON-tree input.
 *
 * Pure: no React, DOM, storage or singletons.
 */
import {
  createLibrary, createParser, createStreamingParser, defineComponent as defineLangComponent,
  defineFunction as defineLangFunction, parseExpression, split, tokenize, type ASTNode,
  type Library, type LibraryJSONSchema, type ParseResult, type Parser, type StreamParser,
} from '@openuidev/lang-core';
import type { ComponentSpec, JsonSchema, ProfileName } from './registry-types';
import { componentsForProfile } from './profile';
import { TEMPLATE_MARK } from './expr';
import { zodCodec, type SchemaVerb } from './schema-codec';

export interface ParserOptions {
  readonly profile: ProfileName;
  readonly enableWidget?: boolean;
  readonly components: readonly ComponentSpec[];
}

export interface CompiledParser {
  readonly profile: ProfileName;
  readonly schema: LibraryJSONSchema;
  readonly library: Library;
  readonly componentNames: readonly string[];
  readonly components: readonly ComponentSpec[];
}

/** Library function for tool-output datasets (`@Data("tool:call_123")`). */
export const DATA_FUNCTION = 'Data';

const compiledCache = new Map<string, CompiledParser>();

/** Props passed positionally to lang-core, in order, for one component. */
export function positionalProps(spec: ComponentSpec): string[] {
  const props = spec.propsSchema.properties ?? {};
  const dsl = (spec as ComponentSpec & { readonly dsl?: { readonly positional?: readonly string[] } }).dsl;
  return [...(dsl?.positional ?? [])].filter(key => key in props);
}

/** Props not passed positionally; they may be given in a `{named}` object or `key = value` arg. */
export function namedProps(spec: ComponentSpec): string[] {
  const positional = positionalProps(spec);
  const childLike = childPropKeys(spec);
  return Object.keys(spec.propsSchema.properties ?? {}).filter(key => !positional.includes(key) && !childLike.has(key));
}

/**
 * Slot order lang-core maps arguments onto: the DSL positional props first,
 * then every remaining declared prop in schema order (the same order built by
 * `withLeadingOptionalSlots`). ParseGuard must use this order — not the raw
 * propsSchema order — when placing named props into slots (e.g. Stack's
 * positional order is children, direction, align and only then gap).
 */
function slotOrderProps(spec: ComponentSpec): string[] {
  const ordered = [...positionalProps(spec)];
  for (const key of Object.keys(spec.propsSchema.properties ?? {})) {
    if (!ordered.includes(key)) ordered.push(key);
  }
  return ordered;
}

/**
 * Common model prop aliases mapped onto declared slots so the compiler can
 * normalize them (Chart.js `type`/`options`; Table `title`/`defaultSort`).
 */
function propAlias(component: string, key: string): string | undefined {
  if (component === 'Chart') {
    if (key === 'type') return 'kind';
    if (key === 'options') return 'title';
  }
  if (component === 'Table') {
    if (key === 'title') return 'caption';
    if (key === 'defaultSort') return 'sortable';
  }
  return undefined;
}

/** Prop names that hold child component references (for components that render children). */
export function childPropKeys(spec: ComponentSpec): Set<string> {
  const out = new Set<string>();
  if (!spec.children) return out;
  const props = spec.propsSchema.properties ?? {};
  if ('children' in props) out.add('children');
  return out;
}

/** First positional slot of a component that is a plain component ref. */
export function refPropKey(spec: ComponentSpec): string | null {
  const positional = positionalProps(spec);
  return positional[0] ?? (spec.children && spec.propsSchema.properties?.children ? 'children' : null);
}

function buildLibrary(components: readonly ComponentSpec[]): Library {
  const z = zodCodec();
  const any: SchemaVerb = z.unknown();
  const childRef: SchemaVerb = z.union([z.string(), any, any]);
  // lang-core maps one argument per param slot, in order, and compares each
  // arg against that slot's zod type. Slots are typed by what the DSL can
  // legally pass there:
  // - required child-bearing props (Card/Grid children, Tabs tabs, Accordion
  //   items) accept inline component calls that lang-core materializes;
  // - optional child-bearing array props accept refs/elements (`content: T2`,
  //   `content: [T2]`, inline calls) so nested refs survive parsing;
  // - props after an optional slot are type-checked by the Validator, not
  //   lang-core (like TypeScript, a required prop after an optional slot
  //   would otherwise invalidate every later slot);
  // - lazy `@Each(...)` expressions (`{__jsx:...}` on parse) are accepted.
  // Loose slots use a plain `unknown()` schema: lang-core rejects `{__jsx:...}`
  // lazy templates everywhere except inside a union that has a string member,
  // and a union's non-string members would swallow ordinary values (arrays,
  // objects) before they reach the compiler. `unknown()` accepts everything.
  const loose: SchemaVerb = z.unknown();
  const defined = components.map((spec) => {
    const shape: Record<string, unknown> = {};
    const required = new Set(spec.propsSchema.required ?? []);
    const refKeys = spec.children ? childPropKeys(spec) : new Set<string>();
    let optionalSeen = false;
    for (const [key, prop] of Object.entries(spec.propsSchema.properties ?? {})) {
      // Children accept either a statement reference (string) or an inline
      // component call, which lang-core materializes as an element node.
      const isRequired = required.has(key) && prop.default === undefined;
      // Only the leading run of required props gets strict typing in
      // lang-core (minimal zod shapes keep parser cost low); everything after
      // the first optional slot is checked by the Validator instead. Loose
      // slots accept refs, inline components and lazy `@Each` expressions.
      let field: SchemaVerb;
      // Table.columns is a required leading slot, but models often pass
      // column descriptor objects (`{ key, label }`). Keep the slot loose so
      // lang-core preserves them for the compiler's deterministic
      // normalization instead of dropping the array.
      const compilerNormalized = spec.name === 'Table' && key === 'columns';
      const strict = isRequired && !optionalSeen && !compilerNormalized;
      if (refKeys.has(key)) field = spec.children && strict ? childRef : loose;
      else if (strict) field = toField(prop);
      else field = loose;
      // The first slot of a component is always given as an argument (its
      // position index 0). An optional first slot must still keep its index:
      // zod strips leading `.optional()` wrappers during JSON-schema
      // generation, which would shift every later slot (Chart x <- data).
      if (strict && !refKeys.has(key)) shape[key] = field;
      else shape[key] = field.optional();
      if (!isRequired) optionalSeen = true;
    }
    return defineLangComponent({
      name: spec.name,
      description: spec.description,
      // lang-core reads parameters from the JSON Schema (`library.toJSONSchema()`)
      // and maps args by the schema's property order. Leading optional props
      // are listed in `required` there and carry `type: "null"` so their slot
      // index survives (zod's toJSONSchema would otherwise drop the key, which
      // shifts e.g. Chart.x onto the data slot). lang-core's own parse never
      // rejects a missing/null optional slot for these, and the Validator
      // enforces real requiredness.
      props: z.object(shape) as never,
      component: null,
    });
  });
  const dataFn = defineLangFunction({
    name: DATA_FUNCTION,
    description: 'Dataset registered by the Host from a tool output; arg is a dataRef id like "tool:call_123".',
    params: z.object({ dataRef: z.string() }) as never,
    returns: z.unknown() as never,
    fn: ((args: { dataRef: string }) => args.dataRef) as never,
  });
  return createLibrary({
    components: defined as never[],
    functions: [dataFn] as never[],
    root: components.some(component => component.name === 'Stack') ? 'Stack' : undefined,
  });
}

function toField(schema: JsonSchema): SchemaVerb {
  const z = zodCodec();
  let base;
  if (schema.anyOf) {
    base = z.union(schema.anyOf.map(toField) as [unknown, ...unknown[]]);
  } else {
    switch (schema.type) {
      case 'string':
        base = schema.enum
          ? schema.enum.length === 1 ? z.literal(schema.enum[0]) : z.enum(schema.enum as [string, ...string[]])
          : z.string();
        break;
      case 'number':
        base = z.number();
        break;
      case 'integer':
        base = z.int();
        break;
      case 'boolean':
        base = z.boolean();
        break;
      case 'array':
        base = z.array(schema.items ? toField(schema.items) : z.unknown());
        break;
      case 'object': {
        const shape: Record<string, unknown> = {};
        const required = new Set(schema.required ?? []);
        for (const [key, prop] of Object.entries(schema.properties ?? {})) {
          const field = toField(prop);
          shape[key] = required.has(key) && prop.default === undefined ? field : field.optional();
        }
        base = z.object(shape);
        break;
      }
      default:
        base = z.unknown();
    }
  }
  if (schema.default !== undefined) base = base.default(schema.default);
  return base;
}

/**
 * Compile (and cache) the lang-core library for one profile.
 *
 * lib/schema are built once per component set and shared by every profile
 * that uses the same set: rebuilding zod shapes and `toJSONSchema()` on every
 * profile switch is the expensive part of parser setup (and would re-run for
 * single-component programs), so profiles reuse the full-catalog library.
 * Profile membership is enforced by the compile entry (NOT_IN_PROFILE), not
 * by the parser shape.
 */
export function compileParser(options: ParserOptions): CompiledParser {
  const key = `${options.profile}:${options.enableWidget ? 'w' : '-'}:${options.components.map(c => c.name).join(',')}`;
  const cached = compiledCache.get(key);
  if (cached) return cached;
  const components = componentsForProfile(options.components, options.profile, {
    enableWidget: options.enableWidget ?? false,
  });
  const names = components.map(component => component.name).join(',');
  const shared = sharedLibraries.get(names);
  let library = shared?.library;
  let schema = shared?.schema;
  if (!library || !schema) {
    // Every profile view shares one library built from the full component set
    // whenever the profile's components are a subset of it; that keeps parser
    // construction cheap and the slot mapping identical across profiles.
    const baseComponents = options.components.length > components.length ? options.components : components;
    const baseNames = baseComponents.map(component => component.name).join(',');
    const baseShared = sharedLibraries.get(baseNames);
    if (baseShared) {
      ({ library, schema } = baseShared);
    } else {
      library = buildLibrary(baseComponents);
      schema = loosenNestedRefs(withLeadingOptionalSlots(library.toJSONSchema(), baseComponents), baseComponents);
      sharedLibraries.set(baseNames, { library, schema });
    }
    sharedLibraries.set(names, { library, schema });
  }
  const compiled: CompiledParser = {
    profile: options.profile,
    schema,
    library,
    componentNames: components.map(component => component.name),
    components,
  };
  compiledCache.set(key, compiled);
  return compiled;
}

const sharedLibraries = new Map<string, { library: Library; schema: LibraryJSONSchema }>();

/** Parser view of the full native catalog (used for semantic checks after profile validation). */
export function compileFullParser(components: readonly ComponentSpec[], enableWidget = false): CompiledParser {
  return compileParser({ profile: 'full', enableWidget, components });
}

export function parserFor(compiled: CompiledParser, rootName = 'Stack'): Parser {
  return createParser(compiled.schema, rootName);
}

export function streamingParserFor(compiled: CompiledParser, rootName = 'Stack'): StreamParser {
  return createStreamingParser(compiled.schema, rootName);
}

export interface ParseOutcome {
  readonly result: ParseResult | null;
  readonly thrown?: string;
  /** Program source (for diagnostics) minus surrounding fences. */
  readonly source: string;
  /** True when ParseGuard rewrote the source (trailing `{named}` objects / lazy markers). */
  readonly rewritten?: boolean;
  /** Top-level lazy `@Each` statements whose templates were re-parsed as ASTs. */
  readonly lazyStatements?: readonly LazyStatementAst[];
  /**
   * Trailing `{ named }` objects that named undeclared props (left in the
   * source as written; the compiler reports them as UNKNOWN_PROP). `offset` is
   * relative to `source`.
   */
  readonly unknownNamed?: readonly UnknownNamedCall[];
}

/** Strip one surrounding markdown fence if the model wrapped the program in ```iui / ```openui. */
export function stripOuterFence(source: string): string {
  if (typeof source !== 'string') return '';
  const trimmed = source.trim();
  const match = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed);
  return match?.[1] ?? trimmed;
}

export interface RewriteSource {
  readonly components: readonly ComponentSpec[];
}

/** Literal template markup `{"__iuiTemplate": ...}` lives in expr.ts. */

/**
 * ParseGuard pre-pass for the DSL sugar lang-core does not implement
 * (design appendix C):
 *
 * 1. Trailing `{ named: value, ... }` objects. lang-core 1.3.0 maps arguments
 *    purely positionally — one slot per propsSchema property, in order — and
 *    has no spread form, so the rewrite emits a plain positional call with
 *    `null` in skipped optional slots:
 *      Text("hi", "title", { tone: "danger" })  ->  Text("hi", "title", null, "danger")
 *      Table(["a"], null, { caption: "x" })      ->  Table(["a"], null, "x")
 *      Button("Go", { variant: "danger" })       ->  Button("Go", "danger")
 *    A last-argument `{ ... }` object is treated as the named object when every
 *    key names a prop of that component, and a positional prop given both
 *    ways is left untouched (the validator reports the duplicate). An object
 *    that names an undeclared key is left as written (lang-core ignores it as
 *    argument overflow) and reported through `RewriteOptions.onUnknownNamed`
 *    so the compile entry raises UNKNOWN_PROP for each undeclared key.
 *
 * 2. Lazy `@Each(collection, "var", <template>)` templates. lang-core keeps
 *    only literal templates (anything else becomes `Null`), so a template
 *    that is not a literal / identifier / member chain is replaced by a
 *    literal marker `{"__iuiTemplate": "..."}` holding its source. The
 *    compiler re-parses the marker with the full function table and validates
 *    the template lazily. Statements whose top level is a lazy `@Each` keep
 *    their template un-rewritten (`@Each(rows, "r", @Text(r.a))` is parsed
 *    later by the same compiler pass; see `collectLazyStatements`).
 */
export function rewriteTrailingNamed(source: string, components: readonly ComponentSpec[]): { source: string; rewritten: boolean } {
  return rewriteDsl(source, components);
}

/** Call site of a trailing `{ named }` object that names props the component does not declare. */
export interface UnknownNamedCall {
  readonly component: string;
  /** Offset of the trailing `{` in the source passed to `rewriteDsl`. */
  readonly offset: number;
  readonly keys: readonly string[];
}

/** Top-level statement whose expression is a lazy `@Each(...)` (statement name + raw template source). */
export interface LazyStatement {
  readonly statementId: string;
  readonly templateSource: string;
  readonly collectionSource: string;
  readonly varName: string;
}

export interface RewriteOptions {
  /** Collects rejected trailing `{ named }` objects (undeclared keys) for the compile entry to report. */
  readonly onUnknownNamed?: (call: UnknownNamedCall) => void;
}

/**
 * Re-encode string literals lang-core cannot tokenize: triple-quoted strings
 * (`"""..."""`) and standard strings that contain raw newlines/tabs. Both
 * become ordinary single-line double-quoted strings with `\n` escapes. Only
 * strings that need rewriting are touched; `mapOffset` maps offsets in the
 * rewritten text back to the original source.
 */
function normalizeStringLiterals(input: string): { text: string; mapOffset: (offset: number) => number; changed: boolean } {
  const n = input.length;
  const changes: { origStart: number; origEnd: number; newStart: number; newEnd: number }[] = [];
  let out = '';
  let last = 0;
  let i = 0;
  const record = (start: number, end: number, replacement: string): void => {
    const newStart = out.length + (start - last);
    out += input.slice(last, start) + replacement;
    changes.push({ origStart: start, origEnd: end, newStart, newEnd: out.length });
    last = end;
    i = end;
  };
  const escapeContent = (content: string, escapeQuotes: boolean): string => {
    let result = '';
    for (let k = 0; k < content.length; k++) {
      const ch = content[k]!;
      if (ch === '\\') {
        const next = content[k + 1];
        if (next === undefined) { result += '\\\\'; continue; }
        if (next === '\n' || next === '\r') {
          k++;
          if (next === '\r' && content[k + 1] === '\n') k++;
          continue;
        }
        result += ch + next;
        k++;
        continue;
      }
      if (ch === '"' && escapeQuotes) result += '\\"';
      else if (ch === '\n') result += '\\n';
      else if (ch === '\r') result += '\\r';
      else if (ch === '\t') result += '\\t';
      else if (ch < ' ' || ch === ' ' || ch === ' ') result += '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
      else result += ch;
    }
    return result;
  };
  const skipWs = (pos: number): number => {
    let p = pos;
    while (p < n && (input[p] === ' ' || input[p] === '\t' || input[p] === '\r' || input[p] === '\n')) p++;
    return p;
  };
  const stringEnd = (open: number): number => {
    let p = open + 1;
    while (p < n) {
      if (input[p] === '\\') { p += 2; continue; }
      if (input[p] === '"') return p + 1;
      p++;
    }
    return -1;
  };
  while (i < n) {
    const c = input[i]!;
    if (c === '/' && input[i + 1] === '/') {
      while (i < n && input[i] !== '\n') i++;
      continue;
    }
    // `{ ["Status code"]: value }` (bracket-quoted key) -> `{ "Status code": value }`.
    if (c === '[') {
      const q = skipWs(i + 1);
      if (input[q] === '"') {
        const after = stringEnd(q);
        if (after !== -1) {
          const bracket = skipWs(after);
          const colon = skipWs(bracket + 1);
          if (input[bracket] === ']' && input[colon] === ':') {
            record(i, bracket + 1, input.slice(q, after));
            continue;
          }
        }
      }
      i++;
      continue;
    }
    // `{ Typical Use: "..." }` (unquoted multi-word object key) -> quoted key.
    if (c === '{' || c === ',') {
      const start = skipWs(i + 1);
      let p = start;
      let words = 0;
      let wordEnd = start;
      for (;;) {
        if (p >= n || !/[A-Za-z_$]/.test(input[p]!)) break;
        let q = p + 1;
        while (q < n && /[A-Za-z0-9_$]/.test(input[q]!)) q++;
        words++;
        wordEnd = q;
        const next = skipWs(q);
        // Another identifier word after whitespace continues the multi-word key.
        if (words >= 1 && next > q && next < n && /[A-Za-z_$]/.test(input[next]!)) { p = next; continue; }
        p = next;
        break;
      }
      if (words >= 2 && input[p] === ':' && input[p + 1] !== ':') {
        const key = input.slice(start, wordEnd).replace(/\s+/g, ' ');
        record(start, wordEnd, JSON.stringify(key));
        continue;
      }
      i++;
      continue;
    }
    if (c !== '"') { i++; continue; }
    if (input.startsWith('"""', i)) {
      const close = input.indexOf('"""', i + 3);
      if (close !== -1) {
        record(i, close + 3, `"${escapeContent(input.slice(i + 3, close), true)}"`);
        continue;
      }
      i++;
      continue;
    }
    let j = i + 1;
    let closed = false;
    let hasControl = false;
    let overEscaped = false;
    while (j < n) {
      const ch = input[j]!;
      if (ch === '\\') {
        const next = input[j + 1];
        // `\\"` inside a string is a double-escaped quote (models emitting
        // JSON-escaped code inside a DSL string): treat it as `\"` when the
        // quote is followed by string content rather than a delimiter.
        if (next === '\\' && input[j + 2] === '"') {
          const after = input[j + 3] ?? '';
          if (overEscaped || (after !== '' && !/[,)\]}:;\s]/.test(after))) {
            overEscaped = true;
            j += 3;
            continue;
          }
          j += 2;
          continue;
        }
        if (next === '\n' || next === '\r') hasControl = true;
        j += 2;
        continue;
      }
      if (ch === '"') { closed = true; break; }
      if (ch === '\n' || ch === '\r' || ch === '\t') hasControl = true;
      j++;
    }
    if (!closed) { i++; continue; }
    if (hasControl || overEscaped) {
      const rawContent = input.slice(i + 1, j);
      const content = overEscaped ? rawContent.replace(/\\\\"/g, '\\"') : rawContent;
      record(i, j + 1, `"${escapeContent(content, false)}"`);
      continue;
    }
    i = j + 1;
  }
  if (changes.length === 0) return { text: input, mapOffset: offset => offset, changed: false };
  out += input.slice(last);
  const mapOffset = (offset: number): number => {
    let shift = 0;
    for (const change of changes) {
      if (offset < change.newStart) return offset - shift;
      if (offset < change.newEnd) return change.origStart + (offset - change.newStart);
      shift += (change.newEnd - change.newStart) - (change.origEnd - change.origStart);
    }
    return offset - shift;
  };
  return { text: out, mapOffset, changed: true };
}

export function rewriteDsl(source: string, components: readonly ComponentSpec[], options: RewriteOptions = {}): { source: string; rewritten: boolean } {
  const specs = new Map(components.map(spec => [spec.name, spec]));
  const onUnknownNamed = options.onUnknownNamed;
  let rewritten = false;
  const normalized = normalizeStringLiterals(source);
  const mapOffset = normalized.mapOffset;
  if (normalized.changed) {
    source = normalized.text;
    rewritten = true;
  }
  const n = source.length;

  const skipSpace = (pos: number): number => {
    let p = pos;
    for (;;) {
      while (p < n && (source[p] === ' ' || source[p] === '\t' || source[p] === '\r' || source[p] === '\n')) p++;
      if (source[p] === '/' && source[p + 1] === '/') {
        while (p < n && source[p] !== '\n') p++;
        continue;
      }
      return p;
    }
  };
  const skipLine = (pos: number): number => {
    while (pos < n && source[pos] !== '\n') pos++;
    return pos;
  };
  const skipString = (pos: number): number => {
    let p = pos + 1;
    while (p < n && source[p] !== '"') {
      if (source[p] === '\\') p++;
      p++;
    }
    return Math.min(p + 1, n);
  };
  /** Index just past the bracket closed by the opener at `open`, or -1 when unbalanced. */
  const matchBracket = (open: number): number => {
    const stack: string[] = [];
    let p = open;
    while (p < n) {
      const c = source[p]!;
      if (c === '"') { p = skipString(p); continue; }
      if (c === '/' && source[p + 1] === '/') { p = skipLine(p); continue; }
      if (c === '{' || c === '[' || c === '(') stack.push(c);
      else if (c === '}' || c === ']' || c === ')') {
        const want = c === '}' ? '{' : c === ']' ? '[' : '(';
        if (stack[stack.length - 1] !== want) return -1;
        stack.pop();
        if (stack.length === 0) return p + 1;
      }
      p++;
    }
    return -1;
  };
  const trimRange = (a: { start: number; end: number }): { start: number; end: number } | null => {
    let s = a.start;
    let e = a.end;
    while (s < e && /\s/.test(source[s]!)) s++;
    while (e > s && /\s/.test(source[e - 1]!)) e--;
    return e > s ? { start: s, end: e } : null;
  };
  /** Split top-level arguments between `open + 1` and `inner`. */
  const splitArgs = (open: number, inner: number): { start: number; end: number }[] => {
    const rawArgs: { start: number; end: number }[] = [];
    let argStart = open + 1;
    let depth = 0;
    let p = open + 1;
    while (p < inner) {
      const ch = source[p]!;
      if (ch === '"') { p = skipString(p); continue; }
      if (ch === '/' && source[p + 1] === '/') { p = skipLine(p); continue; }
      if (ch === '{' || ch === '[' || ch === '(') depth++;
      else if (ch === '}' || ch === ']' || ch === ')') depth--;
      else if (ch === ',' && depth === 0) {
        rawArgs.push({ start: argStart, end: p });
        argStart = p + 1;
      }
      p++;
    }
    rawArgs.push({ start: argStart, end: inner });
    return rawArgs.map(trimRange).filter((r): r is { start: number; end: number } => r !== null);
  };
  /** Top-level `key: value` entries of an object literal spanning `open..close`. */
  const objectEntries = (open: number, close: number): { key: string; valueStart: number; valueEnd: number }[] | null => {
    const result: { key: string; valueStart: number; valueEnd: number }[] = [];
    let p = skipSpace(open + 1);
    while (p < close) {
      let key: string;
      if (source[p] === '"') {
        const end = Math.min(skipString(p), close);
        key = source.slice(p + 1, Math.max(p + 1, end - 1)).replace(/\\(.)/g, '$1');
        p = skipSpace(end);
      } else {
        let q = p;
        while (q < close && /[A-Za-z0-9_$]/.test(source[q]!)) q++;
        if (q === p) return null;
        key = source.slice(p, q);
        p = skipSpace(q);
      }
      if (source[p] !== ':') return null;
      const valueStart = skipSpace(p + 1);
      // Value runs to the next top-level comma or the closing brace.
      let q = valueStart;
      let depth = 0;
      while (q < close) {
        const c = source[q]!;
        if (c === '"') { q = skipString(q); continue; }
        if (c === '/' && source[q + 1] === '/') { q = skipLine(q); continue; }
        if (c === '{' || c === '[' || c === '(') depth++;
        else if (c === '}' || c === ']' || c === ')') depth--;
        else if (c === ',' && depth === 0) break;
        q++;
      }
      let valueEnd = q;
      while (valueEnd > valueStart && /\s/.test(source[valueEnd - 1]!)) valueEnd--;
      if (valueEnd <= valueStart) return null;
      result.push({ key, valueStart, valueEnd });
      p = skipSpace(q);
      if (source[p] === ',') p = skipSpace(p + 1);
    }
    return result;
  };

  /**
   * Recursively rewrite a slice of text that may contain nested component
   * calls and lazy templates. `top` marks a statement's top-level expression.
   */
  const scan = (start: number, stop: number, top: boolean, inTemplate = false): string => {
    let out = '';
    let i = start;
    while (i < stop) {
      const c = source[i]!;
      if (c === '"') {
        const end = Math.min(skipString(i), stop);
        out += source.slice(i, end);
        i = end;
        continue;
      }
      if (c === '/' && source[i + 1] === '/') {
        const end = Math.min(skipLine(i), stop);
        out += source.slice(i, end);
        i = end;
        continue;
      }
      // Inside a top-level `@Each` template, direct `@Comp(...)` calls are
      // deferred to `rewriteTemplateText`, while the head expression still
      // goes through the normal rewrite.
      if (c === '@' && inTemplate) {
        let j = i + 1;
        while (j < stop && /[A-Za-z0-9_$]/.test(source[j]!)) j++;
        out += source.slice(i, j);
        i = j;
        continue;
      }
      if (c === '@' || /[A-Za-z_]/.test(c)) {
        let j = i;
        const at = c === '@';
        if (at) j = i + 1;
        // `foo@Bar` is not a call start; identifiers after `.` are member names.
        if (at || !/[A-Za-z0-9_$.]/.test(source[i - 1] ?? '')) {
          while (j < stop && /[A-Za-z_$]/.test(source[j]!)) j++;
          // lang-core identifiers may contain digits after the first char
          while (j < stop && /[A-Za-z0-9_$]/.test(source[j]!)) j++;
          const name = source.slice(at ? i + 1 : i, j);
          const afterName = skipSpace(j);
          const isAssignment = source[afterName] === '=' && source[afterName + 1] !== '=' && source[afterName + 1] !== '>';
          if (afterName < stop && !isAssignment && source[afterName] === '(' && name.length > 0) {
            const spec = at ? undefined : specs.get(name);
            if (spec) {
              const call = rewriteCallIn(source, name, afterName, spec, stop);
              if (call) {
                out += call.text;
                i = call.end;
                continue;
              }
            }
            if (name === 'Each') {
              const close = matchBracket(afterName);
              if (close !== -1 && close <= stop) {
                const each = rewriteEach(afterName, close, top);
                if (each) {
                  out += each.text;
                  i = close;
                  continue;
                }
              }
            }
          }
          out += source.slice(i, j);
          i = j;
          continue;
        }
      }
      out += c;
      i++;
    }
    return out;
  };

  /**
   * Rewrite `Each(collection, varName, template)`. A plain template (literal,
   * identifier, member chain) is left for lang-core; anything else becomes a
   * literal marker. At statement top level the template stays verbatim and is
   * parsed later together with the collected top-level statements.
   */
  const rewriteEach = (open: number, close: number, top: boolean): { text: string; end: number } | null => {
    if (close > n) return null;
    const args = splitArgs(open, close - 1);
    if (args.length < 3) return null;
    const first = scan(args[0]!.start, args[0]!.end, false);
    const second = scan(args[1]!.start, args[1]!.end, false);
    const third = args[2]!;
    const templateText = source.slice(third.start, third.end);
    const tail = args.slice(3).map(r => scan(r.start, r.end, false));
    if (top) {
      // Top-level lazy statement: keep the template verbatim for the
      // statement pass, but still rewrite component calls in the head args
      // (collection / trailing) and, when the template starts with a
      // component call, its trailing top-level `{named}` object.
      const template = rewriteTemplateText(templateText);
      return { text: `@Each(${[first, second, template, ...tail].join(', ')})`, end: close };
    }
    if (isPlainTemplate(templateText)) return null;
    const marker = JSON.stringify({ [TEMPLATE_MARK]: templateText, source: templateText });
    rewritten = true;
    return { text: `@Each(${[first, second, marker, ...tail].join(', ')})`, end: close };
  };

  /**
   * Rewrite trailing `{named}` inside a standalone component-call text
   * (`@Text(row.month, "title", { tone: "danger" })`) used as a lazy template.
   * `view` is the text the ranges address: the program source itself or a
   * standalone template text. Nested component calls are rewritten too.
   */
  const scanView = (view: string, start: number, stop: number): string => {
    if (view === source) return scan(start, stop, false);
    let out = '';
    let i = start;
    while (i < stop) {
      const c = view[i]!;
      if (c === '"') {
        let q = i + 1;
        while (q < stop && view[q] !== '"') { if (view[q] === '\\') q++; q++; }
        const end = Math.min(q + 1, stop);
        out += view.slice(i, end);
        i = end;
        continue;
      }
      if (/[A-Za-z_]/.test(c) && !/[A-Za-z0-9_$.]/.test(view[i - 1] ?? '')) {
        let j = i;
        while (j < stop && /[A-Za-z0-9_$]/.test(view[j]!)) j++;
        const name = view.slice(i, j);
        let k = j;
        while (k < stop && /\s/.test(view[k]!)) k++;
        const spec = specs.get(name);
        const isAssignment = view[k] === '=' && view[k + 1] !== '=' && view[k + 1] !== '>';
        if (spec && !isAssignment && view[k] === '(') {
          const call = rewriteCallIn(view, name, k, spec, stop);
          if (call) {
            out += call.text;
            i = call.end;
            continue;
          }
        }
        out += name;
        i = j;
        continue;
      }
      out += c;
      i++;
    }
    return out;
  };
  const matchBracketIn = (view: string, open: number, stop: number): number => {
    const stack: string[] = [];
    let p = open;
    while (p < stop) {
      const c = view[p]!;
      if (c === '"') {
        let q = p + 1;
        while (q < stop && view[q] !== '"') { if (view[q] === '\\') q++; q++; }
        p = q + 1;
        continue;
      }
      if (c === '{' || c === '[' || c === '(') stack.push(c);
      else if (c === '}' || c === ']' || c === ')') {
        const want = c === '}' ? '{' : c === ']' ? '[' : '(';
        if (stack[stack.length - 1] !== want) return -1;
        stack.pop();
        if (stack.length === 0) return p + 1;
      }
      p++;
    }
    return -1;
  };
  const splitArgsIn = (view: string, open: number, inner: number): { start: number; end: number }[] => {
    const rawArgs: { start: number; end: number }[] = [];
    let argStart = open + 1;
    let depth = 0;
    let p = open + 1;
    while (p < inner) {
      const ch = view[p]!;
      if (ch === '"') {
        let q = p + 1;
        while (q < inner && view[q] !== '"') { if (view[q] === '\\') q++; q++; }
        p = q + 1;
        continue;
      }
      if (ch === '{' || ch === '[' || ch === '(') depth++;
      else if (ch === '}' || ch === ']' || ch === ')') depth--;
      else if (ch === ',' && depth === 0) {
        rawArgs.push({ start: argStart, end: p });
        argStart = p + 1;
      }
      p++;
    }
    rawArgs.push({ start: argStart, end: inner });
    const out: { start: number; end: number }[] = [];
    for (const r of rawArgs) {
      let s = r.start;
      let e = r.end;
      while (s < e && /\s/.test(view[s]!)) s++;
      while (e > s && /\s/.test(view[e - 1]!)) e--;
      if (e > s) out.push({ start: s, end: e });
    }
    return out;
  };
  /** `objectEntries` over an arbitrary view string (standalone lazy templates). */
  const objectEntriesIn = (view: string, open: number, close: number): { key: string; valueStart: number; valueEnd: number }[] | null => {
    const result: { key: string; valueStart: number; valueEnd: number }[] = [];
    const skipWs = (pos: number): number => {
      let p = pos;
      while (p < close && /\s/.test(view[p]!)) p++;
      return p;
    };
    const skipStr = (pos: number): number => {
      let p = pos + 1;
      while (p < close && view[p] !== '"') { if (view[p] === '\\') p++; p++; }
      return Math.min(p + 1, close);
    };
    let p = skipWs(open + 1);
    while (p < close) {
      let key: string;
      if (view[p] === '"') {
        const end = skipStr(p);
        key = view.slice(p + 1, Math.max(p + 1, end - 1)).replace(/\\(.)/g, '$1');
        p = skipWs(end);
      } else {
        let q = p;
        while (q < close && /[A-Za-z0-9_$]/.test(view[q]!)) q++;
        if (q === p) return null;
        key = view.slice(p, q);
        p = skipWs(q);
      }
      if (view[p] !== ':') return null;
      const valueStart = skipWs(p + 1);
      let q = valueStart;
      let depth = 0;
      while (q < close) {
        const c = view[q]!;
        if (c === '"') { q = skipStr(q); continue; }
        if (c === '{' || c === '[' || c === '(') depth++;
        else if (c === '}' || c === ']' || c === ')') depth--;
        else if (c === ',' && depth === 0) break;
        q++;
      }
      let valueEnd = q;
      while (valueEnd > valueStart && /\s/.test(view[valueEnd - 1]!)) valueEnd--;
      if (valueEnd <= valueStart) return null;
      result.push({ key, valueStart, valueEnd });
      p = skipWs(q);
      if (view[p] === ',') p = skipWs(p + 1);
    }
    return result;
  };

  /**
   * Rewrite `name(args..., {named})` and `name(..., key = value)` calls in
   * `view` into pure positional calls with `null` placeholders. A top-level
   * object literal whose keys all name declared props (in any argument
   * position, e.g. `Card({ title: "T" }, [...])` or `Table({ columns, rows })`)
   * is treated as named props as well. Bare `undefined` arguments become
   * `null` slots (lang-core would read `undefined` as a component reference).
   */
  const rewriteCallIn = (view: string, name: string, open: number, spec: ComponentSpec, stop: number): { text: string; end: number } | null => {
    const props = Object.keys(spec.propsSchema.properties ?? {});
    if (props.length === 0) return null;
    const order = slotOrderProps(spec);
    const close = matchBracketIn(view, open, stop);
    if (close === -1) return null;
    const trimmed = splitArgsIn(view, open, close - 1);
    if (trimmed.length === 0) return null;

    // Classify arguments by source range first; nested calls are scanned only
    // once the call is known to be rewritten, so an unchanged call never
    // reports its children's unknown named props twice.
    const positionalRanges: { start: number; end: number }[] = [];
    const named: { key: string; start: number; end: number }[] = [];
    let changed = false;
    const resolveKey = (key: string): string | undefined => props.includes(key) ? key : propAlias(name, key);
    for (let index = 0; index < trimmed.length; index++) {
      const arg = trimmed[index]!;
      const isObject = view[arg.start] === '{' && view[arg.end - 1] === '}' && matchBracketIn(view, arg.start, arg.end) === arg.end;
      if (isObject) {
        const entries = view === source ? objectEntries(arg.start, arg.end - 1) : objectEntriesIn(view, arg.start, arg.end - 1);
        if (entries && entries.length > 0 && entries.every(entry => resolveKey(entry.key) !== undefined)) {
          for (const entry of entries) {
            named.push({ key: resolveKey(entry.key)!, start: entry.valueStart, end: entry.valueEnd });
          }
          changed = true;
          continue;
        }
        // An object that names props the component does not declare is either
        // a typo in a named object or a plain positional value (Button action).
        if (entries && entries.length > 0 && index === trimmed.length - 1) {
          if (onUnknownNamed && view === source && isNamedObjectOverflow(trimmed.length - 1, entries.map(entry => entry.key), props)) {
            const unknownKeys = entries.filter(entry => !props.includes(entry.key)).map(entry => entry.key);
            if (unknownKeys.length > 0) onUnknownNamed({ component: name, offset: mapOffset(arg.start), keys: unknownKeys });
          }
          return null;
        }
      } else {
        const text = view.slice(arg.start, arg.end);
        const namedMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:=|:)\s*(?!=|>)[ \t]*([\s\S]+)$/d.exec(text);
        if (namedMatch && namedMatch.indices) {
          const key = namedMatch[1]!;
          const resolvedKey = resolveKey(key);
          if (resolvedKey !== undefined) {
            const valueRange = namedMatch.indices[2]!;
            named.push({ key: resolvedKey, start: arg.start + valueRange[0], end: arg.start + valueRange[1] });
            changed = true;
            continue;
          }
        }
        if (text.trim() === 'undefined') changed = true;
      }
      positionalRanges.push(arg);
    }
    if (!changed) return null;
    if (positionalRanges.length > order.length) return null;
    const scanValue = (start: number, end: number): string => {
      const raw = view.slice(start, end);
      return raw.trim() === 'undefined' ? 'null' : scanView(view, start, end);
    };
    const slots: string[] = positionalRanges.map(range => scanValue(range.start, range.end));
    for (const entry of named) {
      const index = order.indexOf(entry.key);
      if (index < 0) return null;
      // The prop was given both positionally and by name: leave it to the
      // validator to flag the duplicate rather than guessing a winner.
      if (index < slots.length && slots[index] !== 'null') return null;
      while (slots.length <= index) slots.push('null');
      slots[index] = scanValue(entry.start, entry.end);
    }
    while (slots.length > 0 && slots[slots.length - 1] === 'null' && !(spec.propsSchema.required ?? []).includes(order[slots.length - 1]!)) {
      slots.pop();
    }
    rewritten = true;
    return { text: `${name}(${slots.join(', ')})`, end: close };
  };

  /** Rewrite a whole standalone template text (a top-level `@Each` template), including nested calls. */
  const rewriteTemplateText = (text: string): string => {
    const trimmed = text.trim();
    const at = /^@([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
    if (!at) return text;
    const offset = text.indexOf(at[0].trimStart());
    const name = at[1]!;
    if (name === 'Each') return text;
    const open = offset + at[0].trimStart().length - 1;
    const spec = specs.get(name);
    if (spec) {
      const call = rewriteCallIn(text, name, open, spec, text.length);
      if (call) return text.slice(0, offset) + call.text + text.slice(call.end);
    }
    // Not a component call (e.g. a builtin around a component call): rewrite nested calls.
    return scanView(text, offset + 1, text.length);
  };

  // Rewrite statement by statement so top-level `@Each` templates can be
  // detected without re-implementing lang-core's statement splitter here:
  // statements end at a newline where bracket depth is zero.
  let out = '';
  let p = 0;
  let depth = 0;
  let stmtStart = 0;
  const flush = (end: number): void => {
    const line = source.slice(stmtStart, end);
    // Statement separators are consumed by the loop below; keep the newline
    // in the rewritten source so statements stay on their own lines.
    const separator = end < source.length && source[end] === '\n' ? '\n' : '';
    const eq = /^\s*(?:\$\w+|[A-Za-z_]\w*)\s*=(?!=|>)/.exec(line);
    const isEach = eq !== null && /^\s*@Each\s*\(/.test(line.slice(eq[0].length));
    if (isEach) {
      // Head expression up to the template slot is rewritten normally; the
      // template itself is left for the statement pass.
      const eachAt = stmtStart + eq![0].length;
      const open = source.indexOf('(', eachAt);
      const close = matchBracket(open);
      if (close !== -1 && close <= end) {
        const args = splitArgs(open, close - 1);
        if (args.length >= 3) {
          const third = args[2]!;
          out += scan(stmtStart, third.start, false, false);
          out += source.slice(third.start, third.end);
          out += scan(third.end, end, false, false);
          out += separator;
          stmtStart = end;
          return;
        }
      }
    }
    out += scan(stmtStart, end, false, false);
    out += separator;
    stmtStart = end;
  };
  while (p < n) {
    const c = source[p]!;
    if (c === '"') { p = skipString(p); continue; }
    if (c === '/' && source[p + 1] === '/') { p = skipLine(p); continue; }
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') depth = Math.max(0, depth - 1);
    else if (c === '\n' && depth === 0) {
      flush(p);
      p++;
      stmtStart = p;
      continue;
    }
    p++;
  }
  flush(n);
  return { source: rewritten ? out : source, rewritten };
}

/**
 * True when a trailing object literal with `keys` (following `positionalCount`
 * positional args) is an overflow argument lang-core would silently drop
 * (`excess-args`) rather than a value for the next positional slot.
 *
 * Positional arguments fill `props` in propsSchema order, one per slot; an
 * object that fits a remaining slot is a value (Button's `action`), not a
 * named-object literal:
 * - the call already covers every slot (`positionalCount >= props.length`)
 *   and the object names undeclared keys: named-object typo;
 * - the object names no declared prop at all before the slots are covered:
 *   a value for the next slot (its keys are the value's own fields);
 * - the object mixes a declared prop key with undeclared keys while a slot
 *   is still free (`{ tone: "danger", varaint: "x" }`): named-object with a
 *   typo.
 */
function isNamedObjectOverflow(positionalCount: number, keys: readonly string[], props: readonly string[]): boolean {
  if (positionalCount >= props.length) return true;
  const declared = keys.filter(key => props.includes(key)).length;
  return declared > 0 && declared < keys.length;
}

/** Templates lang-core can materialize without our marker. */
function isPlainTemplate(text: string): boolean {
  const t = text.trim();
  if (/^"[^"]*"$/.test(t)) return true;
  if (/^-?\d+(\.\d+)?$/.test(t)) return true;
  if (t === 'true' || t === 'false' || t === 'null') return true;
  // A component call or function call is never plain; identifiers and member
  // chains (a, row, row.field) are.
  return /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(t);
}

/** Find top-level `@Each(collection, "var", template)` statements and their raw template source. */
export function collectLazyStatements(source: string): LazyStatement[] {
  const out: LazyStatement[] = [];
  const lines = source.split('\n');
  let offset = 0;
  for (const line of lines) {
    const lineStart = offset;
    offset += line.length + 1;
    const match = /^(\s*)(\$\w+|[A-Za-z_]\w*)\s*=\s*@Each\s*\(/.exec(line);
    if (!match) continue;
    const open = lineStart + match[0].length - 1;
    let depth = 0;
    let p = open;
    let commaCount = 0;
    const commas: number[] = [];
    let end = -1;
    while (p < source.length) {
      const c = source[p]!;
      if (c === '"') {
        let q = p + 1;
        while (q < source.length && source[q] !== '"') { if (source[q] === '\\') q++; q++; }
        p = q + 1;
        continue;
      }
      if (c === '/' && source[p + 1] === '/') { p = skipLineStatic(source, p); continue; }
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') {
        depth--;
        if (depth === 0) { end = p; break; }
      } else if (c === ',' && depth === 1) {
        commas.push(p);
        commaCount++;
      }
      p++;
    }
    if (end === -1 || commaCount < 2) continue;
    const secondComma = commas[1]!;
    const varRaw = source.slice(commas[0]! + 1, secondComma).trim();
    const next = source.slice(end + 1, end + 32);
    const templateEnd = /^[ \t]*(\/\/[^\n]*)?(\n|$)/.test(next) ? end + 1 : -1;
    if (templateEnd === -1) continue;
    out.push({
      statementId: match[2]!,
      templateSource: source.slice(secondComma + 1, end).trim(),
      collectionSource: source.slice(open + 1, commas[0]!).trim(),
      varName: varRaw.replace(/^"|"$/g, ''),
    });
  }
  return out;
}

function skipLineStatic(source: string, pos: number): number {
  let p = pos;
  while (p < source.length && source[p] !== '\n') p++;
  return p;
}

/**
 * One-shot guarded parse. Never throws. Keeps the rewritten source for
 * diagnostics.
 *
 * Top-level lazy statements (`T1 = @Each(rows, "r", @Text(r.a))`) cannot be
 * parsed as-is: lang-core would replace the `@Text(...)` template with null
 * and even reject the statement as a non-component. ParseGuard rewrites the
 * template into a literal marker, parses the whole program, then re-parses
 * each lazy statement with the real template to attach its ast node to the
 * result (`lazyStatements`).
 */
export function parseProgram(compiled: CompiledParser, source: string): ParseOutcome {
  const cleaned = stripOuterFence(source);
  const unknownNamed: UnknownNamedCall[] = [];
  const pre = rewriteDsl(cleaned, compiled.components, { onUnknownNamed: call => unknownNamed.push(call) });
  const lazy = collectLazyStatements(pre.source);
  const withCalls = (out: ParseOutcome): ParseOutcome => (unknownNamed.length > 0 ? { ...out, unknownNamed } : out);
  try {
    const parser = createParser(compiled.schema, 'Stack');
    let parseSource = pre.source;
    if (lazy.length > 0) {
      // Replace each top-level lazy statement's template with its marker for
      // the main parse; the originals are kept for the statement pass below.
      parseSource = markerizeLazyStatements(pre.source, lazy);
    }
    const result = parser.parse(parseSource);
    const lazyStatements: LazyStatementAst[] = [];
    for (const stmt of lazy) {
      const ast = parseLazyTemplate(compiled, `@Each(${stmt.collectionSource}, ${JSON.stringify(stmt.varName)}, ${stmt.templateSource})`);
      if (ast) lazyStatements.push({ statementId: stmt.statementId, ast, templateSource: stmt.templateSource });
    }
    return withCalls({ result, source: cleaned, rewritten: pre.rewritten, ...(lazyStatements.length > 0 ? { lazyStatements } : {}) });
  } catch (error) {
    return withCalls({ result: null, thrown: error instanceof Error ? error.message : String(error), source: cleaned, rewritten: pre.rewritten });
  }
}

/** Parse pre-rewritten DSL (used after statement-level splitting) without re-running ParseGuard. */
export function parseRewritten(compiled: CompiledParser, source: string): ParseOutcome {
  try {
    const parser = createParser(compiled.schema, 'Stack');
    return { result: parser.parse(source), source, rewritten: false };
  } catch (error) {
    return { result: null, thrown: error instanceof Error ? error.message : String(error), source, rewritten: false };
  }
}

export interface LazyStatementAst {
  readonly statementId: string;
  readonly ast: ASTNode;
  readonly templateSource: string;
}

/** Re-serialize a top-level lazy statement's template as a literal marker for the main lang-core parse. */
function markerizeLazyStatements(source: string, statements: readonly LazyStatement[]): string {
  let out = source;
  for (const stmt of statements) {
    const marker = JSON.stringify({ [TEMPLATE_MARK]: stmt.templateSource, source: stmt.templateSource });
    const needle = `@Each(${stmt.collectionSource}, ${JSON.stringify(stmt.varName)}, ${stmt.templateSource})`;
    const replacement = `@Each(${stmt.collectionSource}, ${JSON.stringify(stmt.varName)}, ${marker})`;
    if (out.includes(needle)) out = out.replace(needle, replacement);
  }
  return out;
}

/**
 * ParseGuard facts gathered from the raw source without re-implementing the
 * grammar: lines that are not statements, duplicate statement ids, and
 * whether the input was truncated/unclosed (lang-core's autoClose).
 */
export interface GuardReport {
  readonly incomplete: boolean;
  readonly duplicateIds: readonly string[];
  readonly skippedLines: readonly { readonly line: number; readonly text: string }[];
}

export function guardReport(source: string, result: ParseResult | null): GuardReport {
  const duplicateIds: string[] = [];
  const skippedLines: { line: number; text: string }[] = [];
  let tokens;
  try {
    tokens = tokenize(source);
  } catch {
    return { incomplete: true, duplicateIds, skippedLines };
  }
  const statements = split(tokens);
  const seen = new Set<string>();
  for (const statement of statements) {
    if (seen.has(statement.id)) duplicateIds.push(statement.id);
    seen.add(statement.id);
  }
  const lines = source.split('\n');
  const statementLines = new Set<number>();
  for (const statement of statements) {
    if (statement.start === undefined) continue;
    const line = source.slice(0, statement.start).split('\n').length - 1;
    const endLine = statement.end === undefined ? line : source.slice(0, statement.end).split('\n').length - 1;
    for (let index = line; index <= endLine && index < lines.length; index++) statementLines.add(index);
  }
  lines.forEach((text, index) => {
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) return;
    if (statementLines.has(index)) return;
    if (trimmed.startsWith('```')) return;
    if (/^(\)|\]|\}|,)/.test(trimmed)) return;
    skippedLines.push({ line: index + 1, text: trimmed.slice(0, 120) });
  });
  return {
    incomplete: result?.meta.incomplete ?? true,
    duplicateIds,
    skippedLines,
  };
}

/**
 * Lazy `@Each(collection, "var", @Child(...))` templates. lang-core keeps the
 * template inside the `@Each` call as an AST (never as static IR), so the
 * template text is recovered from the source statement and re-parsed here on
 * demand with the full parser's function table (`@ComponentName` resolves to
 * a component call that the validator checks lazily).
 */
const lazyCache = new WeakMap<CompiledParser, Map<string, ASTNode | null>>();

export function parseLazyTemplate(compiled: CompiledParser, source: string): ASTNode | null {
  let cache = lazyCache.get(compiled);
  if (!cache) {
    cache = new Map();
    lazyCache.set(compiled, cache);
  }
  if (cache.has(source)) return cache.get(source) ?? null;
  let out: ASTNode | null = null;
  try {
    const ast = parseExpression(tokenize(source)) as ASTNode | undefined;
    out = ast && ast.k === 'Comp' ? ast : null;
  } catch {
    out = null;
  }
  cache.set(source, out);
  return out;
}

/**
 * Parse a lazy template body (the `@Text(row.a)` part) into an AST node.
 * Used by expr.ts through the registered hook; cached per template text.
 */
export function parseTemplateAst(source: string): ASTNode | null {
  const text = source.trim();
  if (!text) return null;
  const key = `tpl:${text}`;
  let hit = templateCache.get(key);
  if (hit === undefined) {
    try {
      hit = parseExpression(tokenize(text)) as ASTNode;
    } catch {
      hit = null;
    }
    templateCache.set(key, hit);
  }
  return hit ?? null;
}

const templateCache = new Map<string, ASTNode | null>();

/**
 * lang-core resolves a component call's positional arguments against the
 * JSON-Schema `propertyNames` order of the component object, and `$defs` for
 * the component's props. zod's `toJSONSchema()` drops the leading key of an
 * object whose first property is `.optional()` (an optional first slot would
 * shift every later positional arg, e.g. Chart `data -> dataRef`). We restore
 * the slot by inserting the leading optional props into `$defs[name]` with a
 * union of the real type and `null`, listed in `propertyNames` order.
 * The Validator enforces real requiredness; lang-core's own parse never
 * rejects a null/missing optional slot, so accepting `null` there is safe.
 */
function withLeadingOptionalSlots(schema: LibraryJSONSchema, components: readonly ComponentSpec[]): LibraryJSONSchema {
  // `toJSONSchema()` emits each component in `schema.properties` as a pure
  // `{ $ref: '#/$defs/<Name>' }`; lang-core's compileSchema reads
  // `properties[name].properties` from that top-level entry, so a pure $ref
  // gives it zero params and every positional arg maps to undefined. Assigning
  // a non-empty propsSchema to the top-level entry is also needed because
  // lang-core turns `{}` propsSchema into a no-arg component. `$defs` stays
  // intact for reference resolution.
  const defs = schema.$defs;
  const top = schema as unknown as { properties?: Record<string, unknown> };
  if (!defs || !top.properties) return schema;
  for (const spec of components) {
    const def = defs[spec.name] as Record<string, unknown> | undefined;
    if (!def || !('properties' in def)) continue;
    // lang-core maps positional args onto `def.properties` in key order, so
    // the key order must be the DSL positional signature (Chart: kind, data,
    // x, series) followed by the remaining props (Chart: dataRef, title).
    // zod's toJSONSchema() drops leading `.optional()` keys and otherwise uses
    // propsSchema order, so rebuild `properties` explicitly; keys zod dropped
    // get an empty schema (accept-anything, like the other loose slots).
    const original = def.properties as Record<string, unknown>;
    const positional = positionalProps(spec);
    const ordered: Record<string, unknown> = {};
    for (const key of positional) ordered[key] = key in original ? original[key] : {};
    for (const key of Object.keys(spec.propsSchema.properties ?? {})) {
      if (!(key in ordered)) ordered[key] = key in original ? original[key] : {};
    }
    for (const [key, value] of Object.entries(original)) {
      if (!(key in ordered)) ordered[key] = value;
    }
    def.properties = ordered;
    top.properties[spec.name] = def;
  }
  return schema;
}

/**
 * Component-ref props nested inside object arrays (`Tabs.tabs[].content`,
 * `Accordion.items[].content`, `Choice.options[]`) are typed `type: "string"`
 * in the registry schema, but the DSL passes an element reference, an inline
 * component call or a list of either. lang-core validates array items against
 * the component schema, so rewrite those slots to accept any element; the
 * Compiler and Validator resolve and check the references.
 */
function loosenNestedRefs(schema: LibraryJSONSchema, components: readonly ComponentSpec[]): LibraryJSONSchema {
  const defs = schema.$defs as Record<string, JsonSchema> | undefined;
  if (!defs) return schema;
  for (const spec of components) {
    const def = defs[spec.name];
    if (!def?.properties) continue;
    for (const [key, prop] of Object.entries(spec.propsSchema.properties ?? {})) {
      const target = def.properties[key];
      if (!target || !prop.items || target.type !== 'array') continue;
      if (prop.items.type === 'string') {
        // `Tabs.tabs` etc. — the whole array holds references/elements.
        if (prop.items['x-dsl'] === 'hidden' && !prop.items.properties) {
          def.properties[key] = { ...target, items: {} };
        }
        continue;
      }
      if (prop.items.type === 'object' && prop.items.properties) {
        const items = target.items;
        if (!items || items.type !== 'object' || !items.properties) continue;
        for (const [field, fieldSchema] of Object.entries(prop.items.properties)) {
          if (fieldSchema.type === 'string' && fieldSchema['x-dsl'] === 'hidden' && fieldSchema.properties === undefined) {
            items.properties[field] = {};
          }
        }
      }
    }
  }
  return schema;
}
