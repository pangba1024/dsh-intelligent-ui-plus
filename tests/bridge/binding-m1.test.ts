import { describe, expect, it } from 'vitest';
import { RenderBindingEngine } from '../../src/bridge/binding';
import type { Placement } from '../../src/shared/types';

function register(engine: RenderBindingEngine, overrides: Record<string, unknown> = {}) {
  return engine.registerRender({
    sessionId: 'sess_1', runId: 'run_1', turnId: '1',
    messageId: null, toolCallId: 'call_1', artifactId: 'art_a',
    placement: 'inline' as Placement,
    ...overrides,
  });
}

describe('RenderBindingEngine: DSH session-wide fence slot (M1)', () => {
  it('resolves a fence without messageId/instanceKey when sessionWide is set', () => {
    const engine = new RenderBindingEngine();
    const { instance, ref } = register(engine);
    const result = engine.handleFence({
      sessionId: 'sess_1', turnId: '1', sessionWide: true, fenceIndex: 0,
    }, ref);
    expect(result).toMatchObject({
      kind: 'mount', widgetId: instance.widgetId,
      mount: { kind: 'fence', placement: 'inline', turnId: '1' },
    });
    // Duplicate fence still points at the first mount.
    expect(engine.handleFence({ sessionId: 'sess_1', turnId: '1', sessionWide: true, fenceIndex: 1 }, ref))
      .toMatchObject({ kind: 'pointer', reason: 'duplicate-token', widgetId: instance.widgetId });
  });

  it('keeps missing-instance-key fail-closed without sessionWide', () => {
    const engine = new RenderBindingEngine();
    const { ref } = register(engine);
    expect(engine.handleFence({ sessionId: 'sess_1', turnId: '1' }, ref))
      .toMatchObject({ kind: 'invalid-token', reason: 'missing-instance-key' });
  });

  it('isolates session-wide resolution by session and artifact/revision', () => {
    const engine = new RenderBindingEngine();
    const a = register(engine, { sessionId: 'sess_a', runId: 'run_a' });
    expect(engine.handleFence({ sessionId: 'sess_b', turnId: '1', sessionWide: true }, a.ref))
      .toMatchObject({ kind: 'invalid-token', reason: 'no-matching-instance' });
    expect(engine.handleFence({ sessionId: 'sess_a', turnId: '1', sessionWide: true }, 'iui:art_other@r1'))
      .toMatchObject({ kind: 'invalid-token', reason: 'no-matching-instance' });
    expect(engine.handleFence({ sessionId: 'sess_a', turnId: '1', sessionWide: true }, 'iui:art_a@r2'))
      .toMatchObject({ kind: 'invalid-token', reason: 'no-matching-instance' });
    expect(engine.handleFence({ sessionId: 'sess_a', turnId: '1', sessionWide: true }, a.ref))
      .toMatchObject({ kind: 'mount', widgetId: a.instance.widgetId });
  });

  it('picks the newest matching primary instance in the session', () => {
    const engine = new RenderBindingEngine();
    const first = register(engine, { artifactId: 'art_a', toolCallId: 'c1', placement: 'tail' });
    const second = register(engine, { artifactId: 'art_a', toolCallId: 'c2', placement: 'inline' });
    expect(engine.handleFence({ sessionId: 'sess_1', turnId: '1', sessionWide: true }, 'iui:art_a@r1'))
      .toMatchObject({ kind: 'mount', widgetId: second.instance.widgetId });
    expect(engine.getInstance(first.instance.widgetId)).toBeDefined();
  });

  it('still treats tail/document tokens as hints and turnTail mounts them', () => {
    const engine = new RenderBindingEngine();
    const tail = register(engine, { placement: 'tail', artifactId: 'art_t', toolCallId: 'ct' });
    const fence = engine.handleFence({ sessionId: 'sess_1', turnId: '1', sessionWide: true }, tail.ref);
    expect(fence).toMatchObject({ kind: 'hint', widgetId: tail.instance.widgetId, placement: 'tail' });
    const mounted = engine.handleTurnTail({ sessionId: 'sess_1', turnId: '1' });
    expect(mounted.entries).toEqual([expect.objectContaining({
      kind: 'mount', widgetId: tail.instance.widgetId, mount: expect.objectContaining({ kind: 'turnTail' }),
    })]);
    expect(engine.handleFence({ sessionId: 'sess_1', turnId: '1', sessionWide: true }, tail.ref))
      .toMatchObject({ kind: 'hint' });
  });

  it('uses the turnTail fallback after repoint + reload instead of hiding the stale fence mount', () => {
    const engine = new RenderBindingEngine();
    const { instance, ref } = register(engine);
    expect(engine.handleFence({ sessionId: 'sess_1', turnId: '1', sessionWide: true }, ref))
      .toMatchObject({ kind: 'mount', widgetId: instance.widgetId });
    // An edit repoints the live instance to revision 2; a later message pins @r2.
    expect(engine.repointInstances('art_a', 2, { sessionId: 'sess_1' })).toBe(1);
    expect(engine.handleFence({ sessionId: 'sess_1', turnId: '2', sessionWide: true }, 'iui:art_a@r2'))
      .toMatchObject({ kind: 'pointer', widgetId: instance.widgetId });
    // Reload restores the persisted binding. The old body token @r1 no longer matches
    // revision 2, so the fence rejects it and turnTail must present the same widgetId.
    const restored = RenderBindingEngine.restore(JSON.parse(JSON.stringify(engine.snapshot())));
    expect(restored.handleFence({ sessionId: 'sess_1', turnId: '1', sessionWide: true }, ref))
      .toMatchObject({ kind: 'invalid-token', reason: 'no-matching-instance' });
    const tail = restored.handleTurnTail({ sessionId: 'sess_1', turnId: '1' });
    expect(tail.entries[0]).toMatchObject({
      kind: 'fallback', widgetId: instance.widgetId, reason: 'invalid-token',
      mount: { kind: 'turnTail', widgetId: instance.widgetId },
    });
    expect(restored.handleTurnTail({ sessionId: 'sess_1', turnId: '1' }).entries[0])
      .toMatchObject({ kind: 'already-mounted', widgetId: instance.widgetId, mount: { kind: 'turnTail' } });
  });

  it('falls back to turnTail with the same widgetId after a malformed sessionWide fence', () => {
    const engine = new RenderBindingEngine();
    const { instance } = register(engine);
    expect(engine.handleFence({ sessionId: 'sess_1', turnId: '1', sessionWide: true }, 'garbage'))
      .toMatchObject({ kind: 'invalid-token', reason: 'malformed-token' });
    const tail = engine.handleTurnTail({ sessionId: 'sess_1', turnId: '1' });
    expect(tail.entries[0]).toMatchObject({
      kind: 'fallback', widgetId: instance.widgetId, reason: 'invalid-token',
      mount: { kind: 'turnTail', widgetId: instance.widgetId },
    });
  });
});
