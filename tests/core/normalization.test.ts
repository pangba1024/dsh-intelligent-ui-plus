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

describe('real-model shape normalization (G4)', () => {
  it('moves a tone value given as Text weight to tone', () => {
    const result = compileProgram('root = Stack([Text("Note", "caption", "muted")])');
    expect(result.ok).toBe(true);
    expect(result.normalized).toBe(true);
    const text = result.program?.nodes.find(node => node.type === 'Text');
    expect(text?.props).toMatchObject({ text: 'Note', variant: 'caption', tone: 'muted' });
    expect(text?.props.weight).toBeUndefined();
  });

  it('swaps Card(title, children) argument order', () => {
    const result = compileProgram('root = Card("Heading", [Text("Body")])');
    expect(result.ok).toBe(true);
    expect(result.normalized).toBe(true);
    const card = result.program?.nodes.find(node => node.type === 'Card');
    expect(card?.props.title).toBe('Heading');
    expect(card?.children).toHaveLength(1);
  });

  it('turns Choice option labels into Text nodes (DSL and JSON)', () => {
    const dsl = compileProgram('root = Stack([Choice(["Beach", "City"], { multiple: true, title: "Pick" })])');
    expect(dsl.ok).toBe(true);
    expect(dsl.normalized).toBe(true);
    expect(dsl.program?.nodes.filter(node => node.type === 'Text').map(node => node.props.text)).toEqual(['Beach', 'City']);
    expect(dsl.errors.some(err => err.code === 'DANGLING_REF')).toBe(false);

    const json = compileProgram({
      type: 'Stack',
      children: [{ type: 'Choice', props: { name: 'pick', options: [{ label: 'Beach' }, 'City'] } }],
    });
    expect(json.ok).toBe(true);
    expect(json.normalized).toBe(true);
    expect(json.program?.nodes.filter(node => node.type === 'Text').map(node => node.props.text)).toEqual(['Beach', 'City']);
  });

  it('turns plain string Tabs/Accordion content into Markdown nodes', () => {
    const result = compileProgram([
      'root = Stack([Tabs([{ label: "Day 1", content: "**Arrive** early" }])])',
      'root = Stack([Accordion([{ title: "Why", content: "Because it is simpler." }])])',
    ].join('\n'));
    expect(result.ok).toBe(true);
    expect(result.normalized).toBe(true);
    expect(result.program?.nodes.find(node => node.type === 'Markdown')?.props.content).toBe('Because it is simpler.');
  });

  it('normalizes Table columns, row arrays, title, defaultSort and misplaced dataRef', () => {
    const columns = compileProgram('root = Stack([Table({ columns: [{ key: "name", label: "Name" }, { key: "score", header: "Score" }], rows: [{ name: "A", score: 3 }, { name: "B", score: 5 }], title: "Scores", defaultSort: { key: "score", direction: "asc" } })])');
    expect(columns.ok).toBe(true);
    expect(columns.normalized).toBe(true);
    const table = columns.program?.nodes.find(node => node.type === 'Table');
    expect(table?.props.columns).toEqual(['name', 'score']);
    expect(table?.props.rows).toEqual([{ name: 'A', score: 3 }, { name: 'B', score: 5 }]);
    expect(table?.props.caption).toBe('Scores');
    expect(table?.props.sortable).toBeUndefined();

    const rows = compileProgram('root = Stack([Table(["Dim", "A"], [["Setup", "Low"], ["Cost", "High"]], "Inventory", true, true)])');
    expect(rows.ok).toBe(true);
    expect(rows.normalized).toBe(true);
    const normalized = rows.program?.nodes.find(node => node.type === 'Table');
    expect(normalized?.props.rows).toEqual([{ Dim: 'Setup', A: 'Low' }, { Dim: 'Cost', A: 'High' }]);
    expect(normalized?.props.caption).toBe('Inventory');
    expect(normalized?.props.filterable).toBe(true);
    expect(normalized?.props.sortable).toBe(true);
    expect(normalized?.props.dataRef).toBeUndefined();
  });

  it('moves a non-tool Chart dataRef title string to title and converts Chart.js data', () => {
    const positional = compileProgram('root = Stack([Chart("line", [{ month: "Jan", revenue: 1 }], "month", ["revenue"], "Monthly trend")])');
    expect(positional.ok).toBe(true);
    expect(positional.normalized).toBe(true);
    const chart = positional.program?.nodes.find(node => node.type === 'Chart');
    expect(chart?.props.title).toBe('Monthly trend');
    expect(chart?.props.dataRef).toBeUndefined();

    const chartjs = compileProgram('root = Stack([Chart({ type: "bar", data: { labels: ["a", "b"], datasets: [{ label: "hits", data: [1, 2] }] }, options: { title: "Hits" } })])');
    expect(chartjs.ok).toBe(true);
    expect(chartjs.normalized).toBe(true);
    const converted = chartjs.program?.nodes.find(node => node.type === 'Chart');
    expect(converted?.props).toMatchObject({ kind: 'bar', x: 'label', series: ['hits'], title: 'Hits' });
    expect(converted?.props.data).toEqual([{ label: 'a', hits: 1 }, { label: 'b', hits: 2 }]);
  });

  it('wraps a lone non-container root in Stack', () => {
    const dsl = compileProgram('root = Code("const x = 1;", "ts")');
    expect(dsl.ok).toBe(true);
    expect(dsl.normalized).toBe(true);
    expect(dsl.program?.nodes.find(node => node.type === 'Stack')).toBeTruthy();

    const json = compileProgram({ type: 'Code', props: { code: 'const x = 1;', language: 'ts' } });
    expect(json.ok).toBe(true);
    expect(json.program?.nodes.find(node => node.type === 'Stack')).toBeTruthy();
  });

  it('accepts triple-quoted strings and raw newlines inside strings', () => {
    const triple = 'root = Stack([Markdown("""Line "one"\n\n- two""")])';
    const tripleResult = compileProgram(triple);
    expect(tripleResult.ok).toBe(true);
    expect(tripleResult.program?.nodes.find(node => node.type === 'Markdown')?.props.content).toBe('Line "one"\n\n- two');

    const raw = 'root = Stack([Code("line1\nline2", "js")])';
    const rawResult = compileProgram(raw);
    expect(rawResult.ok).toBe(true);
    expect(rawResult.program?.nodes.find(node => node.type === 'Code')?.props.code).toBe('line1\nline2');
  });
});

describe('object key normalization (G4)', () => {
  it('quotes unquoted multi-word keys and bracket-quoted object keys', () => {
    const raw = compileProgram('root = Stack([Table(["Typical Use", "Status code"], [{ Typical Use: "cheap", Status code: "200" }])])');
    expect(raw.ok).toBe(true);
    const rawTable = raw.program?.nodes.find(node => node.type === 'Table');
    expect(rawTable?.props.rows).toEqual([{ 'Typical Use': 'cheap', 'Status code': '200' }]);

    const bracket = compileProgram('root = Stack([Table(["Status code", "Requests"], [{["Status code"]: "200 OK", Requests: "10"}])])');
    expect(bracket.ok).toBe(true);
    expect(bracket.program?.nodes.find(node => node.type === 'Table')?.props.rows).toEqual([{ 'Status code': '200 OK', Requests: '10' }]);
  });
});

describe('over-escaped quote normalization (G4)', () => {
  it('turns double-escaped quotes inside a string into escaped quotes', () => {
    const source = 'root = Stack([Code("return {\\\\"status\\\\": \\\\"ok\\\\"}", "js")])';
    const result = compileProgram(source);
    expect(result.ok).toBe(true);
    expect(result.program?.nodes.find(node => node.type === 'Code')?.props.code).toBe('return {"status": "ok"}');
  });

  it('keeps a string ending in a literal backslash intact', () => {
    const result = compileProgram('root = Stack([Text("path\\\\", "body")])');
    expect(result.ok).toBe(true);
    expect(result.program?.nodes.find(node => node.type === 'Text')?.props.text).toBe('path\\');
  });
});
