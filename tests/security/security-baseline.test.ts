import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { compileProgram } from '../../src/core/index';
import { parseExprSource, ExprSourceError } from '../../src/core/expr-source';
import { evaluateExpr } from '../../src/core/eval';
import type { Expr } from '../../src/core/expr';
import { normalizeStateKey, validateStateValue } from '../../src/core/state';
import { parseAllowedHttpsUrl } from '../../src/shared/url';
import { buildViewModel, defaultState, type ViewNode } from '../../src/components/view-model';
import { NativeRenderer, type RendererInteractions } from '../../src/components/react-renderer';
import { createElement, createTestRenderer, findAll } from '../support/react-stub';
import { WidgetChannel, createWidgetToken, parseWidgetMessage } from '../../src/sandbox/protocol';
import { buildWidgetCsp, WIDGET_SANDBOX } from '../../src/sandbox/csp';
import { buildWidgetSrcdoc } from '../../src/sandbox/srcdoc';
import type { WidgetProgram } from '../../src/shared/types';

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...sourceFiles(full));
    else if (full.endsWith('.ts')) files.push(full);
  }
  return files;
}

function stripped(dir: string): string {
  return sourceFiles(dir).map(file => readFileSync(file, 'utf8')).join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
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

const FORBIDDEN_TAGS = new Set(['script', 'iframe', 'object', 'embed', 'link', 'base']);

function walkHost(node: any, visit: (node: any) => void): void {
  if (!node || typeof node !== 'object') return;
  if (node.$$host) {
    visit(node);
    for (const child of node.children ?? []) walkHost(child, visit);
  }
}

describe('security baseline: source and package guardrails', () => {
  it('native/client/bridge source never uses raw HTML, eval, document.write or iframes outside sandbox', () => {
    const all = stripped('src');
    expect(all).not.toMatch(/dangerouslySetInnerHTML/);
    expect(all).not.toMatch(/\.innerHTML\b/);
    expect(all).not.toMatch(/\.outerHTML\b/);
    expect(all).not.toMatch(/document\.write\b/);
    expect(all).not.toMatch(/new Function\b/);
    expect(all).not.toMatch(/\beval\s*\(/);
    const iframeCreators = sourceFiles('src')
      .filter(file => /createElement\s*\(\s*['"]iframe['"]/.test(
        readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''),
      ))
      .map(file => file.replace(/\\/g, '/'));
    expect(iframeCreators).toEqual(['src/sandbox/iframe.ts']);
  });

  it('respects layering boundaries relevant to security and default-off widgets', () => {
    const client = stripped('src/client');
    const components = stripped('src/components');
    expect(client).not.toMatch(/from\s+['"][^'"]*sandbox\//);
    expect(components).not.toMatch(/from\s+['"][^'"]*sandbox\//);
    expect(client).not.toMatch(/ui_widget/);
    expect(components).not.toMatch(/ui_widget|createElement\(['"]iframe/);

    const sandbox = stripped('src/sandbox');
    expect(sandbox).not.toMatch(/from\s+['"][^'"]*(client|bridge|components)\//);
    expect(sandbox).not.toMatch(/from\s+['"][^'"]*core\/(registry|compiler|validator)/);

    const shared = stripped('src/shared');
    expect(shared).not.toMatch(/from\s+['"]node:/);
    expect(shared).not.toMatch(/from\s+['"]react['"]/);
    expect(sandbox).not.toMatch(/from\s+['"]node:/);
    expect(stripped('src/core')).not.toMatch(/from\s+['"]react['"]/);
  });

  it('package has no install scripts, no zod dependency and keeps lang-core bundled', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    expect(scripts.prepare).toBeUndefined();
    expect(scripts.postinstall).toBeUndefined();
    expect(scripts.preinstall).toBeUndefined();
    expect(scripts.install).toBeUndefined();
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain('zod');
    expect(Object.keys(pkg.devDependencies ?? {})).not.toContain('zod');
    expect(Object.keys(pkg.peerDependencies ?? {})).not.toContain('zod');
    expect(pkg.dependencies?.['@openuidev/lang-core']).toBeUndefined();
    expect(pkg.devDependencies?.['@openuidev/lang-core']).toBeDefined();
  });
});

describe('security baseline: XSS is text-only in native rendering', () => {
  it('renders hostile markup and javascript: URLs as inert text with no dangerous props or elements', () => {
    const root = vm(`
root = Stack([txtBlock, mdBlock, cardBlock, codeBlock, tableBlock, chartBlock, timelineBlock, buttonBlock])
txtBlock = Text("<img src=x onerror=alert(1)><script>window.pwned=1</script>", "body")
mdBlock = Markdown("Hello <script>alert(1)</script> [bad](javascript:alert(1)) [ok](https://example.com/docs)")
cardBlock = Card([cardText], "<svg onload=alert(1)>")
cardText = Text("Nested <script>alert(1)</script>", "body")
codeBlock = Code("</script><script>alert(1)</script>", "html", { title: "<b>title</b>", lineNumbers: true })
tableBlock = Table(["<b>col</b>"], [{ "<b>col</b>": "<img src=x onerror=alert(1)>" }])
chartBlock = Chart("bar", [{ label: "<img src=x onerror=alert(1)>", value: 3 }], "label", ["value"])
timelineBlock = Timeline([{ title: "<script>alert(1)</script>", description: "<img src=x onerror=alert(1)>", time: "<b>now</b>" }])
buttonBlock = Button("<img src=x onerror=alert(1)>", "primary", { type: "set", name: "$x", value: 1 })
`);
    const { tree } = createTestRenderer(createElement(NativeRenderer, { node: root, widgetId: 'w_sec', interactions: interactions() }));
    expect(tree).not.toBeNull();
    const dangerous: string[] = [];
    const tags = new Set<string>();
    walkHost(tree, node => {
      tags.add(String(node.type));
      if (FORBIDDEN_TAGS.has(String(node.type))) dangerous.push(`tag:${String(node.type)}`);
      if ('dangerouslySetInnerHTML' in node.props) dangerous.push('dangerouslySetInnerHTML');
      if ('srcDoc' in node.props || 'innerHTML' in node.props) dangerous.push('raw-doc-prop');
      for (const [key, value] of Object.entries(node.props)) {
        if (/^on/i.test(key) && typeof value === 'string') dangerous.push(`handler-attr:${key}`);
        if ((key === 'href' || key === 'src' || key === 'action') && typeof value === 'string' && /^javascript:/i.test(value.trim())) {
          dangerous.push(`js-url:${key}`);
        }
      }
    });
    expect(dangerous).toEqual([]);
    expect(tags.has('script')).toBe(false);
    expect(tags.has('img')).toBe(false);
    expect(tags.has('iframe')).toBe(false);
    // Raw markup survives only as text content / inert props.
    const text = JSON.stringify(tree);
    expect(text).toContain('window.pwned=1');
    // Legal https link still renders as an anchor with safe rel.
    const links = findAll(tree!, n => n.type === 'a');
    expect(links.length).toBe(1);
    expect(links[0]!.props.href).toBe('https://example.com/docs');
    expect(links[0]!.props.rel).toContain('noopener');
    expect(links[0]!.props.rel).toContain('noreferrer');
    expect(links[0]!.props.target).toBe('_blank');
  });
});

describe('security baseline: expressions, state and limits', () => {
  it('blocks prototype/constructor access and unknown functions without code execution', () => {
    expect(() => parseExprSource('a.constructor')).toThrow(ExprSourceError);
    expect(() => parseExprSource('a.__proto__')).toThrow(ExprSourceError);
    expect(() => parseExprSource('a.prototype')).toThrow(ExprSourceError);
    expect(() => evaluateExpr(parseExprSource('a["constructor"]'), { scope: { a: {} } })).toThrow();
    expect(() => parseExprSource('eval("1+1")')).toThrow();
    expect(() => parseExprSource('Function("return 1")()')).toThrow(ExprSourceError);
    expect(() => parseExprSource('@Unknown(1)')).toThrow(/not allowed/);
    const emptyObj: Expr = { k: 'lit', v: {} as never };
    expect(() => evaluateExpr({ k: 'member', obj: emptyObj, field: 'constructor' }, {})).toThrow();
    // Oversized expressions are rejected by the parser budget.
    expect(() => parseExprSource('1+'.repeat(2000) + '1')).toThrow();
    // Prototype pollution attempts via state validation.
    for (const key of ['__proto__', 'constructor', 'prototype', '$__proto__']) {
      expect(normalizeStateKey(key)).toBeNull();
    }
    expect(validateStateValue(JSON.parse('{"__proto__":{"polluted":true}}')).ok).toBe(false);
    expect(validateStateValue(JSON.parse('{"nested":{"constructor":{"prototype":{"x":1}}}}')).ok).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('external URL policy rejects dangerous schemes, credentials and overlong input', () => {
    expect(parseAllowedHttpsUrl('https://example.com/a')).toMatchObject({ host: 'example.com' });
    const bad: unknown[] = [
      'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd', 'http://example.com',
      'https://user:pass@example.com', 'https://example.com/a b', 'https://example.com/\npath',
      `https://example.com/${'x'.repeat(2048)}`, '', null, 42, { href: 'https://example.com' },
    ];
    for (const raw of bad) expect(parseAllowedHttpsUrl(raw), String(raw)).toBeNull();
  });
});

describe('security baseline: forged widget messages and strict channel separation', () => {
  it('a token from one widget channel cannot handshake another', () => {
    const tokenA = createWidgetToken();
    const tokenB = createWidgetToken();
    const a = new WidgetChannel({ widgetId: 'w1', sessionId: 's1', artifactId: 'a1', revision: 1, token: tokenA });
    const b = new WidgetChannel({ widgetId: 'w2', sessionId: 's1', artifactId: 'a2', revision: 1, token: tokenB });
    expect(a.acceptParentReady({
      origin: 'null', sourceMatches: true,
      data: { type: 'iui:ready', token: tokenB, protocol: 1 },
    })).toMatchObject({ ok: false, error: { code: 'DENIED' } });
    expect(a.isHandshaken).toBe(false);
    expect(b.acceptParentReady({
      origin: 'null', sourceMatches: true,
      data: { type: 'iui:ready', token: tokenA, protocol: 1 },
    })).toMatchObject({ ok: false, error: { code: 'DENIED' } });
  });

  it('replayed tokens and cross-session fields are dropped', () => {
    const token = createWidgetToken();
    const c = new WidgetChannel({ widgetId: 'w1', sessionId: 's1', artifactId: 'a1', revision: 1, token });
    // Messages before handshake are dropped, including valid-looking requests.
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r1', method: 'state.patch', params: { partial: { $x: 1 } } }))
      .toMatchObject({ ok: false, error: { code: 'DENIED' }, drop: true });
    // A ready from a non-opaque origin (e.g. parent page origin) is denied.
    expect(c.acceptParentReady({ origin: 'https://app.example', sourceMatches: true, data: { type: 'iui:ready', token, protocol: 1 } }))
      .toMatchObject({ ok: false, error: { code: 'DENIED' } });
    expect(c.acceptParentReady({ origin: 'null', sourceMatches: true, data: { type: 'iui:ready', token, protocol: 1 } }).ok).toBe(true);
    // Replay of ready is denied.
    expect(c.acceptParentReady({ origin: 'null', sourceMatches: true, data: { type: 'iui:ready', token, protocol: 1 } }))
      .toMatchObject({ ok: false, error: { code: 'DENIED' } });
    // Cross-session fields cannot be smuggled through params.
    expect(c.acceptWidgetMessage({
      type: 'iui:request', id: 'r2', method: 'state.patch', params: { partial: { $x: 1 }, sessionId: 's2' },
    })).toMatchObject({ ok: false, drop: true });
    expect(c.acceptWidgetMessage({
      type: 'iui:request', id: 'r3', method: 'sendPrompt', params: { text: 'hi', artifactId: 'other' },
    })).toMatchObject({ ok: false, drop: true });
    // Only the channel's own context is attached to intent actions.
    const intent = c.acceptWidgetMessage({ type: 'iui:request', id: 'r4', method: 'sendPrompt', params: { text: 'hi' } });
    expect(intent).toMatchObject({ ok: true, value: { action: { kind: 'intent', requiresConfirmation: true } } });
    expect(parseWidgetMessage({ type: 'iui:request', id: 'r5', method: 'openLink', params: { url: 'file:///etc/passwd' } }).ok).toBe(false);
  });

  it('sandbox defaults keep CSP network-free, iframe opaque and srcdoc token-scoped', () => {
    expect(WIDGET_SANDBOX).toBe('allow-scripts');
    expect(buildWidgetCsp()).toContain("connect-src 'none'");
    expect(buildWidgetCsp()).toContain("default-src 'none'");
    const token = createWidgetToken();
    const program: WidgetProgram = {
      kind: 'widget',
      fields: { title: 'Test', css: '', html: '<p>ok</p>' },
    };
    const html = buildWidgetSrcdoc(program, {
      token, widgetId: 'w1', sessionId: 's1', artifactId: 'a1', revision: 1,
    });
    expect(html).toContain(token);
    expect(html).toContain('Content-Security-Policy');
    expect(html).not.toMatch(/allow-same-origin/);
  });
});
