import { describe, expect, it } from 'vitest';
import {
  EvalError, evaluateComputed, evaluateExpr, isEachExpansion,
} from '../../src/core/eval';
import { parseExprSource, ExprSourceError } from '../../src/core/expr-source';
import type { Expr } from '../../src/core/expr';
import { compileProgram } from '../../src/core/index';

const lit = (v: string | number | boolean | null): Expr => ({ k: 'lit', v });

describe('parseExprSource', () => {
  it('parses literals, state, members, calls and precedence', () => {
    expect(parseExprSource('$price * $qty + 2')).toEqual({
      k: 'binary', op: '+',
      left: {
        k: 'binary', op: '*',
        left: { k: 'state', name: '$price' },
        right: { k: 'state', name: '$qty' },
      },
      right: { k: 'lit', v: 2 },
    });
    expect(parseExprSource('@Sum(rows, "amount")')).toEqual({
      k: 'call', name: 'Sum', args: [{ k: 'ref', name: 'rows' }, { k: 'lit', v: 'amount' }],
    });
    expect(parseExprSource('a.b[0] ? true : null')).toEqual({
      k: 'ternary',
      cond: { k: 'index', obj: { k: 'member', obj: { k: 'ref', name: 'a' }, field: 'b' }, index: { k: 'lit', v: 0 } },
      then: { k: 'lit', v: true },
      otherwise: { k: 'lit', v: null },
    });
  });

  it('rejects unsafe keys, unknown functions and malformed input', () => {
    expect(() => parseExprSource('a.__proto__')).toThrow(ExprSourceError);
    expect(() => parseExprSource('@Nope(1)')).toThrow(/not allowed/);
    expect(() => parseExprSource('@Data("tool:x", 2)')).toThrow(/exactly one/);
    expect(() => parseExprSource('a +')).toThrow(ExprSourceError);
    expect(() => parseExprSource('"unterminated')).toThrow(ExprSourceError);
  });
});

describe('evaluateExpr', () => {
  it('evaluates state, arithmetic, comparison and logical operators', () => {
    const state = { $a: 4, $b: 2, $name: 'Ada' };
    expect(evaluateExpr(parseExprSource('$a + $b * 3'), { state })).toBe(10);
    expect(evaluateExpr(parseExprSource('$a / $b'), { state })).toBe(2);
    expect(evaluateExpr(parseExprSource('$a / 0'), { state })).toBeNull();
    expect(evaluateExpr(parseExprSource('($a > $b) && $name'), { state })).toBe('Ada');
    expect(evaluateExpr(parseExprSource('$a > 10 ? "big" : "small"'), { state })).toBe('small');
    expect(evaluateExpr(parseExprSource('"Hi " + $name'), { state })).toBe('Hi Ada');
    expect(evaluateExpr(parseExprSource('!$name'), { state })).toBe(false);
    expect(evaluateExpr(parseExprSource('-$a + +$b'), { state })).toBe(-2);
  });

  it('evaluates members/indexes safely and blocks prototype access', () => {
    const ctx = { scope: { row: { a: 1, nested: { b: 2 } } }, state: { $arr: [10, 20] } };
    expect(evaluateExpr(parseExprSource('row.a'), ctx)).toBe(1);
    expect(evaluateExpr(parseExprSource('row.missing'), ctx)).toBeUndefined();
    expect(evaluateExpr(parseExprSource('$arr[1]'), ctx)).toBe(20);
    expect(evaluateExpr(parseExprSource('$arr.length'), ctx)).toBe(2);
    const litObj = (v: unknown): Expr => ({ k: 'lit', v: v as never });
    expect(evaluateExpr({ k: 'member', obj: litObj({ a: 1 }), field: 'toString' }, ctx)).toBeUndefined();
    expect(() => evaluateExpr({ k: 'member', obj: litObj({}), field: '__proto__' }, ctx)).toThrow(EvalError);
    expect(() => evaluateExpr({ k: 'index', obj: litObj({}), index: { k: 'lit', v: 'constructor' } }, ctx)).toThrow(EvalError);
  });

  it('evaluates the whitelisted builtins', () => {
    const rows = [{ n: 1, label: 'b' }, { n: 2, label: 'a' }, { n: 3, label: 'c' }];
    const scope = { rows };
    const evalSrc = (src: string) => evaluateExpr(parseExprSource(src), { scope });
    expect(evalSrc('@Count(rows)')).toBe(3);
    expect(evalSrc('@First(rows).n')).toBe(1);
    expect(evalSrc('@Last(rows).n')).toBe(3);
    expect(evalSrc('@Sum(rows, "n")')).toBe(6);
    expect(evalSrc('@Avg(rows, "n")')).toBe(2);
    expect(evalSrc('@Min(rows, "n")')).toBe(1);
    expect(evalSrc('@Max(rows, "n")')).toBe(3);
    expect(evalSrc('@Sort(rows, "label").n')).toBeUndefined();
    expect(evalSrc('@First(@Sort(rows, "label")).label')).toBe('a');
    expect(evalSrc('@Count(@Filter(rows, "n", 2))')).toBe(1);
    expect(evalSrc('@Round(3.14159, 2)')).toBe(3.14);
    expect(evalSrc('@Abs(-3)')).toBe(3);
    expect(evalSrc('@Floor(3.9)')).toBe(3);
    expect(evalSrc('@Ceil(3.1)')).toBe(4);
    expect(evalSrc('@Sum([])')).toBe(0);
    expect(evalSrc('@Avg([])')).toBe(0);
  });

  it('resolves @Data from registered dataRefs and returns [] when absent', () => {
    const dataRefs = new Map<string, unknown>([[
      'tool:call_1',
      { id: 'tool:call_1', columns: ['metric', 'value'], rows: [{ metric: 'Users', value: 3 }, { metric: 'Rev', value: 9 }] },
    ]]);
    const expr: Expr = { k: 'call', name: 'Data', args: [lit('tool:call_1')] };
    expect(evaluateExpr(expr, { dataRefs })).toEqual([{ metric: 'Users', value: 3 }, { metric: 'Rev', value: 9 }]);
    expect(evaluateExpr({ k: 'call', name: 'Data', args: [lit('tool:missing')] }, { dataRefs })).toEqual([]);
    expect(evaluateExpr({ k: 'call', name: 'Data', args: [lit('tool:x')] }, {
      dataRefs: { 'tool:x': [{ a: 1 }] },
    })).toEqual([{ a: 1 }]);
  });

  it('evaluates @Each templates into an expansion descriptor', () => {
    const program = compileProgram('root = Stack([@Each([{a: "x"}, {a: "y"}], "r", @Text(r.a))])');
    expect(program.ok).toBe(true);
    const dynamic = program.program!.nodes.find(node => node.type === '__dynamic__')!;
    const value = evaluateExpr(dynamic.props.value as Expr, {});
    expect(isEachExpansion(value)).toBe(true);
    if (isEachExpansion(value)) {
      expect(value.items).toEqual([{ a: 'x' }, { a: 'y' }]);
      expect(value.varName).toBe('r');
      expect(value.body).toEqual({ k: 'call', name: 'Text', args: [{ k: 'member', obj: { k: 'ref', name: 'r' }, field: 'a' }] });
    }
  });

  it('blocks disallowed functions/operators and unsafe object keys', () => {
    expect(() => evaluateExpr({ k: 'call', name: 'Nope', args: [] }, {})).toThrow(EvalError);
    expect(() => evaluateExpr({ k: 'binary', op: '^', left: lit(1), right: lit(2) }, {})).toThrow(EvalError);
    expect(() => evaluateExpr({ k: 'unary', op: '~', operand: lit(1) }, {})).toThrow(EvalError);
    expect(() => evaluateExpr({ k: 'obj', entries: [['__proto__', lit(1)]] }, {})).toThrow(EvalError);
  });

  it('never relies on eval or Function (source scan)', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('../../src/core/eval.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\bnew Function\b|\beval\s*\(/);
  });
});

describe('evaluateComputed', () => {
  it('evaluates computed entries in order and lets later entries reference earlier ones', () => {
    const program = {
      kind: 'catalog' as const,
      root: 'n_1',
      nodes: [],
      computed: [
        { id: 'subtotal', expr: '$price * $qty' },
        { id: 'total', expr: 'subtotal + $shipping' },
      ],
    };
    const refs = evaluateComputed(program, { state: { $price: 10, $qty: 3, $shipping: 5 } });
    expect(refs.subtotal).toBe(30);
    expect(refs.total).toBe(35);
  });

  it('degrades invalid computed expressions to undefined instead of throwing', () => {
    const refs = evaluateComputed({ computed: [{ id: 'bad', expr: 'a +' }] }, {});
    expect(refs.bad).toBeUndefined();
  });

  it('compiles DSL expressions that read state and evaluates them in the view model', () => {
    const result = compileProgram('root = Stack([Text(total)])\n$price = 4\n$qty = 5\ntotal = $price * $qty');
    expect(result.ok).toBe(true);
    const computed = evaluateComputed(result.program!, { state: { $price: 4, $qty: 5 } });
    expect(computed).toEqual({});
    const expr = result.program!.nodes.find(node => node.type === 'Text')!.props.text as Expr;
    expect(evaluateExpr(expr, { state: { $price: 4, $qty: 5 } })).toBe(20);
  });
});
