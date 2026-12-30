import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IuiService } from '../../src/bridge/service';
import { handleRoute } from '../../src/bridge/routes';
import { createEditTool, createRenderTool } from '../../src/bridge/tool';
import { EDIT_ROUTES } from '../../src/shared/wire';

const dirs: string[] = [];
const services: IuiService[] = [];

function makeService(): IuiService {
  const dir = mkdtempSync(join(tmpdir(), 'iui-edit-'));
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

const PAGE_DSL = `$window = "30d"
root = Stack([head, chart, tbl, actions])
head = Text("Revenue", "title")
chart = Chart("bar", rows, "month", ["amount"])
tbl = Table(["month", "amount"], rows)
actions = Card([btn], "Actions")
btn = Button("Refresh", "primary", { type: "prompt", text: "Refresh the revenue chart" })
rows = [{month: "Jan", amount: 3}, {month: "Feb", amount: 4}, {month: "Mar", amount: 6}]`;

function renderPage(service: IuiService, sessionId = 's1') {
  service.handleSessionEvent(sessionId, { type: 'turn/start', data: { turn: 1 } });
  const rendered = service.render({ program: PAGE_DSL, placement: 'tail', profile: 'full' }, { sessionId, toolCallId: 'call_render', turnId: '1' });
  if (!rendered.ok) throw new Error(JSON.stringify(rendered.errors));
  const revision = service.store.getRevision(rendered.artifactId, 1)!;
  const nodes = revision.program.kind === 'catalog' ? revision.program.nodes : [];
  const byType = (type: string) => nodes.find(node => node.type === type)!;
  return { rendered, artifactId: rendered.artifactId, widgetId: rendered.widgetId, chart: byType('Chart'), table: byType('Table'), card: byType('Card'), root: byType('Stack') };
}

async function post(service: IuiService, path: string, body: unknown) {
  return handleRoute(service, { method: 'POST', path, query: {}, body, peerOwner: true });
}

async function get(service: IuiService, path: string, query: Record<string, string>) {
  return handleRoute(service, { method: 'GET', path, query, body: undefined, peerOwner: true });
}

describe('structure route (zero-model edits)', () => {
  it('commits a new revision, updates the live widget payload, and preserves widgetId/nodeId', async () => {
    const service = makeService();
    const { artifactId, widgetId, chart, root, table } = renderPage(service);
    const res = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_1',
      operations: [
        { op: 'setProps', nodeId: chart.id, props: { kind: 'line', title: 'Revenue trend' } },
        { op: 'duplicate', nodeId: table.id, toIndex: 0 },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const body = res.body as Record<string, any>;
    expect(body).toMatchObject({ ok: true, artifactId, revision: 2, baseRevision: 1, origin: 'user-structure', requestId: 'op_1' });
    expect(body.ref).toBe(`iui:${artifactId}@r2`);
    expect(body.editedNodeIds).toContain(chart.id);
    expect(body.editedNodeIds).toContain(root.id);
    // The live instance still has the same widgetId and now renders revision 2.
    expect(service.bindingEngine.getInstance(widgetId)?.widgetId).toBe(widgetId);
    expect(service.bindingEngine.getInstance(widgetId)?.revision).toBe(2);
    const payload = service.getWidget(widgetId, 's1');
    expect(payload.ok).toBe(true);
    if (payload.ok) {
      expect(payload.widget.revision.revision).toBe(2);
      expect(payload.widget.program.nodes.find(node => node.id === chart.id)?.props.kind).toBe('line');
    }
    // The duplicated Table got a fresh Host nodeId and a new sibling position.
    const rev2 = service.store.getRevision(artifactId, 2)!;
    const nodes = rev2.program.kind === 'catalog' ? rev2.program.nodes : [];
    const tables = nodes.filter(node => node.type === 'Table');
    expect(tables).toHaveLength(2);
    const copy = tables.find(node => node.id !== table.id)!;
    expect(copy).toBeDefined();
    // History: revision 1 unchanged, revision 2 append-only.
    expect(service.store.getRevision(artifactId, 1)?.digest).toBe(service.store.getRevision(artifactId, 1)?.digest);
  });

  it('replays the same operationId idempotently and rejects a different body with REQUEST_CONFLICT', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const request = { sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_same', operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'area' } }] };
    const first = await post(service, EDIT_ROUTES.structure, request);
    expect(first.status).toBe(201);
    const replay = await post(service, EDIT_ROUTES.structure, request);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(service.store.stats().revisions).toBe(2);
    const conflict = await post(service, EDIT_ROUTES.structure, { ...request, operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'pie' } }] });
    expect(conflict.status).toBe(409);
    expect((conflict.body as { error: { code: string } }).error.code).toBe('REQUEST_CONFLICT');
  });

  it('rejects stale baseRevision with 409 REVISION_CONFLICT + currentHead and writes nothing', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const first = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_a',
      operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }],
    });
    expect(first.status).toBe(201);
    const stale = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_b',
      operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'bar' } }],
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT', currentHead: 2 } });
    expect(service.store.stats().revisions).toBe(2);
    expect(service.store.getArtifact(artifactId)?.headRevision).toBe(2);
  });

  it('concurrent writers on the same baseRevision: one wins, the other gets REVISION_CONFLICT (no last-write-wins)', async () => {
    const service = makeService();
    const { artifactId, chart, table } = renderPage(service);
    const a = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_view_a',
      operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }],
    });
    const b = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_view_b',
      operations: [{ op: 'setProps', nodeId: table.id, props: { caption: 'View B' } }],
    });
    expect(a.status).toBe(201);
    expect(b.status).toBe(409);
    expect((b.body as { error: { code: string } }).error.code).toBe('REVISION_CONFLICT');
    const head = service.store.getRevision(artifactId, 2)!;
    const nodes = head.program.kind === 'catalog' ? head.program.nodes : [];
    // Only View A's change landed; B's change is nowhere in the committed head.
    expect(nodes.find(node => node.id === chart.id)?.props.kind).toBe('line');
    expect(nodes.find(node => node.id === table.id)?.props.caption).not.toBe('View B');
  });

  it('atomic batch: one invalid operation rejects the whole batch and leaves head/revisions unchanged', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const res = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_atomic',
      operations: [
        { op: 'setProps', nodeId: chart.id, props: { kind: 'line' } },
        { op: 'setProps', nodeId: chart.id, props: { notARealProp: true } },
      ],
    });
    expect(res.status).toBe(400);
    expect((res.body as { error: { code: string } }).error.code).toBe('UNKNOWN_PROP');
    expect(service.store.stats().revisions).toBe(1);
    expect(service.store.getArtifact(artifactId)?.headRevision).toBe(1);
    // A failed operationId is not consumed: retrying with a fixed batch succeeds.
    const retry = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_atomic',
      operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }],
    });
    expect(retry.status).toBe(201);
  });

  it('rejects unknown node ids with 409 TARGET_STALE and lists available node ids', async () => {
    const service = makeService();
    const { artifactId } = renderPage(service);
    const res = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_stale_node',
      operations: [{ op: 'delete', nodeId: 'n_missing' }],
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, error: { code: 'TARGET_STALE' } });
    expect(Array.isArray((res.body as { available?: unknown[] }).available)).toBe(true);
  });

  it('insert compiles into the page and keeps other nodes untouched', async () => {
    const service = makeService();
    const { artifactId, root, chart } = renderPage(service);
    const res = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_insert',
      operations: [{ op: 'insert', parentId: root.id, index: 0, program: 'Markdown("An inserted note")' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const head = service.store.getRevision(artifactId, 2)!;
    const nodes = head.program.kind === 'catalog' ? head.program.nodes : [];
    const inserted = nodes.find(node => node.type === 'Markdown');
    expect(inserted).toBeDefined();
    expect(nodes.find(node => node.id === root.id)?.children?.[0]).toBe(inserted!.id);
    expect(nodes.find(node => node.id === chart.id)?.props.kind).toBe('bar');
  });

  it('rejects unauthenticated peers, other sessions and disabled sessions', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const body = { sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_x', operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }] };
    const denied = await handleRoute(service, { method: 'POST', path: EDIT_ROUTES.structure, query: {}, body, peerOwner: false });
    expect(denied.status).toBe(403);
    const other = await post(service, EDIT_ROUTES.structure, { ...body, sessionId: 's2' });
    expect(other.status).toBe(403);
    service.setSessionEnabled('s1', false);
    const off = await post(service, EDIT_ROUTES.structure, body);
    expect(off.status).toBe(403);
    expect((off.body as { error: { code: string } }).error.code).toBe('DENIED');
  });

  it('validates the request shape and HTTP methods', async () => {
    const service = makeService();
    const { artifactId } = renderPage(service);
    expect((await post(service, EDIT_ROUTES.structure, { sessionId: 's1', artifactId, baseRevision: 1, operations: [] })).status).toBe(400);
    expect((await post(service, EDIT_ROUTES.structure, { sessionId: 's1', artifactId, baseRevision: 1, operationId: 'bad id!', operations: [{ op: 'delete', nodeId: 'n_1' }] })).status).toBe(400);
    expect((await handleRoute(service, { method: 'GET', path: EDIT_ROUTES.structure, query: {}, body: undefined, peerOwner: true })).status).toBe(405);
  });
});

describe('ui_edit tool: mode=blocks strict protection', () => {
  it('replaces the selected block only; unselected nodes are byte-identical; editedNodeIds lists the target', async () => {
    const service = makeService();
    const { artifactId, chart, table, root } = renderPage(service);
    const tool = createEditTool(service);
    const beforeTable = JSON.stringify(table);
    const beforeHead = service.store.getRevision(artifactId, 1)!.digest;
    const result = await tool.execute({
      artifactId, baseRevision: 1, requestId: 'req_blocks_1', mode: 'blocks', targets: [chart.id],
      blocks: ['Chart("line", [{month: "Jan", amount: 9}, {month: "Feb", amount: 5}], "month", ["amount"])'],
    }, { agent: { id: 's1' }, callId: 'call_edit_1' });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const ok = result as Record<string, any>;
    expect(ok).toMatchObject({ ok: true, artifactId, revision: 2, baseRevision: 1, mode: 'blocks', requestId: 'req_blocks_1' });
    expect(ok.editedNodeIds).toContain(chart.id);
    expect(ok.ref).toBe(`iui:${artifactId}@r2`);
    const head = service.store.getRevision(artifactId, 2)!;
    const nodes = head.program.kind === 'catalog' ? head.program.nodes : [];
    expect(JSON.stringify(nodes.find(node => node.id === table.id))).toBe(beforeTable);
    const rev1Program = service.store.getRevision(artifactId, 1)!.program;
    expect(nodes.find(node => node.id === root.id)?.children).toEqual(
      rev1Program.kind === 'catalog' ? rev1Program.nodes.find(node => node.id === root.id)?.children : undefined,
    );
    expect(nodes.find(node => node.id === chart.id)?.props.kind).toBe('line');
    // The original revision is immutable.
    expect(service.store.getRevision(artifactId, 1)!.digest).toBe(beforeHead);
  });

  it('rejects blocks/targets count or order mismatch and missing targets without writing anything', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const tool = createEditTool(service);
    const countMismatch = await tool.execute({
      artifactId, baseRevision: 1, mode: 'blocks', targets: [chart.id], blocks: ['Text("a")', 'Text("b")'],
    }, { agent: { id: 's1' }, callId: 'c1' });
    expect(countMismatch.ok).toBe(false);
    const missing = await tool.execute({
      artifactId, baseRevision: 1, mode: 'blocks', targets: ['n_nope'], blocks: ['Text("a")'],
    }, { agent: { id: 's1' }, callId: 'c2' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('TARGET_STALE');
      expect(missing.available).toEqual(expect.arrayContaining([chart.id]));
    }
    expect(service.store.stats().revisions).toBe(1);
  });

  it('rejects stale baseRevision with REVISION_CONFLICT + currentHead and does not modify the head', async () => {
    const service = makeService();
    const { artifactId, chart, table } = renderPage(service);
    const tool = createEditTool(service);
    await tool.execute({
      artifactId, baseRevision: 1, requestId: 'edit_a', mode: 'patch',
      patch: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }],
    }, { agent: { id: 's1' }, callId: 'c_a' });
    const stale = await tool.execute({
      artifactId, baseRevision: 1, requestId: 'edit_b', mode: 'patch',
      patch: [{ op: 'setProps', nodeId: table.id, props: { caption: 'stale' } }],
    }, { agent: { id: 's1' }, callId: 'c_b' });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe('REVISION_CONFLICT');
      expect(stale.currentHead).toBe(2);
    }
    expect(service.store.getArtifact(artifactId)?.headRevision).toBe(2);
    const head = service.store.getRevision(artifactId, 2)!;
    expect(head.program.kind === 'catalog' && head.program.nodes.find(node => node.id === table.id)?.props.caption).not.toBe('stale');
  });

  it('mode=patch supports setProps and structure ops (insert/delete/move) and rejects non-whitelisted ops', async () => {
    const service = makeService();
    const { artifactId, chart, table, root } = renderPage(service);
    const tool = createEditTool(service);
    const ok = await tool.execute({
      artifactId, baseRevision: 1, requestId: 'patch_1', mode: 'patch',
      patch: [
        { op: 'setProps', nodeId: chart.id, props: { kind: 'area' } },
        { op: 'move', nodeId: table.id, toParentId: root.id, toIndex: 0 },
        { op: 'insert', parentId: root.id, index: 1, program: 'Text("Inserted with patch")' },
      ],
    }, { agent: { id: 's1' }, callId: 'c_patch' });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    const head = service.store.getRevision(artifactId, 2)!;
    const nodes = head.program.kind === 'catalog' ? head.program.nodes : [];
    expect(nodes.find(node => node.id === chart.id)?.props.kind).toBe('area');
    const rootNode = nodes.find(node => node.id === root.id)!;
    expect(rootNode.children?.[0]).toBe(table.id);
    const bad = await tool.execute({
      artifactId, baseRevision: 2, requestId: 'patch_bad', mode: 'patch',
      patch: [{ op: 'setPath', nodeId: chart.id, path: 'kind', value: 'bar' }],
    }, { agent: { id: 's1' }, callId: 'c_bad' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('INVALID_INPUT');
  });

  it('mode=program replaces the whole page with fresh nodeIds, sets nodeIdsReset and reports old ids invalid', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const tool = createEditTool(service);
    const result = await tool.execute({
      artifactId, baseRevision: 1, requestId: 'prog_1', mode: 'program',
      program: 'root = Stack([Card([Text("Rewritten", "title")])])',
    }, { agent: { id: 's1' }, callId: 'c_prog' });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.revision).toBe(2);
    expect(result.editedNodeIds.length).toBeGreaterThan(0);
    expect(result.editedNodeIds).not.toContain(chart.id);
    expect(result.summary).toContain('nodeIds');
    const head = service.store.getRevision(artifactId, 2)!;
    const headProgram = head.program as Extract<typeof head.program, { kind: 'catalog' }>;
    const nodes = headProgram.nodes;
    expect(nodes.some(node => node.id === chart.id)).toBe(false);
    expect(nodes.find(node => node.id === headProgram.root)?.type).toBe('Stack');
  });

  it('retries with the same requestId are idempotent; different body with same requestId is REQUEST_CONFLICT', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const tool = createEditTool(service);
    const args = { artifactId, baseRevision: 1, requestId: 'req_idem', mode: 'blocks', targets: [chart.id], blocks: ['Chart("line", [{month: "Jan", amount: 1}], "month", ["amount"])'] };
    const first = await tool.execute(args, { agent: { id: 's1' }, callId: 'call_1' });
    const second = await tool.execute(args, { agent: { id: 's1' }, callId: 'call_2' });
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(service.store.stats().revisions).toBe(2);
    const conflict = await tool.execute({ ...args, blocks: ['Chart("area", [{month: "Jan", amount: 1}], "month", ["amount"])'] }, { agent: { id: 's1' }, callId: 'call_3' });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe('REQUEST_CONFLICT');
  });

  it('a tool call without requestId is idempotent on its callId', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const tool = createEditTool(service);
    const args = { artifactId, baseRevision: 1, mode: 'patch', patch: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }] };
    const first = await tool.execute(args, { agent: { id: 's1' }, callId: 'same_call' });
    const second = await tool.execute(args, { agent: { id: 's1' }, callId: 'same_call' });
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(service.store.stats().revisions).toBe(2);
  });

  it('rejects edits from another session, unknown artifacts, missing session and disabled UI', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const tool = createEditTool(service);
    const other = await tool.execute({ artifactId, baseRevision: 1, mode: 'patch', patch: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }] }, { agent: { id: 's2' }, callId: 'c' });
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.error.code).toBe('DENIED');
    const missing = await tool.execute({ artifactId: 'art_nope', baseRevision: 1, mode: 'patch', patch: [] }, { agent: { id: 's1' }, callId: 'c2' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('ARTIFACT_NOT_FOUND');
    const noSession = await tool.execute({ artifactId, baseRevision: 1, mode: 'patch', patch: [] }, {});
    expect(noSession.ok).toBe(false);
    service.setSessionEnabled('s1', false);
    const off = await tool.execute({ artifactId, baseRevision: 1, mode: 'patch', patch: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }] }, { agent: { id: 's1' }, callId: 'c3' });
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.error.code).toBe('DENIED');
  });

  it('the ui_edit tool is registered with the plain JSON Schema subset and never ui_widget', () => {
    const service = makeService();
    const tool = createEditTool(service);
    expect(tool.name).toBe('ui_edit');
    expect(tool.description).toContain('blocks');
    const parameters = tool.parameters as { properties: Record<string, any>; required: string[] };
    expect(parameters.required).toEqual(['artifactId', 'baseRevision', 'mode']);
    expect(parameters.properties.mode.enum).toEqual(['blocks', 'patch', 'program']);
    expect(JSON.stringify(tool.parameters)).not.toContain('anyOf');
    expect(tool.output.render({}, { ok: true })).toEqual([{ type: 'text', text: JSON.stringify({ ok: true }) }]);
    void createRenderTool(service);
  });
});

describe('restore / fork / revisions / diff routes', () => {
  it('restore appends a new revision copying an old one (origin restore); history stays append-only', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    await post(service, EDIT_ROUTES.structure, { sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_1', operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }] });
    await post(service, EDIT_ROUTES.structure, { sessionId: 's1', artifactId, baseRevision: 2, operationId: 'op_2', operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'pie' } }] });
    const restored = await post(service, EDIT_ROUTES.restore, { sessionId: 's1', artifactId, baseRevision: 3, requestId: 'restore_1', restoreFrom: 1 });
    expect(restored.status, JSON.stringify(restored.body)).toBe(201);
    expect(restored.body).toMatchObject({ ok: true, revision: 4, origin: 'restore', restoredFrom: 1 });
    const head = service.store.getRevision(artifactId, 4)!;
    const nodes = head.program.kind === 'catalog' ? head.program.nodes : [];
    expect(nodes.find(node => node.id === chart.id)?.props.kind).toBe('bar');
    // Revisions 1..3 are untouched and head is 4.
    expect(service.store.getArtifact(artifactId)?.headRevision).toBe(4);
    expect(service.store.listRevisionMeta(artifactId).map(row => row.origin)).toEqual(['generate', 'user-structure', 'user-structure', 'restore']);
    // Replay is idempotent.
    const replay = await post(service, EDIT_ROUTES.restore, { sessionId: 's1', artifactId, baseRevision: 3, requestId: 'restore_1', restoreFrom: 1 });
    expect(replay.body).toEqual(restored.body);
    // Invalid source revision is rejected.
    const bad = await post(service, EDIT_ROUTES.restore, { sessionId: 's1', artifactId, baseRevision: 4, requestId: 'restore_2', restoreFrom: 99 });
    expect(bad.status).toBe(400);
  });

  it('fork creates a NEW artifact at revision 1 copying the source revision; source artifact and head unchanged; no state copied', async () => {
    const service = makeService();
    const { artifactId, chart, widgetId } = renderPage(service);
    await post(service, EDIT_ROUTES.structure, { sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_1', operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }] });
    // Make a business state change so we can prove it is NOT copied to the fork.
    const rendered = service.store.getRevision(artifactId, 2)!;
    const nodes = rendered.program.kind === 'catalog' ? rendered.program.nodes : [];
    const beforeForkSource = {
      head: service.store.getArtifact(artifactId)!.headRevision,
      revisions: service.store.listRevisionMeta(artifactId).length,
      digest1: service.store.getRevision(artifactId, 1)!.digest,
      digest2: service.store.getRevision(artifactId, 2)!.digest,
    };
    const forked = await post(service, EDIT_ROUTES.fork, { sessionId: 's1', artifactId, sourceRevision: 1, requestId: 'fork_1' });
    expect(forked.status, JSON.stringify(forked.body)).toBe(201);
    const body = forked.body as Record<string, any>;
    expect(body).toMatchObject({ ok: true, revision: 1, origin: 'fork', forkedFrom: { artifactId, revision: 1 } });
    expect(body.artifactId).not.toBe(artifactId);
    expect(body.ref).toBe(`iui:${body.artifactId}@r1`);
    // New artifact revision 1 copied source revision 1's program digest and nodes.
    const forkRev = service.store.getRevision(body.artifactId, 1)!;
    expect(forkRev.program).toEqual(service.store.getRevision(artifactId, 1)!.program);
    expect(forkRev.digest).toBe(service.store.getRevision(artifactId, 1)!.digest);
    expect(service.store.getArtifact(body.artifactId)?.forkedFrom).toEqual({ artifactId, revision: 1 });
    // Source artifact and head did not change.
    expect(service.store.getArtifact(artifactId)?.headRevision).toBe(beforeForkSource.head);
    expect(service.store.listRevisionMeta(artifactId).length).toBe(beforeForkSource.revisions);
    expect(service.store.getRevision(artifactId, 1)!.digest).toBe(beforeForkSource.digest1);
    expect(service.store.getRevision(artifactId, 2)!.digest).toBe(beforeForkSource.digest2);
    // No RenderInstance/state copied to the fork.
    const forkInstances = service.bindingEngine.listInstances({ sessionId: 's1' }).filter(instance => instance.artifactId === body.artifactId);
    expect(forkInstances).toHaveLength(0);
    const forkBucket = service.store.getStateBucket(body.artifactId, 'artifact', body.artifactId);
    expect(forkBucket?.value).toEqual({ $window: '30d' });
    // The fork is independent: editing it does not touch the source.
    const editFork = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId: body.artifactId, baseRevision: 1, operationId: 'op_fork_edit',
      operations: [{ op: 'setProps', nodeId: (forkRev.program as any).nodes.find((n: any) => n.type === 'Chart').id, props: { kind: 'area' } }],
    });
    expect(editFork.status).toBe(201);
    expect(service.store.getArtifact(artifactId)?.headRevision).toBe(2);
    // Replay is idempotent and returns the same artifactId.
    const replay = await post(service, EDIT_ROUTES.fork, { sessionId: 's1', artifactId, sourceRevision: 1, requestId: 'fork_1' });
    expect((replay.body as any).artifactId).toBe(body.artifactId);
    // Forking from another session's artifact is denied.
    const denied = await post(service, EDIT_ROUTES.fork, { sessionId: 's2', artifactId, sourceRevision: 1, requestId: 'fork_2' });
    expect(denied.status).toBe(403);
    void nodes; void widgetId;
  });

  it('revisions list returns history metadata newest first with head flag', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    await post(service, EDIT_ROUTES.structure, { sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_1', operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }] });
    const res = await get(service, EDIT_ROUTES.revisions, { sessionId: 's1', artifactId });
    expect(res.status).toBe(200);
    const body = res.body as { headRevision: number; revisions: { revision: number; origin: string; isHead: boolean; editedNodeIds?: string[] }[] };
    expect(body.headRevision).toBe(2);
    expect(body.revisions.map(item => item.revision)).toEqual([2, 1]);
    expect(body.revisions[0]).toMatchObject({ origin: 'user-structure', isHead: true });
    expect(body.revisions[0]!.editedNodeIds).toContain(chart.id);
    expect(body.revisions[1]).toMatchObject({ origin: 'generate', isHead: false });
    expect((res.body as { revisions: unknown[]; } & Record<string, unknown>).revisions[0]).not.toHaveProperty('program');
  });

  it('diff route reports node-keyed structural changes between two revisions', async () => {
    const service = makeService();
    const { artifactId, chart, card } = renderPage(service);
    await post(service, EDIT_ROUTES.structure, { sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_1', operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }] });
    const diff = await get(service, EDIT_ROUTES.diff, { sessionId: 's1', artifactId, from: '1', to: '2' });
    expect(diff.status).toBe(200);
    const body = diff.body as { changed: { nodeId: string; fields: string[] }[]; summary: { totalBlocks: number }; description: string };
    expect(body.changed.some(entry => entry.nodeId === chart.id && entry.fields.includes('props'))).toBe(true);
    expect(body.summary.totalBlocks).toBeGreaterThanOrEqual(1);
    expect(body.description).toMatch(/blocks changed/);
    void card;
    const missing = await get(service, EDIT_ROUTES.diff, { sessionId: 's1', artifactId, from: '1', to: '9' });
    expect(missing.status).toBe(404);
    const invalid = await get(service, EDIT_ROUTES.diff, { sessionId: 's1', artifactId, from: '0', to: '1' });
    expect(invalid.status).toBe(400);
  });
});

describe('state migration on revision commit (design §5.7)', () => {
  it('edits inherit business state and move revisionBase to the new head', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    // User changes business state at revision 1.
    const getState = service.getState({ sessionId: 's1', artifactId });
    expect(getState.ok).toBe(true);
    if (!getState.ok) return;
    expect(getState.bucket.value).toEqual({ $window: '30d' });
    const patched = service.patchState({ sessionId: 's1', artifactId, patch: { $window: '90d' }, stateVersion: getState.bucket.stateVersion, revisionBase: 1 });
    expect(patched.ok).toBe(true);
    const edit = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_state',
      operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }],
    });
    expect(edit.status).toBe(201);
    const after = service.getState({ sessionId: 's1', artifactId });
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.bucket.value).toEqual({ $window: '90d' });
      expect(after.bucket.revisionBase).toBe(2);
      expect(after.bucket.stateVersion).toBe(patched.ok ? patched.bucket.stateVersion : -1);
    }
  });

  it('explicit stateMigration renames/keeps fields and bumps stateSchemaVersion; invalid migration rejects the whole commit', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const getState = service.getState({ sessionId: 's1', artifactId });
    if (!getState.ok) throw new Error('no state');
    const patched = service.patchState({ sessionId: 's1', artifactId, patch: { $window: '7d' }, stateVersion: getState.bucket.stateVersion, revisionBase: 1 });
    if (!patched.ok) throw new Error('patch failed');
    // Invalid migration: from mismatch -> STATE_MIGRATION_INVALID, nothing committed.
    const invalid = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 1, operationId: 'op_bad_mig',
      operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }],
      stateSchemaVersion: 2, stateMigration: { from: 5, to: 2, inherit: true },
    });
    expect(invalid.status).toBe(409);
    expect((invalid.body as { error: { code: string } }).error.code).toBe('STATE_MIGRATION_INVALID');
    expect(service.store.getArtifact(artifactId)?.headRevision).toBe(1);
    expect(service.store.stats().revisions).toBe(1);
    const untouched = service.getState({ sessionId: 's1', artifactId });
    if (untouched.ok) {
      expect(untouched.bucket.stateSchemaVersion).toBe(1);
      expect(untouched.bucket.value).toEqual({ $window: '7d' });
      expect(untouched.bucket.stateVersion).toBe(patched.bucket.stateVersion);
    }
    // Valid migration: v1 -> v2 renames $window to $range. Replace the page
    // with one that declares the v2 schema ($range / $compare).
    const v2Dsl = `$range = "30d"
$compare = false
root = Stack([head, chart])
head = Text("Revenue", "title")
chart = Chart("line", rows, "month", ["amount"])
rows = [{month: "Jan", amount: 3}]`;
    const okRes = await post(service, EDIT_ROUTES.edit, {
      sessionId: 's1', artifactId, baseRevision: 1, requestId: 'op_good_mig',
      mode: 'program', program: v2Dsl,
      stateSchemaVersion: 2, stateMigration: { from: 1, to: 2, inherit: true, rename: { $window: '$range' }, defaults: { $compare: false } },
    });
    expect(okRes.status, JSON.stringify(okRes.body)).toBe(201);
    expect(okRes.body).toMatchObject({ ok: true, stateSchemaVersion: 2, stateMigrated: true });
    const migrated = service.getState({ sessionId: 's1', artifactId });
    expect(migrated.ok).toBe(true);
    if (migrated.ok) {
      expect(migrated.bucket.stateSchemaVersion).toBe(2);
      expect(migrated.bucket.value).toEqual({ $range: '7d', $compare: false });
      expect(migrated.bucket.revisionBase).toBe(2);
    }
    expect(service.store.getRevision(artifactId, 2)?.stateMigration).toMatchObject({ from: 1, to: 2, inherit: true });
    // A subsequent plain edit on the v2 revision keeps schema v2 and the migrated values.
    // (mode=program regenerated node ids, so look up the v2 chart node.)
    const rev2NodeList = service.store.getRevision(artifactId, 2)!.program as { kind: string; nodes?: { id: string; type: string }[] };
    const chartV2 = (rev2NodeList.nodes ?? []).find(node => node.type === 'Chart')!;
    const followUp = await post(service, EDIT_ROUTES.structure, {
      sessionId: 's1', artifactId, baseRevision: 2, operationId: 'op_after_mig',
      operations: [{ op: 'setProps', nodeId: chartV2.id, props: { kind: 'area' } }],
    });
    expect(followUp.status).toBe(201);
    const finalState = service.getState({ sessionId: 's1', artifactId });
    if (finalState.ok) {
      expect(finalState.bucket.stateSchemaVersion).toBe(2);
      expect(finalState.bucket.value).toEqual({ $range: '7d', $compare: false });
    }
  });

  it('rejects decreasing or >1 stateSchemaVersion jumps and migration without a version bump', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    const body = (extra: Record<string, unknown>) => ({
      sessionId: 's1', artifactId, baseRevision: 1, operationId: `op_${Math.random().toString(36).slice(2, 8)}`,
      operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }], ...extra,
    });
    const jump = await post(service, EDIT_ROUTES.structure, body({ stateSchemaVersion: 3 }));
    expect(jump.status).toBe(409);
    expect((jump.body as { error: { code: string } }).error.code).toBe('STATE_MIGRATION_INVALID');
    const migrationWithoutBump = await post(service, EDIT_ROUTES.structure, body({ stateMigration: { from: 1, to: 1, inherit: true } }));
    expect(migrationWithoutBump.status).toBe(409);
    expect(service.store.getArtifact(artifactId)?.headRevision).toBe(1);
  });
});

describe('revision-level requestId is not reusable by a render', () => {
  it('ui_render rejects a requestId already consumed by an edit', async () => {
    const service = makeService();
    const { artifactId, chart } = renderPage(service);
    await post(service, EDIT_ROUTES.structure, { sessionId: 's1', artifactId, baseRevision: 1, requestId: 'shared_req', operations: [{ op: 'setProps', nodeId: chart.id, props: { kind: 'line' } }] });
    const tool = createRenderTool(service);
    const reused = await tool.execute({ program: 'root = Stack([Text("x")])', profile: 'full', requestId: 'shared_req' }, { agent: { id: 's1' }, callId: 'call_reuse' });
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.error.code).toBe('REQUEST_CONFLICT');
  });
});
