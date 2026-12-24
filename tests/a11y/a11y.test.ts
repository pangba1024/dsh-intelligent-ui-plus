import { describe, expect, it, vi } from 'vitest';
import { CLIENT_CSS, STYLE_ELEMENT_ID } from '../../src/client/styles';
import { ConfirmDialog } from '../../src/client/components';
import { compileProgram } from '../../src/core/index';
import { buildViewModel, defaultState, type ViewNode } from '../../src/components/view-model';
import { NativeRenderer, type RendererInteractions } from '../../src/components/react-renderer';
import { createElement, createTestRenderer, findAll, textOf, type HostNode } from '../support/react-stub';
// @ts-expect-error - plain ESM helper script without a declaration file
import { checkClientBundleBudget, CLIENT_GZIP_BUDGET_BYTES, measureClientBundleSource } from '../../scripts/bundle-budget.mjs';

function luminance(hex: string): number {
  const value = hex.replace('#', '');
  const channels = [0, 2, 4].map(offset => parseInt(value.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function tokensFromBlock(block: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (const match of block.matchAll(/--iui-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    tokens[match[1]!] = match[2]!;
  }
  return tokens;
}

function lightTokens(): Record<string, string> {
  const match = /\.iui-root\s*\{([^}]*)\}/.exec(CLIENT_CSS);
  expect(match).not.toBeNull();
  return tokensFromBlock(match![1]!);
}

function darkTokens(): Record<string, string> {
  const match = /:root\[data-theme="dark"\]\s*\.iui-root\s*\{([^}]*)\}/.exec(CLIENT_CSS);
  expect(match).not.toBeNull();
  return tokensFromBlock(match![1]!);
}

function vm(dsl: string): ViewNode {
  const compiled = compileProgram(dsl, { dataRefs: 'any' });
  expect(compiled.ok, JSON.stringify(compiled.errors)).toBe(true);
  const defaults = defaultState(compiled.program);
  const { root, errors } = buildViewModel(compiled.program, { state: defaults });
  expect(errors).toEqual([]);
  return root!;
}

function interactions(): RendererInteractions {
  return { state: {}, onChange: () => {}, onPrompt: () => {}, onOpenLink: () => {}, onAction: () => {} };
}

function hasAccessibleName(node: HostNode): boolean {
  if (textOf(node).trim().length > 0) return true;
  const label = node.props['aria-label'];
  const labelledby = node.props['aria-labelledby'];
  return (typeof label === 'string' && label.trim().length > 0)
    || (typeof labelledby === 'string' && labelledby.trim().length > 0)
    || (typeof node.props.title === 'string' && node.props.title.trim().length > 0);
}

describe('a11y baseline: contrast tokens and CSS affordances', () => {
  it('meets WCAG AA contrast (>= 4.5) for text/status tokens in light and dark mode', () => {
    const light = lightTokens();
    const dark = darkTokens();
    const fgTokens = ['ink', 'muted', 'accent', 'danger', 'success', 'warning'];
    for (const bg of ['surface', 'surface-2']) {
      for (const fg of fgTokens) {
        expect(contrast(light[fg]!, light[bg]!), `light ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(dark[fg]!, dark[bg]!), `dark ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrast('#ffffff', '#1757ac')).toBeGreaterThanOrEqual(4.5); // light primary button
    expect(contrast('#ffffff', '#a3231d')).toBeGreaterThanOrEqual(4.5); // light danger button
    expect(contrast('#08111f', '#257de0')).toBeGreaterThanOrEqual(4.5); // dark primary button
    // Chart series colors exist for light and dark palettes (identity is also text-labeled).
    for (let i = 1; i <= 8; i++) {
      expect(light[`series-${i}`]).toMatch(/^#[0-9a-f]{6}$/i);
      expect(dark[`series-${i}`]).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it('ships focus-visible, reduced-motion, sr-only and 44px touch target styles', () => {
    expect(CLIENT_CSS).toContain(':focus-visible');
    expect(CLIENT_CSS).toContain('outline: 2px solid');
    expect(CLIENT_CSS).toContain('@media (prefers-reduced-motion: reduce)');
    expect(CLIENT_CSS).toContain('animation-duration: 0.001ms');
    expect(CLIENT_CSS).toContain('.iui-sr-only');
    expect(CLIENT_CSS).toContain('@media (max-width: 640px)');
    const ruleBlock = (selector: string): string | null => {
      for (const match of CLIENT_CSS.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
        const selectors = match[1]!.split(',').map(part => part.trim());
        if (selectors.includes(selector)) return match[2]!;
      }
      return null;
    };
    for (const selector of [
      '.iui-button', '.iui-tab', '.iui-accordion-button', '.iui-table-sort',
      '.iui-input', '.iui-select', '.iui-textarea', '.iui-choice-option',
      '.iui-field-check', '.iui-chart-table summary',
    ]) {
      const block = ruleBlock(selector);
      expect(block, selector).not.toBeNull();
      expect(block!, selector).toMatch(/min-height:\s*(44px|[8-9][0-9]px)/);
    }
    expect(STYLE_ELEMENT_ID).toBe('iui-plus-client-styles');
  });

  it('routes client bundle size through a 250 KB gzip budget gate', () => {
    expect(CLIENT_GZIP_BUDGET_BYTES).toBe(250 * 1024);
    const small = measureClientBundleSource('const x = 1;');
    expect(small.raw).toBeGreaterThan(0);
    expect(small.gzip).toBeGreaterThan(0);
    expect(checkClientBundleBudget(small).ok).toBe(true);
    const over = checkClientBundleBudget({ raw: 1_000_000, gzip: CLIENT_GZIP_BUDGET_BYTES + 1 });
    expect(over.ok).toBe(false);
    expect(over.margin).toBe(-1);
  });
});

describe('a11y baseline: rendered native UI structure', () => {
  const dsl = `
root = Stack([title, grid, formBlock, choiceBlock, tableBlock, chartBlock, tabsBlock, accordionBlock, timelineBlock, actionBtn, mdBlock, codeBlock])
title = Text("Accessibility audit", "title")
grid = Grid([cardOne], 2)
cardOne = Card([cardText], "Card title")
cardText = Text("Card body")
$name = ""
$bio = ""
$age = 2
$role = "user"
$agree = false
$level = 5
$when = ""
$plan = ""
formBlock = Form([
  { name: "name", label: "Full name", type: "text", value: $name, required: true },
  { name: "bio", label: "Bio", type: "textarea", value: $bio },
  { name: "age", label: "Age", type: "number", value: $age, min: 1, max: 120, step: 1 },
  { name: "role", label: "Role", type: "select", value: $role, options: ["user", "admin"] },
  { name: "agree", label: "Agree to terms", type: "checkbox", value: $agree },
  { name: "level", label: "Level", type: "slider", value: $level, min: 0, max: 10, step: 1 },
  { name: "when", label: "When", type: "date", value: $when }
], "Save profile")
choiceBlock = Choice([optA, optB], { title: "Plan", name: "$plan" })
optA = Text("Standard")
optB = Text("Pro")
tableBlock = Table(["metric", "value"], [{ metric: "Users", value: 1200 }, { metric: "Churn", value: "2%" }])
chartBlock = Chart("bar", [{ month: "Jan", a: 1, b: 2 }, { month: "Feb", a: 2, b: 3 }], "month", ["a", "b"])
tabsBlock = Tabs([{ label: "First", content: tabOne }, { label: "Second", content: tabTwo }])
tabOne = Text("First panel")
tabTwo = Text("Second panel")
accordionBlock = Accordion([{ title: "Section", content: accBody, defaultOpen: true }, { title: "Second", content: accBodyTwo }])
accBody = Text("Accordion body")
accBodyTwo = Text("Second body")
timelineBlock = Timeline([{ title: "Step one", status: "done", time: "t0" }, { title: "Step two", status: "current" }])
actionBtn = Button("Save changes", "primary", { type: "prompt", text: "Save changes" })
mdBlock = Markdown("# Heading\\n\\n- item")
codeBlock = Code("const x = 1;", "ts", { title: "Example", lineNumbers: true })
`;

  it('labels every control, button, panel and live region with unique ids and valid references', () => {
    const root = vm(dsl);
    const { tree } = createTestRenderer(createElement(NativeRenderer, { node: root, widgetId: 'w_a11y', interactions: interactions() }));
    expect(tree).not.toBeNull();
    const nodes: HostNode[] = findAll(tree, () => true);
    const ids = new Map<string, HostNode>();
    for (const node of nodes) {
      const id = node.props.id;
      if (typeof id === 'string') {
        expect(ids.has(id), `duplicate id ${id}`).toBe(false);
        ids.set(id, node);
      }
    }
    const labelsFor = new Set(nodes.filter(n => n.type === 'label' && typeof n.props.htmlFor === 'string').map(n => n.props.htmlFor as string));

    // Every interactive control has a label or accessible name.
    const controls = nodes.filter(n => ['input', 'select', 'textarea'].includes(String(n.type)));
    expect(controls.length).toBeGreaterThanOrEqual(8);
    for (const control of controls) {
      const id = control.props.id;
      expect(typeof id, `${String(control.type)} without id`).toBe('string');
      expect(
        labelsFor.has(id!) || hasAccessibleName(control),
        `${String(control.type)} ${String(control.props.name ?? '')} lacks a label`,
      ).toBe(true);
      if (control.props['aria-describedby']) {
        expect(ids.has(String(control.props['aria-describedby']))).toBe(true);
      }
    }
    // Every label points at an existing control.
    for (const htmlFor of labelsFor) expect(ids.has(htmlFor), `dangling label ${htmlFor}`).toBe(true);

    // Every button has an accessible name and an explicit type.
    const buttons = nodes.filter(n => n.type === 'button');
    expect(buttons.length).toBeGreaterThanOrEqual(5);
    for (const button of buttons) {
      expect(hasAccessibleName(button), 'button lacks accessible name').toBe(true);
      expect(['button', 'submit']).toContain(button.props.type);
    }

    // Tablist roving focus and panel wiring.
    const tablist = nodes.filter(n => n.props.role === 'tablist');
    expect(tablist).toHaveLength(1);
    expect(hasAccessibleName(tablist[0]!)).toBe(true);
    const tabs = nodes.filter(n => n.props.role === 'tab');
    expect(tabs).toHaveLength(2);
    expect(tabs.filter(t => t.props.tabIndex === 0)).toHaveLength(1);
    expect(tabs.filter(t => t.props.tabIndex === -1)).toHaveLength(1);
    for (const tab of tabs) {
      expect(ids.has(String(tab.props.id))).toBe(true);
      expect(ids.has(String(tab.props['aria-controls']))).toBe(true);
      expect(tab.props['aria-selected']).toMatch(/^(true|false)$/);
    }
    for (const panel of nodes.filter(n => n.props.role === 'tabpanel')) {
      expect(ids.has(String(panel.props['aria-labelledby']))).toBe(true);
    }

    // Accordion disclosure wiring.
    for (const header of nodes.filter(n => n.type === 'button' && n.props['aria-expanded'] !== undefined)) {
      expect(ids.has(String(header.props['aria-controls']))).toBe(true);
      expect(['true', 'false']).toContain(header.props['aria-expanded']);
    }
    for (const region of nodes.filter(n => n.props.role === 'region')) {
      expect(ids.has(String(region.props['aria-labelledby']))).toBe(true);
    }

    // Table sort state and accessible sort buttons.
    const table = nodes.filter(n => n.type === 'table' && String(n.props.className).includes('iui-table'));
    expect(table.length).toBeGreaterThanOrEqual(1);
    for (const th of findAll(table[0]!, n => n.type === 'th')) {
      expect(['ascending', 'descending', 'none']).toContain(th.props['aria-sort']);
    }
    const sortButtons = nodes.filter(n => n.type === 'button' && /^Sort by /.test(String(n.props['aria-label'] ?? '')));
    expect(sortButtons.length).toBeGreaterThanOrEqual(2);

    // Charts expose an accessible image label, legend, data table and live readout.
    const charts = nodes.filter(n => n.type === 'svg');
    expect(charts.length).toBeGreaterThanOrEqual(1);
    for (const svg of charts) {
      expect(svg.props.role).toBe('img');
      expect(String(svg.props['aria-label'] ?? '').length).toBeGreaterThan(0);
      expect(findAll(svg, n => n.type === 'title').length).toBeGreaterThan(0);
    }
    expect(nodes.some(n => n.props.className === 'iui-legend')).toBe(true);
    const details = nodes.filter(n => n.type === 'details');
    expect(details).toHaveLength(1);
    expect(textOf(details[0]!)).toContain('Show data table');
    // Choice group wiring.
    const groups = nodes.filter(n => n.props.role === 'radiogroup' || n.props.role === 'group');
    expect(groups.length).toBeGreaterThanOrEqual(1);
    // Live regions are present for async readouts/status.
    const live = nodes.filter(n => n.props.role === 'status' || n.props['aria-live'] !== undefined);
    expect(live.length).toBeGreaterThanOrEqual(2);
    // Timeline status is conveyed by text, not color alone.
    const text = textOf(tree);
    expect(text).toContain('Done');
    expect(text).toContain('In progress');
  });

  it('confirmation dialog is a labelled modal with keyboard cancel and explicit actions', () => {
    const onResolve = vi.fn();
    const renderer = createTestRenderer(createElement(ConfirmDialog, {
      request: {
        kind: 'prompt.send', title: 'Send prompt to the model?', message: 'This sends the text below.',
        detail: 'Save changes', confirmLabel: 'Send', cancelLabel: 'Cancel',
      },
      onResolve,
    }));
    const tree = renderer.tree!;
    const dialog = findAll(tree, n => n.props.role === 'alertdialog')[0]!;
    expect(dialog.props['aria-modal']).toBe('true');
    const title = findAll(tree, n => n.props.id === dialog.props['aria-labelledby'])[0]!;
    const detail = findAll(tree, n => n.props.id === dialog.props['aria-describedby'])[0]!;
    expect(textOf(title)).toContain('Send prompt to the model?');
    expect(textOf(detail)).toBe('Save changes');
    const backdrop = findAll(tree, n => String(n.props.className).includes('iui-dialog-backdrop'))[0]!;
    backdrop.props.onKeyDown({ key: 'Escape', preventDefault: vi.fn() });
    expect(onResolve).toHaveBeenLastCalledWith(false);
    const buttons = findAll(tree, n => n.type === 'button');
    expect(buttons.map(button => textOf(button))).toEqual(['Cancel', 'Send']);
    buttons[1]!.props.onClick();
    expect(onResolve).toHaveBeenLastCalledWith(true);
  });
});
