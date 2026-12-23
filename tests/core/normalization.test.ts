import { describe, expect, it } from 'vitest';
import { compileProgram } from '../../src/core';

describe('loose normalization (design 6.4)', () => {
  it('moves top-level JSON props into props with a warning', () => {
    const result = compileProgram({ type: 'Stack', children: [{ type: 'Text', text: 'hello', variant: 'title' }] });
    expect(result.ok).toBe(true);
    expect(result.normalized).toBe(true);
    const text = result.program?.nodes.find(node => node.type === 'Text');
    expect(text?.props).toMatchObject({ text: 'hello', variant: 'title' });
    expect(result.warnings.some(warn => /moved top-level prop/.test(warn.message))).toBe(true);
  });

  it('converts lossless numeric strings when the schema requires a number', () => {
    const json = compileProgram({ type: 'Grid', props: { columns: '2' }, children: [{ type: 'Text', props: { text: 'a' } }] });
    expect(json.ok).toBe(true);
    expect(json.normalized).toBe(true);
    expect(json.program?.nodes.find(node => node.type === 'Grid')?.props.columns).toBe(2);
    expect(json.warnings.some(warn => /numeric string "2" to 2/.test(warn.message))).toBe(true);

    const dsl = compileProgram('root = Stack([Grid([Text("a")], "2")])');
    expect(dsl.ok).toBe(true);
    expect(dsl.normalized).toBe(true);
    expect(dsl.program?.nodes.find(node => node.type === 'Grid')?.props.columns).toBe(2);
  });

  it('does not coerce strings that would lose information or belong to a string prop', () => {
    const leadingZero = compileProgram({ type: 'Grid', props: { columns: '02' }, children: [{ type: 'Text', props: { text: 'a' } }] });
    expect(leadingZero.ok).toBe(false);
    expect(leadingZero.normalized).toBe(false);
    expect(leadingZero.errors.some(err => err.code === 'TYPE_MISMATCH')).toBe(true);

    const decimal = compileProgram({ type: 'Grid', props: { columns: '2.5' }, children: [{ type: 'Text', props: { text: 'a' } }] });
    expect(decimal.ok).toBe(false);
    expect(decimal.normalized).toBe(false);

    const text = compileProgram({ type: 'Stack', children: [{ type: 'Text', props: { text: '42' } }] });
    expect(text.ok).toBe(true);
    expect(text.normalized).toBe(false);
    expect(text.program?.nodes.find(node => node.type === 'Text')?.props.text).toBe('42');
  });

  it('normalizes number/slider Form field values from numeric strings', () => {
    const result = compileProgram({
      type: 'Stack',
      children: [{
        type: 'Form',
        props: {
          fields: [
            { name: 'count', type: 'number', value: '12' },
            { name: 'level', type: 'slider', value: '3' },
          ],
        },
      }],
    });
    expect(result.ok).toBe(true);
    expect(result.normalized).toBe(true);
    const fields = result.program?.nodes.find(node => node.type === 'Form')?.props.fields as { value: unknown }[];
    expect(fields.map(field => field.value)).toEqual([12, 3]);
  });

  it('normalizes YYYY/MM/DD dates only on date fields', () => {
    const result = compileProgram({
      type: 'Stack',
      children: [{
        type: 'Form',
        props: {
          fields: [
            { name: 'day', type: 'date', value: '2026/12/23' },
            { name: 'note', type: 'text', value: '2026/12/23' },
            { name: 'bad', type: 'date', value: '2026/02/31' },
          ],
        },
      }],
    });
    expect(result.ok).toBe(true);
    expect(result.normalized).toBe(true);
    const fields = result.program?.nodes.find(node => node.type === 'Form')?.props.fields as { value: unknown }[];
    expect(fields.map(field => field.value)).toEqual(['2026-12-23', '2026/12/23', '2026/02/31']);
    expect(result.warnings.some(warn => /date "2026\/12\/23" to "2026-12-23"/.test(warn.message))).toBe(true);

    const dsl = compileProgram('root = Stack([Form([{ name: "day", type: "date", value: "2026/12/23" }])])');
    expect(dsl.ok).toBe(true);
    expect(dsl.normalized).toBe(true);
    const dslFields = dsl.program?.nodes.find(node => node.type === 'Form')?.props.fields as { value: unknown }[];
    expect(dslFields[0]?.value).toBe('2026-12-23');
  });

  it('turns component type-name children into generated nodes', () => {
    const result = compileProgram({ type: 'Stack', children: ['Text'] });
    expect(result.normalized).toBe(true);
    expect(result.warnings.some(warn => /component type name "Text" to a node/.test(warn.message))).toBe(true);
    expect(result.program?.nodes.map(node => node.type)).toEqual(['Stack', 'Text']);
    // The generated Text node still lacks its required prop.
    expect(result.ok).toBe(false);
    expect(result.errors.some(err => err.code === 'MISSING_PROP')).toBe(true);
    expect(result.errors.some(err => err.code === 'DANGLING_REF')).toBe(false);
  });

  it('keeps unknown child strings as dangling references', () => {
    const result = compileProgram({ type: 'Stack', children: ['notAComponent'] });
    expect(result.normalized).toBe(false);
    expect(result.errors.some(err => err.code === 'DANGLING_REF')).toBe(true);
  });

  it('reports normalized=false for clean input', () => {
    const result = compileProgram({ type: 'Stack', children: [{ type: 'Text', props: { text: 'clean' } }] });
    expect(result.ok).toBe(true);
    expect(result.normalized).toBe(false);
    expect(result.warnings).toEqual([]);
  });
});
