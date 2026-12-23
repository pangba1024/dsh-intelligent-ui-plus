import { describe, expect, it } from 'vitest';
import { compileProgram } from '../../src/core';
import { NATIVE_COMPONENTS } from '../../src/components/definitions';
import { ALLOWED_FUNCTIONS, catalogDoc, signatureOf } from '../../src/core/registry';
import type { ProfileName } from '../../src/core/registry-types';

const ALL_COMPONENT_NAMES = NATIVE_COMPONENTS.map(spec => spec.name);

/** Minimal valid usage of each of the 14 native components. */
const PER_COMPONENT: Readonly<Record<string, string>> = {
  Stack: 'root = Stack([Text("body")], "vertical")',
  Grid: 'root = Grid([Text("cell")], 2)',
  Card: 'root = Stack([Card([Text("inside")], "Title")])',
  Text: 'root = Stack([Text("Hello", "title")])',
  Markdown: 'root = Stack([Markdown("**bold**")])',
  Code: 'root = Stack([Code("const x = 1;", "ts")])',
  Table: 'root = Stack([Table(["metric", "value"], [{ metric: "Users", value: 1200 }])])',
  Chart: 'root = Stack([Chart("bar", [{ month: "Jan", amount: 12 }], "month", ["amount"])])',
  Form: 'root = Stack([Form([{ name: "answer", label: "Answer", type: "text", value: $answer }], "Submit")])\n$answer = ""',
  Button: 'root = Stack([Button("Open", "primary", { type: "link", url: "https://example.com" })])',
  Choice: 'root = Stack([Choice([optA, optB], { title: "Pick", name: "$pick" })])\n$pick = ""\noptA = Text("Option A")\noptB = Text("Option B")',
  Timeline: 'root = Stack([Timeline([{ title: "Start", description: "Kick off", status: "done" }, { title: "Finish", status: "pending" }])])',
  Tabs: 'root = Stack([Tabs([{ label: "One", content: tabBody }])])\ntabBody = Text("Tab body")',
  Accordion: 'root = Stack([Accordion([{ title: "Section", content: accBody, defaultOpen: true }])])\naccBody = Markdown("Accordion body")',
};

const ALL_COMPONENTS_DSL = `root = Stack([dashHead, grid, card, markdown, code, table, chart, form, action, choice, timeline, tabs, accordion])
$answer = ""
$pick = ""
dashHead = Text("Dashboard", "title")
grid = Grid([g1, g2], 2)
g1 = Card([Text("Users: 1,200", "caption")], "Users")
g2 = Card([Text("Revenue: 3,400", "caption")], "Revenue")
card = Card([Text("Summary", "subtitle")], "Overview")
markdown = Markdown("### Details\\nBody text")
code = Code("const x = 1;", "ts")
table = Table(["metric", "value"], [{ metric: "Users", value: 1200 }])
chart = Chart("bar", [{ month: "Jan", amount: 12 }], "month", ["amount"])
form = Form([{ name: "answer", label: "Answer", type: "text", value: $answer }], "Submit")
action = Button("Refresh", "primary", { type: "set", name: "$answer", value: "ok" })
choice = Choice([optA, optB], { title: "Pick", name: "$pick" })
optA = Text("Option A")
optB = Text("Option B")
timeline = Timeline([{ title: "Start", status: "done" }, { title: "Finish", status: "pending" }])
tabs = Tabs([{ label: "One", content: tabBody }, { label: "Two", content: tabBody2 }])
tabBody = Text("Tab body")
tabBody2 = Markdown("Tab two")
accordion = Accordion([{ title: "Section", content: accBody, defaultOpen: true }])
accBody = Markdown("Accordion body")`;

const ALL_COMPONENTS_JSON = {
  state: { $answer: '', $pick: '' },
  root: 'root',
  nodes: {
    root: { type: 'Stack', children: ['dashHead', 'grid', 'card', 'markdown', 'code', 'table', 'chart', 'form', 'action', 'choice', 'timeline', 'tabs', 'accordion'] },
    dashHead: { type: 'Text', props: { text: 'Dashboard', variant: 'title' } },
    grid: { type: 'Grid', props: { columns: 2 }, children: ['g1', 'g2'] },
    g1: { type: 'Card', props: { title: 'Users' }, children: [{ type: 'Text', props: { text: 'Users: 1,200', variant: 'caption' } }] },
    g2: { type: 'Card', props: { title: 'Revenue' }, children: [{ type: 'Text', props: { text: 'Revenue: 3,400', variant: 'caption' } }] },
    card: { type: 'Card', props: { title: 'Overview' }, children: [{ type: 'Text', props: { text: 'Summary', variant: 'subtitle' } }] },
    markdown: { type: 'Markdown', props: { content: '### Details\nBody text' } },
    code: { type: 'Code', props: { code: 'const x = 1;', language: 'ts' } },
    table: { type: 'Table', props: { columns: ['metric', 'value'], rows: [{ metric: 'Users', value: 1200 }] } },
    chart: { type: 'Chart', props: { kind: 'bar', data: [{ month: 'Jan', amount: 12 }], x: 'month', series: ['amount'] } },
    form: { type: 'Form', props: { fields: [{ name: 'answer', label: 'Answer', type: 'text', value: { k: 'state', name: '$answer' } }], submitLabel: 'Submit' } },
    action: { type: 'Button', props: { label: 'Refresh', variant: 'primary', action: { type: 'set', name: '$answer', value: 'ok' } } },
    choice: { type: 'Choice', props: { options: ['optA', 'optB'], title: 'Pick', name: '$pick' } },
    optA: { type: 'Text', props: { text: 'Option A' } },
    optB: { type: 'Text', props: { text: 'Option B' } },
    timeline: { type: 'Timeline', props: { items: [{ title: 'Start', status: 'done' }, { title: 'Finish', status: 'pending' }] } },
    tabs: { type: 'Tabs', props: { tabs: [{ label: 'One', content: 'tabBody' }, { label: 'Two', content: { type: 'Markdown', props: { content: 'Tab two' } } }] } },
    tabBody: { type: 'Text', props: { text: 'Tab body' } },
    accordion: { type: 'Accordion', props: { items: [{ title: 'Section', content: 'accBody', defaultOpen: true }] } },
    accBody: { type: 'Markdown', props: { content: 'Accordion body' } },
  },
};

describe('14-component fixtures', () => {
  it('has a fixture for every native component', () => {
    expect(Object.keys(PER_COMPONENT).sort()).toEqual([...ALL_COMPONENT_NAMES].sort());
  });

  it('snapshots every per-component fixture', () => {
    const snapshot: Record<string, unknown> = {};
    for (const name of ALL_COMPONENT_NAMES) {
      const result = compileProgram(PER_COMPONENT[name]!, { dataRefs: 'any' });
      snapshot[name] = { ok: result.ok, errors: result.errors, warnings: result.warnings, program: result.program };
    }
    expect(snapshot).toMatchSnapshot();
  });

  it('snapshots the combined DSL fixture using all 14 components', () => {
    const result = compileProgram(ALL_COMPONENTS_DSL, { dataRefs: 'any' });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    const types = new Set(result.program?.nodes.map(node => node.type));
    for (const name of ALL_COMPONENT_NAMES) expect(types.has(name)).toBe(true);
    expect(result.program).toMatchSnapshot();
  });

  it('snapshots the named JSON fixture using all 14 components', () => {
    const result = compileProgram(ALL_COMPONENTS_JSON, { dataRefs: 'any' });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    const types = new Set(result.program?.nodes.map(node => node.type));
    for (const name of ALL_COMPONENT_NAMES) expect(types.has(name)).toBe(true);
    expect(result.program).toMatchSnapshot();
  });

  it('is deterministic across repeated compilations', () => {
    const first = compileProgram(ALL_COMPONENTS_DSL);
    const second = compileProgram(ALL_COMPONENTS_DSL);
    expect(first.ok).toBe(true);
    expect(first.digest).toBe(second.digest);
    expect(JSON.stringify(first.program)).toBe(JSON.stringify(second.program));
  });
});

describe('component registry catalog docs', () => {
  it('generates ≤8 signatures per profile and refuses to inject full', () => {
    expect(NATIVE_COMPONENTS).toHaveLength(14);
    expect(() => catalogDoc('full')).toThrow(/max 8/);
    for (const profile of ['explain', 'data', 'form', 'code'] as const) {
      const doc = catalogDoc(profile);
      expect(doc.components.length).toBeGreaterThan(0);
      expect(doc.components.length).toBeLessThanOrEqual(8);
      expect(doc.signatures).toHaveLength(doc.components.length);
      expect(doc.catalogId).toBe(`iui-plus/${profile}/v1`);
      expect(doc.text.startsWith(`Catalog: iui-plus/${profile}/v1`)).toBe(true);
      expect(doc.text).toContain('Example:');
      for (const spec of doc.components) {
        expect(doc.signatures).toContain(signatureOf(spec as never));
      }
    }
  });

  it('requires enableWidget for the widget profile docs', () => {
    expect(() => catalogDoc('widget')).toThrow(/widget profile/);
    const doc = catalogDoc('widget', { enableWidget: true });
    expect(doc.components.map(spec => spec.name)).toEqual(['Stack', 'Card', 'Text']);
  });

  it('lists Data and Each in the allowed functions', () => {
    expect(ALLOWED_FUNCTIONS).toContain('Data');
    expect(ALLOWED_FUNCTIONS).toContain('Each');
  });

  it('every profile document contains only components declared for that profile', () => {
    const profiles: ProfileName[] = ['explain', 'data', 'form', 'code'];
    for (const profile of profiles) {
      const doc = catalogDoc(profile);
      for (const spec of doc.components) expect(spec.profiles).toContain(profile);
    }
    const widget = catalogDoc('widget', { enableWidget: true });
    for (const spec of widget.components) expect(spec.profiles).toContain('widget');
  });
});
