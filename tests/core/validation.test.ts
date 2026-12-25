import { describe, expect, it } from 'vitest';
import { compileProgram } from '../../src/core';
import { rewriteDsl, rewriteTrailingNamed } from '../../src/core/parser';
import { NATIVE_COMPONENTS } from '../../src/components/definitions';

const codes = (input: string | object, options?: Parameters<typeof compileProgram>[1]): string[] =>
  compileProgram(input, options).errors.map(err => err.code);

describe('Tabs / Accordion nested content is required', () => {
  it.each([
    ['Tabs dangling content', 'root = Stack([T1])\nT1 = Tabs([{ label: "L", content: Nope }])', 'Tabs'],
    ['Tabs missing content', 'root = Stack([T1])\nT1 = Tabs([{ label: "L" }])', 'Tabs'],
    ['Accordion dangling content', 'root = Stack([T1])\nT1 = Accordion([{ title: "L", content: Nope }])', 'Accordion'],
    ['Accordion missing content', 'root = Stack([T1])\nT1 = Accordion([{ title: "L" }])', 'Accordion'],
  ])('%s reports MISSING_PROP for content', (_name, source, component) => {
    const result = compileProgram(source);
    expect(result.ok).toBe(false);
    const missing = result.errors.filter(err => err.code === 'MISSING_PROP' && /content/.test(err.path ?? ''));
    expect(missing.length).toBeGreaterThan(0);
    expect(missing[0]!.path ?? '').toContain('/content');
    void component;
  });

  it.each([
    ['Tabs', 'root = Stack([T1])\nT1 = Tabs([{ label: "L", content: T2 }])\nT2 = Text("a")'],
    ['Accordion', 'root = Stack([T1])\nT1 = Accordion([{ title: "L", content: T2 }])\nT2 = Text("a")'],
  ])('%s with a resolvable content ref compiles', (_name, source) => {
    expect(compileProgram(source).ok).toBe(true);
  });
});

describe('unknown props in DSL', () => {
  it('reports UNKNOWN_PROP for a trailing named object that mixes a declared prop with a typo', () => {
    const result = compileProgram('root = Stack([Text("a", "title", { tone: "danger", varaint: "title" })])');
    expect(result.ok).toBe(false);
    const unknown = result.errors.find(err => err.code === 'UNKNOWN_PROP');
    expect(unknown?.path).toBe('statement:root.props.varaint');
    expect(unknown?.got).toBe('varaint');
    expect(unknown?.statementId).toBe('root');
  });

  it('reports UNKNOWN_PROP for an overflowing positional argument past the last prop', () => {
    const result = compileProgram('root = Stack([Text("a", "title", null, "danger", "extra")])');
    expect(result.ok).toBe(false);
    expect(result.errors.map(err => err.code)).toContain('UNKNOWN_PROP');
  });

  it('attributes an unknown prop to the statement that contains the call', () => {
    const result = compileProgram('root = Stack([body])\nbody = Card([Text("a", "title", { tone: "danger", varaint: "x" })], "t")');
    expect(result.ok).toBe(false);
    const unknown = result.errors.find(err => err.code === 'UNKNOWN_PROP');
    expect(unknown?.path).toBe('statement:body.props.varaint');
    expect(unknown?.statementId).toBe('body');
  });

  it('accepts a valid sorted named-object call', () => {
    expect(codes('root = Stack([Text("a", "title", { tone: "danger" })])')).toEqual([]);
    expect(codes('root = Stack([Text("a", "title", { weight: "bold", tone: "danger" })])')).toEqual([]);
  });

  it('accepts an object passed as a positional value (Button action)', () => {
    const ok = compileProgram('root = Stack([Button("Go", "primary", { type: "link", url: "https://example.com" })])');
    expect(ok.ok).toBe(true);
    const bad = compileProgram('root = Stack([Button("Go", "primary", { type: "link", url: "http://x.test" })])');
    expect(bad.ok).toBe(false);
    expect(bad.errors.some(err => err.code === 'URL_NOT_ALLOWED')).toBe(true);
    expect(bad.errors.some(err => err.code === 'UNKNOWN_PROP')).toBe(false);
  });

  it('reports UNKNOWN_PROP for an undeclared key inside a positional action object', () => {
    const result = compileProgram('root = Stack([Button("Go", "primary", { type: "link", urll: "https://example.com" })])');
    expect(result.ok).toBe(false);
    const unknown = result.errors.find(err => err.code === 'UNKNOWN_PROP');
    expect(unknown?.path ?? '').toContain('props.action.urll');
  });

  it('reports UNKNOWN_PROP for an undeclared key inside nested object items (Tabs / Accordion / Form)', () => {
    for (const source of [
      'root = Stack([T1])\nT1 = Tabs([{ label: "L", content: T2, extra: "x" }])\nT2 = Text("a")',
      'root = Stack([T1])\nT1 = Accordion([{ title: "L", content: T2, extra: 1 }])\nT2 = Text("a")',
      'root = Stack([F])\nF = Form([{ name: "a", type: "text", extra: 1 }], "Go")',
    ]) {
      const result = compileProgram(source);
      expect(result.ok).toBe(false);
      expect(result.errors.some(err => err.code === 'UNKNOWN_PROP' && /extra/.test(err.path ?? ''))).toBe(true);
    }
  });

  it('reports UNKNOWN_PROP for an undeclared key in a JSON node prop', () => {
    const result = compileProgram({ type: 'Stack', children: [{ type: 'Text', props: { text: 'a', tone: 'danger', varaint: 'x' } }] });
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'UNKNOWN_PROP' && /varaint/.test(err.path ?? ''))).toBe(true);
  });

  it('emits UNKNOWN_PROP from the compiler when the parse result carries an undeclared prop key', () => {
    // JSON path uses the same compileJsonNode loop; here check the DSL path's
    // statement attribution through rewriteDsl's callback.
    const components = NATIVE_COMPONENTS;
    const calls: { component: string; keys: readonly string[] }[] = [];
    const out = rewriteDsl('root = Stack([Text("a", "title", { tone: "danger", varaint: "title" })])', components, {
      onUnknownNamed: call => calls.push({ component: call.component, keys: call.keys }),
    });
    expect(calls).toEqual([{ component: 'Text', keys: ['varaint'] }]);
    // A typo is left in the source unchanged so offsets stay valid.
    expect(out.source).toBe('root = Stack([Text("a", "title", { tone: "danger", varaint: "title" })])');
    expect(out.rewritten).toBe(false);
  });

  it('does not report value-shaped trailing objects as unknown named props', () => {
    const calls: string[] = [];
    rewriteDsl('root = Stack([Button("Go", "primary", { type: "link", url: "https://example.com" })])', NATIVE_COMPONENTS, {
      onUnknownNamed: call => calls.push(call.component),
    });
    expect(calls).toEqual([]);
  });
});

describe('rewriteTrailingNamed (unchanged sugar)', () => {
  it('rewrites a complete sorted named object into positional args', () => {
    const out = rewriteTrailingNamed('root = Stack([Text("hi", "title", { tone: "danger" })])', NATIVE_COMPONENTS);
    expect(out.rewritten).toBe(true);
    expect(out.source).toBe('root = Stack([Text("hi", "title", null, "danger")])');
  });

  it('preserves statement newlines in a multi-statement rewrite', () => {
    const source = 'root = Stack([choice])\noptA = Text("A")\noptB = Text("B")\nchoice = Choice([optA, optB], { title: "Pick", name: "$pick" })';
    const out = rewriteDsl(source, NATIVE_COMPONENTS);
    expect(out.rewritten).toBe(true);
    expect(out.source.split('\n')).toHaveLength(4);
    expect(compileProgram(source).ok).toBe(true);
  });

  it('keeps a trailing action object for Button intact', () => {
    const source = 'root = Stack([Button("Go", "primary", { type: "link", url: "https://example.com" })])';
    const out = rewriteTrailingNamed(source, NATIVE_COMPONENTS);
    expect(out.rewritten).toBe(false);
    expect(out.source).toBe(source);
  });
});

describe('ParseGuard named argument forms', () => {
  it.each([
    ['trailing gap only', 'root = Stack([Text("a")], { gap: "sm" })', 'Stack', { gap: 'sm' }],
    ['direction and gap object', 'root = Stack([Text("a")], { direction: "vertical", gap: "sm" })', 'Stack', { direction: 'vertical', gap: 'sm' }],
    ['positional slots plus trailing gap', 'root = Stack([Text("a")], "vertical", "start", { gap: "sm" })', 'Stack', { direction: 'vertical', align: 'start', gap: 'sm' }],
    ['equals named args', 'root = Stack([Text("a")], direction = "vertical", gap = "sm")', 'Stack', { direction: 'vertical', gap: 'sm' }],
    ['colon named args', 'root = Stack([Text("a")], direction: "vertical", gap: "sm")', 'Stack', { direction: 'vertical', gap: 'sm' }],
    ['gap as fourth positional', 'root = Stack([Text("a")], "vertical", "start", "sm")', 'Stack', { direction: 'vertical', align: 'start', gap: 'sm' }],
    ['Text tone equals', 'root = Stack([Text("hi", "caption", tone = "muted")])', 'Text', { text: 'hi', variant: 'caption', tone: 'muted' }],
    ['Text tone colon', 'root = Stack([Text("hi", tone: "danger")])', 'Text', { text: 'hi', tone: 'danger' }],
    ['leading Card object', 'root = Card({ title: "T", tone: "accent" }, [Text("a")])', 'Card', { title: 'T', tone: 'accent' }],
    ['Table all in named object', 'root = Stack([Table({ columns: ["name"], rows: [{ name: "A" }] })])', 'Table', { columns: ['name'], rows: [{ name: 'A' }] }],
    ['bare undefined slot', 'root = Stack([Card([Text("a")], undefined, "accent")])', 'Card', { tone: 'accent' }],
  ])('%s', (_name, source, type, props) => {
    const result = compileProgram(source);
    expect(result.ok).toBe(true);
    expect(result.program?.nodes.find(node => node.type === type)?.props).toMatchObject(props);
  });

  it('leaves a prop given both positionally and by name for the validator', () => {
    const result = compileProgram('root = Stack([Text("hi", "title", { variant: "caption" })])');
    expect(result.ok).toBe(false);
  });
});
