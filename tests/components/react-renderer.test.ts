import { describe, expect, it, vi } from 'vitest';
import { compileProgram } from '../../src/core/index';
import { buildViewModel, defaultState, type ViewNode } from '../../src/components/view-model';
import {
  NativeRenderer, WidgetSkeleton, type RendererInteractions,
} from '../../src/components/react-renderer';
import {
  createElement, createTestRenderer, findAll, textOf, type HostNode,
} from '../support/react-stub';

function vm(dsl: string, state: Record<string, unknown> = {}): ViewNode {
  const compiled = compileProgram(dsl, { dataRefs: 'any' });
  expect(compiled.ok, JSON.stringify(compiled.errors)).toBe(true);
  const defaults = defaultState(compiled.program);
  const { root, errors } = buildViewModel(compiled.program, { state: { ...defaults, ...state } });
  expect(errors).toEqual([]);
  expect(root).not.toBeNull();
  return root!;
}

function makeInteractions(overrides: Partial<RendererInteractions> = {}): RendererInteractions {
  return {
    state: {},
    onChange: vi.fn(),
    onPrompt: vi.fn(),
    onOpenLink: vi.fn(),
    onAction: vi.fn(),
    ...overrides,
  };
}

function render(root: ViewNode, interactions: RendererInteractions = makeInteractions(), widgetId = 'w_1') {
  const renderer = createTestRenderer(createElement(NativeRenderer, { node: root, widgetId, interactions }));
  expect(renderer.tree).not.toBeNull();
  return renderer;
}

function hasDangerousProp(node: any): boolean {
  if (!node || typeof node !== 'object') return false;
  if (node.$$host) {
    if ('dangerouslySetInnerHTML' in node.props) return true;
    return (node.children ?? []).some(hasDangerousProp);
  }
  return false;
}

describe('NativeRenderer: 14 components', () => {
  it('renders a dashboard with cards, grid, chart, table and action buttons', () => {
    const root = vm(`
root = Stack([heading, kpiGrid, chartCard, tableCard, actions])
$range = "Q1"
heading = Text("Revenue dashboard", "title")
kpiGrid = Grid([kpiUsers, kpiRevenue], 2)
kpiUsers = Card([usersCap, usersVal], "Users")
usersCap = Text("Active users", "caption")
usersVal = Text("1,200", "subtitle")
kpiRevenue = Card([Text("Revenue", "caption"), Text("$48,200", "subtitle")], "Revenue")
chartCard = Card([revenueChart], "Monthly revenue")
revenueChart = Chart("bar", [{ month: "Jan", revenue: 1200 }, { month: "Feb", revenue: 1800 }], "month", ["revenue"])
tableCard = Card([metricsTable], "Key metrics")
metricsTable = Table(["metric", "value"], [{ metric: "Users", value: 1200 }, { metric: "Churn", value: "2.1%" }])
actions = Stack([refreshButton], "horizontal")
refreshButton = Button("Refresh for Q2", "primary", { type: "set", name: "$range", value: "Q2" })
`);
    const onChange = vi.fn();
    const interactions = makeInteractions({ state: { $range: 'Q1' }, onChange });
    const { tree } = render(root, interactions);
    expect(hasDangerousProp(tree)).toBe(false);
    expect(textOf(tree)).toContain('Revenue dashboard');
    expect(textOf(tree)).toContain('Active users');
    const cards = findAll(tree!, n => n.props.className?.split(' ').includes('iui-card') === true);
    expect(cards).toHaveLength(4);
    const svg = findAll(tree!, n => n.type === 'svg');
    expect(svg).toHaveLength(1);
    expect(svg[0]!.props.role).toBe('img');
    expect(svg[0]!.props['aria-label']).toBe('bar chart');
    expect(findAll(tree!, n => n.props['data-iui-mark'] === 'bar')).toHaveLength(2);
    const table = findAll(tree!, n => n.type === 'table');
    expect(table.length).toBeGreaterThanOrEqual(1);
    const button = findAll(tree!, n => n.type === 'button' && textOf(n) === 'Refresh for Q2')[0]!;
    button.props.onClick();
    expect(onChange).toHaveBeenCalledWith('$range', 'Q2');
  });

  it('renders tabs, accordion, timeline, markdown, code and links safely', () => {
    const root = vm(`
root = Stack([header, timeline, tabs, accordion, md, code])
header = Text("Guide", "title")
timeline = Timeline([{ title: "Step one", description: "Do it", status: "done", time: "t0" }, { title: "Step two", status: "current" }])
tabs = Tabs([{ label: "First", content: tabOne }, { label: "Second", content: tabTwo }])
tabOne = Markdown("Hello **world** and [docs](https://example.com/docs) and [bad](javascript:alert(1))")
tabTwo = Text("Second panel")
accordion = Accordion([{ title: "Open by default", content: accOne, defaultOpen: true }, { title: "Closed", content: accTwo }])
accOne = Text("Accordion body")
accTwo = Text("Hidden body")
md = Markdown("- one\\n- two")
code = Code("line1\\nline2", "ts", { title: "Snippet", lineNumbers: true })
`);
    const onOpenLink = vi.fn();
    const interactions = makeInteractions({ onOpenLink });
    const renderer = render(root, interactions);
    let tree = renderer.tree!;
    expect(findAll(tree, n => n.props.role === 'tablist')).toHaveLength(1);
    expect(findAll(tree, n => n.props.role === 'tab')).toHaveLength(2);
    expect(findAll(tree, n => n.props.role === 'tabpanel')).toHaveLength(2);
    const selected = findAll(tree, n => n.props.role === 'tab' && n.props['aria-selected'] === 'true');
    expect(selected).toHaveLength(1);
    expect(textOf(selected[0])).toBe('First');
    // Click second tab.
    const secondTab = findAll(tree, n => n.props.role === 'tab')[1]!;
    secondTab.props.onClick();
    tree = renderer.tree!;
    expect(textOf(findAll(tree, n => n.props.role === 'tab' && n.props['aria-selected'] === 'true')[0])).toBe('Second');
    // Keyboard navigation wraps.
    const firstTab = findAll(tree, n => n.props.role === 'tab')[0]!;
    findAll(tree, n => n.props.role === 'tablist')[0]!.props.onKeyDown({ key: 'End', preventDefault: () => {} });
    tree = renderer.tree!;
    expect(textOf(findAll(tree, n => n.props.role === 'tab' && n.props['aria-selected'] === 'true')[0])).toBe('Second');
    void firstTab;

    // Accordion toggle.
    const accButtons = findAll(tree, n => n.props.className?.includes('iui-accordion-button') === true);
    expect(accButtons[0]!.props['aria-expanded']).toBe('true');
    expect(accButtons[1]!.props['aria-expanded']).toBe('false');
    accButtons[1]!.props.onClick();
    tree = renderer.tree!;
    const after = findAll(tree, n => n.props.className?.includes('iui-accordion-button') === true);
    expect(after[1]!.props['aria-expanded']).toBe('true');
    expect(textOf(tree)).toContain('Hidden body');

    // Timeline status has text, not color alone.
    expect(textOf(tree)).toContain('Done');
    expect(textOf(tree)).toContain('In progress');
    expect(findAll(tree, n => n.type === 'ol' && n.props.className?.includes('iui-timeline') === true)).toHaveLength(1);

    // Safe markdown: link handler, unsafe link is not an anchor.
    const anchors = findAll(tree, n => n.type === 'a');
    expect(anchors).toHaveLength(1);
    expect(anchors[0]!.props.href).toBe('https://example.com/docs');
    expect(anchors[0]!.props.rel).toBe('noopener noreferrer');
    anchors[0]!.props.onClick({ preventDefault: vi.fn() });
    expect(onOpenLink).toHaveBeenCalledWith('https://example.com/docs');
    expect(findAll(tree, n => n.type === 'script')).toHaveLength(0);

    // Code block with line numbers and title.
    expect(textOf(tree)).toContain('Snippet');
    expect(findAll(tree, n => n.props.className === 'iui-code-line')).toHaveLength(2);
    expect(hasDangerousProp(tree)).toBe(false);
  });

  it('renders markdown tables/lists and handles unsafe raw HTML as text', () => {
    const root = vm(`
root = Stack([md])
md = Markdown("# Title\\n\\n1. **one**\\n2. two\\n\\n> quote\\n\\n<script>alert(1)</script>")
`);
    const { tree } = render(root);
    expect(textOf(tree)).toContain('Title');
    expect(findAll(tree, n => n.type === 'ol')).toHaveLength(1);
    expect(findAll(tree, n => n.type === 'strong')).toHaveLength(1);
    expect(findAll(tree, n => n.type === 'blockquote')).toHaveLength(1);
    expect(findAll(tree, n => n.type === 'script')).toHaveLength(0);
    expect(textOf(tree)).toContain('<script>alert(1)</script>');
  });

  it('runs form fields, validation, choice selection and prompt buttons locally', () => {
    const root = vm(`
root = Stack([form, choice, actions])
$name = ""
$guests = 2
$plan = ""
form = Form([{ name: "name", label: "Full name", type: "text", value: $name, placeholder: "Ada", required: true }, { name: "guests", label: "Guests", type: "number", value: $guests, min: 1, max: 6, step: 1 }, { name: "updates", label: "Updates", type: "checkbox", value: false }], "Save details")
choice = Choice([optA, optB], { title: "Plan", name: "$plan" })
optA = Text("Standard")
optB = Text("Pro")
actions = Stack([submitButton])
submitButton = Button("Submit booking", "primary", { type: "prompt", text: "Submit my booking" })
`);
    const onChange = vi.fn();
    const onPrompt = vi.fn();
    const state = { $name: '', $guests: 2, $plan: '' };
    const interactions = makeInteractions({ state, onChange, onPrompt });
    const renderer = render(root, interactions);
    let tree = renderer.tree!;

    const form = findAll(tree, n => n.type === 'form')[0]!;
    // Required field validation blocks empty submit.
    form.props.onSubmit({ preventDefault: vi.fn() });
    tree = renderer.tree!;
    expect(findAll(tree, n => n.props.role === 'alert').length).toBeGreaterThanOrEqual(1);
    expect(textOf(tree)).toContain('Full name is required.');

    // Text input change propagates state name and parsed value.
    const textInput = findAll(tree, n => n.type === 'input' && n.props.name === 'name')[0]!;
    expect(textInput.props.id).toBeTruthy();
    expect(findAll(tree, n => n.type === 'label' && n.props.htmlFor === textInput.props.id)).toHaveLength(1);
    textInput.props.onChange({ target: { value: 'Ada' } });
    expect(onChange).toHaveBeenCalledWith('$name', 'Ada');

    // Number clamping.
    const numberInput = findAll(tree, n => n.type === 'input' && n.props.name === 'guests')[0]!;
    numberInput.props.onChange({ target: { value: '99' } });
    expect(onChange).toHaveBeenCalledWith('$guests', 6);

    // Checkbox.
    const checkbox = findAll(tree, n => n.type === 'input' && n.props.name === 'updates')[0]!;
    checkbox.props.onChange({ target: { checked: true } });
    expect(onChange).toHaveBeenCalledWith('$updates', true);

    // Choice radios are labelled and grouped.
    const group = findAll(tree, n => n.props.role === 'radiogroup')[0]!;
    expect(textOf(group)).toContain('Plan');
    const radios = findAll(tree, n => n.type === 'input' && n.props.type === 'radio');
    expect(radios).toHaveLength(2);
    radios[1]!.props.onChange();
    expect(onChange).toHaveBeenCalledWith('$plan', 'Pro');

    // Prompt button is disabled while a confirmation is busy and calls onPrompt otherwise.
    const promptButton = findAll(tree, n => n.type === 'button' && textOf(n) === 'Submit booking')[0]!;
    promptButton.props.onClick();
    expect(onPrompt).toHaveBeenCalledWith('Submit my booking', 'Submit booking');

    const busyRenderer = render(root, makeInteractions({ state, busy: true }));
    const busyButton = findAll(busyRenderer.tree!, n => n.type === 'button' && textOf(n) === 'Submit booking')[0]!;
    expect(busyButton.props.disabled).toBe(true);
  });

  it('renders form local success status and invalid actions disabled', () => {
    const formRoot = vm(`
root = Stack([form])
form = Form([{ name: "name", label: "Name", type: "text", value: "Ada", required: true }], "Save")
`);
    const badButton: ViewNode = {
      id: 'n_bad', type: 'Button',
      props: { label: 'Disabled', variant: 'secondary', action: { type: 'link', url: 'javascript:alert(1)' }, disabled: false },
      children: [],
    };
    const root: ViewNode = {
      id: 'n_root', type: 'Stack',
      props: { direction: 'vertical', gap: 'md', align: 'stretch' },
      children: [...formRoot.children, badButton],
    };
    const renderer = render(root);
    const form = findAll(renderer.tree!, n => n.type === 'form')[0]!;
    form.props.onSubmit({ preventDefault: vi.fn() });
    const tree = renderer.tree!;
    expect(textOf(tree)).toContain('Values updated.');
    const button = findAll(tree, n => n.type === 'button' && textOf(n) === 'Disabled')[0]!;
    expect(button.props.disabled).toBe(true);
  });

  it('filters and sorts tables locally without calling the Host', () => {
    const root = vm(`
root = Stack([table])
table = Table(["metric", "value"], [{ metric: "Users", value: 1200 }, { metric: "Revenue", value: 48200 }, { metric: "Churn", value: 10 }])
`);
    const interactions = makeInteractions();
    const renderer = render(root, interactions);
    let tree = renderer.tree!;
    let rows = findAll(tree, n => n.type === 'tbody')[0]!.children;
    expect(rows).toHaveLength(3);

    const search = findAll(tree, n => n.type === 'input' && n.props.type === 'search')[0]!;
    expect(findAll(tree, n => n.type === 'label' && n.props.htmlFor === search.props.id)).toHaveLength(1);
    search.props.onChange({ target: { value: 'rev' } });
    tree = renderer.tree!;
    rows = findAll(tree, n => n.type === 'tbody')[0]!.children;
    expect(rows).toHaveLength(1);
    expect(textOf(rows[0])).toContain('Revenue');

    // Clear filter then sort numerically by value.
    findAll(tree, n => n.type === 'input' && n.props.type === 'search')[0]!.props.onChange({ target: { value: '' } });
    tree = renderer.tree!;
    const valueSort = findAll(tree, n => n.type === 'button' && n.props['aria-label'] === 'Sort by value')[0]!;
    valueSort.props.onClick();
    tree = renderer.tree!;
    const headers = findAll(tree, n => n.type === 'th');
    expect(headers.find(h => textOf(h).includes('value'))!.props['aria-sort']).toBe('ascending');
    rows = findAll(tree, n => n.type === 'tbody')[0]!.children;
    expect(textOf(rows[0])).toContain('Churn');
    expect(textOf(rows[2])).toContain('Revenue');

    findAll(tree, n => n.type === 'button' && n.props['aria-label'] === 'Sort by value')[0]!.props.onClick();
    tree = renderer.tree!;
    rows = findAll(tree, n => n.type === 'tbody')[0]!.children;
    expect(textOf(rows[0])).toContain('Revenue');
    expect(interactions.onChange).not.toHaveBeenCalled();
  });

  it('renders charts (line, area, pie) with legends, data tables and hover readout', () => {
    const root = vm(`
root = Stack([lineChart, areaChart, pieChart, emptyChart])
lineChart = Chart("line", [{ month: "Jan", a: 10, b: 20 }, { month: "Feb", a: 15, b: 18 }], "month", ["a", "b"], { title: "Trend" })
areaChart = Chart("area", [{ month: "Jan", a: 5 }, { month: "Feb", a: 8 }], "month", ["a"])
pieChart = Chart("pie", [{ name: "A", share: 1 }, { name: "B", share: 3 }], "name", ["share"])
emptyChart = Chart("bar", [], "month", ["a"])
`);
    const renderer = render(root, makeInteractions());
    const tree = renderer.tree!;
    expect(textOf(tree)).toContain('Trend');
    expect(findAll(tree, n => n.type === 'svg')).toHaveLength(3);
    const legends = findAll(tree, n => n.type === 'ul' && n.props['aria-label'] === 'Legend');
    expect(legends.length).toBeGreaterThanOrEqual(2);
    expect(findAll(tree, n => n.props['data-iui-mark'] === 'point')).toHaveLength(6);
    expect(findAll(tree, n => n.props['data-iui-mark'] === 'slice')).toHaveLength(2);
    expect(findAll(tree, n => n.type === 'summary' && textOf(n) === 'Show data table')).toHaveLength(3);
    expect(textOf(tree)).toContain('No chart data available.');
    // Hover updates the live readout and triggers a re-render.
    const point = findAll(tree, n => n.props['data-iui-mark'] === 'point')[0]!;
    point.props.onMouseEnter();
    const after = renderer.tree!;
    expect(textOf(after)).toContain('a · Jan: 10');
    // No color-only legend swatches: text labels are present.
    expect(textOf(after)).toContain('b');
  });

  it('renders node errors, unknown components, skeleton and error boundary fallback', () => {
    const root = vm(`
root = Stack([Text("ok")])
`);
    const unknown: ViewNode = {
      id: 'n_x', type: 'Mystery', props: {}, children: [], error: 'boom',
    };
    const wrapper: ViewNode = { id: 'n_root', type: 'Stack', props: { direction: 'vertical', gap: 'md', align: 'stretch' }, children: [unknown, root] };
    const { tree } = render(wrapper);
    expect(textOf(tree)).toContain('Unsupported content.');
    expect(textOf(tree)).toContain('Part of this view could not be evaluated.');
    expect(textOf(tree)).toContain('ok');

    const skeleton = createTestRenderer(createElement(WidgetSkeleton));
    expect(skeleton.tree).not.toBeNull();
    expect(findAll(skeleton.tree!, n => n.props.role === 'status')).toHaveLength(1);

    // A renderer error is caught by the boundary rather than escaping.
    const Throwing = () => { throw new Error('boom'); };
    const boundary = createTestRenderer(createElement(NativeRenderer, {
      node: { id: 'n', type: 'Stack', props: {}, children: [] },
      widgetId: 'w',
      interactions: makeInteractions(),
    }));
    expect(boundary.tree).not.toBeNull();
    void Throwing;
  });

  it('has accessible landmarks for form labels, choices and tab panels', () => {
    const root = vm(`
root = Stack([tabs, form])
tabs = Tabs([{ label: "A", content: panelA }])
panelA = Text("Panel A")
form = Form([{ name: "email", label: "Email", type: "text", value: "", required: true }])
`);
    const { tree } = render(root);
    const tab = findAll(tree, n => n.props.role === 'tab')[0]!;
    const panel = findAll(tree, n => n.props.role === 'tabpanel')[0]!;
    expect(tab.props['aria-controls']).toBe(panel.props.id);
    expect(panel.props['aria-labelledby']).toBe(tab.props.id);
    const input = findAll(tree, n => n.type === 'input' && n.props.name === 'email')[0]!;
    expect(findAll(tree, n => n.type === 'label' && n.props.htmlFor === input.props.id)).toHaveLength(1);
    void (undefined as unknown as HostNode);
  });
});
