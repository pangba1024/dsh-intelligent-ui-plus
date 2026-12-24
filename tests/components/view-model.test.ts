import { describe, expect, it } from 'vitest';
import { compileProgram } from '../../src/core/index';
import { buildViewModel, defaultState, type ViewNode } from '../../src/components/view-model';
import { NATIVE_COMPONENTS } from '../../src/components/definitions';

function vm(dsl: string, input: Parameters<typeof buildViewModel>[1] = {}): ViewNode {
  const compiled = compileProgram(dsl, { dataRefs: 'any' });
  expect(compiled.ok, JSON.stringify(compiled.errors)).toBe(true);
  const { root, errors } = buildViewModel(compiled.program, input);
  expect(errors).toEqual([]);
  expect(root).not.toBeNull();
  return root!;
}

describe('view-model: 14 native components', () => {
  it('covers every native component type in the registry', () => {
    expect(NATIVE_COMPONENTS).toHaveLength(14);
  });

  it('resolves layout and text components', () => {
    const root = vm(`
root = Stack([grid, card, text, md, code], "vertical")
grid = Grid([g1, g2], 2)
g1 = Text("Left")
g2 = Text("Right")
card = Card([markdown], "Summary")
text = Text("Hello $var", "title")
md = Markdown("# Heading")
code = Code("const x = 1;", "ts", { title: "Snippet", lineNumbers: true })
markdown = Markdown("Body")
`);
    expect(root.type).toBe('Stack');
    expect(root.children.map(child => child.type)).toEqual(['Grid', 'Card', 'Text', 'Markdown', 'Code']);
    expect(root.children[0]!.children.map(child => child.props.text)).toEqual(['Left', 'Right']);
    expect(root.children[0]!.props.columns).toBe(2);
    expect(root.children[1]!.props.title).toBe('Summary');
    expect(root.children[1]!.children[0]!.type).toBe('Markdown');
    expect(root.children[2]!.props.variant).toBe('title');
    const code = root.children[4]!;
    expect(code.props.code).toBe('const x = 1;');
    expect(code.props.lineNumbers).toBe(true);
  });

  it('resolves Table and Chart with literal rows and dataRefs', () => {
    const data = [
      { metric: 'Users', value: 1200, target: 1000 },
      { metric: 'Revenue', value: 48200, target: 45000 },
    ];
    const root = vm(`
root = Stack([table, chart, refTable, refChart])
table = Table(["metric", "value", "target"], [{ metric: "Users", value: 1200, target: 1000 }, { metric: "Revenue", value: 48200, target: 45000 }], { caption: "Metrics" })
chart = Chart("bar", [{ month: "Jan", revenue: 12 }, { month: "Feb", revenue: 18 }], "month", ["revenue"])
refTable = Table(["metric", "value"], { dataRef: "tool:call_1" })
refChart = Chart("line", @Data("tool:call_2"), "month", ["revenue"], { title: "Trend" })
`, {
      dataRefs: new Map<string, unknown>([
        ['tool:call_1', { rows: data, columns: ['metric', 'value'] }],
        ['tool:call_2', { rows: [{ month: 'Jan', revenue: 5 }, { month: 'Feb', revenue: 9 }] }],
      ]),
    });
    const [table, chart, refTable, refChart] = root.children;
    expect(table!.props.rows).toEqual(data);
    expect(table!.props.caption).toBe('Metrics');
    expect(table!.props.filterable).toBe(true);
    expect(chart!.props.kind).toBe('bar');
    expect(chart!.props.data).toHaveLength(2);
    expect(refTable!.props.rows).toEqual(data);
    expect(refChart!.props.data).toEqual([{ month: 'Jan', revenue: 5 }, { month: 'Feb', revenue: 9 }]);
    expect(refChart!.props.title).toBe('Trend');
  });

  it('resolves Form fields with $state bindings and defaults', () => {
    const root = vm(`
root = Stack([form])
$name = "Ada"
$guests = 2
$updates = true
form = Form([{ name: "name", label: "Full name", type: "text", value: $name, required: true }, { name: "guests", label: "Guests", type: "number", value: $guests, min: 1, max: 6, step: 1 }, { name: "updates", label: "Updates", type: "checkbox", value: $updates }, { name: "ticket", label: "Ticket", type: "select", value: "standard", options: ["standard", "team"] }], "Submit")
`);
    const form = root.children[0]!;
    const fields = form.props.fields as Array<Record<string, unknown>>;
    expect(fields).toHaveLength(4);
    expect(fields[0]).toMatchObject({ name: 'name', stateName: '$name', value: 'Ada', required: true });
    expect(fields[1]).toMatchObject({ name: 'guests', stateName: '$guests', value: 2, min: 1, max: 6, step: 1 });
    expect(fields[2]).toMatchObject({ name: 'updates', stateName: '$updates', value: true });
    expect(fields[3]).toMatchObject({ name: 'ticket', options: ['standard', 'team'], value: 'standard' });
    expect(form.props.submitLabel).toBe('Submit');
  });

  it('resolves Button actions including expression values', () => {
    const root = vm(`
root = Stack([setButton, promptButton, linkButton])
$x = "a"
setButton = Button("Set", "primary", { type: "set", name: "$x", value: "b" })
promptButton = Button("Ask", "secondary", { type: "prompt", text: "Summarize this" })
linkButton = Button("Open", "ghost", { type: "link", url: "https://example.com/docs" })
`);
    expect(root.children[0]!.props.action).toEqual({ type: 'set', name: '$x', value: 'b' });
    expect(root.children[1]!.props.action).toEqual({ type: 'prompt', text: 'Summarize this' });
    expect(root.children[2]!.props.action).toEqual({ type: 'link', url: 'https://example.com/docs' });
  });

  it('resolves Choice option labels and multiple flag', () => {
    const root = vm(`
root = Stack([choice])
$plan = ""
choice = Choice([optA, optB], { title: "Plan", name: "$plan" })
optA = Text("Standard — $20")
optB = Text("Pro — $45")
`);
    const choice = root.children[0]!;
    expect(choice.props.title).toBe('Plan');
    expect(choice.props.name).toBe('$plan');
    expect(choice.props.multiple).toBe(false);
    expect(choice.props.options).toEqual([
      expect.objectContaining({ label: 'Standard — $20', value: 'Standard — $20' }),
      expect.objectContaining({ label: 'Pro — $45', value: 'Pro — $45' }),
    ]);
  });

  it('resolves Timeline items', () => {
    const root = vm(`
root = Stack([timeline])
timeline = Timeline([{ title: "Start", status: "done", time: "09:00" }, { title: "Finish", status: "pending" }])
`);
    const items = root.children[0]!.props.items as Array<Record<string, unknown>>;
    expect(items).toEqual([
      { title: 'Start', status: 'done', time: '09:00' },
      { title: 'Finish', status: 'pending' },
    ]);
  });

  it('resolves Tabs and Accordion nested content nodes', () => {
    const root = vm(`
root = Stack([tabs, acc])
tabs = Tabs([{ label: "One", content: tabBody }, { label: "Two", content: tabBody2 }])
tabBody = Text("Tab body")
tabBody2 = Markdown("Tab two")
acc = Accordion([{ title: "Section", content: accBody, defaultOpen: true }, { title: "Other", content: accBody2 }], false)
accBody = Markdown("Accordion body")
accBody2 = Text("Other body")
`);
    const tabs = root.children[0]!;
    const tabItems = tabs.props.tabs as Array<{ label: string; content: ViewNode }>;
    expect(tabItems.map(item => item.label)).toEqual(['One', 'Two']);
    expect(tabItems[0]!.content.type).toBe('Text');
    expect(tabItems[0]!.content.props.text).toBe('Tab body');
    expect(tabItems[1]!.content.type).toBe('Markdown');
    const acc = root.children[1]!;
    const accItems = acc.props.items as Array<{ title: string; content: ViewNode; defaultOpen: boolean }>;
    expect(acc.props.multiple).toBe(false);
    expect(accItems[0]!.defaultOpen).toBe(true);
    expect(accItems[0]!.content.props.content).toBe('Accordion body');
    expect(accItems[1]!.content.type).toBe('Text');
  });

  it('evaluates state-bound text and computed values', () => {
    const root = vm(`
root = Stack([label, totalText])
$price = 4
$qty = 5
total = $price * $qty
label = Text($price, "caption")
totalText = Text(total, "subtitle")
`, { state: { $price: 10, $qty: 3 } });
    expect(root.children[0]!.props.text).toBe(10);
    expect(root.children[1]!.props.text).toBe(30);
  });

  it('expands @Each dynamic children', () => {
    const root = vm(`
root = Stack([@Each([{a: "x"}, {a: "y"}], "r", @Text(r.a))])
`);
    expect(root.children.map(child => [child.type, child.props.text])).toEqual([
      ['Text', 'x'],
      ['Text', 'y'],
    ]);
  });

  it('degrades a node with an undefined expression safely', () => {
    const compiled = compileProgram('root = Stack([Text(missing)])');
    // `missing` is reported as a dangling ref by the validator; a JSON tree with
    // an unknown state ref (skipped registry check) still resolves without throwing.
    const program = {
      kind: 'catalog' as const,
      root: 'n_1',
      nodes: [
        { id: 'n_1', type: 'Stack', props: {}, children: ['n_2'] },
        { id: 'n_2', type: 'Text', props: { text: { k: 'state', name: '$missing' } as never } },
      ],
    };
    expect(compiled.ok).toBe(false);
    const { root } = buildViewModel(program, { state: {} });
    expect(root?.children[0]!.props.text).toBeUndefined();
  });

  it('defaultState extracts $var literals from compiled programs', () => {
    const compiled = compileProgram('root = Stack([Text("x")])\n$name = "Ada"\n$count = 2');
    expect(defaultState(compiled.program)).toEqual({ $name: 'Ada', $count: 2 });
    expect(defaultState(null)).toEqual({});
  });

  it('renders the M0 fixture pages into view models', async () => {
    const { readFile } = await import('node:fs/promises');
    for (const file of ['dashboard.iui', 'explain-diagram.iui', 'form.iui', 'itinerary.iui']) {
      const source = await readFile(new URL(`../fixtures/m0/pages/${file}`, import.meta.url), 'utf8');
      const compiled = compileProgram(source, { dataRefs: 'any' });
      expect(compiled.ok, JSON.stringify(compiled.errors)).toBe(true);
      const result = buildViewModel(compiled.program, { state: defaultState(compiled.program) });
      expect(result.errors).toEqual([]);
      expect(result.root?.type).toBe('Stack');
    }
  });
});
