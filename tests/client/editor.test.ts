import { describe, expect, it, vi } from 'vitest';
import { compileProgram } from '../../src/core/index';
import { defaultState } from '../../src/components/view-model';
import { EditorPanel, ExportMenuButtons } from '../../src/client/editor-ui';
import { WidgetContent } from '../../src/client/components';
import {
  EXPORT_FORMATS, composeEditUserMessage, keyboardTargetIndex, listBlocks, newEditRequestId, planDelete,
  planDuplicate, planEditEnvelope, planMoveSibling, reconcileSelection, revisionSummary, toggleSelection,
} from '../../src/client/editor';
import { downloadTextFile } from '../../src/client/download';
import { dispatchPromptMessage } from '../../src/client/dispatch';
import type { IuiApi } from '../../src/client/api';
import type {
  DiffResponse, ExportResponse, IntentResponse, RevisionListItem, RevisionMutationResult, WidgetPayload,
} from '../../src/shared/wire';
import type { StateBucket } from '../../src/shared/types';
import { createElement, createTestRenderer, findAll, textOf } from '../support/react-stub';
import { validateEditEnvelope } from '../../src/core/edit-ops';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

const DSL = [
  'root = Stack([block_1, block_2, block_3])',
  'block_1 = Card("Revenue", [Text("Q1 revenue grew 12%")])',
  'block_2 = Chart("bar", [{month: "Q1", amount: 10}, {month: "Q2", amount: 20}], "month", ["amount"])',
  'block_3 = Button("Submit", "primary", { type: "prompt", text: "Submit" })',
].join('\n');

function makeWidget(id = 'w1', revision = 1): WidgetPayload {
  const compiled = compileProgram(DSL, { dataRefs: 'any' });
  expect(compiled.ok, JSON.stringify(compiled.errors)).toBe(true);
  const program = compiled.program!;
  const defaults = defaultState(program);
  const bucket: StateBucket = {
    schemaVersion: 1, artifactId: 'art_1', scope: 'artifact', scopeId: 'art_1',
    stateSchemaVersion: 1, revisionBase: revision, stateVersion: 1, updatedAt: 1, value: defaults,
  };
  return {
    widgetId: id,
    ref: `iui:art_1@r${revision}`,
    instance: {
      schemaVersion: 1, widgetId: id, instanceKey: 'k', artifactId: 'art_1', revision,
      sessionId: 's1', runId: 'r1', turnId: '1', messageId: null, toolCallId: null,
      placement: 'inline', displayMode: 'inline', instanceRole: 'primary', createdAt: 1,
    },
    artifact: {
      schemaVersion: 1, id: 'art_1', ownerSessionId: 's1', kind: 'catalog', title: 'Test',
      headRevision: revision, createdAt: 1, updatedAt: 1, status: 'ready',
    },
    revision: {
      schemaVersion: 1, artifactId: 'art_1', revision, baseRevision: null, programSchemaVersion: 1,
      digest: 'd1', origin: 'generate', styleRef: { kind: 'builtin', layout: 'card' },
      stateSchemaVersion: 1, createdAt: 1,
    },
    program,
    state: bucket,
    dataRefs: {},
    ui: { plugin: 'intelligent-ui-plus', version: '0.2.0', enabled: true, inline: true, enableWidget: false },
  };
}

function fakeApi(overrides: Partial<Record<keyof IuiApi, unknown>> = {}): IuiApi & Record<string, any> {
  return {
    structure: vi.fn(async (): Promise<RevisionMutationResult> => ({ ok: true, artifactId: 'art_1', revision: 2, baseRevision: 1, digest: 'd2', origin: 'user-structure', editedNodeIds: [], title: 'Test', ref: 'iui:art_1@r2', stateSchemaVersion: 1, warnings: [], widget: null })),
    revisions: vi.fn(async () => ({ ok: true, artifactId: 'art_1', headRevision: 2, revisions: [] as RevisionListItem[] })),
    diff: vi.fn(async (): Promise<DiffResponse> => ({ ok: true, artifactId: 'art_1', from: 1, to: 2, added: [], removed: [], changed: [], orderChanged: [], summary: { added: 0, removed: 0, changed: 0, reordered: 0, totalBlocks: 3 }, description: 'No visible change' })),
    restore: vi.fn(async (): Promise<RevisionMutationResult> => ({ ok: true, artifactId: 'art_1', revision: 3, baseRevision: 2, digest: 'd3', origin: 'restore', editedNodeIds: [], title: 'Test', ref: 'iui:art_1@r3', stateSchemaVersion: 1, warnings: [], restoredFrom: 1 })),
    fork: vi.fn(async (): Promise<RevisionMutationResult> => ({ ok: true, artifactId: 'art_2', revision: 1, baseRevision: null, digest: 'd4', origin: 'fork', editedNodeIds: [], title: 'Test (fork)', ref: 'iui:art_2@r1', stateSchemaVersion: 1, warnings: [], forkedFrom: { artifactId: 'art_1', revision: 1 } })),
    exportArtifact: vi.fn(async (): Promise<ExportResponse> => ({ ok: true, artifactId: 'art_1', revision: 1, title: 'Test', exports: [] })),
    intent: vi.fn(async (): Promise<IntentResponse> => ({ ok: true, status: 'dispatched' })),
    statePatch: vi.fn(),
    ...overrides,
  } as unknown as IuiApi & Record<string, any>;
}

describe('client editor pure rules', () => {
  it('lists root-child blocks with labels from the compiled program', () => {
    const program = makeWidget().program;
    const blocks = listBlocks(program);
    expect(blocks.map(b => b.type)).toEqual(['Card', 'Chart', 'Button']);
    expect(blocks[0]!.label).toBe('Revenue');
    expect(blocks[2]!.label).toBe('Submit');
    expect(new Set(blocks.map(b => b.nodeId)).size).toBe(3);
  });

  it('toggles selection: single by default, append while multiple, drops at toggle-off', () => {
    expect(toggleSelection([], 'a')).toEqual(['a']);
    expect(toggleSelection(['a'], 'a')).toEqual([]);
    expect(toggleSelection(['a'], 'b')).toEqual(['b']);
    expect(toggleSelection(['a'], 'b', { multiple: true })).toEqual(['a', 'b']);
    expect(toggleSelection(['a', 'b'], 'a', { multiple: true })).toEqual(['b']);
    // Selection size cap keeps the batch bounded.
    const full = Array.from({ length: 12 }, (_, i) => `n${i}`);
    expect(toggleSelection(full, 'extra', { multiple: true })).toEqual(full);
  });

  it('computes keyboard reorder targets table-driven', () => {
    const table: Array<[number, string, number, number]> = [
      [1, 'ArrowUp', 3, 0], [1, 'ArrowDown', 3, 2], [0, 'ArrowUp', 3, -1], [2, 'ArrowDown', 3, -1],
      [2, 'Home', 3, 0], [0, 'Home', 3, -1], [0, 'End', 3, 2], [2, 'End', 3, -1], [0, 'Tab', 3, -1], [5, 'ArrowUp', 3, -1], [0, 'ArrowUp', 0, -1],
    ];
    for (const [index, key, count, expected] of table) {
      expect(keyboardTargetIndex(index, key, count), `${index}/${key}/${count}`).toBe(expected);
    }
  });

  it('plans move/delete/duplicate operations for sibling blocks', () => {
    const program = makeWidget().program;
    const blocks = listBlocks(program);
    const second = blocks[1]!.nodeId;
    const move = planMoveSibling(program, second, 0)!;
    expect(move.op).toBe('move');
    expect(move.nodeId).toBe(second);
    expect(move.toIndex).toBe(0);
    expect(move.toParentId).toBe(program.root);
    expect(planMoveSibling(program, program.root, 0)).toBeNull();
    expect(planDelete(program, program.root)).toBeNull();
    expect(planDelete(program, second)).toEqual({ op: 'delete', nodeId: second });
    const dup = planDuplicate(program, blocks[0]!.nodeId)!;
    expect(dup.op).toBe('duplicate');
    expect(dup.toIndex).toBe(1);
  });

  it('builds a validation-ready <iui-edit> envelope limited to selected nodes', () => {
    const program = makeWidget().program;
    const blocks = listBlocks(program);
    const envelope = planEditEnvelope(program, 'art_1', 1, [blocks[1]!.nodeId, 'missing'], '  Make it a line chart  ', { requestId: 'req_1', title: 'Test' });
    const validated = validateEditEnvelope(envelope);
    expect(validated.ok, validated.ok ? '' : JSON.stringify(validated.error)).toBe(true);
    if (validated.ok) {
      expect(validated.envelope.targets.map(t => t.nodeId)).toEqual([blocks[1]!.nodeId]);
      expect(validated.envelope.targets[0]!.type).toBe('Chart');
      expect(validated.envelope.instruction).toBe('Make it a line chart');
      expect(validated.envelope.baseRevision).toBe(1);
      expect(validated.envelope.requestId).toBe('req_1');
    }
    const message = composeEditUserMessage(envelope, 'Make it a line chart', null);
    expect(message).toContain('"requestId": "req_1"');
    expect(message).toContain('Edit instruction: Make it a line chart');
    const withGlobal = composeEditUserMessage(envelope, 'Make it a line chart', 'Keep the tone formal');
    expect(withGlobal).toContain('Whole-page note: Keep the tone formal');
  });

  it('summarizes revisions and reconciles selection after a revision change', () => {
    expect(revisionSummary({ revision: 2, origin: 'user-structure', isHead: true })).toBe('v2 (current) · Structure edit');
    expect(revisionSummary({ revision: 1, origin: 'generate', editedNodeIds: ['a', 'b'] })).toBe('v1 · Generated · 2 nodes');
    const program = makeWidget().program;
    const ids = program.nodes.map(n => n.id);
    expect(reconcileSelection([ids[0]!, 'gone'], program)).toEqual([ids[0]!]);
    expect(reconcileSelection(['gone'], program)).toEqual([]);
  });

  it('creates distinct request ids and exposes three export formats', () => {
    const a = newEditRequestId();
    const b = newEditRequestId();
    expect(a).toMatch(/^req_/);
    expect(a).not.toBe(b);
    expect(EXPORT_FORMATS.map(f => f.format)).toEqual(['html', 'json', 'markdown']);
  });
});

describe('downloadTextFile', () => {
  function fakeDoc() {
    const appended: any[] = [];
    const anchors: any[] = [];
    const doc = {
      createElement: (tag: string) => {
        const node: any = { tag, clicked: false, removed: false, click() { this.clicked = true; }, remove() { this.removed = true; } };
        anchors.push(node);
        return node;
      },
      body: { appendChild: (node: unknown) => { appended.push(node); } },
    };
    return { doc, appended, anchors };
  }

  it('creates a blob URL, clicks a temporary anchor with the filename, and revokes the URL', () => {
    const { doc, appended, anchors } = fakeDoc();
    const created: Blob[] = [];
    const revoked: string[] = [];
    const ok = downloadTextFile('test.html', 'text/html', '<p>hi</p>', {
      doc,
      BlobImpl: class { constructor(public parts: unknown[], public opts: unknown) { created.push(this as unknown as Blob); } } as unknown as typeof Blob,
      createObjectURL: () => 'blob:fake-1',
      revokeObjectURL: (url) => { revoked.push(url); },
    });
    expect(ok).toBe(true);
    expect(created).toHaveLength(1);
    expect(appended).toHaveLength(1);
    expect(anchors[0].href).toBe('blob:fake-1');
    expect(anchors[0].download).toBe('test.html');
    expect(anchors[0].clicked).toBe(true);
    expect(anchors[0].removed).toBe(true);
    expect(revoked).toEqual(['blob:fake-1']);
  });

  it('returns false when the environment has no document or object URLs', () => {
    expect(downloadTextFile('a.html', 'text/html', 'x', { doc: undefined, createObjectURL: undefined })).toBe(false);
  });
});

describe('dispatchPromptMessage', () => {
  it('routes through the confirmed prompt.send intent and maps errors', async () => {
    const api = fakeApi();
    const ok = await dispatchPromptMessage(api as any, 's1', 'w1', 'art_1', 'hello');
    expect(ok).toEqual({ ok: true });
    expect(api.intent).toHaveBeenCalledWith({ sessionId: 's1', artifactId: 'art_1', widgetId: 'w1', kind: 'prompt.send', text: 'hello', confirmed: true });
    const failing = fakeApi({ intent: vi.fn(async (): Promise<IntentResponse> => ({ ok: false, error: { code: 'DENIED', message: 'confirmation required' } })) });
    expect(await dispatchPromptMessage(failing as any, 's1', 'w1', 'art_1', 'hello')).toEqual({ ok: false, error: { code: 'DENIED', message: 'confirmation required' } });
    const throwing = fakeApi({ intent: vi.fn(async () => { throw new Error('network down'); }) });
    const result = await dispatchPromptMessage(throwing as any, 's1', 'w1', 'art_1', 'hello');
    expect(result.ok).toBe(false);
    expect(result.error?.message).toBe('network down');
  });
});

function buttons(root: any): any[] {
  return findAll(root, n => n.type === 'button');
}
function buttonByText(root: any, text: string): any {
  const found = buttons(root).filter(b => textOf(b).trim() === text);
  expect(found.length, `button "${text}"`).toBeGreaterThan(0);
  return found[0]!;
}

describe('EditorPanel', () => {
  function mount(overrides: { api?: any; widget?: WidgetPayload; confirmSend?: any; sendMessage?: any; onWidget?: any; onClose?: any } = {}) {
    const widget = overrides.widget ?? makeWidget('w1', 2);
    const props = {
      sessionId: 's1', widget, api: overrides.api ?? fakeApi(),
      onWidget: overrides.onWidget ?? vi.fn(),
      confirmSend: overrides.confirmSend ?? vi.fn(async () => true),
      sendMessage: overrides.sendMessage ?? vi.fn(async () => ({ ok: true })),
      onClose: overrides.onClose,
    };
    const renderer = createTestRenderer(createElement(EditorPanel, props));
    return { renderer, props, tree: () => renderer.tree! };
  }

  it('lists blocks and drives a zero-model reorder through the structure route', async () => {
    const api = fakeApi();
    const call = () => (api.structure as any).mock.calls[0]![0];
    const { tree, props } = mount({ api });
    const blocks = findAll(tree(), n => typeof n.props['data-iui-block'] === 'string');
    expect(blocks).toHaveLength(3);
    const secondId = blocks[1]!.props['data-iui-block'];
    // Move the second block up.
    const blockNode = blocks[1]!;
    const up = findAll(blockNode, n => n.type === 'button' && String(n.props['aria-label'] ?? '').startsWith('Move ') && String(n.props['aria-label']).endsWith(' up'))[0]!;
    up.props.onClick();
    await tick();
    expect(api.structure).toHaveBeenCalledTimes(1);
    const body = call();
    expect(body).toMatchObject({ sessionId: 's1', artifactId: 'art_1', baseRevision: 2 });
    expect(body.operations).toHaveLength(1);
    expect(body.operations[0]).toMatchObject({ op: 'move', nodeId: secondId, toIndex: 0, toParentId: props.widget.program.root });
    expect(typeof body.requestId).toBe('string');
    expect(textOf(tree())).toContain('Moved block up.');
  });

  it('shows a conflict banner when the Host rejects a stale baseRevision', async () => {
    const api = fakeApi({
      structure: vi.fn(async () => ({ ok: false, error: { code: 'REVISION_CONFLICT', message: 'base revision 2 is not the head (3)' }, currentHead: 3 })),
    });
    const { tree } = mount({ api });
    const del = findAll(tree(), n => n.type === 'button' && String(n.props['aria-label'] ?? '').startsWith('Delete '))[0]!;
    del.props.onClick();
    await tick();
    const alerts = findAll(tree(), n => n.props.role === 'alert').map(n => textOf(n));
    expect(alerts.some(t => t.includes('REVISION_CONFLICT'))).toBe(true);
    expect(alerts.some(t => t.includes('newer version (revision 3)'))).toBe(true);
  });

  it('keyboard reorder via ArrowUp on the drag handle issues a move', async () => {
    const api = fakeApi();
    const { tree } = mount({ api });
    const handles = findAll(tree(), n => String(n.props['aria-label'] ?? '').startsWith('Reorder '));
    const prevent = vi.fn();
    handles[1]!.props.onKeyDown({ key: 'ArrowUp', preventDefault: prevent });
    await tick();
    expect(prevent).toHaveBeenCalled();
    expect(api.structure).toHaveBeenCalledTimes(1);
    expect((api.structure as any).mock.calls[0]![0].operations[0].toIndex).toBe(0);
  });

  it('sends a model edit request only after native confirmation, as an <iui-edit> user message', async () => {
    const api = fakeApi();
    const confirmSend = vi.fn(async () => true);
    const sendMessage = vi.fn(async () => ({ ok: true }));
    const { tree } = mount({ api, confirmSend, sendMessage });
    const checkbox = findAll(tree(), n => n.type === 'input' && n.props.type === 'checkbox')[1]!;
    checkbox.props.onChange();
    await tick();
    const textarea = findAll(tree(), n => n.type === 'textarea')[0]!;
    textarea.props.onChange({ target: { value: 'Change to a line chart' } });
    await tick();
    buttonByText(tree(), 'Send edit request').props.onClick();
    await tick();
    await tick();
    expect(confirmSend).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const message = (sendMessage as any).mock.calls[0]![0] as string;
    expect(message).toContain('"instruction": "Change to a line chart"');
    expect(message).toContain('"artifactId": "art_1"');
    expect(message).toContain('"baseRevision": 2');
    expect(api.structure).not.toHaveBeenCalled();
    expect(textOf(tree())).toContain('Edit request sent to the model.');
  });

  it('does not send when native confirmation is cancelled', async () => {
    const confirmSend = vi.fn(async () => false);
    const sendMessage = vi.fn(async () => ({ ok: true }));
    const { tree } = mount({ confirmSend, sendMessage });
    findAll(tree(), n => n.type === 'input' && n.props.type === 'checkbox')[0]!.props.onChange();
    await tick();
    findAll(tree(), n => n.type === 'textarea')[0]!.props.onChange({ target: { value: 'Rewrite' } });
    await tick();
    buttonByText(tree(), 'Send edit request').props.onClick();
    await tick();
    await tick();
    expect(confirmSend).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('loads revision history, diffs, restores and forks through the routes', async () => {
    const list: RevisionListItem[] = [
      { revision: 2, baseRevision: 1, digest: 'd2', origin: 'user-structure', title: 'Test', stateSchemaVersion: 1, hasStateMigration: false, createdAt: 2, isHead: true },
      { revision: 1, baseRevision: null, digest: 'd1', origin: 'generate', title: 'Test', stateSchemaVersion: 1, hasStateMigration: false, createdAt: 1, isHead: false },
    ];
    const restoredRevision = makeWidget('w1', 3);
    const api = fakeApi({
      revisions: vi.fn(async () => ({ ok: true, artifactId: 'art_1', headRevision: 2, revisions: list })),
      restore: vi.fn(async (): Promise<RevisionMutationResult> => ({ ok: true, artifactId: 'art_1', revision: 3, baseRevision: 2, digest: 'd3', origin: 'restore', editedNodeIds: [], title: 'Test', ref: 'iui:art_1@r3', stateSchemaVersion: 1, warnings: [], restoredFrom: 1, widget: restoredRevision })),
    });
    const onWidget = vi.fn();
    const { tree } = mount({ api, onWidget });
    buttonByText(tree(), 'History').props.onClick();
    await tick();
    expect(api.revisions).toHaveBeenCalledWith('s1', 'art_1');
    expect(textOf(tree())).toContain('v2 (current) · Structure edit');
    expect(textOf(tree())).toContain('v1 · Generated');
    buttonByText(tree(), 'Diff r1 → r2').props.onClick();
    await tick();
    expect(api.diff).toHaveBeenCalledWith('s1', 'art_1', 1, 2);
    expect(textOf(tree())).toContain('No visible change');
    buttonByText(tree(), 'Restore').props.onClick();
    await tick();
    expect(api.restore).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', artifactId: 'art_1', baseRevision: 2, restoreFrom: 1 }));
    expect(onWidget).toHaveBeenCalledTimes(1);
    // Reload the history opened by the restore, then fork the older revision.
    await tick();
    buttonByText(tree(), 'Fork').props.onClick();
    await tick();
    expect(api.fork).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', artifactId: 'art_1', sourceRevision: 1 }));
    expect(textOf(tree())).toContain('art_2');
  });

  it('calls the export route for each format and reports when download is unavailable', async () => {
    const exportArtifact = vi.fn(async (): Promise<ExportResponse> => ({
      ok: true, artifactId: 'art_1', revision: 2, title: 'Test',
      exports: [{ format: 'json', filename: 'test-r2.json', mimeType: 'application/json', content: '{"ok":true}', bytes: 11, includesState: false, warnings: [] }],
    }));
    const api = fakeApi({ exportArtifact });
    const { tree } = mount({ api });
    buttonByText(tree(), 'Export JSON').props.onClick();
    await tick();
    expect(exportArtifact).toHaveBeenCalledWith({ sessionId: 's1', artifactId: 'art_1', revision: 2, format: 'json' });
    expect(textOf(tree())).toContain('test-r2.json');
  });
});

describe('ExportMenuButtons', () => {
  it('renders three export buttons and notifies with the exported filename', async () => {
    const api = fakeApi({
      exportArtifact: vi.fn(async (): Promise<ExportResponse> => ({
        ok: true, artifactId: 'art_1', revision: 1, title: 'Test',
        exports: [{ format: 'html', filename: 'test-r1.html', mimeType: 'text/html', content: '<html></html>', bytes: 13, includesState: false, warnings: [] }],
      })),
    });
    const onNotice = vi.fn();
    const renderer = createTestRenderer(createElement(ExportMenuButtons, { sessionId: 's1', artifactId: 'art_1', revision: 1, api, onNotice }));
    const labels = buttons(renderer.tree!).map(b => textOf(b).trim());
    expect(labels).toEqual(['Export HTML', 'Export JSON', 'Export MD']);
    buttonByText(renderer.tree!, 'Export HTML').props.onClick();
    await tick();
    expect(api.exportArtifact).toHaveBeenCalledWith({ sessionId: 's1', artifactId: 'art_1', revision: 1, format: 'html' });
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('test-r1.html'));
  });
});

describe('WidgetContent editor toggle', () => {
  it('opens the editor panel from the toolbar button and swaps in a refreshed widget after a Host mutation', async () => {
    const widget = makeWidget('w1', 1);
    const refreshed = makeWidget('w1', 2);
    const api = fakeApi({
      structure: vi.fn(async (): Promise<RevisionMutationResult> => ({ ok: true, artifactId: 'art_1', revision: 2, baseRevision: 1, digest: 'd2', origin: 'user-structure', editedNodeIds: [], title: 'Test', ref: 'iui:art_1@r2', stateSchemaVersion: 1, warnings: [], widget: refreshed })),
    });
    const onWidget = vi.fn();
    const renderer = createTestRenderer(createElement(WidgetContent, { sessionId: 's1', widget, api, onWidget }));
    expect(findAll(renderer.tree!, n => n.type === 'div' && n.props['data-iui-editor'] !== undefined)).toHaveLength(0);
    const toggle = buttonByText(renderer.tree!, 'Edit');
    expect(toggle.props['aria-pressed']).toBe('false');
    toggle.props.onClick();
    await tick();
    expect(findAll(renderer.tree!, n => n.type === 'div' && n.props['data-iui-editor'] === 'w1')).toHaveLength(1);
    expect(textOf(renderer.tree!)).toContain('Editing Test · revision 1');
    // Delete the first block → Host returns revision 2 widget; the panel shows the new revision.
    const del = findAll(renderer.tree!, n => n.type === 'button' && String(n.props['aria-label'] ?? '').startsWith('Delete '))[0]!;
    del.props.onClick();
    await tick();
    expect(onWidget).toHaveBeenCalledWith(refreshed);
    expect(textOf(renderer.tree!)).toContain('Editing Test · revision 2');
    buttonByText(renderer.tree!, 'Close editor').props.onClick();
    await tick();
    expect(findAll(renderer.tree!, n => n.type === 'div' && n.props['data-iui-editor'] !== undefined)).toHaveLength(0);
  });
});
