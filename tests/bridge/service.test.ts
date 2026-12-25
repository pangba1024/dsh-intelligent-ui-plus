import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IuiService, type IuiServiceOptions } from '../../src/bridge/service';
import { ArtifactStore } from '../../src/bridge/store';
import type { FenceRequest, StatePatchRequest, UiRenderSuccess, WidgetPayload } from '../../src/shared/wire';
import type { ProfileName } from '../../src/core/registry-types';

const dirs: string[] = [];
const services: IuiService[] = [];

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'iui-service-'));
  dirs.push(dir);
  return join(dir, 'iui.sqlite');
}

function makeService(overrides: Partial<IuiServiceOptions> & { storagePath?: string } = {}): IuiService {
  const service = new IuiService({
    storagePath: overrides.store ? undefined : (overrides.storagePath ?? tempPath()),
    ...(overrides.config ? { config: overrides.config } : {}),
    ...(overrides.store ? { store: overrides.store } : {}),
    ...(overrides.repair ? { repair: overrides.repair } : {}),
    ...(overrides.crash ? { crash: overrides.crash } : {}),
    ...(overrides.dispatchPrompt ? { dispatchPrompt: overrides.dispatchPrompt } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  services.push(service);
  return service;
}

function render(service: IuiService, sessionId: string, input: Record<string, unknown>, extra: { toolCallId?: string; turnId?: string; requestId?: string; repair?: unknown } = {}) {
  return service.render(input as never, {
    sessionId,
    ...(extra.toolCallId ? { toolCallId: extra.toolCallId } : {}),
    ...(extra.turnId ? { turnId: extra.turnId } : {}),
    ...(extra.requestId ? { requestId: extra.requestId } : {}),
    ...(extra.repair ? { repair: extra.repair as never } : {}),
  });
}

function tableDsl(metric = 'Users') {
  return `root = Stack([Table(["metric", "value"], [{metric: "${metric}", value: 3}])])`;
}

function formDsl() {
  return [
    '$count = 0',
    '$note = ""',
    'root = Stack([Form([{name: "count", label: "Count", type: "number", value: $count}, {name: "note", label: "Note", type: "text", value: $note}], "Submit")])',
  ].join('\n');
}

function okRender(result: ReturnType<IuiService['render']>): UiRenderSuccess {
  if (!result.ok) throw new Error(`expected ok render, got ${JSON.stringify(result)}`);
  return result;
}

function widgetOf(payload: WidgetPayload | undefined | null): WidgetPayload {
  if (!payload) throw new Error('expected widget payload');
  return payload;
}

afterEach(() => {
  for (const service of services.splice(0)) {
    try { service.close(); } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('IuiService render + persistence', () => {
  it('renders a DSL program, persists artifact/revision/instance atomically and resolves the fence', () => {
    const service = makeService();
    service.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } });
    const result = okRender(render(service, 's1', { program: tableDsl(), profile: 'data', placement: 'inline', title: 'Metrics' }, { toolCallId: 'call_1' }));
    expect(result.ok).toBe(true);
    expect(result.artifactId).toMatch(/^art_[A-Za-z0-9]+$/);
    expect(result.revision).toBe(1);
    expect(result.widgetId).toMatch(/^wgt_/);
    expect(result.placement).toBe('inline');
    expect(result.title).toBe('Metrics');
    expect(result.ref).toBe(`iui:${result.artifactId}@r1`);
    expect(result.summary).toContain(result.ref);
    expect(result.warnings).toEqual([]);
    expect(service.store.stats()).toMatchObject({ artifacts: 1, revisions: 1 });
    expect(service.bindingEngine.listInstances({ sessionId: 's1' })).toHaveLength(1);

    const fence = service.resolveFence({ sessionId: 's1', content: result.ref });
    expect(fence.kind).toBe('mount');
    expect(fence.widgetId).toBe(result.widgetId);
    expect(fence.mount).toBe('fence');
    const widget = widgetOf(fence.widget);
    expect(widget.artifact.id).toBe(result.artifactId);
    expect(widget.program.kind).toBe('catalog');
    expect(widget.ui).toMatchObject({ enabled: true, inline: true, enableWidget: false });
    expect(widget.state?.value).toEqual({});

    // duplicate inline token -> pointer, not a second mount
    const pointer = service.resolveFence({ sessionId: 's1', content: result.ref });
    expect(pointer.kind).toBe('pointer');
    expect(pointer.reason).toBe('duplicate-token');
    expect(pointer.widgetId).toBe(result.widgetId);

    // turnTail sees the already-mounted fence entry and does not mount twice
    const tail = service.resolveTurnTail({ sessionId: 's1', turnId: '1' });
    expect(tail.entries).toHaveLength(1);
    expect(tail.entries[0]).toMatchObject({ kind: 'already-mounted', widgetId: result.widgetId, mount: 'fence' });
  });

  it('never commits invalid DSL and returns diagnostics, fixes, fallback and a repair hint', () => {
    const service = makeService();
    const result = render(service, 's1', { program: 'root = Stack([Mystery("oops")])', profile: 'explain' }, { toolCallId: 'bad_1' });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unexpected');
    expect(result.error.code).toBeTruthy();
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]!.fix || result.fixes.length > 0).toBeTruthy();
    expect(result.repairHint).toContain('ui_render');
    expect(result.fallback).not.toBeNull();
    expect(result.attempts).toBe(0);
    expect(service.store.stats()).toEqual({ artifacts: 0, revisions: 0, bytes: 0 });
    expect(service.bindingEngine.listInstances()).toHaveLength(0);
    expect(service.resolveTurnTail({ sessionId: 's1', turnId: '0' }).entries).toEqual([]);
    // same toolCallId stays invalid (nothing cached as success)
    const again = render(service, 's1', { program: 'root = Stack([Mystery("oops")])', profile: 'explain' }, { toolCallId: 'bad_1' });
    expect(again.ok).toBe(false);
  });

  it('rejects partial previews, missing program, invalid args and widget profile', () => {
    const service = makeService();
    const partial = render(service, 's1', { program: 'root = Stack([Text("hi")])', partial: true });
    expect(partial.ok).toBe(false);
    expect(!partial.ok && partial.error.code).toBe('PROGRAM_INVALID');
    // ParseGuard auto-closes a truncated prefix for previews; a final render must refuse it and persist nothing.
    const truncated = render(service, 's1', { program: 'root = Stack([Text("hi"', profile: 'explain' });
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) {
      expect(truncated.error.code).toBe('PARSE_ERROR');
      expect(truncated.fallback?.kind).toBe('code-block');
      expect(truncated.repairHint).toContain('truncated');
    }
    expect(service.store.stats().artifacts).toBe(0);
    const missing = render(service, 's1', {});
    expect(!missing.ok && missing.error.code).toBe('INVALID_INPUT');
    const widgetProfile = render(service, 's1', { program: 'root = Stack([Text("x")])', profile: 'widget' });
    expect(!widgetProfile.ok && widgetProfile.error.code).toBe('INVALID_INPUT');
    const pip = render(service, 's1', { program: 'root = Stack([Text("x")])', profile: 'explain', displayMode: 'pip' });
    expect(!pip.ok && pip.error.code).toBe('INVALID_INPUT');
    expect(service.store.stats().artifacts).toBe(0);
  });

  it('routes the profile from the last user message and auto-escalates once to full when unspecified', () => {
    const service = makeService();
    service.handleSessionEvent('s1', {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'Show me a table of monthly revenue metrics' }] },
    });
    expect(service.profileForSession('s1')).toBe('data');
    const plain = okRender(render(service, 's1', { program: tableDsl() }));
    expect(plain.profile).toBe('data');
    expect(plain.attempts).toBe(0);

    // Explain profile does not include Table; with no explicit profile the single escalation succeeds.
    service.handleSessionEvent('s2', {
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'Explain how a cache works' }] },
    });
    expect(service.profileForSession('s2')).toBe('explain');
    const escalated = okRender(render(service, 's2', { program: tableDsl() }));
    expect(escalated.profile).toBe('full');
    expect(escalated.attempts).toBe(1);
    expect(escalated.repaired).toBe(true);

    // Explicit profile is enforced and returns NOT_IN_PROFILE with a suggested profile.
    const rejected = render(service, 's3', { program: tableDsl(), profile: 'explain' });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) throw new Error('unexpected');
    expect(rejected.errors[0]!.code).toBe('NOT_IN_PROFILE');
    expect(rejected.outsideProfile).toEqual(['Table']);
    expect(rejected.suggestedProfile).toBe('data');
    expect(rejected.repairHint).toContain('profile');
    expect(service.store.stats().artifacts).toBe(2);
  });

  it('performs at most one repair attempt through the repair callback', () => {
    let calls = 0;
    const service = makeService({
      repair: ({ input }) => {
        calls += 1;
        return typeof input === 'string' ? tableDsl('Repaired') : undefined;
      },
    });
    const fixed = okRender(render(service, 's1', { program: 'root = Table([' , profile: 'data' }));
    expect(fixed.attempts).toBe(1);
    expect(fixed.repaired).toBe(true);
    expect(calls).toBe(1);

    const stillBad = makeService({ repair: () => 'root = Table([' });
    const failed = render(stillBad, 's1', { program: 'root = Table([', profile: 'data' });
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error('unexpected');
    expect(failed.attempts).toBe(1);
    expect(failed.fallback).not.toBeNull();
    expect(stillBad.store.stats().artifacts).toBe(0);
  });

  it('is idempotent across retries and restarts (toolCallId / requestId receipts)', () => {
    const path = tempPath();
    const service = makeService({ storagePath: path });
    const first = okRender(render(service, 's1', { program: tableDsl(), profile: 'data' }, { toolCallId: 'call_same' }));
    const second = okRender(render(service, 's1', { program: tableDsl('Changed'), profile: 'data' }, { toolCallId: 'call_same' }));
    expect(second).toEqual(first);
    expect(service.store.stats()).toMatchObject({ artifacts: 1, revisions: 1 });
    expect(service.bindingEngine.listInstances()).toHaveLength(1);

    const byRequest = okRender(render(service, 's1', { program: tableDsl(), profile: 'data', requestId: 'req_1' }));
    const byRequestRetry = okRender(render(service, 's1', { program: tableDsl('X'), profile: 'data', requestId: 'req_1' }));
    expect(byRequestRetry).toEqual(byRequest);
    expect(service.store.stats().artifacts).toBe(2);
    service.close();

    const restarted = makeService({ storagePath: path });
    const replay = okRender(render(restarted, 's1', { program: tableDsl(), profile: 'data' }, { toolCallId: 'call_same' }));
    expect(replay).toEqual(first);
    expect(restarted.store.stats().artifacts).toBe(2);
    expect(restarted.bindingEngine.getInstance(first.widgetId)).toBeDefined();
    const widget = restarted.getWidget(first.widgetId, 's1');
    expect(widget.ok).toBe(true);
    expect(restarted.getWidget(first.widgetId, 's_other').ok).toBe(false);
  });

  it('enforces per-turn artifact limits and resets on the next turn', () => {
    const service = makeService();
    service.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } });
    for (let i = 0; i < 3; i++) {
      okRender(render(service, 's1', { program: tableDsl(), profile: 'data', placement: 'inline' }));
    }
    const fourthInline = render(service, 's1', { program: tableDsl(), profile: 'data', placement: 'inline' });
    expect(fourthInline.ok).toBe(false);
    if (!fourthInline.ok) expect(fourthInline.error.code).toBe('LIMIT_EXCEEDED');
    okRender(render(service, 's1', { program: tableDsl(), profile: 'data', placement: 'tail' }));
    const fifth = render(service, 's1', { program: tableDsl(), profile: 'data', placement: 'tail' });
    expect(fifth.ok).toBe(false);
    if (!fifth.ok) expect(fifth.error.code).toBe('LIMIT_EXCEEDED');
    service.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 2 } });
    const nextTurn = okRender(render(service, 's1', { program: tableDsl(), profile: 'data', placement: 'inline' }));
    expect(nextTurn.revision).toBe(1);
  });

  it.each(['write-program', 'write-meta', 'update-head'] as const)('rolls back cleanly when storage crashes at %s and accepts a retry', (phase) => {
    let crashArmed = true;
    const path = tempPath();
    const store = new ArtifactStore({
      path,
      crash: (at) => {
        if (crashArmed && at === phase) throw new Error(`simulated crash at ${at}`);
      },
    });
    const service = makeService({ store });
    const failed = render(service, 's1', { program: tableDsl(), profile: 'data' }, { toolCallId: 'call_crash' });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.code).toBe('STORAGE_ERROR');
    expect(store.stats()).toMatchObject({ artifacts: 0, revisions: 0 });
    expect(service.bindingEngine.listInstances()).toHaveLength(0);
    crashArmed = false;
    const retry = okRender(render(service, 's1', { program: tableDsl(), profile: 'data' }, { toolCallId: 'call_crash' }));
    expect(retry.revision).toBe(1);
    expect(store.stats()).toMatchObject({ artifacts: 1, revisions: 1 });
    expect(service.bindingEngine.listInstances()).toHaveLength(1);
  });
});

describe('IuiService /ui toggle, prompt and session isolation', () => {
  it('supports /ui off/on/status and degrades rendering, fences, tail and prompt', () => {
    const service = makeService();
    service.handleSessionEvent('s1', { type: 'turn/start', data: { turn: 1 } });
    const rendered = okRender(render(service, 's1', { program: tableDsl(), profile: 'data' }));
    expect(service.systemPromptText('s1')).toContain('ui_render');

    const off = service.handleUiCommand('s1', 'off');
    expect(off.kind).toBe('success');
    const denied = render(service, 's1', { program: tableDsl(), profile: 'data' });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('DENIED');
    expect(service.resolveFence({ sessionId: 's1', content: rendered.ref })).toMatchObject({ kind: 'disabled' });
    expect(service.resolveTurnTail({ sessionId: 's1', turnId: '1' })).toEqual({ entries: [], ui: expect.objectContaining({ enabled: false }) });
    expect(service.systemPromptText('s1')).toBe('');
    // Existing artifacts stay readable while /ui is off.
    expect(service.getState({ sessionId: 's1', artifactId: rendered.artifactId }).ok).toBe(true);

    // Another session is unaffected.
    const other = okRender(render(service, 's2', { program: tableDsl(), profile: 'data' }));
    expect(other.artifactId).not.toBe(rendered.artifactId);

    const on = service.handleUiCommand('s1', 'on');
    expect(on.kind).toBe('success');
    expect(okRender(render(service, 's1', { program: tableDsl(), profile: 'data' })).ok).toBe(true);
    expect(service.handleUiCommand('s1', 'status').text).toContain('on');
    expect(service.handleUiCommand('s1', 'bogus').kind).toBe('error');
  });

  it('respects global config.enabled=false for /ui on and prompts', () => {
    const service = makeService({ config: { enabled: false } });
    expect(service.handleUiCommand('s1', 'on').kind).toBe('error');
    const result = render(service, 's1', { program: tableDsl(), profile: 'data' });
    expect(!result.ok && result.error.code).toBe('DENIED');
    expect(service.systemPromptText('s1')).toBe('');
  });

  it('builds a bounded profile catalog prompt (≤ 8 signatures, ≤ 8 KiB) and selects by user text', () => {
    const service = makeService();
    service.handleSessionEvent('s1', { type: 'user/message', data: { content: [{ type: 'text', text: 'Explain the request lifecycle' }] } });
    const explain = service.systemPromptText('s1');
    expect(explain).toContain('Catalog: iui-plus/explain/v1');
    expect(explain).toContain('ui_render');
    expect(explain).toContain('```iui');
    expect(Buffer.byteLength(explain, 'utf8')).toBeLessThanOrEqual(8 * 1024);
    const catalogBlock = explain.slice(explain.indexOf('Catalog:'), explain.indexOf('Example:'));
    expect(catalogBlock.split('\n').filter(line => line.startsWith('- ')).length).toBeLessThanOrEqual(8);

    service.handleSessionEvent('s2', { type: 'user/message', data: { content: [{ type: 'text', text: 'Build a dashboard chart of sales trends' }] } });
    const data = service.systemPromptText('s2');
    expect(data).toContain('Catalog: iui-plus/data/v1');
    expect(data).toContain('Table(');
    expect(Buffer.byteLength(data, 'utf8')).toBeLessThanOrEqual(8 * 1024);
  });

  it('places tail artifacts in turnTail and recovers inline tokens via fallback with the same widgetId', () => {
    const service = makeService();
    service.handleSessionEvent('s1', { type: 'user/message', data: { content: [{ type: 'text', text: 'Explain steps' }] } });
    const tail = okRender(render(service, 's1', { program: 'root = Stack([Text("Tail note")])', placement: 'tail' }, { toolCallId: 't1' }));
    const tailHint = service.resolveFence({ sessionId: 's1', content: tail.ref });
    expect(tailHint.kind).toBe('hint');
    expect(tailHint.widget).toBeUndefined();
    const tailEntries = service.resolveTurnTail({ sessionId: 's1', turnId: '0' });
    expect(tailEntries.entries).toHaveLength(1);
    expect(tailEntries.entries[0]).toMatchObject({ kind: 'mount', widgetId: tail.widgetId, mount: 'turnTail' });
    expect(widgetOf(tailEntries.entries[0]!.widget).widgetId).toBe(tail.widgetId);

    const inline = okRender(render(service, 's1', { program: 'root = Stack([Text("Inline note")])', placement: 'inline' }, { toolCallId: 'i1' }));
    const wrong = service.resolveFence({ sessionId: 's1', content: 'iui:art_missing@r1' });
    expect(wrong.kind).toBe('invalid-token');
    const malformed = service.resolveFence({ sessionId: 's1', content: 'not-a-token' });
    expect(malformed.kind).toBe('invalid-token');
    const entries = service.resolveTurnTail({ sessionId: 's1', turnId: '0' }).entries;
    const fallback = entries.find(entry => entry.widgetId === inline.widgetId);
    expect(fallback).toMatchObject({ kind: 'fallback', reason: 'invalid-token' });
    expect(widgetOf(fallback!.widget).widgetId).toBe(inline.widgetId);
    const tailAgain = entries.find(entry => entry.widgetId === tail.widgetId);
    expect(tailAgain).toMatchObject({ kind: 'already-mounted', mount: 'turnTail' });
  });

  it('isolates sessions: fences, widgets, state and turn tails never cross sessions', () => {
    const service = makeService();
    const a = okRender(render(service, 'sA', { program: tableDsl(), profile: 'data' }, { toolCallId: 'a1' }));
    const crossFence = service.resolveFence({ sessionId: 'sB', content: a.ref });
    expect(crossFence.kind).toBe('invalid-token');
    expect(service.getWidget(a.widgetId, 'sB').ok).toBe(false);
    expect(service.resolveTurnTail({ sessionId: 'sB', turnId: '0' }).entries).toEqual([]);
    expect(service.getState({ sessionId: 'sB', artifactId: a.artifactId }).ok).toBe(false);
    expect(service.patchState({ sessionId: 'sB', artifactId: a.artifactId, patch: { $x: 1 }, stateVersion: 1, revisionBase: 1 }).ok).toBe(false);
  });
});

describe('IuiService DataRefs + state', () => {
  it('registers allowlisted structured tool results and resolves them only for the owning session/artifact', () => {
    const service = makeService({ config: { dataRefTools: ['lookup'] } });
    service.handleSessionEvent('s1', { type: 'tool/call', data: { callId: 'call_1', name: 'lookup' } });
    service.handleSessionEvent('s1', {
      type: 'tool/result',
      data: {
        message: {
          toolCallId: 'call_1', isError: false,
          content: [{ type: 'text', text: JSON.stringify([{ metric: 'Users', value: 3, _meta: { secret: 'x' }, token: 'abc' }]) }],
        },
      },
    });
    // non-allowlisted tool result is ignored
    service.handleSessionEvent('s1', { type: 'tool/call', data: { callId: 'call_2', name: 'other' } });
    service.handleSessionEvent('s1', {
      type: 'tool/result',
      data: { message: { toolCallId: 'call_2', isError: false, content: [{ type: 'text', text: '[]' }] } },
    });
    expect(service.dataRefs.size()).toBe(1);

    const source = 'root = Stack([Table(["metric", "value"], { dataRef: "tool:call_1" })])';
    const result = okRender(render(service, 's1', { program: source, profile: 'data' }, { toolCallId: 'r1' }));
    const widget = widgetOf(service.resolveFence({ sessionId: 's1', content: result.ref }).widget);
    expect(widget.dataRefs['tool:call_1']).toBeDefined();
    expect(widget.dataRefs['tool:call_1']!.columns).toEqual(['metric', 'value']);
    expect(widget.dataRefs['tool:call_1']!.rows).toEqual([{ metric: 'Users', value: 3 }]);
    expect(widget.dataRefs['tool:call_1']!.readOnly).toBe(true);

    // A different session cannot even reference the id, and cannot read the artifact.
    const crossSession = render(service, 's2', { program: source, profile: 'data' }, { toolCallId: 'r2' });
    expect(crossSession.ok).toBe(false);
    if (!crossSession.ok) expect(crossSession.error.code).toBe('DANGLING_REF');
  });

  it('uses optimistic concurrency for business state and preserves untouched user input across partial patches', () => {
    const service = makeService();
    const rendered = okRender(render(service, 's1', { program: formDsl(), profile: 'form' }, { toolCallId: 'f1' }));
    const got = service.getState({ sessionId: 's1', artifactId: rendered.artifactId });
    expect(got.ok).toBe(true);
    if (!got.ok) throw new Error('expected state');
    expect(got.bucket.value).toMatchObject({ $count: 0, $note: '' });
    expect(got.bucket.scope).toBe('artifact');
    const v1 = got.bucket.stateVersion;

    const patched = service.patchState({
      sessionId: 's1', artifactId: rendered.artifactId, patch: { count: 5 }, stateVersion: v1, revisionBase: 1,
    });
    expect(patched.ok).toBe(true);
    if (!patched.ok) throw new Error('expected patch');
    expect(patched.bucket.value).toMatchObject({ $count: 5, $note: '' });
    expect(patched.bucket.stateVersion).toBe(v1 + 1);

    const second = service.patchState({
      sessionId: 's1', artifactId: rendered.artifactId, patch: { note: 'kept' }, stateVersion: patched.bucket.stateVersion, revisionBase: 1,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('expected second patch');
    expect(second.bucket.value).toMatchObject({ $count: 5, $note: 'kept' });

    // stale stateVersion -> STATE_CONFLICT, no overwrite
    const stale = service.patchState({
      sessionId: 's1', artifactId: rendered.artifactId, patch: { count: 99 }, stateVersion: v1, revisionBase: 1,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe('STATE_CONFLICT');
      expect(stale.error.currentStateVersion).toBe(second.bucket.stateVersion);
    }
    // stale revisionBase -> STATE_CONFLICT
    const staleRev = service.patchState({
      sessionId: 's1', artifactId: rendered.artifactId, patch: { count: 100 }, stateVersion: second.bucket.stateVersion, revisionBase: 9,
    });
    expect(staleRev.ok).toBe(false);
    if (!staleRev.ok) expect(staleRev.error.code).toBe('STATE_CONFLICT');
    const final = service.getState({ sessionId: 's1', artifactId: rendered.artifactId });
    expect(final.ok && final.bucket.value).toMatchObject({ $count: 5, $note: 'kept' });
  });

  it('separates business, view and transient buckets and keeps view/transient out of SQLite', () => {
    const service = makeService();
    const rendered = okRender(render(service, 's1', { program: formDsl(), profile: 'form' }, { toolCallId: 'f1' }));
    const business = service.getState({ sessionId: 's1', artifactId: rendered.artifactId, stateClass: 'business' });
    expect(business.ok).toBe(true);
    if (!business.ok) throw new Error('expected business');
    const beforeCount = service.store.stateBucketCount();

    const view = service.getState({ sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, stateClass: 'view' });
    expect(view.ok).toBe(true);
    if (!view.ok) throw new Error('expected view');
    expect(view.bucket.scope).toBe('instance');
    expect(view.bucket.scopeId).toBe(rendered.widgetId);
    // missing widgetId for instance state is rejected
    expect(service.getState({ sessionId: 's1', artifactId: rendered.artifactId, stateClass: 'view' }).ok).toBe(false);
    // wrong widget/artifact mismatch rejected
    expect(service.getState({ sessionId: 's1', artifactId: rendered.artifactId, widgetId: 'wgt_nope', stateClass: 'view' }).ok).toBe(false);

    const viewPatch = service.patchState({
      sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, stateClass: 'view',
      patch: { count: 42 }, stateVersion: view.bucket.stateVersion, revisionBase: view.bucket.revisionBase,
    });
    expect(viewPatch.ok).toBe(true);
    if (!viewPatch.ok) throw new Error('expected view patch');
    expect(viewPatch.bucket.value).toMatchObject({ $count: 42 });
    // business bucket untouched, no extra SQLite rows
    const businessAfter = service.getState({ sessionId: 's1', artifactId: rendered.artifactId, stateClass: 'business' });
    expect(businessAfter.ok && businessAfter.bucket.value).toMatchObject({ $count: 0 });
    expect(service.store.stateBucketCount()).toBe(beforeCount);

    const transient = service.getState({ sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, stateClass: 'transient' });
    expect(transient.ok).toBe(true);
    if (!transient.ok) throw new Error('expected transient');
    expect(transient.bucket.stateVersion).toBe(1);
    const transientPatch = service.patchState({
      sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, stateClass: 'transient',
      patch: { note: 'tmp' }, stateVersion: transient.bucket.stateVersion, revisionBase: transient.bucket.revisionBase,
    });
    expect(transientPatch.ok).toBe(true);

    // invalid state class and invalid key
    expect(service.getState({ sessionId: 's1', artifactId: rendered.artifactId, stateClass: 'bogus' as never }).ok).toBe(false);
    expect(service.patchState({
      sessionId: 's1', artifactId: rendered.artifactId, patch: JSON.parse('{"__proto__": 1}') as Record<string, unknown>, stateVersion: 1, revisionBase: 1,
    }).ok).toBe(false);
  });

  it('persists business state and binding across restart but not view/transient state', () => {
    const path = tempPath();
    const service = makeService({ storagePath: path });
    const rendered = okRender(render(service, 's1', { program: formDsl(), profile: 'form' }, { toolCallId: 'f1' }));
    const business = service.getState({ sessionId: 's1', artifactId: rendered.artifactId });
    if (!business.ok) throw new Error('expected business');
    const patched = service.patchState({
      sessionId: 's1', artifactId: rendered.artifactId, patch: { count: 7 },
      stateVersion: business.bucket.stateVersion, revisionBase: business.bucket.revisionBase,
    });
    expect(patched.ok).toBe(true);
    const view = service.getState({ sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, stateClass: 'view' });
    if (!view.ok) throw new Error('expected view');
    const viewPatch = service.patchState({
      sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, stateClass: 'view',
      patch: { count: 1 }, stateVersion: view.bucket.stateVersion, revisionBase: view.bucket.revisionBase,
    });
    expect(viewPatch.ok).toBe(true);
    service.resolveFence({ sessionId: 's1', content: rendered.ref });
    service.close();

    const restarted = makeService({ storagePath: path });
    const businessAgain = restarted.getState({ sessionId: 's1', artifactId: rendered.artifactId });
    expect(businessAgain.ok && businessAgain.bucket.value).toMatchObject({ $count: 7 });
    const viewAgain = restarted.getState({ sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, stateClass: 'view' });
    expect(viewAgain.ok && viewAgain.bucket.value).toMatchObject({ $count: 0 });
    // binding snapshot restored: fence returns pointer to existing mount, widget is readable
    const fence = restarted.resolveFence({ sessionId: 's1', content: rendered.ref });
    expect(fence.kind).toBe('pointer');
    expect(restarted.getWidget(rendered.widgetId, 's1').ok).toBe(true);
  });
});

describe('IuiService bridge intents', () => {
  function setup() {
    const calls: { sessionId: string; text: string; meta: unknown }[] = [];
    const service = makeService({
      config: { maxActionsPerWindow: 2, maxPromptChars: 20 },
      dispatchPrompt: (sessionId, text, meta) => {
        calls.push({ sessionId, text, meta });
        return true;
      },
    });
    const rendered = okRender(render(service, 's1', { program: tableDsl(), profile: 'data' }, { toolCallId: 'i1' }));
    return { service, rendered, calls };
  }

  it('requires confirmed native acknowledgement and dispatches prompt.send through the Host callback', async () => {
    const { service, rendered, calls } = setup();
    const unconfirmed = await service.submitIntent({
      sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, kind: 'prompt.send', text: 'Hello',
    });
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.error?.code).toBe('DENIED');
    expect(calls).toHaveLength(0);

    const sent = await service.submitIntent({
      sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, kind: 'prompt.send', text: '  Hello model  ', confirmed: true,
    });
    expect(sent).toEqual({ ok: true, status: 'dispatched' });
    expect(calls).toEqual([{
      sessionId: 's1', text: 'Hello model',
      meta: { artifactId: rendered.artifactId, widgetId: rendered.widgetId, kind: 'prompt.send' },
    }]);

    // wrong session or widget is denied
    const cross = await service.submitIntent({
      sessionId: 's2', artifactId: rendered.artifactId, widgetId: rendered.widgetId, kind: 'prompt.send', text: 'Hi', confirmed: true,
    });
    expect(cross.ok).toBe(false);
    expect(cross.error?.code).toBe('DENIED');
  });

  it('validates intent kind, text, action ids, length and rate limits', async () => {
    const { service, rendered, calls } = setup();
    const base = { sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, confirmed: true };
    expect((await service.submitIntent({ ...base, kind: 'display.request', displayMode: 'fullscreen' })).error?.code).toBe('METHOD_NOT_ALLOWED');
    expect((await service.submitIntent({ ...base, kind: 'prompt.send', text: '   ' })).error?.code).toBe('INVALID_INPUT');
    expect((await service.submitIntent({ ...base, kind: 'prompt.send', text: 'x'.repeat(21) })).error?.code).toBe('LIMIT_EXCEEDED');
    expect((await service.submitIntent({ ...base, kind: 'action.invoke', actionId: 'bad id!' })).error?.code).toBe('ACTION_UNKNOWN');
    expect(await service.submitIntent({ ...base, kind: 'action.invoke', actionId: 'submit' })).toEqual({ ok: true, status: 'dispatched' });
    expect(calls[0]!.text).toBe('Run action "submit"');
    expect(await service.submitIntent({ ...base, kind: 'prompt.send', text: 'Second' })).toEqual({ ok: true, status: 'dispatched' });
    const limited = await service.submitIntent({ ...base, kind: 'prompt.send', text: 'Third' });
    expect(limited.ok).toBe(false);
    expect(limited.error?.code).toBe('LIMIT_EXCEEDED');
  });

  it('fails with TARGET_STALE when no live agent can receive the prompt', async () => {
    const service = makeService();
    const rendered = okRender(render(service, 's1', { program: tableDsl(), profile: 'data' }, { toolCallId: 'i1' }));
    const failed = await service.submitIntent({
      sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId,
      kind: 'prompt.send', text: 'Hello', confirmed: true,
    });
    expect(failed.ok).toBe(false);
    expect(failed.error?.code).toBe('TARGET_STALE');
  });

  it('awaits asynchronous dispatch (cold-session resume) and maps false or rejection to TARGET_STALE', async () => {
    const calls: string[] = [];
    const service = makeService({
      dispatchPrompt: async (sessionId, text) => {
        calls.push(`${sessionId}:${text}`);
        await Promise.resolve();
        return text !== 'reject';
      },
    });
    const rendered = okRender(render(service, 's1', { program: tableDsl(), profile: 'data' }, { toolCallId: 'i1' }));
    const base = { sessionId: 's1', artifactId: rendered.artifactId, widgetId: rendered.widgetId, kind: 'prompt.send' as const, confirmed: true };
    expect(await service.submitIntent({ ...base, text: 'Resume cold' })).toEqual({ ok: true, status: 'dispatched' });
    const rejected = await service.submitIntent({ ...base, text: 'reject' });
    expect(rejected).toEqual({ ok: false, error: { code: 'TARGET_STALE', message: 'no live agent is available to receive this prompt' } });
    expect(calls).toEqual(['s1:Resume cold', 's1:reject']);

    const throwing = makeService({
      dispatchPrompt: async () => { throw new Error('resume failed'); },
    });
    const second = okRender(render(throwing, 's1', { program: tableDsl(), profile: 'data' }, { toolCallId: 'i2' }));
    const failed = await throwing.submitIntent({
      sessionId: 's1', artifactId: second.artifactId, widgetId: second.widgetId,
      kind: 'prompt.send', text: 'Hello', confirmed: true,
    });
    expect(failed.error?.code).toBe('TARGET_STALE');
  });
});

// Keep the unused import type referenced for readability of helper signatures.
export type _StatePatchRequest = StatePatchRequest;
export type _FenceRequest = FenceRequest;
export type _ProfileName = ProfileName;
