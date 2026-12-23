import { describe, expect, it } from 'vitest';
import { compileWidgetProgram } from '../../src/core/widget';
import { LIMITS } from '../../src/core/limits';
import { digestOf } from '../../src/core/canonical';

const VALID = {
  title: 'Damped oscillation',
  initialHeight: 360,
  placeholderMessages: ['Building scene…', 'Compiling shaders…'],
  css: '.wrap{height:100%}',
  html: '<div class="wrap"><canvas id="scene" width="320" height="180"></canvas></div>',
  jsFunctions: 'function init() { const c = document.getElementById("scene"); }',
  jsExpressions: ['init()'],
};

const codes = (input: unknown, options?: Parameters<typeof compileWidgetProgram>[1]) =>
  compileWidgetProgram(input, options).errors.map(error => error.code);

describe('compileWidgetProgram', () => {
  it('accepts valid widget fields and returns a deterministic program/digest', () => {
    const result = compileWidgetProgram(VALID);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.program).toEqual({ kind: 'widget', fields: VALID });
    expect(result.digest).toBe(digestOf(result.program));
    expect(result.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.bytes).toBe(new TextEncoder().encode(JSON.stringify(result.program)).length);
    expect(result.normalized).toBe(false);
    expect(compileWidgetProgram(VALID).digest).toBe(result.digest);
  });

  it('accepts the minimal required fields and omits absent optional ones', () => {
    const result = compileWidgetProgram({ title: 'Minimal', css: '', html: '<p>hi</p>' });
    expect(result.ok).toBe(true);
    expect(result.program).toEqual({ kind: 'widget', fields: { title: 'Minimal', css: '', html: '<p>hi</p>' } });
    expect(Object.keys(result.program!.fields)).toEqual(['title', 'css', 'html']);
    // Field order follows the streaming contract even when input keys are reordered.
    const reordered = compileWidgetProgram({ html: VALID.html, css: VALID.css, title: VALID.title, jsExpressions: VALID.jsExpressions, jsFunctions: VALID.jsFunctions, placeholderMessages: VALID.placeholderMessages, initialHeight: VALID.initialHeight });
    expect(Object.keys(reordered.program!.fields)).toEqual(Object.keys(VALID));
    expect(reordered.digest).toBe(compileWidgetProgram(VALID).digest);
  });

  it.each([
    ['null', null],
    ['array', []],
    ['string', 'fields'],
    ['number', 5],
  ])('rejects non-object input %s', (_name, input) => {
    const result = compileWidgetProgram(input);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatchObject({ code: 'INVALID_INPUT', path: 'fields' });
  });

  it('rejects unknown fields', () => {
    const result = compileWidgetProgram({ ...VALID, displayModes: ['inline'] });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({
      code: 'UNKNOWN_PROP', path: 'displayModes',
    })]);
  });

  it.each([
    ['title', MISSING_OR_TYPE('MISSING_PROP', 'title')],
    ['css', MISSING_OR_TYPE('MISSING_PROP', 'css')],
    ['html', MISSING_OR_TYPE('MISSING_PROP', 'html')],
  ] as const)('requires %s', (key, expected) => {
    const { [key]: _removed, ...rest } = VALID;
    const result = compileWidgetProgram(rest);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining(expected)]);
  });

  it.each([
    ['title empty', { ...VALID, title: '' }, 'TYPE_MISMATCH', 'title'],
    ['title number', { ...VALID, title: 1 }, 'TYPE_MISMATCH', 'title'],
    ['css number', { ...VALID, css: 1 }, 'TYPE_MISMATCH', 'css'],
    ['html number', { ...VALID, html: 1 }, 'TYPE_MISMATCH', 'html'],
    ['html empty', { ...VALID, html: '' }, 'TYPE_MISMATCH', 'html'],
    ['initialHeight zero', { ...VALID, initialHeight: 0 }, 'TYPE_MISMATCH', 'initialHeight'],
    ['initialHeight negative', { ...VALID, initialHeight: -1 }, 'TYPE_MISMATCH', 'initialHeight'],
    ['initialHeight string', { ...VALID, initialHeight: '360' }, 'TYPE_MISMATCH', 'initialHeight'],
    ['initialHeight NaN', { ...VALID, initialHeight: Number.NaN }, 'TYPE_MISMATCH', 'initialHeight'],
    ['initialHeight Infinity', { ...VALID, initialHeight: Number.POSITIVE_INFINITY }, 'TYPE_MISMATCH', 'initialHeight'],
    ['placeholderMessages non-array', { ...VALID, placeholderMessages: 'Building' }, 'TYPE_MISMATCH', 'placeholderMessages'],
    ['placeholderMessages item', { ...VALID, placeholderMessages: ['ok', 2] }, 'TYPE_MISMATCH', 'placeholderMessages.1'],
    ['jsFunctions non-string', { ...VALID, jsFunctions: [] }, 'TYPE_MISMATCH', 'jsFunctions'],
    ['jsExpressions non-array', { ...VALID, jsExpressions: 'init()' }, 'TYPE_MISMATCH', 'jsExpressions'],
    ['jsExpressions empty item', { ...VALID, jsExpressions: ['init()', ''] }, 'TYPE_MISMATCH', 'jsExpressions.1'],
    ['jsExpressions item type', { ...VALID, jsExpressions: [1] }, 'TYPE_MISMATCH', 'jsExpressions.0'],
  ])('rejects %s', (_name, input, code, path) => {
    const result = compileWidgetProgram(input);
    expect(result.ok).toBe(false);
    expect(result.program).toBeUndefined();
    expect(result.errors.some(error => error.code === code && error.path === path)).toBe(true);
  });

  it.each([
    ['script tag', '<div><script>alert(1)</script></div>'],
    ['uppercase script', '<DIV><SCRIPT src="https://cdn.test/x.js"></SCRIPT></DIV>'],
    ['spaced script', '<div>< script>alert(1)</script></div>'],
    ['javascript url', '<a href="javascript:alert(1)">x</a>'],
    ['inline onclick', '<button onclick="alert(1)">x</button>'],
    ['inline onload', '<img src="x" onload="alert(1)">'],
    ['inline pointer handler', '<canvas onpointerdown="run()"></canvas>'],
  ])('rejects unsafe html: %s', (_name, html) => {
    const result = compileWidgetProgram({ ...VALID, html });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({
      code: 'EXPR_UNSAFE', path: 'html',
    })]);
  });

  it('rejects payloads over the byte budget', () => {
    const big = { ...VALID, css: 'x'.repeat(LIMITS.maxWidgetBytes) };
    const result = compileWidgetProgram(big);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({
      code: 'LIMIT_EXCEEDED', path: 'program',
    })]);
    expect(result.bytes).toBeGreaterThan(LIMITS.maxWidgetBytes);
    const custom = compileWidgetProgram(VALID, { maxBytes: 10 });
    expect(custom.ok).toBe(false);
    expect(custom.errors[0]).toMatchObject({ code: 'LIMIT_EXCEEDED', path: 'program' });
  });
});

function MISSING_OR_TYPE(code: string, path: string) {
  return { code, path };
}
