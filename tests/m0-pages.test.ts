import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compileProgram } from '../src/core';
import { compileWidgetProgram } from '../src/core/widget';
import { RenderBindingEngine } from '../src/bridge/binding';
import { extractIuiFences, formatPinnedRef } from '../src/shared/token';
import type { ProfileName } from '../src/core/registry-types';
import type { Placement } from '../src/shared/types';
import { LIMITS } from '../src/core/limits';

interface PageSpec {
  readonly id: string;
  readonly title: string;
  readonly kind: 'catalog' | 'widget';
  readonly profile: ProfileName;
  readonly placement: Placement;
  readonly file: string;
  readonly artifactId: string;
  readonly token: 'fence' | 'hint' | 'none';
  readonly requiresEnableWidget?: boolean;
}

const MANIFEST = JSON.parse(
  readFileSync(new URL('./fixtures/m0/pages/manifest.json', import.meta.url), 'utf8'),
) as { readonly version: number; readonly pages: readonly PageSpec[] };

function readPage(spec: PageSpec): string {
  return readFileSync(new URL(`./fixtures/m0/pages/${spec.file}`, import.meta.url), 'utf8');
}

const PAGES = MANIFEST.pages;
const CATALOG_PAGES = PAGES.filter(page => page.kind === 'catalog');
const WIDGET_PAGES = PAGES.filter(page => page.kind === 'widget');

describe('M0 fixture pages manifest', () => {
  it('declares the five required pages with unique ids/artifacts', () => {
    expect(MANIFEST.version).toBe(1);
    expect(PAGES.map(page => page.id)).toEqual(['explain-diagram', 'dashboard', 'itinerary', 'form', 'scene-3d']);
    expect(new Set(PAGES.map(page => page.artifactId)).size).toBe(PAGES.length);
    expect(new Set(PAGES.map(page => page.file)).size).toBe(PAGES.length);
    expect(PAGES.map(page => page.profile)).toEqual(['explain', 'data', 'explain', 'form', 'widget']);
    expect(PAGES.map(page => page.placement)).toEqual(['inline', 'tail', 'tail', 'tail', 'tail']);
    expect(WIDGET_PAGES).toHaveLength(1);
    expect(WIDGET_PAGES[0]!.requiresEnableWidget).toBe(true);
  });
});

describe('M0 fixture pages compile', () => {
  it.each(CATALOG_PAGES.map(page => [page.id, page] as const))('%s compiles under its profile', (_id, page) => {
    const result = compileProgram(readPage(page), { profile: page.profile });
    expect(result.ok, JSON.stringify(result.errors)).toBe(true);
    expect(result.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.program?.kind).toBe('catalog');
    expect(result.program!.nodes.length).toBeGreaterThan(1);
    // Every catalog page also compiles with the explicit widget switch off.
    expect(compileProgram(readPage(page), { profile: page.profile, enableWidget: false }).ok).toBe(true);
  });

  it('explain diagram uses the explain component set', () => {
    const page = CATALOG_PAGES.find(item => item.id === 'explain-diagram')!;
    const program = compileProgram(readPage(page), { profile: 'explain' }).program!;
    const types = new Set(program.nodes.map(node => node.type));
    for (const type of ['Stack', 'Card', 'Text', 'Markdown', 'Code', 'Tabs', 'Accordion', 'Timeline']) {
      expect(types.has(type)).toBe(true);
    }
  });

  it('dashboard carries KPI cards, a chart, a metrics table and the state action', () => {
    const page = CATALOG_PAGES.find(item => item.id === 'dashboard')!;
    const program = compileProgram(readPage(page), { profile: 'data' }).program!;
    const types = program.nodes.map(node => node.type);
    expect(types.filter(type => type === 'Card')).toHaveLength(5);
    const chart = program.nodes.find(node => node.type === 'Chart')!;
    expect(chart.props).toMatchObject({ kind: 'bar', x: 'month', series: ['revenue'] });
    expect(program.nodes.find(node => node.type === 'Table')!.props.columns).toEqual(['metric', 'value', 'target']);
    expect(program.state).toEqual({ $range: 'Q1' });
    expect(program.nodes.find(node => node.type === 'Button')!.props.action).toMatchObject({
      type: 'set', name: '$range', value: 'Q2',
    });
  });

  it('itinerary has day tabs, timelines and practical accordions', () => {
    const page = CATALOG_PAGES.find(item => item.id === 'itinerary')!;
    const program = compileProgram(readPage(page), { profile: 'explain' }).program!;
    const tabs = program.nodes.find(node => node.type === 'Tabs')!;
    expect(tabs.props.tabs).toHaveLength(3);
    expect(program.nodes.filter(node => node.type === 'Timeline')).toHaveLength(3);
    expect(program.nodes.find(node => node.type === 'Accordion')!.props.items).toHaveLength(2);
  });

  it('form page has form fields, choice options and action buttons', () => {
    const page = CATALOG_PAGES.find(item => item.id === 'form')!;
    const program = compileProgram(readPage(page), { profile: 'form' }).program!;
    const form = program.nodes.find(node => node.type === 'Form')!;
    expect((form.props.fields as unknown[]).length).toBe(6);
    expect((form.props.fields as { type: string }[]).map(field => field.type)).toEqual([
      'text', 'text', 'number', 'select', 'date', 'checkbox',
    ]);
    expect(program.nodes.filter(node => node.type === 'Choice')).toHaveLength(1);
    const actions = program.nodes.filter(node => node.type === 'Button').map(node => (node.props.action as { type: string }).type);
    expect(actions).toEqual(['prompt', 'set']);
    expect(program.state).toMatchObject({ $name: '', $guests: 2, $plan: 'standard', $updates: true });
  });

  it('3D scene is a valid widget fixture and stays behind enableWidget', () => {
    const page = WIDGET_PAGES[0]!;
    const raw = JSON.parse(readPage(page)) as Record<string, unknown>;
    const result = compileWidgetProgram(raw);
    expect(result.ok, JSON.stringify(result.errors)).toBe(true);
    expect(result.program?.kind).toBe('widget');
    expect(result.program?.fields).toMatchObject({
      title: 'Rotating crystal lattice',
      initialHeight: 360,
      jsExpressions: ['init()'],
    });
    expect(result.program?.fields.html).not.toMatch(/<\s*script/i);
    expect(result.program?.fields.jsFunctions).toContain('function init()');
    expect(result.bytes).toBeLessThan(LIMITS.maxWidgetBytes);

    expect(compileProgram('root = Stack([Text("3D")])', { profile: 'widget' }).errors[0]).toMatchObject({
      code: 'INVALID_INPUT', path: 'profile',
    });
    expect(compileProgram('root = Stack([Card([Text("3D")], "Scene")])', { profile: 'widget', enableWidget: true }).ok).toBe(true);
  });
});

describe('M0 fixture pages bind through the render binding matrix', () => {
  it.each(PAGES.map(page => [page.id, page] as const))('%s mounts once with the same widgetId', (_id, page) => {
    const engine = new RenderBindingEngine();
    const { instance, ref } = engine.registerRender({
      sessionId: 'sess_pages',
      runId: 'run_pages',
      turnId: `turn_${page.id}`,
      messageId: `msg_${page.id}`,
      toolCallId: `call_${page.id}`,
      artifactId: page.artifactId,
      revision: 1,
      placement: page.placement,
    });
    expect(ref).toBe(formatPinnedRef(page.artifactId, 1));
    const token = formatPinnedRef(page.artifactId, 1);
    const assistantText = page.token === 'none'
      ? 'Ready.'
      : page.token === 'hint'
        ? `See the attachment:\n\n\`\`\`iui\n${token}\n\`\`\``
        : `Inline view:\n\n\`\`\`iui\n${token}\n\`\`\``;
    const fences = extractIuiFences(assistantText).map((fence, index) => engine.handleFence({
      sessionId: 'sess_pages',
      turnId: `turn_${page.id}`,
      messageId: `msg_${page.id}`,
      fenceIndex: index,
    }, fence.content));

    if (page.token === 'fence') {
      expect(fences[0]).toMatchObject({ kind: 'mount', widgetId: instance.widgetId });
    } else if (page.token === 'hint') {
      expect(fences[0]).toMatchObject({ kind: 'hint', widgetId: instance.widgetId });
    } else {
      expect(fences).toEqual([]);
    }
    const tail = engine.handleTurnTail({ sessionId: 'sess_pages', turnId: `turn_${page.id}` });
    expect(tail.entries).toHaveLength(1);
    const entry = tail.entries[0]!;
    expect(entry.widgetId).toBe(instance.widgetId);
    if (page.placement === 'inline' && page.token === 'fence') {
      expect(entry).toMatchObject({ kind: 'already-mounted', mount: { kind: 'fence' } });
    } else {
      expect(entry).toMatchObject({ kind: 'mount', mount: { kind: 'turnTail', placement: page.placement } });
    }
    expect(engine.listInstances()).toHaveLength(1);
  });
});
