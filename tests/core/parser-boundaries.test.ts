import { describe, expect, it } from 'vitest';
import { compileProgram, compileWithRepair, detectFormat, type CompileProgramOptions } from '../../src/core';
import type { ProfileName } from '../../src/core/registry-types';

const errorCodes = (input: unknown, options?: CompileProgramOptions): string[] =>
  compileProgram(input, options).errors.map(err => err.code);

const warningCodes = (input: unknown, options?: CompileProgramOptions): string[] =>
  compileProgram(input, options).warnings.map(err => err.code);

describe('parser boundary matrix: truncated and unclosed input', () => {
  it.each([
    ['unclosed Stack bracket', 'root = Stack([Text("hi")', ['Stack', 'Text']],
    ['unclosed second child', 'root = Stack([Text("a"), Text("b")', ['Stack', 'Text', 'Text']],
    ['mid-string truncation', 'root = Stack([Text("hel', ['Stack', 'Text']],
  ])('%s keeps the proven-safe prefix and marks guard.incomplete', (_name, source, types) => {
    const result = compileProgram(source);
    expect(result.guard?.incomplete).toBe(true);
    expect(result.program?.nodes.map(node => node.type)).toEqual(types);
    // A safe prefix is usable for preview; final callers must check guard.incomplete.
    expect(result.errors.every(err => err.code !== 'UNKNOWN_COMPONENT')).toBe(true);
  });

  it.each([
    ['unclosed Tabs object brace', 'root = Stack([T1])\nT1 = Tabs([{ label: "L", content: T2 })\nT2 = Text("a")'],
    ['unclosed array in JSON-like prop', 'root = Stack([Table(["a"], [{"a": 1)])'],
  ])('%s degrades to diagnostics instead of throwing', (_name, source) => {
    expect(() => compileProgram(source)).not.toThrow();
    const result = compileProgram(source);
    expect(result.guard?.incomplete).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('ignores a truncated assignment line with a warning instead of crashing', () => {
    const result = compileProgram('root = Stack([Text("a")])\nfoo = ');
    expect(result.ok).toBe(true);
    expect(result.guard?.skippedLines.map(line => line.line)).toEqual([2]);
    expect(result.warnings.some(warn => warn.code === 'PARSE_ERROR' && /line 2/.test(warn.message))).toBe(true);
  });
});

describe('parser boundary matrix: duplicate lines and ids', () => {
  it('warns on a duplicated top-level statement and keeps the last definition', () => {
    const result = compileProgram('root = Stack([Text("a")])\nroot = Stack([Text("b")])');
    expect(result.ok).toBe(true);
    expect(result.guard?.duplicateIds).toEqual(['root']);
    expect(result.warnings.some(warn => warn.code === 'DUPLICATE_ID')).toBe(true);
    const text = result.program?.nodes.find(node => node.type === 'Text');
    expect(text?.props.text).toBe('b');
  });

  it('warns on a repeated identical statement line', () => {
    const result = compileProgram('root = Stack([a])\na = Text("a")\na = Text("a")');
    expect(result.ok).toBe(true);
    expect(result.guard?.duplicateIds).toEqual(['a']);
    expect(warningCodes('root = Stack([a])\na = Text("a")\na = Text("a")')).toContain('DUPLICATE_ID');
  });

  it('reports a DUPLICATE_ID error when one statement id expands into two reachable nodes', () => {
    const result = compileProgram('root = Stack([a, a])\na = Text("a")\na = Text("b")');
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'DUPLICATE_ID' && err.path === 'statement:a')).toBe(true);
    expect(result.warnings.some(warn => warn.code === 'DUPLICATE_ID')).toBe(true);
  });
});

describe('parser boundary matrix: references', () => {
  it('accepts forward references to statements defined later', () => {
    const result = compileProgram('root = Stack([body])\nbody = Card([Text("inside")], "Title")');
    expect(result.ok).toBe(true);
    expect(result.program?.nodes.map(node => node.type)).toEqual(['Stack', 'Card', 'Text']);
  });

  it('reports DANGLING_REF for a reference that never resolves', () => {
    const result = compileProgram('root = Stack([missing])');
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'DANGLING_REF' && err.got === 'missing')).toBe(true);
  });

  it.each([
    ['self cycle', 'root = Stack([a])\na = Card([a], "t")'],
    ['mutual cycle', 'root = Stack([a])\na = Card([b], "t")\nb = Card([a], "t")'],
  ])('reports CYCLE for %s', (_name, source) => {
    const result = compileProgram(source);
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'CYCLE')).toBe(true);
  });

  it('keeps a lazy @Each template as a dynamic child node', () => {
    const result = compileProgram('root = Stack([@Each([{a: "x"}, {a: "y"}], "r", @Text(r.a))])');
    expect(result.ok).toBe(true);
    const dynamic = result.program?.nodes.find(node => node.type === '__dynamic__');
    expect(dynamic?.props.value).toMatchObject({
      k: 'template', name: 'Each', varName: 'r',
      body: { k: 'call', name: 'Text', args: [{ k: 'member', obj: { k: 'ref', name: 'r' }, field: 'a' }] },
    });
  });

  it('reports UNKNOWN_FUNCTION for an unknown component call inside an @Each template', () => {
    const result = compileProgram('root = Stack([@Each([1], "r", @Nope(r))])');
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'UNKNOWN_FUNCTION')).toBe(true);
  });
});

describe('parser boundary matrix: unknown components and functions', () => {
  it('reports UNKNOWN_COMPONENT for DSL and JSON, not NOT_IN_PROFILE', () => {
    const dsl = compileProgram('root = Stack([Fancy("x")])');
    expect(dsl.ok).toBe(false);
    expect(dsl.errors.some(err => err.code === 'UNKNOWN_COMPONENT' && err.got === 'Fancy')).toBe(true);
    expect(dsl.errors.some(err => err.code === 'NOT_IN_PROFILE')).toBe(false);

    const json = compileProgram({ type: 'Stack', children: [{ type: 'Fancy', props: { x: 1 } }] });
    expect(json.ok).toBe(false);
    expect(json.errors.some(err => err.code === 'UNKNOWN_COMPONENT' && err.got === 'Fancy')).toBe(true);
    expect(json.errors.some(err => err.code === 'NOT_IN_PROFILE')).toBe(false);
  });

  it('reports UNKNOWN_FUNCTION and degrades gracefully', () => {
    expect(() => compileProgram('root = Stack([Text(@Nope(1))])')).not.toThrow();
    const result = compileProgram('root = Stack([Text(@Nope(1))])');
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'UNKNOWN_FUNCTION' && err.got === '@Nope')).toBe(true);
  });

  it('accepts whitelisted builtins and rejects prototype access', () => {
    const ok = compileProgram('root = Stack([Table(["k"], [{ k: @Sum([1, 2, 3]) }])])');
    expect(ok.ok).toBe(true);
    const row = ok.program?.nodes.find(node => node.type === 'Table')?.props.rows as { k: unknown }[];
    expect(row[0]?.k).toMatchObject({ k: 'call', name: 'Sum' });

    const unsafe = compileProgram('root = Stack([Button("+", "primary", { type: "set", name: "$n", value: row.__proto__ })])');
    expect(unsafe.ok).toBe(false);
    expect(unsafe.errors.some(err => err.code === 'EXPR_UNSAFE')).toBe(true);
  });
});

describe('parser boundary matrix: oversized expressions and limits', () => {
  it('rejects an oversized array expression by node count and length', () => {
    const source = `root = Stack([Table(["k"], [{ k: @Sum([${Array.from({ length: 700 }, (_, i) => i).join(',')}]) }])])`;
    const result = compileProgram(source);
    expect(result.ok).toBe(false);
    const limits = result.errors.filter(err => err.code === 'LIMIT_EXCEEDED');
    expect(limits.length).toBeGreaterThanOrEqual(1);
    expect(limits.some(err => /expression in/.test(err.message))).toBe(true);
  });

  it('rejects an oversized string expression by character budget', () => {
    const items = Array.from({ length: 220 }, (_, i) => JSON.stringify(`abcdefghij${i}`)).join(',');
    const result = compileProgram(`root = Stack([Table(["k"], [{ k: @First([${items}]) }])])`);
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'LIMIT_EXCEEDED' && /characters/.test(err.message))).toBe(true);
  });

  it('rejects an expression nested beyond the depth budget', () => {
    const sum = Array.from({ length: 220 }, (_, i) => String(i + 1)).join(' + ');
    const result = compileProgram(`root = Stack([Table(["k"], [{ k: ${sum} }])])`);
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'LIMIT_EXCEEDED' && /nesting/.test(err.message))).toBe(true);
  });

  it('rejects oversized source bytes and text fields', () => {
    const source = compileProgram('root = Stack([Text("this is too long")])', { maxSourceBytes: 10 });
    expect(source.ok).toBe(false);
    expect(source.errors.some(err => err.code === 'LIMIT_EXCEEDED' && err.path === 'source')).toBe(true);

    const text = compileProgram(`root = Stack([Text("${'x'.repeat(20001)}")])`);
    expect(text.ok).toBe(false);
    expect(text.errors.some(err => err.code === 'LIMIT_EXCEEDED')).toBe(true);
  });
});

describe('parser boundary matrix: dataRefs', () => {
  const compile = (source: string, dataRefs?: ReadonlySet<string> | 'any') =>
    compileProgram(source, dataRefs === undefined ? {} : { dataRefs });

  it('accepts a registered tool dataRef', () => {
    const result = compile('root = Stack([Table(["k"], @Data("tool:call_1"))])', new Set(['tool:call_1']));
    expect(result.ok).toBe(true);
  });

  it.each([
    ['malformed shape', 'root = Stack([Table(["k"], @Data("bad ref!"))])', 'EXPR_UNSAFE'],
    ['non-tool prefix', 'root = Stack([Table(["k"], @Data("secret"))])', 'EXPR_UNSAFE'],
  ])('rejects a %s dataRef', (_name, source, code) => {
    expect(compile(source, 'any').errors.some(err => err.code === code)).toBe(true);
  });

  it('rejects a syntactically valid but unregistered dataRef', () => {
    const result = compile('root = Stack([Table(["k"], @Data("tool:call_1"))])', new Set(['tool:call_2']));
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'DANGLING_REF' && /dataRef/.test(err.message))).toBe(true);
  });

  it('rejects non-string @Data arguments', () => {
    const result = compile('root = Stack([Table(["k"], @Data(123))])', 'any');
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'TYPE_MISMATCH')).toBe(true);
  });

  it('rejects an invalid JSON dataRef string', () => {
    const result = compileProgram({ type: 'Table', props: { columns: ['k'], dataRef: 'bad ref!' } });
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'EXPR_UNSAFE')).toBe(true);
  });

  it('enforces exactly one of rows/data for Table and Chart', () => {
    const tableNone = compileProgram('root = Stack([Table(["a"], null)])');
    expect(tableNone.ok).toBe(false);
    expect(tableNone.errors.some(err => err.code === 'MISSING_PROP')).toBe(true);

    const tableBoth = compileProgram({ type: 'Table', props: { columns: ['a'], rows: [{ a: 1 }], dataRef: 'tool:call_1' } }, { dataRefs: 'any' });
    expect(tableBoth.ok).toBe(false);
    expect(tableBoth.errors.some(err => err.code === 'TYPE_MISMATCH' && /either rows or dataRef/.test(err.message))).toBe(true);

    const chartNone = compileProgram('root = Stack([Chart("bar", null, "x", ["y"])])');
    expect(chartNone.ok).toBe(false);
    expect(chartNone.errors.some(err => err.code === 'MISSING_PROP')).toBe(true);

    const chartBoth = compileProgram(
      { type: 'Chart', props: { kind: 'bar', data: [{ x: 'a', y: 1 }], dataRef: 'tool:call_1', x: 'x', series: ['y'] } },
      { dataRefs: 'any' },
    );
    expect(chartBoth.ok).toBe(false);
    expect(chartBoth.errors.some(err => err.code === 'TYPE_MISMATCH' && /either data or dataRef/.test(err.message))).toBe(true);
  });
});

describe('parser boundary matrix: profiles', () => {
  it('reports NOT_IN_PROFILE with available components and a suggested profile', () => {
    const result = compileProgram('root = Stack([Chart("bar", [{ x: "a", y: 1 }], "x", ["y"])])', { profile: 'explain' });
    expect(result.ok).toBe(false);
    const err = result.errors.find(e => e.code === 'NOT_IN_PROFILE');
    expect(err?.got).toBe('Chart');
    expect(err?.available).toContain('Stack');
    expect(err?.available).not.toContain('Chart');
    expect(err?.suggestedProfile).toBe('data');
    expect(result.outsideProfile).toEqual(['Chart']);
  });

  it('compiles with full profile when retried', () => {
    const result = compileProgram('root = Stack([Chart("bar", [{ x: "a", y: 1 }], "x", ["y"])])', { profile: 'full' });
    expect(result.ok).toBe(true);
  });

  it('reports NOT_IN_PROFILE for JSON programs too', () => {
    const result = compileProgram({ type: 'Grid', children: [{ type: 'Text', props: { text: 'a' } }] }, { profile: 'explain' });
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'NOT_IN_PROFILE' && err.got === 'Grid')).toBe(true);
  });

  it('rejects invalid profiles and disabled widget profile as INVALID_INPUT', () => {
    const disabled = compileProgram('root = Stack([Text("x")])', { profile: 'widget' });
    expect(disabled.ok).toBe(false);
    expect(disabled.errors[0]?.code).toBe('INVALID_INPUT');

    const enabled = compileProgram('root = Stack([Text("x")])', { profile: 'widget', enableWidget: true });
    expect(enabled.ok).toBe(true);

    const invalid = compileProgram('root = Stack([Text("x")])', { profile: 'media' as ProfileName });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors[0]?.code).toBe('INVALID_INPUT');
  });
});

describe('JSON programs and format detection', () => {
  it('compiles valid JSON trees and named JSON trees with ref slots', () => {
    const plain = compileProgram({ type: 'Stack', children: [{ type: 'Text', props: { text: 'hi' } }] });
    expect(plain.ok).toBe(true);

    const named = compileProgram({
      root: 'r',
      nodes: {
        r: { type: 'Tabs', props: { tabs: [{ label: 'A', content: 'body' }, { label: 'B', content: { $ref: 'body2' } }] } },
        body: { type: 'Text', props: { text: 'hi' } },
        body2: { type: 'Markdown', props: { content: '**md**' } },
      },
    });
    expect(named.ok).toBe(true);
    expect(named.program?.nodes.map(node => node.type)).toEqual(['Tabs', 'Text', 'Markdown']);
  });

  it('reports invalid JSON and unknown named refs without throwing', () => {
    const invalid = compileProgram('{not json');
    expect(invalid.ok).toBe(false);
    expect(invalid.errors[0]?.code).toBe('PARSE_ERROR');

    const dangling = compileProgram({ root: 'r', nodes: { r: { type: 'Tabs', props: { tabs: [{ label: 'A', content: 'nope' }] } } } });
    expect(dangling.ok).toBe(false);
    expect(dangling.errors.some(err => err.code === 'DANGLING_REF')).toBe(true);
  });

  it('detects JSON strings and DSL strings', () => {
    expect(detectFormat('{"type":"Stack"}')).toBe('json');
    expect(detectFormat('root = Stack([])')).toBe('dsl');
    expect(detectFormat('```json\n{"type":"Stack"}\n```')).toBe('json');
  });
});

describe('bounded repair and fallback', () => {
  const bad = 'root = Stack([Fancy("x")])';

  it('does not call repair for a valid program', () => {
    let called = 0;
    const result = compileWithRepair('root = Stack([Text("ok")])', {}, () => { called++; return bad; });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(0);
    expect(called).toBe(0);
  });

  it('makes at most one repair attempt and succeeds when the repair is valid', () => {
    const calls: number[] = [];
    const result = compileWithRepair(bad, {}, ctx => {
      calls.push(ctx.attempt);
      expect(ctx.errors.some(err => err.code === 'UNKNOWN_COMPONENT')).toBe(true);
      return 'root = Stack([Text("fixed")])';
    });
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(1);
    expect(result.repaired).toBe(true);
    expect(result.fallback).toBeUndefined();
    expect(calls).toEqual([1]);
  });

  it('stops after one repair attempt and returns a fallback when the repair still fails', () => {
    const calls: number[] = [];
    const result = compileWithRepair(bad, {}, ctx => {
      calls.push(ctx.attempt);
      return 'root = Stack([Fancy("y")])';
    });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(1);
    expect(result.repaired).toBe(true);
    expect(calls).toEqual([1]);
    expect(result.fallback?.kind).toBe('code-block');
    expect(result.fallback?.source).toContain('Fancy("y")');
  });

  it('falls back immediately when no repair is supplied or repair returns null', () => {
    const none = compileWithRepair(bad);
    expect(none.ok).toBe(false);
    expect(none.attempts).toBe(0);
    expect(none.fallback?.kind).toBe('code-block');

    let called = 0;
    const skipped = compileWithRepair(bad, {}, () => { called++; return null; });
    expect(skipped.attempts).toBe(0);
    expect(called).toBe(1);
    expect(skipped.fallback?.kind).toBe('code-block');
  });

  it('never throws when the repair callback throws', () => {
    const result = compileWithRepair(bad, {}, () => { throw new Error('model offline'); });
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(1);
    expect(result.errors.some(err => err.code === 'INVALID_INPUT' && /model offline/.test(err.message))).toBe(true);
    expect(result.fallback?.kind).toBe('code-block');
  });

  it('uses a JSON fallback for JSON input', () => {
    const result = compileWithRepair({ type: 'Stack', children: [{ type: 'Fancy', props: {} }] });
    expect(result.ok).toBe(false);
    expect(result.fallback?.kind).toBe('json');
    expect(JSON.parse(result.fallback!.source)).toMatchObject({ type: 'Stack' });
  });
});
