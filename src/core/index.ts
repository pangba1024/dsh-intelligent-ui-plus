/**
 * One-stop program compilation (design 6.4): parse -> profile check ->
 * compile -> validate -> { ok, normalized?, errors, warnings, fixes, digest }.
 *
 * - DSL path: ParseGuard rewrite + lang-core parse, then profile membership
 *   (NOT_IN_PROFILE with the available components and a suggested profile; a
 *   caller may retry once with `profile: 'full'`), compile, validate.
 * - JSON path: a JSON tree (unnamed or named form) goes through the same
 *   compiler and validator. Strings that look like DSL are tried as DSL only
 *   when `format` is 'dsl' or 'auto' (default 'auto': a string that starts
 *   with `{` or `[` is JSON, anything else is DSL).
 * - `digest` is `sha256:` over the canonical JSON of the validated program.
 *
 * Pure: no React, DOM, storage or singletons.
 */
import type { Diagnostic, ValidationResult } from '../shared/errors';
import type { CatalogNode, CatalogProgram } from '../shared/types';
import { NATIVE_COMPONENTS } from '../components/definitions';
import { componentByName } from './registry';
import type { ComponentSpec, ProfileName } from './registry-types';
import { isProfileName, profileComponents, suggestProfile } from './profile';
import {
  compileParser, parseProgram, stripOuterFence, guardReport, type CompiledParser, type GuardReport,
} from './parser';
import { compileParseResult, compileJsonTree, type CompileResult } from './compiler';
import { validateCatalogProgram, validateCompiled } from './validator';
import { digestOf, canonicalJson } from './canonical';
import { LIMITS } from './limits';
import { setTemplateNodeParser } from './expr';
import { parseTemplateAst } from './parser';

setTemplateNodeParser(parseTemplateAst);

export type ProgramFormat = 'dsl' | 'json' | 'auto';

export interface CompileProgramOptions {
  /** Catalog profile the program is expected to stay within (default 'full'). */
  readonly profile?: ProfileName;
  readonly enableWidget?: boolean;
  readonly format?: ProgramFormat;
  /** Component manifest set (default: the 14 native components). */
  readonly components?: readonly ComponentSpec[];
  /** Registered dataRef ids for this session (`tool:call_123`). `'any'` = skip registry check. */
  readonly dataRefs?: ReadonlySet<string> | 'any';
  /** Longest accepted DSL/JSON source in bytes (default LIMITS.maxProgramSourceBytes). */
  readonly maxSourceBytes?: number;
}

export interface CompileProgramResult extends ValidationResult {
  readonly program?: CatalogProgram;
  readonly profile: ProfileName;
  /** ParseGuard facts: truncated input, duplicate statement ids, skipped lines. */
  readonly guard?: GuardReport;
  /** True when the program used a component outside `profile` (NOT_IN_PROFILE; retry with 'full'). */
  readonly outsideProfile?: readonly string[];
}

function dedupeDiagnostics<T extends Diagnostic>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = `${item.code}|${item.path ?? ''}|${item.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function toValidation(program: CatalogProgram | null, errors: readonly Diagnostic[], warnings: readonly Diagnostic[], fixes: readonly string[], normalized: boolean): { program?: CatalogProgram; ok: boolean; errors: readonly Diagnostic[]; warnings: readonly Diagnostic[]; fixes: readonly string[]; normalized: boolean; digest?: string } {
  const deduped = dedupeDiagnostics(errors);
  const dedupedWarnings = dedupeDiagnostics(warnings);
  if (program === null || deduped.length > 0) {
    return { ...(program ? { program } : {}), ok: false, errors: deduped, warnings: dedupedWarnings, fixes, normalized };
  }
  return { program, ok: true, errors: deduped, warnings: dedupedWarnings, fixes, normalized, digest: digestOf(program) };
}

/** Components used by a compiled program that are registered but outside the given profile. */
function outsideProfileComponents(compiled: CompileResult, profile: ProfileName, enableWidget: boolean, components: readonly ComponentSpec[]): string[] {
  if (profile === 'full') return [];
  const allowed = new Set(profileComponents(profile, { enableWidget }));
  const known = new Set<string>([...components.map(spec => spec.name), ...NATIVE_COMPONENTS.map(spec => spec.name)]);
  const used = new Set<string>();
  for (const node of compiled.program?.nodes ?? []) used.add(node.type);
  for (const node of compiled.nodes.values()) used.add(node.type);
  return [...used].filter(type => !type.startsWith('__') && known.has(type) && !allowed.has(type));
}

function profileDiagnostic(profile: ProfileName, outside: readonly string[], enableWidget: boolean): Diagnostic {
  const available = profileComponents(profile, { enableWidget });
  const suggested = suggestProfile(outside, { enableWidget });
  return {
    code: 'NOT_IN_PROFILE', path: 'components', message: `component(s) not in profile "${profile}": ${outside.join(', ')}`,
    got: outside.join(', '), expected: available.join(' | '), available, suggestedProfile: suggested,
    fix: suggested === 'full' ? 'retry once with profile "full" or rewrite with the available components' : `retry with profile "${suggested}" or rewrite with the available components`,
  };
}

/** Validate the profile option before doing any parse work (widget profile requires enableWidget). */
function profileOptionError(profile: ProfileName, enableWidget: boolean): Diagnostic | null {
  if (!isProfileName(profile)) {
    return {
      code: 'INVALID_INPUT', path: 'profile', message: `unknown profile "${String(profile)}"`,
      expected: 'explain | data | form | code | widget | full', got: String(profile),
    };
  }
  if (profile === 'widget' && !enableWidget) {
    return {
      code: 'INVALID_INPUT', path: 'profile', message: 'profile "widget" is unavailable while enableWidget is false',
      got: 'widget', fix: 'set enableWidget: true explicitly or use another profile',
    };
  }
  return null;
}

/** Compile DSL source. */
export function compileDsl(source: string, options: CompileProgramOptions = {}): CompileProgramResult {
  const profile = options.profile ?? 'full';
  const enableWidget = options.enableWidget ?? false;
  const components = options.components ?? NATIVE_COMPONENTS;
  const sizeLimit = options.maxSourceBytes ?? LIMITS.maxProgramSourceBytes;
  const profileError = profileOptionError(profile, enableWidget);
  if (profileError) {
    return { ok: false, profile, errors: [profileError], warnings: [], fixes: [], normalized: false };
  }
  const cleaned = stripOuterFence(source);
  if (new TextEncoder().encode(cleaned).length > sizeLimit) {
    return {
      ok: false, profile,
      errors: [{
        code: 'LIMIT_EXCEEDED', path: 'source', message: `program source is ${new TextEncoder().encode(cleaned).length} bytes (max ${sizeLimit})`,
        expected: `≤ ${sizeLimit} bytes`, fix: 'split into multiple artifacts or use dataRef',
      }],
      warnings: [], fixes: [], normalized: false,
    };
  }
  if (cleaned.trim().length === 0) {
    return {
      ok: false, profile,
      errors: [{ code: 'PARSE_ERROR', path: 'root', message: 'program is empty', fix: 'root = Stack([Text("…")])' }],
      warnings: [], fixes: [], normalized: false,
      guard: { incomplete: false, duplicateIds: [], skippedLines: [] },
    };
  }
  const compiled: CompiledParser = compileParser({ profile, enableWidget, components });
  const outcome = parseProgram(compiled, cleaned);
  if (!outcome.result) {
    return {
      ok: false, profile,
      errors: [{ code: 'PARSE_ERROR', path: 'root', message: `cannot parse program: ${outcome.thrown ?? 'syntax error'}`, fix: 'check quotes, brackets and commas' }],
      warnings: [], fixes: [], normalized: false,
    };
  }
  const guard = guardReport(cleaned, outcome.result);
  const parsed = outcome.result;
  const profileWarnings: Diagnostic[] = [];
  const profileErrors: Diagnostic[] = [];
  for (const dup of guard.duplicateIds) {
    profileWarnings.push({
      code: 'DUPLICATE_ID', path: `statement:${dup}`,
      message: `statement id "${dup}" is defined more than once; the last definition wins`,
      statementId: dup, fix: 'give each statement a unique id',
    });
  }
  for (const skipped of guard.skippedLines) {
    profileWarnings.push({
      code: 'PARSE_ERROR', path: `line:${skipped.line}`,
      message: `line ${skipped.line} is not a statement and was ignored: ${skipped.text}`,
      fix: 'write statements as `name = Expression` on one line',
    });
  }
  // Trailing `{ named }` objects naming undeclared props: attribute each call
  // to the top-level statement that contains it and report UNKNOWN_PROP.
  for (const call of outcome.unknownNamed ?? []) {
    const statement = statementAt(cleaned, call.offset);
    const base = statement ? `statement:${statement.statement}` : 'root';
    const stmt = statement ? { statementId: statement.statement } : {};
    const spec = components.find(c => c.name === call.component);
    const available = Object.keys(spec?.propsSchema.properties ?? {});
    for (const key of call.keys) {
      profileErrors.push({
        code: 'UNKNOWN_PROP', path: `${base}.props.${key}`, component: call.component,
        message: `${call.component} has no prop "${key}"`, got: key, expected: available.join(' | '),
        fix: `available props: ${available.join(', ')}`,
        ...stmt,
      });
    }
  }
  // Compile with the full catalog so out-of-profile components compile
  // cleanly and only the NOT_IN_PROFILE diagnostic is raised for them.
  const compileResult = compileParseResult(parsed, { components });
  // Profile membership: the parser library is shared across profiles, so
  // lang-core never reports out-of-profile components as unknown; check the
  // compiled component types against the requested profile here.
  const outside = profile === 'full' ? [] : outsideProfileComponents(compileResult, profile, enableWidget, components);
  if (outside.length > 0) profileErrors.push(profileDiagnostic(profile, outside, enableWidget));
  const filtered: CompileResult = outside.length > 0
    ? { ...compileResult, errors: compileResult.errors.filter(err => !(err.code === 'UNKNOWN_COMPONENT' && outside.includes(err.component ?? ''))) }
    : compileResult;
  const validation = validateCompiled(filtered, {
    components, dataRefs: options.dataRefs, stateNames: new Set(Object.keys(filtered.state)),
  });
  const errors = [...profileErrors, ...filtered.errors.filter(err => !(err.code === 'PARSE_ERROR' && err.path === 'root' && filtered.program)), ...validation.errors];
  const warnings = [...profileWarnings, ...filtered.warnings, ...validation.warnings];
  const result = toValidation(filtered.program, errors, warnings, validation.fixes, filtered.normalized);
  return { ...result, profile, guard, ...(outside.length > 0 ? { outsideProfile: outside } : {}) };
}

/**
 * The top-level statement (`name = ...`) whose source range contains `offset`.
 * Statements end at a newline that is outside strings, comments and brackets.
 */
function statementAt(source: string, offset: number): { statement: string } | null {
  if (offset < 0 || offset >= source.length) return null;
  let start = 0;
  let depth = 0;
  for (let p = 0; p < source.length; p++) {
    const c = source[p]!;
    if (c === '"') {
      p++;
      while (p < source.length && source[p] !== '"') { if (source[p] === '\\') p++; p++; }
      continue;
    }
    if (c === '/' && source[p + 1] === '/') {
      while (p < source.length && source[p] !== '\n') p++;
      depth = 0;
      if (offset <= p) break;
      start = p + 1;
      continue;
    }
    if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') depth = Math.max(0, depth - 1);
    else if (c === '\n' && depth === 0) {
      if (offset <= p) break;
      start = p + 1;
    }
  }
  const line = source.slice(start, offset);
  const match = /^\s*(?:\$\w+|[A-Za-z_]\w*)\s*=(?!=|>)/.exec(line);
  if (!match) return null;
  return { statement: match[0].replace(/^\s*/, '').replace(/\s*=\s*$/, '').trim() };
}

function collectElementTypes(node: unknown, out: Set<string>): void {
  if (node === null || typeof node !== 'object') return;
  const el = node as { type?: string; typeName?: string; props?: Record<string, unknown> };
  if (el.type === 'element' && typeof el.typeName === 'string') out.add(el.typeName);
  if (el.props) for (const value of Object.values(el.props)) collectElementTypes(value, out);
  if (Array.isArray(node)) for (const item of node) collectElementTypes(item, out);
}

/** Compile a JSON tree. */
export function compileJsonProgram(input: unknown, options: CompileProgramOptions = {}): CompileProgramResult {
  const profile = options.profile ?? 'full';
  const enableWidget = options.enableWidget ?? false;
  const components = options.components ?? NATIVE_COMPONENTS;
  const profileError = profileOptionError(profile, enableWidget);
  if (profileError) {
    return { ok: false, profile, errors: [profileError], warnings: [], fixes: [], normalized: false };
  }
  const compileResult = compileJsonTree(input, { components });
  const outside = outsideProfileComponents(compileResult, profile, enableWidget, components);
  const profileErrors: Diagnostic[] = outside.length > 0 ? [profileDiagnostic(profile, outside, enableWidget)] : [];
  const filtered: CompileResult = outside.length > 0
    ? { ...compileResult, errors: compileResult.errors.filter(err => !(err.code === 'UNKNOWN_COMPONENT' && outside.includes(err.component ?? ''))) }
    : compileResult;
  const validation = validateCompiled(filtered, { components, dataRefs: options.dataRefs, stateNames: new Set(Object.keys(filtered.state)) });
  const errors = [...profileErrors, ...filtered.errors.filter(err => !(err.code === 'PARSE_ERROR' && err.path === 'root' && filtered.program)), ...validation.errors];
  return {
    ...toValidation(filtered.program, errors, [...filtered.warnings, ...validation.warnings], validation.fixes, filtered.normalized),
    profile,
    ...(outside.length > 0 ? { outsideProfile: outside } : {}),
  };
}

/**
 * Convert a normalized catalog IR (`{ root, nodes: [{id, type, props, children}] }`)
 * into the named JSON tree the compiler/validator accept: `{ root, nodes: { id: node }, state?, computed? }`.
 * Child ids and prop-level `@ref:<id>` markers are kept as node names so every
 * id, reference, cycle, reachability and duplicate check runs unchanged.
 */
export function irToJsonTree(program: CatalogProgram | Record<string, unknown>): Record<string, unknown> {
  const raw = program as Record<string, unknown>;
  const nodes = Array.isArray(raw.nodes) ? raw.nodes as Record<string, unknown>[] : null;
  if (!nodes || typeof raw.root !== 'string') return raw;
  const named: Record<string, unknown> = {};
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || typeof (node.id as unknown) !== 'string') continue;
    const props = node.props !== null && typeof node.props === 'object' && !Array.isArray(node.props)
      ? { ...(node.props as Record<string, unknown>) } : {};
    if (typeof props.children !== 'undefined' && !Array.isArray(node.children)) {
      // `children` lives on the node in IR; keep any props.children copy only when the node lacks one.
      delete props.children;
    }
    const entry: Record<string, unknown> = { type: node.type, props };
    if (Array.isArray(node.children)) entry.children = [...(node.children as unknown[])];
    named[String(node.id)] = entry;
  }
  return {
    root: raw.root,
    nodes: named,
    ...(raw.state && typeof raw.state === 'object' ? { state: raw.state } : {}),
    ...(Array.isArray(raw.computed) ? { computed: raw.computed } : {}),
  };
}

/**
 * Re-validate a normalized catalog program (IR) through the same pipeline as a
 * freshly compiled program: the program is converted to the named JSON tree,
 * recompiled and validated. Used after deterministic edits
 * (`/artifact/structure`, `ui_edit`) so a committed revision always passed the
 * identical rules as `ui_render`.
 */
export function compileCatalogProgram(input: unknown, options: CompileProgramOptions = {}): CompileProgramResult {
  const profile = options.profile ?? 'full';
  const enableWidget = options.enableWidget ?? false;
  const components = options.components ?? NATIVE_COMPONENTS;
  const profileError = profileOptionError(profile, enableWidget);
  if (profileError) {
    return { ok: false, profile, errors: [profileError], warnings: [], fixes: [], normalized: false };
  }
  let tree: unknown = input;
  if (typeof tree === 'string') {
    try { tree = JSON.parse(tree); } catch (error) {
      return {
        ok: false, profile,
        errors: [{ code: 'PARSE_ERROR', path: '', message: `invalid program JSON: ${error instanceof Error ? error.message : String(error)}` }],
        warnings: [], fixes: [], normalized: false,
      };
    }
  }
  // IR-native validation: keep node ids and references exactly as edited
  // (recompiling a named JSON tree would assign fresh preorder ids).
  const irErrors: Diagnostic[] = [];
  const irWarnings: Diagnostic[] = [];
  const ir = validateCatalogProgramShape(tree, irErrors);
  if (!ir.ok) {
    return {
      ok: false, profile,
      errors: irErrors, warnings: [], fixes: [], normalized: false,
      ...(ir.missingRoot ? {} : {}),
    };
  }
  const program = ir.program;
  const outside = profile === 'full' ? [] : outsideProfileComponentsFromProgram(program, profile, enableWidget, components);
  const profileErrors: Diagnostic[] = outside.length > 0 ? [profileDiagnostic(profile, outside, enableWidget)] : [];
  const stateNames = new Set<string>([
    ...Object.keys(program.state ?? {}),
    ...(isRecord(tree) && isRecord((tree as Record<string, unknown>).state) ? Object.keys((tree as Record<string, unknown>).state as Record<string, unknown>) : []),
  ]);
  const validation = validateCatalogProgram(program, { components, dataRefs: options.dataRefs, stateNames });
  const errors = [...profileErrors, ...validation.errors];
  const warnings = [...irWarnings, ...validation.warnings];
  const ok = errors.length === 0;
  return {
    ok,
    ...(ok ? { program, digest: digestOf(program) } : {}),
    errors,
    warnings,
    fixes: validation.fixes,
    normalized: false,
    profile,
    ...(outside.length > 0 ? { outsideProfile: outside } : {}),
  };
}

/** Structural checks for an IR program before IR-native validation. */
function validateCatalogProgramShape(
  input: unknown,
  errors: Diagnostic[],
): { readonly ok: true; readonly program: CatalogProgram } | { readonly ok: false; readonly missingRoot: boolean } {
  if (!isRecord(input) || input.kind !== 'catalog') {
    errors.push({ code: 'PARSE_ERROR', path: '', message: 'program IR must be an object with kind "catalog"' });
    return { ok: false, missingRoot: true };
  }
  const root = input.root;
  if (typeof root !== 'string' || root.length === 0) {
    errors.push({ code: 'MISSING_PROP', path: 'root', message: 'program IR needs a root node id' });
    return { ok: false, missingRoot: true };
  }
  if (!Array.isArray(input.nodes) || input.nodes.length === 0) {
    errors.push({ code: 'MISSING_PROP', path: 'nodes', message: 'program IR needs a non-empty nodes array' });
    return { ok: false, missingRoot: true };
  }
  const nodes: CatalogNode[] = [];
  for (let index = 0; index < input.nodes.length; index++) {
    const node = input.nodes[index];
    if (!isRecord(node) || typeof node.id !== 'string' || typeof node.type !== 'string' || !isRecord(node.props)) {
      errors.push({ code: 'INVALID_INPUT', path: `nodes[${index}]`, message: 'every IR node needs string id, type and object props' });
      return { ok: false, missingRoot: false };
    }
    if (node.children !== undefined && (!Array.isArray(node.children) || node.children.some(child => typeof child !== 'string'))) {
      errors.push({ code: 'TYPE_MISMATCH', path: `nodes.${node.id}.children`, message: 'node.children must be an array of node ids' });
      return { ok: false, missingRoot: false };
    }
    nodes.push({
      id: node.id,
      type: node.type,
      ...(typeof node.componentVersion === 'string' ? { componentVersion: node.componentVersion } : {}),
      props: node.props as Record<string, unknown>,
      ...(Array.isArray(node.children) ? { children: node.children as string[] } : {}),
    });
  }
  const program: CatalogProgram = {
    kind: 'catalog',
    root,
    nodes,
    ...(Array.isArray(input.computed) ? { computed: input.computed as CatalogProgram['computed'] } : {}),
    ...(isRecord(input.state) ? { state: input.state as Record<string, unknown> } : {}),
  };
  return { ok: true, program };
}

/** Components used by an IR program that are registered but outside the given profile. */
function outsideProfileComponentsFromProgram(program: CatalogProgram, profile: ProfileName, enableWidget: boolean, components: readonly ComponentSpec[]): string[] {
  if (profile === 'full') return [];
  const allowed = new Set(profileComponents(profile, { enableWidget }));
  const known = new Set<string>([...components.map(spec => spec.name), ...NATIVE_COMPONENTS.map(spec => spec.name)]);
  const used = new Set<string>();
  for (const node of program.nodes) used.add(node.type);
  return [...used].filter(type => !type.startsWith('__') && known.has(type) && !allowed.has(type));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Auto-detect format: strings starting with `{` or `[` are JSON; objects are JSON trees; anything else is DSL. */
export function detectFormat(input: unknown): 'dsl' | 'json' {
  if (typeof input === 'string') {
    const trimmed = stripOuterFence(input).trimStart();
    return trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'dsl';
  }
  return 'json';
}

/**
 * A `mode=blocks` mini program may be a bare component call (`Chart(...)`, a
 * single-expression DSL line) or a JSON tree for one component. Wrap it into
 * `root = <call>` / `{ type: ... }` so the normal compiler validates it; a
 * snippet that already declares a root (`root = Stack([...])`, named JSON
 * tree, or a container JSON tree) passes through unchanged.
 */
export function wrapBlockSnippet(source: unknown, role: 'block' | 'root'): unknown {
  if (role === 'root') return source;
  if (typeof source === 'string') {
    const trimmed = stripOuterFence(source).trim();
    if (trimmed.length === 0) return source;
    if (/^\{/.test(trimmed) || /^\[/.test(trimmed)) {
      // JSON snippet: parse here so a bare node object becomes the tree root.
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        return wrapBlockSnippet(parsed, role);
      } catch {
        return source;
      }
    }
    // A full program already declares `root = ...` (or any multi-statement program).
    const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0 && !line.startsWith('//') && !line.startsWith('#'));
    if (lines.some(line => /^root\s*=/.test(line))) return source;
    // Multi-statement block without `root =`: the first statement is the
    // block's root component (`Chart(...)` then `data = [...]`).
    const indices = lines.map(line => trimmed.indexOf(line));
    return `root = ${trimmed}${''}`;
  }
  if (source !== null && typeof source === 'object' && !Array.isArray(source)) {
    const record = source as Record<string, unknown>;
    if (typeof record.root === 'string' && record.nodes !== undefined) return source;
    if (typeof record.type === 'string') return source;
    // `{ props, children }` without `type` is invalid and stays so.
    return source;
  }
  return source;
}

/** One-stop compile: DSL string, JSON string or JSON tree object. Never throws. */
export function compileProgram(input: unknown, options: CompileProgramOptions = {}): CompileProgramResult {
  const format = options.format ?? 'auto';
  try {
    if (format === 'dsl') {
      return compileDsl(typeof input === 'string' ? input : String(input), options);
    }
    if (format === 'json') {
      if (typeof input === 'string') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(stripOuterFence(input));
        } catch (error) {
          return {
            ok: false, profile: options.profile ?? 'full',
            errors: [{ code: 'PARSE_ERROR', path: '', message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`, fix: 'return a valid JSON object with "type" and "props"' }],
            warnings: [], fixes: [], normalized: false,
          };
        }
        return compileJsonProgram(parsed, options);
      }
      return compileJsonProgram(input, options);
    }
    const detected = detectFormat(input);
    return detected === 'json' ? compileProgram(input, { ...options, format: 'json' }) : compileDsl(String(input), options);
  } catch (error) {
    return {
      ok: false, profile: options.profile ?? 'full',
      errors: [{ code: 'PARSE_ERROR', path: '', message: `unexpected compiler failure: ${error instanceof Error ? error.message : String(error)}` }],
      warnings: [], fixes: [], normalized: false,
    };
  }
}

/** Export of the validation result for a validated program (used by tests and the store). */
export function programDigest(program: CatalogProgram): string {
  return digestOf(program);
}

/** Context passed to the single repair attempt (design §9.1: FINAL_ERROR → ONE_REPAIR_ATTEMPT). */
export interface RepairContext {
  /** Always 1: at most `LIMITS.maxRepairAttempts` (1) repair attempt is made. */
  readonly attempt: number;
  readonly errors: readonly Diagnostic[];
  readonly warnings: readonly Diagnostic[];
  readonly input: unknown;
}

/** Returns a repaired input (DSL string or JSON tree) for the single retry; undefined/null skips the retry. */
export type RepairFn = (context: RepairContext) => unknown;

export type FallbackKind = 'code-block' | 'json';

/** Text/JSON fallback shown when validation still fails; never persisted as a Revision. */
export interface CompileFallback {
  readonly kind: FallbackKind;
  readonly source: string;
}

export interface RepairResult extends CompileProgramResult {
  /** Repair attempts consumed (0 or 1, never more than `LIMITS.maxRepairAttempts`). */
  readonly attempts: number;
  /** True when the returned program came from the repair attempt. */
  readonly repaired?: boolean;
  /** Present when the input is still invalid after the last allowed attempt. */
  readonly fallback?: CompileFallback;
}

function fallbackFor(input: unknown): CompileFallback {
  if (typeof input === 'string') {
    return { kind: detectFormat(input) === 'dsl' ? 'code-block' : 'json', source: stripOuterFence(input) };
  }
  return { kind: 'json', source: JSON.stringify(input ?? null) };
}

/**
 * Compile with the design's bounded repair policy: one automatic repair
 * attempt on failure, then a text/JSON fallback descriptor. The repair
 * callback is invoked at most once regardless of how many times it is
 * requested, so a failing program can never loop.
 */
export function compileWithRepair(input: unknown, options: CompileProgramOptions = {}, repair?: RepairFn): RepairResult {
  const first = compileProgram(input, options);
  if (first.ok) return { ...first, attempts: 0 };
  const maxAttempts = LIMITS.maxRepairAttempts;
  if (repair && maxAttempts > 0) {
    let repairedInput: unknown;
    try {
      repairedInput = repair({ attempt: 1, errors: first.errors, warnings: first.warnings, input });
    } catch (error) {
      return {
        ...first,
        errors: [...first.errors, {
          code: 'INVALID_INPUT', path: 'repair',
          message: `repair callback failed: ${error instanceof Error ? error.message : String(error)}`,
        }],
        attempts: 1,
        fallback: fallbackFor(input),
      };
    }
    if (repairedInput !== undefined && repairedInput !== null) {
      const second = compileProgram(repairedInput, options);
      if (second.ok) return { ...second, attempts: 1, repaired: true };
      return { ...second, attempts: 1, repaired: true, fallback: fallbackFor(repairedInput) };
    }
  }
  return { ...first, attempts: 0, fallback: fallbackFor(input) };
}

export { canonicalJson };
export type { CompileResult, CompiledParser };

/* ---------------------------------------------------------------- M2 edits */

import {
  applyBlocksEdit, applyPatchEdit, applyProgramEdit, validateEditEnvelope, validateEditRequestShape,
  formatEditEnvelope,
  type EditApplyDeps, type EditEnvelope, type EditRequest,
} from './edit-ops';
import {
  applyStructureOperations, normalizeStructureOps, normalizeStructureOp, diffCatalogPrograms,
  describeProgramDiff, findUnselectedChanges, migrateBusinessState, validateStateMigration,
  nodeDigest, type StructureOp,
} from './edit';

/**
 * Host-independent dependencies for edit operations: compile an inserted
 * snippet or a replacement block, and re-validate a full program. Snippets
 * are compiled against the full native catalog with the same dataRef and
 * profile rules as `ui_render`; the caller passes its own `dataRefs` set.
 */
export function editApplyDeps(options: {
  readonly newNodeId: () => string;
  readonly dataRefs?: ReadonlySet<string> | 'any';
}): EditApplyDeps {
  const dataRefs = options.dataRefs ?? 'any';
  const snippetOptions: CompileProgramOptions = { profile: 'full', enableWidget: false, components: NATIVE_COMPONENTS, dataRefs };
  return {
    newNodeId: options.newNodeId,
    compileInsert: (snippet) => {
      const compiled = compileProgram(wrapBlockSnippet(snippet, 'block'), snippetOptions);
      if (!compiled.ok || !compiled.program) return { ok: false, error: structureErrorFrom(compiled.errors) };
      return { ok: true, program: unwrapSyntheticRoot(compiled.program, compiled.warnings) };
    },
    compileSnippet: (source, role) => {
      const compiled = compileProgram(wrapBlockSnippet(source, role), snippetOptions);
      if (!compiled.ok || !compiled.program) return { ok: false, error: structureErrorFrom(compiled.errors) };
      if (role === 'block') {
        // A single component snippet is wrapped in a synthetic Stack by the
        // compiler; blocks replace one node, so the component itself is the root.
        return { ok: true, program: unwrapSyntheticRoot(compiled.program, compiled.warnings), warnings: compiled.warnings };
      }
      if (role === 'root') {
        const rootNode = compiled.program.nodes.find(node => node.id === compiled.program!.root);
        const rootSpec = rootNode ? componentByName(rootNode.type) : undefined;
        if (!rootSpec || !rootSpec.children) {
          return {
            ok: false,
            error: {
              code: 'TYPE_MISMATCH', path: 'program', message: `the program root must be a container, got ${rootNode?.type ?? 'unknown'}`,
              details: { root: rootNode?.type ?? null },
            },
          };
        }
      }
      return { ok: true, program: compiled.program, warnings: compiled.warnings };
    },
    validateFinal: (program) => {
      const checked = compileCatalogProgram(program, snippetOptions);
      if (!checked.ok || !checked.program) return { ok: false, error: structureErrorFrom(checked.errors) };
      return { ok: true, warnings: checked.warnings };
    },
  };
}

/**
 * Undo the compiler's `non-container root X wrapped in Stack` normalization
 * for block/insert snippets: when the wrapper Stack was synthesized (not
 * declared by the snippet) and holds exactly one child, that child becomes
 * the snippet root again.
 */
function unwrapSyntheticRoot(program: CatalogProgram, warnings: readonly Diagnostic[]): CatalogProgram {
  const root = program.nodes.find(node => node.id === program.root);
  if (!root || root.type !== 'Stack' || (root.children ?? []).length !== 1) return program;
  const synthetic = warnings.some(warning => warning.path === 'root' && /wrapped in Stack/.test(warning.message));
  if (!synthetic) return program;
  const childId = root.children![0]!;
  return {
    ...program,
    root: childId,
    nodes: program.nodes.filter(node => node.id !== root.id),
  };
}

function structureErrorFrom(errors: readonly Diagnostic[]) {
  const first = errors[0];
  return {
    code: first?.code ?? ('PROGRAM_INVALID' as const),
    message: first ? `${first.path ? `${first.path}: ` : ''}${first.message}` : 'program validation failed',
    ...(first?.path ? { path: first.path } : {}),
    ...(first?.fix ? { details: { fix: first.fix, errors: errors.slice(0, 8) } } : { details: { errors: errors.slice(0, 8) } }),
  };
}

export {
  applyBlocksEdit, applyPatchEdit, applyProgramEdit, validateEditEnvelope, validateEditRequestShape,
  formatEditEnvelope,
  applyStructureOperations, normalizeStructureOps, normalizeStructureOp, diffCatalogPrograms,
  describeProgramDiff, findUnselectedChanges, migrateBusinessState, validateStateMigration, nodeDigest,
};
export type { EditApplyDeps, EditEnvelope, EditRequest, StructureOp };
