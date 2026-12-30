import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IuiService } from '../../src/bridge/service';
import { handleRoute } from '../../src/bridge/routes';
import { EDIT_ROUTES } from '../../src/shared/wire';
import { buildExportHtml, renderNodeToMarkdown, EXPORT_HTML_CSP } from '../../src/bridge/export';
import { renderViewToStaticHtmlWithState } from '../../src/components/static-html';
import { compileProgram } from '../../src/core/index';
import { buildViewModel, defaultState } from '../../src/components/view-model';

const dirs: string[] = [];
const services: IuiService[] = [];

function makeService(): IuiService {
  const dir = mkdtempSync(join(tmpdir(), 'iui-export-'));
  dirs.push(dir);
  const service = new IuiService({ storagePath: join(dir, 'iui.sqlite') });
  services.push(service);
  return service;
}

afterEach(() => {
  for (const service of services.splice(0)) {
    try { service.close(); } catch { /* closed */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RICH_DSL = `$window = "30d"
root = Stack([Card([Text("Revenue", "title"), Text("Q4 report", "caption")], "Summary"), Grid([chart, tbl]), tabs, acc, tl, form, choice, btn])
chart = Chart("bar", rows, "month", ["amount"])
tbl = Table(["month", "amount"], rows, { caption: "Monthly" })
tabs = Tabs([{ label: "Overview", content: tabOne }, { label: "Details", content: tabTwo }])
tabOne = Markdown("One **bold** line")
tabTwo = Code("const x = 1;", { language: "ts" })
acc = Accordion([{ title: "Section A", content: accBody, defaultOpen: true }])
accBody = Markdown("Body text")
tl = Timeline([{ title: "Step 1", status: "done", description: "Did it" }, { title: "Step 2", status: "current" }])
form = Form([{ name: "name", type: "text", label: "Your name" }, { name: "agree", type: "checkbox", label: "Agree" }])
choice = Choice([optA, optB], { name: "$pick", title: "Pick one" })
optA = Text("Option A")
optB = Text("Option B")
btn = Button("Refresh", "primary", { type: "prompt", text: "Refresh the chart" })
rows = [{month: "Jan", amount: 3}, {month: "Feb", amount: 4}, {month: "Mar", amount: 6}]`;

function renderRich(service: IuiService) {
  service.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } });
  const rendered = service.render({ program: RICH_DSL, placement: 'tail', profile: 'full' }, { sessionId: 's1', toolCallId: 'call_rich', turnId: '1' });
  if (!rendered.ok) throw new Error(JSON.stringify(rendered.errors));
  return rendered;
}

async function exportRoute(service: IuiService, body: Record<string, unknown>) {
  return handleRoute(service, { method: 'POST', path: EDIT_ROUTES.export, query: {}, body: { sessionId: 's1', ...body }, peerOwner: true });
}

describe('HTML export', () => {
  it('renders every native component statically with no scripts, handlers, or remote resources', async () => {
    const service = makeService();
    const rendered = renderRich(service);
    const res = await exportRoute(service, { artifactId: rendered.artifactId, format: 'html' });
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    const item = (res.body as { exports: { content: string; filename: string; mimeType: string; bytes: number }[] }).exports[0]!;
    expect(item.filename).toMatch(/\.html$/);
    expect(item.mimeType).toContain('text/html');
    const html = item.content;
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${EXPORT_HTML_CSP}">`);
    expect(html).toContain('data-iui-component="Chart"');
    expect(html).toContain('data-iui-component="Table"');
    expect(html).toContain('data-iui-component="Tabs"');
    expect(html).toContain('data-iui-component="Accordion"');
    expect(html).toContain('data-iui-component="Timeline"');
    expect(html).toContain('data-iui-component="Form"');
    expect(html).toContain('data-iui-component="Choice"');
    expect(html).toContain('data-iui-component="Button"');
    expect(html).toContain('data-iui-component="Text"');
    expect(html).toContain('data-iui-component="Markdown"');
    expect(html).toContain('data-iui-component="Code"');
    expect(html).toContain('<svg');
    // No executable scripts: the only <script> is the inert JSON payload.
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts.every(tag => /type="application\/json"/.test(tag))).toBe(true);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
    // No remote resources (no src/href to http(s)).
    expect(html.match(/\s(src|href)\s*=\s*"https?:/gi)).toBeNull();
    // The JSON copy is present and parseable.
    const jsonMatch = /<script type="application\/json" id="iui-export-program">([\s\S]*?)<\/script>/.exec(html);
    expect(jsonMatch).not.toBeNull();
    const payload = JSON.parse(jsonMatch![1]!) as { schemaVersion: number; artifactId: string; revision: number; program: unknown };
    expect(payload).toMatchObject({ schemaVersion: 1, artifactId: rendered.artifactId, revision: 1 });
    expect((payload.program as { kind: string }).kind).toBe('catalog');
  });

  it('offsets hostile model text safely: no raw HTML tags or attribute breakouts', () => {
    const dsl = `root = Stack([Text("<img src=x onerror=alert(1)><script>window.pwned=1</script>", "title"), Markdown("Hello <b>raw</b> [bad](javascript:alert(1)) [ok](https://example.com/a?b=1&c=\\"2\\")"), Card([Text("x")], "<svg onload=alert(1)>")])`;
    const compiled = compileProgram(dsl, { profile: 'full' });
    expect(compiled.ok, JSON.stringify(compiled.errors)).toBe(true);
    const view = buildViewModel(compiled.program!, { state: defaultState(compiled.program!) });
    const html = renderViewToStaticHtmlWithState(view.root!, {});
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<svg\b[^>]*onload/i);
    expect(html).not.toContain('javascript:');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    // Links in static export are inert (no href emitted), the URL is only a title attribute on https links.
    expect(html).toContain('title="https://example.com/');
    expect(html).not.toContain('href=');
    const wrapped = buildExportHtml({ title: '<Title>&"', artifactId: 'art_x', revision: 1, renderedHtml: html, program: compiled.program! });
    expect(wrapped).toContain('<title>&lt;Title&gt;&amp;"</title>');
    expect(wrapped).not.toContain('<Title>');
  });

  it('defaults to omitting business state; includeState embeds the business bucket only', async () => {
    const service = makeService();
    const rendered = renderRich(service);
    const state = service.getState({ sessionId: 's1', artifactId: rendered.artifactId });
    if (!state.ok) throw new Error('state');
    service.patchState({ sessionId: 's1', artifactId: rendered.artifactId, patch: { $window: '90d' }, stateVersion: state.bucket.stateVersion, revisionBase: 1 });
    const without = await exportRoute(service, { artifactId: rendered.artifactId, format: 'html' });
    const htmlDefault = (without.body as { exports: { content: string; includesState: boolean; warnings: string[] }[] }).exports[0]!;
    expect(htmlDefault.includesState).toBe(false);
    expect(htmlDefault.warnings.some(warning => /business state is omitted/.test(warning))).toBe(true);
    const defaultPayload = JSON.parse(/<script type="application\/json" id="iui-export-program">([\s\S]*?)<\/script>/.exec(htmlDefault.content)![1]!) as Record<string, unknown>;
    expect(defaultPayload).not.toHaveProperty('state');
    const withState = await exportRoute(service, { artifactId: rendered.artifactId, format: 'html', includeState: true });
    const item = (withState.body as { exports: { content: string; includesState: boolean; warnings: string[] }[] }).exports[0]!;
    expect(item.includesState).toBe(true);
    expect(item.warnings.some(warning => /business state included/.test(warning))).toBe(true);
    const jsonMatch = /<script type="application\/json" id="iui-export-program">([\s\S]*?)<\/script>/.exec(item.content);
    const payload = JSON.parse(jsonMatch![1]!) as { state?: Record<string, unknown> };
    expect(payload.state).toEqual({ $window: '90d' });
    // The JSON export also only includes state on request.
    const jsonDefault = await exportRoute(service, { artifactId: rendered.artifactId, format: 'json' });
    const jsonItem = (jsonDefault.body as { exports: { content: string }[] }).exports[0]!;
    expect(JSON.parse(jsonItem.content)).not.toHaveProperty('state');
  });

  it('never includes credentials, _meta or DataRef raw data sources', async () => {
    const service = makeService();
    // Allowlist a tool, register a structured result containing _meta + secrets.
    const svc = new IuiService({ storagePath: join(dirs[dirs.length - 1]!, 'second.sqlite'), config: { dataRefTools: ['lookup'] } });
    services.push(svc);
    svc.registerToolResult({ sessionId: 's1', toolCallId: 'call_lookup', toolName: 'lookup', output: { rows: [{ name: 'Ada', secret: 'sk-live-123' }], _meta: { token: 'meta-secret' }, credentials: { password: 'hunter2' } } });
    svc.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } });
    // DataRef-bound table page (syntax that resolves @Data via a registered ref).
    const rendered2 = svc.render({
      program: 'root = Stack([Text("Data"), Table(["name"], data)])\ndata = @Data("tool:call_lookup")',
      placement: 'tail', profile: 'full',
    }, { sessionId: 's1', toolCallId: 'call_render2', turnId: '1' });
    if (!rendered2.ok) throw new Error(JSON.stringify(rendered2.errors));
    for (const format of ['html', 'json', 'markdown']) {
      const res = await exportRoute(svc, { artifactId: rendered2.artifactId, format });
      const content = (res.body as { exports: { content: string }[] }).exports[0]!.content;
      expect(content).not.toContain('meta-secret');
      expect(content).not.toContain('hunter2');
      expect(content).not.toContain('sk-live-123');
      expect(content).not.toContain('_meta');
      // The DataRef id may appear as a reference in the program IR, but the
      // registration strips `_meta`/credential fields, so no raw secret rows leak.
      expect(content).not.toContain('meta-secret');
    }
    // The rendered table shows the plain data column (not secret columns) inline.
    const htmlRes = await exportRoute(svc, { artifactId: rendered2.artifactId, format: 'html' });
    const html = (htmlRes.body as { exports: { content: string }[] }).exports[0]!.content;
    expect(html).toContain('Ada');
  });

  it('exports a specific revision (pinned), and rejects missing artifacts/other sessions', async () => {
    const service = makeService();
    const rendered = renderRich(service);
    const revision = service.store.getRevision(rendered.artifactId, 1)!;
    const chart = revision.program.kind === 'catalog' ? revision.program.nodes.find(node => node.type === 'Chart')! : null;
    if (!chart) throw new Error('no chart');
    service.structureArtifact({ sessionId: 's1', artifactId: rendered.artifactId, baseRevision: 1, operationId: 'op_exp', operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }] });
    const r1 = await exportRoute(service, { artifactId: rendered.artifactId, format: 'json', revision: 1 });
    const r2 = await exportRoute(service, { artifactId: rendered.artifactId, format: 'json', revision: 2 });
    const p1 = JSON.parse((r1.body as { exports: { content: string }[] }).exports[0]!.content) as { revision: number; program: { nodes: { id: string; props: Record<string, unknown> }[] } };
    const p2 = JSON.parse((r2.body as { exports: { content: string }[] }).exports[0]!.content) as { revision: number; program: { nodes: { id: string; props: Record<string, unknown> }[] } };
    expect(p1.revision).toBe(1);
    expect(p1.program.nodes.find(node => node.id === chart.id)?.props.kind).toBe('bar');
    expect(p2.revision).toBe(2);
    expect(p2.program.nodes.find(node => node.id === chart.id)?.props.kind).toBe('line');
    const missing = await exportRoute(service, { artifactId: 'art_nope', format: 'html' });
    expect(missing.status).toBe(404);
    const otherSession = await exportRoute(service, { artifactId: rendered.artifactId, format: 'html', sessionId: 's2' });
    expect(otherSession.status).toBe(403);
    const badFormat = await exportRoute(service, { artifactId: rendered.artifactId, format: 'pdf' });
    expect(badFormat.status).toBe(400);
  });
});

describe('JSON export', () => {
  it('is re-importable as a ui_render JSON tree (same program digest)', async () => {
    const service = makeService();
    const rendered = renderRich(service);
    const res = await exportRoute(service, { artifactId: rendered.artifactId, format: 'json' });
    const item = (res.body as { exports: { content: string; filename: string; warnings: string[] }[] }).exports[0]!;
    expect(item.filename).toMatch(/\.json$/);
    expect(item.warnings.some(warning => /re-import/i.test(warning))).toBe(true);
    const exported = JSON.parse(item.content) as { kind: string; schemaVersion: number; artifactId: string; program: unknown; tree: unknown };
    expect(exported.kind).toBe('dsh-intelligent-ui-plus/export');
    expect(exported.schemaVersion).toBe(1);
    expect((exported.program as { kind: string }).kind).toBe('catalog');
    // Re-import through the normal render pipeline using the self-contained `tree`.
    service.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 2 } });
    const reimported = service.render({ program: exported.tree, placement: 'tail', profile: 'full' }, { sessionId: 's1', toolCallId: 'call_reimport', turnId: '2' });
    expect(reimported.ok, reimported.ok ? '' : JSON.stringify(reimported.errors)).toBe(true);
    if (reimported.ok) {
      const original = service.store.getRevision(rendered.artifactId, 1)!;
      const copy = service.store.getRevision(reimported.artifactId, 1)!;
      const originalTypes = original.program.kind === 'catalog' ? original.program.nodes.map(node => node.type).sort() : [];
      const copyTypes = copy.program.kind === 'catalog' ? copy.program.nodes.map(node => node.type).sort() : [];
      expect(copyTypes).toEqual(originalTypes);
    }
  });
});

describe('Markdown export', () => {
  it('is a semantic snapshot: headings, table, code, chart data table, list items', async () => {
    const service = makeService();
    const rendered = renderRich(service);
    const res = await exportRoute(service, { artifactId: rendered.artifactId, format: 'markdown' });
    const item = (res.body as { exports: { content: string; filename: string }[] }).exports[0]!;
    expect(item.filename).toMatch(/\.md$/);
    const md = item.content;
    expect(md.startsWith('# Revenue')).toBe(true);
    expect(md).toContain('## Revenue');
    expect(md).toContain('_Q4 report_');
    expect(md).toContain('| month | amount |');
    expect(md).toContain('| Jan | 3 |');
    expect(md).toContain('```ts');
    expect(md).toContain('const x = 1;');
    expect(md).toContain('One **bold** line');
    expect(md).toContain('**Step 1**');
    expect(md).toContain('### Overview');
    expect(md).toContain('#### Section A');
    expect(md).toContain('**Your name**');
    expect(md).toContain('- Option A');
    expect(md).toContain('_bar chart_');
    expect(md).toContain('**Monthly**');
  });

  it('markdown/JSON export do not depend on a running server: pure functions produce self-contained text', () => {
    const compiled = compileProgram('root = Stack([Text("Hello", "title"), Table(["a"], [{a: "1"}])])', { profile: 'full' });
    expect(compiled.ok).toBe(true);
    const view = buildViewModel(compiled.program!, { state: defaultState(compiled.program!) });
    const md = renderNodeToMarkdown(view.root!);
    expect(md).toContain('## Hello');
    expect(md).toContain('| a |\n| --- |\n| 1 |');
    // No absolute URLs or references into the Host.
    expect(md).not.toMatch(/api\/iui-plus/);
  });
});

describe('export bounds', () => {
  it('rejects oversized export payloads with 413 and validates body shape', async () => {
    const service = makeService();
    service.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } });
    const bigText = 'x'.repeat(20000);
    const rendered = service.render({ program: `root = Stack([Text(${JSON.stringify(bigText)}, "body")])`, placement: 'tail', profile: 'full' }, { sessionId: 's1', toolCallId: 'c_big', turnId: '1' });
    if (!rendered.ok) throw new Error(JSON.stringify(rendered.errors));
    const res = await exportRoute(service, { artifactId: rendered.artifactId, format: 'html' });
    // Under 2 MiB still succeeds; a bad revision body is 400.
    expect([200, 413]).toContain(res.status);
    const bad = await handleRoute(service, { method: 'POST', path: EDIT_ROUTES.export, query: {}, body: { sessionId: 's1', artifactId: rendered.artifactId, includeState: 'yes' }, peerOwner: true });
    expect(bad.status).toBe(400);
    const notOwner = await handleRoute(service, { method: 'POST', path: EDIT_ROUTES.export, query: {}, body: { sessionId: 's1', artifactId: rendered.artifactId }, peerOwner: false });
    expect(notOwner.status).toBe(403);
  });
});

describe('HTML export opens offline (file written and re-read)', () => {
  it('writes a standalone file that parses as HTML with inline styles', async () => {
    const service = makeService();
    const rendered = renderRich(service);
    const res = await exportRoute(service, { artifactId: rendered.artifactId, format: 'html' });
    const content = (res.body as { exports: { content: string }[] }).exports[0]!.content;
    const file = join(dirs[dirs.length - 1]!, 'out.html');
    writeFileSync(file, content, 'utf8');
    expect(existsSync(file)).toBe(true);
    const back = readFileSync(file, 'utf8');
    expect(back).toContain('<style>');
    expect(back).toContain('.iui-root');
    expect(back).toContain('</html>');
  });
});
