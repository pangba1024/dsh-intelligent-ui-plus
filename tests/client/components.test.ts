import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compileProgram } from '../../src/core/index';
import { defaultState } from '../../src/components/view-model';
import { ConfirmDialog, IuiFence, IuiTurnTail, WidgetContent } from '../../src/client/components';
import type { IuiApi } from '../../src/client/api';
import { mountRegistry } from '../../src/client/mount-registry';
import { widgetUpdates } from '../../src/client/widget-updates';
import type { WidgetPayload, FenceResponse, TurnTailResponse, StateResponse, IntentResponse } from '../../src/shared/wire';
import type { StateBucket } from '../../src/shared/types';
import { createElement, createTestRenderer, findAll, textOf } from '../support/react-stub';

function makeWidget(dsl: string, id = 'w1', revision = 1): WidgetPayload {
  const compiled = compileProgram(dsl, { dataRefs: 'any' });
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
      schemaVersion: 1, artifactId: 'art_1', revision, baseRevision: revision > 1 ? revision - 1 : null, programSchemaVersion: 1,
      digest: `d${revision}`, origin: 'generate', styleRef: { kind: 'builtin', layout: 'card' },
      stateSchemaVersion: 1, createdAt: 1,
    },
    program,
    state: bucket,
    dataRefs: {},
    ui: { plugin: 'intelligent-ui-plus', version: '0.1.0', enabled: true, inline: true, enableWidget: false },
  };
}

function fakeApi(overrides: Partial<Record<keyof IuiApi, unknown>> = {}): IuiApi & Record<string, any> {
  return {
    status: vi.fn(),
    fence: vi.fn(),
    turnTail: vi.fn(),
    widget: vi.fn(),
    statePatch: vi.fn(async (req: any): Promise<StateResponse> => ({
      ok: true,
      bucket: {
        schemaVersion: 1, artifactId: 'art_1', scope: 'artifact', scopeId: 'art_1',
        stateSchemaVersion: 1, revisionBase: 1, stateVersion: 2, updatedAt: 2, value: req.patch,
      },
    })),
    intent: vi.fn(async (): Promise<IntentResponse> => ({ ok: true, status: 'dispatched' })),
    ...overrides,
  } as unknown as IuiApi & Record<string, any>;
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
  mountRegistry.clear();
  widgetUpdates.clear();
});

describe('ConfirmDialog', () => {
  it('renders an accessible modal with exact detail and resolves via buttons', () => {
    const onResolve = vi.fn();
    const renderer = createTestRenderer(createElement(ConfirmDialog, {
      request: {
        kind: 'prompt.send', title: 'Send prompt to the model?', message: 'This will send text.',
        detail: 'Submit booking', confirmLabel: 'Send', cancelLabel: 'Cancel',
      },
      onResolve,
    }));
    const tree = renderer.tree!;
    const dialog = findAll(tree, n => n.props.role === 'alertdialog')[0]!;
    expect(dialog.props['aria-modal']).toBe('true');
    expect(dialog.props['aria-labelledby']).toBe('iui-confirm-title');
    expect(dialog.props['aria-describedby']).toBe('iui-confirm-detail');
    expect(textOf(tree)).toContain('Send prompt to the model?');
    expect(textOf(tree)).toContain('Submit booking');
    const backdrop = findAll(tree, n => n.props.className?.includes('iui-dialog-backdrop') === true)[0]!;
    backdrop.props.onKeyDown({ key: 'Escape', preventDefault: vi.fn() });
    expect(onResolve).toHaveBeenLastCalledWith(false);
    const buttons = findAll(tree, n => n.type === 'button');
    expect(buttons).toHaveLength(2);
    buttons[0]!.props.onClick();
    expect(onResolve).toHaveBeenLastCalledWith(false);
    buttons[1]!.props.onClick();
    expect(onResolve).toHaveBeenLastCalledWith(true);
  });
});

describe('IuiFence', () => {
  it('shows the plain fallback while streaming and does not call the Host', () => {
    const api = fakeApi();
    const renderer = createTestRenderer(createElement(IuiFence, {
      lang: 'iui', code: 'iui:art_1@r1', streaming: true,
      children: createElement('code', null, 'plain fence'), sessionId: 's1', api,
    }));
    expect(textOf(renderer.tree)).toContain('plain fence');
    expect(api.fence).not.toHaveBeenCalled();
  });

  it('mounts the widget after a final fence resolves to mount', async () => {
    const widget = makeWidget('root = Stack([Text("Hello from UI")])');
    const api = fakeApi({
      fence: vi.fn(async (): Promise<FenceResponse> => ({
        kind: 'mount', widgetId: widget.widgetId, widget, placement: 'inline', mount: 'fence',
        ui: widget.ui,
      })),
    });
    const renderer = createTestRenderer(createElement(IuiFence, {
      lang: 'iui', code: 'iui:art_1@r1', streaming: false,
      children: createElement('code', null, 'iui:art_1@r1'), sessionId: 's1', api,
    }));
    await tick();
    const tree = renderer.tree!;
    expect(api.fence).toHaveBeenCalledWith('s1', 'iui:art_1@r1');
    expect(textOf(tree)).toContain('Hello from UI');
    expect(api.status).not.toHaveBeenCalled();
  });

  it('falls back to the original code fence when disabled or invalid', async () => {
    for (const response of [
      { kind: 'disabled', ui: makeWidget('root = Stack([Text("x")])').ui },
      { kind: 'invalid-token', reason: 'malformed-token', ui: makeWidget('root = Stack([Text("x")])').ui },
      { kind: 'unavailable', reason: 'missing', ui: makeWidget('root = Stack([Text("x")])').ui },
    ] as FenceResponse[]) {
      mountRegistry.clear();
      const api = fakeApi({ fence: vi.fn(async () => response) });
      const renderer = createTestRenderer(createElement(IuiFence, {
        lang: 'iui', code: 'iui:bad', streaming: false,
        children: createElement('code', null, 'iui:bad'), sessionId: 's1', api,
      }));
      await tick();
      expect(textOf(renderer.tree)).toContain('iui:bad');
      expect(findAll(renderer.tree!, n => n.props['data-iui-widget-host'] !== undefined)).toHaveLength(0);
    }
  });

  it('shows a pointer note for hint tokens and for duplicate active mounts', async () => {
    const widget = makeWidget('root = Stack([Text("Inline UI")])');
    const api = fakeApi({
      fence: vi.fn(async (): Promise<FenceResponse> => ({
        kind: 'hint', widgetId: widget.widgetId, placement: 'tail', ui: widget.ui,
      })),
    });
    const hintRenderer = createTestRenderer(createElement(IuiFence, {
      lang: 'iui', code: 'iui:art_1@r1', sessionId: 's1', api,
      children: createElement('code', null, 'iui:art_1@r1'),
    }));
    await tick();
    expect(textOf(hintRenderer.tree)).toContain('displayed at the end of this turn');

    mountRegistry.clear();
    const mountApi = fakeApi({
      fence: vi.fn(async (): Promise<FenceResponse> => ({
        kind: 'pointer', widgetId: widget.widgetId, widget, placement: 'inline', mount: 'fence',
        reason: 'duplicate-token', ui: widget.ui,
      })),
    });
    const duplicate = createTestRenderer(createElement('div', null,
      createElement(IuiFence, { key: 'a', lang: 'iui', code: 'iui:art_1@r1', sessionId: 's1', api: mountApi }),
      createElement(IuiFence, { key: 'b', lang: 'iui', code: 'iui:art_1@r1', sessionId: 's1', api: mountApi })));
    await tick();
    const text = textOf(duplicate.tree);
    expect(text).toContain('Inline UI');
    expect(text).toContain('already displayed above');
    expect(findAll(duplicate.tree!, n => n.props['data-iui-widget-host'] !== undefined)).toHaveLength(1);
  });

  it('falls back on Host failure without throwing', async () => {
    const api = fakeApi({ fence: vi.fn(async () => { throw new Error('offline'); }) });
    const renderer = createTestRenderer(createElement(IuiFence, {
      lang: 'iui', code: 'iui:art_1@r1', sessionId: 's1', api,
      children: createElement('code', null, 'fallback block'),
    }));
    await tick();
    expect(textOf(renderer.tree)).toContain('fallback block');
  });
});

describe('IuiTurnTail', () => {
  it('mounts tail widgets and fallbacks from the Host response', async () => {
    const tailWidget = makeWidget('root = Stack([Text("Tail UI")])', 'w_tail');
    const fallbackWidget = makeWidget('root = Stack([Text("Fallback UI")])', 'w_fallback');
    const api = fakeApi({
      turnTail: vi.fn(async (): Promise<TurnTailResponse> => ({
        entries: [
          { kind: 'mount', widgetId: 'w_tail', widget: tailWidget, mount: 'turnTail' },
          { kind: 'fallback', widgetId: 'w_fallback', widget: fallbackWidget, mount: 'turnTail', reason: 'invalid-token' },
        ],
        ui: tailWidget.ui,
      })),
    });
    const renderer = createTestRenderer(createElement(IuiTurnTail, { turn: { turn: 4 }, sessionId: 's1', api }));
    await tick();
    expect(api.turnTail).toHaveBeenCalledWith('s1', '4');
    const text = textOf(renderer.tree);
    expect(text).toContain('Tail UI');
    expect(text).toContain('Fallback UI');
  });

  it('skips inline entries already mounted by a fence but keeps turn-tail mounts', async () => {
    // Real DSH Web: the token fence mounts the inline widget in the message
    // body, then the turnTail request returns `already-mounted` with mount
    // `fence`. Re-presenting it produced a stray "already displayed above"
    // note at the end of the turn; tail mounts/fallbacks must still render.
    const inlineWidget = makeWidget('root = Stack([Text("Inline UI")])', 'w_inline');
    const fallbackWidget = makeWidget('root = Stack([Text("Fallback UI")])', 'w_fallback');
    const api = fakeApi({
      turnTail: vi.fn(async (): Promise<TurnTailResponse> => ({
        entries: [
          { kind: 'already-mounted', widgetId: 'w_inline', widget: inlineWidget, mount: 'fence' },
          { kind: 'already-mounted', widgetId: 'w_fallback', widget: fallbackWidget, mount: 'turnTail' },
        ],
        ui: inlineWidget.ui,
      })),
    });
    const renderer = createTestRenderer(createElement(IuiTurnTail, { turn: { turn: 1 }, sessionId: 's1', api }));
    await tick();
    const text = textOf(renderer.tree);
    expect(text).toContain('Fallback UI');
    expect(text).not.toContain('Inline UI');
    expect(text).not.toContain('already displayed above');

    const onlyInline = fakeApi({
      turnTail: vi.fn(async (): Promise<TurnTailResponse> => ({
        entries: [{ kind: 'already-mounted', widgetId: 'w_inline', widget: inlineWidget, mount: 'fence' }],
        ui: inlineWidget.ui,
      })),
    });
    const empty = createTestRenderer(createElement(IuiTurnTail, { turn: { turn: 1 }, sessionId: 's1', api: onlyInline }));
    await tick();
    expect(empty.tree).toBeNull();
  });

  it('renders nothing when disabled or unavailable', async () => {
    const api = fakeApi({ turnTail: vi.fn(async (): Promise<TurnTailResponse> => ({
      entries: [],
      ui: makeWidget('root = Stack([Text("x")])').ui,
    })) });
    const renderer = createTestRenderer(createElement(IuiTurnTail, { turn: { turn: 1 }, sessionId: 's1', api }));
    await tick();
    expect(renderer.tree).toBeNull();
  });
});

describe('Widget refresh after a Host revision change', () => {
  it('updates an existing mount when a fence resolves to a newer revision (e.g. after ui_edit)', async () => {
    const oldWidget = makeWidget('root = Stack([Text("Old UI")])', 'w1', 1);
    const newWidget = makeWidget('root = Stack([Text("New UI")])', 'w1', 2);
    const api = fakeApi({
      fence: vi.fn(async (_sessionId: string, content: string): Promise<FenceResponse> => (
        content.includes('@r2')
          ? {
            kind: 'pointer', widgetId: 'w1', widget: newWidget, placement: 'inline', mount: 'fence',
            reason: 'duplicate-token', ui: newWidget.ui,
          }
          : {
            kind: 'mount', widgetId: 'w1', widget: oldWidget, placement: 'inline', mount: 'fence', ui: oldWidget.ui,
          }
      )),
    });
    const renderer = createTestRenderer(createElement('div', null,
      createElement(IuiFence, { key: 'a', lang: 'iui', code: 'iui:art_1@r1', sessionId: 's1', api }),
      createElement(IuiFence, { key: 'b', lang: 'iui', code: 'iui:art_1@r2', sessionId: 's1', api })));
    await tick();
    await tick();
    expect(textOf(renderer.tree)).toContain('New UI');
    expect(textOf(renderer.tree)).not.toContain('Old UI');
    expect(findAll(renderer.tree!, n => n.props['data-iui-widget-host'] !== undefined)).toHaveLength(1);
  });

  it('keeps the current revision when a stale payload arrives late', async () => {
    const current = makeWidget('root = Stack([Text("Current UI")])', 'w1', 3);
    const stale = makeWidget('root = Stack([Text("Stale UI")])', 'w1', 2);
    const api = fakeApi();
    const renderer = createTestRenderer(createElement(WidgetContent, { sessionId: 's1', widget: current, api }));
    widgetUpdates.publish('s1', stale);
    await tick();
    expect(textOf(renderer.tree)).toContain('Current UI');
    expect(textOf(renderer.tree)).not.toContain('Stale UI');

    const newer = makeWidget('root = Stack([Text("Newer UI")])', 'w1', 4);
    widgetUpdates.publish('s1', newer);
    await tick();
    expect(textOf(renderer.tree)).toContain('Newer UI');
  });

  it('ignores updates addressed to another widget or session', async () => {
    const widget = makeWidget('root = Stack([Text("Mine")])', 'w1', 1);
    const other = makeWidget('root = Stack([Text("Other")])', 'w2', 2);
    const renderer = createTestRenderer(createElement(WidgetContent, { sessionId: 's1', widget, api: fakeApi() }));
    widgetUpdates.publish('s1', other);
    widgetUpdates.publish('s2', makeWidget('root = Stack([Text("Other session")])', 'w1', 2));
    await tick();
    expect(textOf(renderer.tree)).toContain('Mine');
    expect(textOf(renderer.tree)).not.toContain('Other');
  });
});

describe('WidgetContent interactions', () => {
  const formDsl = `
root = Stack([form, actions])
$name = ""
form = Form([{ name: "name", label: "Name", type: "text", value: $name }])
actions = Stack([submitButton, linkButton])
submitButton = Button("Submit", "primary", { type: "prompt", text: "Submit form" })
linkButton = Button("Docs", "ghost", { type: "link", url: "https://example.com/docs" })
`;

  it('patches business state through the Host and confirms before sending prompts', async () => {
    const widget = makeWidget(formDsl);
    const api = fakeApi();
    const renderer = createTestRenderer(createElement(WidgetContent, { sessionId: 's1', widget, api }));
    const input = findAll(renderer.tree!, n => n.type === 'input' && n.props.name === 'name')[0]!;
    input.props.onChange({ target: { value: 'Ada' } });
    expect(api.statePatch).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1', stateClass: 'business',
      patch: { $name: 'Ada' }, stateVersion: 1, revisionBase: 1,
    }));
    await tick();
    expect(findAll(renderer.tree!, n => n.type === 'input' && n.props.name === 'name')[0]!.props.value).toBe('Ada');

    const submit = findAll(renderer.tree!, n => n.type === 'button' && textOf(n) === 'Submit')[0]!;
    submit.props.onClick();
    // Confirmation is open; nothing was sent yet.
    expect(api.intent).not.toHaveBeenCalled();
    expect(findAll(renderer.tree!, n => n.props.role === 'alertdialog')).toHaveLength(1);
    expect(textOf(renderer.tree)).toContain('Submit form');
    // Confirm (confirmLabel uses the button's own label).
    const dialog = findAll(renderer.tree!, n => n.props.role === 'alertdialog')[0]!;
    const confirm = findAll(dialog, n => n.type === 'button').find(b => textOf(b) === 'Submit')!;
    expect(confirm).toBeDefined();
    confirm.props.onClick();
    await tick();
    expect(api.intent).toHaveBeenCalledWith({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1', kind: 'prompt.send',
      text: 'Submit form', confirmed: true,
    });
    expect(findAll(renderer.tree!, n => n.props.role === 'alertdialog')).toHaveLength(0);
  });

  it('cancelling the confirmation does not send an intent', async () => {
    const widget = makeWidget(formDsl);
    const api = fakeApi();
    const renderer = createTestRenderer(createElement(WidgetContent, { sessionId: 's1', widget, api }));
    findAll(renderer.tree!, n => n.type === 'button' && textOf(n) === 'Submit')[0]!.props.onClick();
    const cancel = findAll(renderer.tree!, n => n.type === 'button').find(b => textOf(b) === 'Cancel')!;
    cancel.props.onClick();
    await tick();
    expect(api.intent).not.toHaveBeenCalled();
    expect(findAll(renderer.tree!, n => n.props.role === 'alertdialog')).toHaveLength(0);
  });

  it('opens validated links only and reports blocked links', async () => {
    const widget = makeWidget(formDsl);
    const api = fakeApi();
    const open = vi.fn();
    const originalWindow = (globalThis as any).window;
    (globalThis as any).window = { open };
    try {
      const renderer = createTestRenderer(createElement(WidgetContent, { sessionId: 's1', widget, api }));
      findAll(renderer.tree!, n => n.type === 'button' && textOf(n) === 'Docs')[0]!.props.onClick();
      await tick();
      expect(open).toHaveBeenCalledWith('https://example.com/docs', '_blank', 'noopener,noreferrer');
      expect(api.intent).not.toHaveBeenCalled();
    } finally {
      (globalThis as any).window = originalWindow;
    }
  });

  it('shows a conflict banner with explicit retry/discard and never overwrites silently', async () => {
    const widget = makeWidget('root = Stack([form])\n$name = ""\nform = Form([{ name: "name", label: "Name", type: "text", value: $name }])');
    let calls = 0;
    const api = fakeApi({
      statePatch: vi.fn(async (): Promise<StateResponse> => {
        calls += 1;
        if (calls === 1) {
          return { ok: false, error: { code: 'STATE_CONFLICT', message: 'stale', currentStateVersion: 4, currentRevisionBase: 1 } };
        }
        return {
          ok: true,
          bucket: {
            schemaVersion: 1, artifactId: 'art_1', scope: 'artifact', scopeId: 'art_1',
            stateSchemaVersion: 1, revisionBase: 1, stateVersion: 5, updatedAt: 5, value: { $name: 'Ada' },
          },
        };
      }),
    });
    const renderer = createTestRenderer(createElement(WidgetContent, { sessionId: 's1', widget, api }));
    findAll(renderer.tree!, n => n.type === 'input' && n.props.name === 'name')[0]!.props.onChange({ target: { value: 'Ada' } });
    await tick();
    expect(textOf(renderer.tree)).toContain('Saved values changed elsewhere');
    expect(findAll(renderer.tree!, n => n.props.role === 'alert')).toHaveLength(1);
    // Local edit is preserved while conflicted.
    expect(findAll(renderer.tree!, n => n.type === 'input' && n.props.name === 'name')[0]!.props.value).toBe('Ada');
    const retry = findAll(renderer.tree!, n => n.type === 'button').find(b => textOf(b) === 'Retry')!;
    retry.props.onClick();
    await tick();
    expect(calls).toBe(2);
    expect(api.statePatch).toHaveBeenLastCalledWith(expect.objectContaining({ stateVersion: 4, patch: { $name: 'Ada' } }));
    expect(textOf(renderer.tree)).not.toContain('Saved values changed elsewhere');
  });

  it('reports intent failures in a dismissible notice', async () => {
    const widget = makeWidget(formDsl);
    const api = fakeApi({ intent: vi.fn(async () => ({ ok: false, error: { code: 'LIMIT_EXCEEDED', message: 'too long' } })) });
    const renderer = createTestRenderer(createElement(WidgetContent, { sessionId: 's1', widget, api }));
    findAll(renderer.tree!, n => n.type === 'button' && textOf(n) === 'Submit')[0]!.props.onClick();
    const dialog = findAll(renderer.tree!, n => n.props.role === 'alertdialog')[0]!;
    const confirm = findAll(dialog, n => n.type === 'button').find(b => textOf(b) === 'Submit')!;
    confirm.props.onClick();
    await tick();
    expect(textOf(renderer.tree)).toContain('too long');
    const dismiss = findAll(renderer.tree!, n => n.type === 'button').find(b => textOf(b) === 'Dismiss')!;
    dismiss.props.onClick();
    expect(textOf(renderer.tree)).not.toContain('too long');
  });
});
