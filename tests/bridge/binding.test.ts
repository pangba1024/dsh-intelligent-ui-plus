import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  RenderBindingEngine, fallbackInstanceKey, instanceKeyFor, messageInstanceKey,
  type BindingSnapshot, type RegisterRenderInput, type RegisterRenderResult,
} from '../../src/bridge/binding';
import { decodeFakeModelSse } from '../../src/bridge/sse';
import { compileProgram } from '../../src/core';
import { extractIuiFences } from '../../src/shared/token';
import type { Placement } from '../../src/shared/types';

const IDENTITY = {
  sessionId: 'sess_1',
  runId: 'run_1',
  turnId: 'turn_1',
  messageId: 'msg_1',
} as const;

function register(engine: RenderBindingEngine, overrides: Partial<RegisterRenderInput> = {}): RegisterRenderResult {
  return engine.registerRender({
    ...IDENTITY,
    artifactId: 'art_a',
    revision: 1,
    placement: 'inline',
    toolCallId: 'call_1',
    ...overrides,
  });
}

function fence(
  engine: RenderBindingEngine,
  content: string,
  ctx: Partial<{ sessionId: string; turnId: string; messageId: string | null; instanceKey: string; fenceIndex: number }> = {},
) {
  return engine.handleFence({
    sessionId: IDENTITY.sessionId,
    turnId: IDENTITY.turnId,
    messageId: IDENTITY.messageId,
    fenceIndex: 0,
    ...ctx,
  }, content);
}

function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/m0/${name}`, import.meta.url), 'utf8');
}

describe('RenderBindingEngine primary inline mount', () => {
  it('persists a primary RenderInstance and mounts the first valid fence once', () => {
    const engine = new RenderBindingEngine();
    const registered = register(engine);
    expect(registered.created).toBe(true);
    expect(registered.ref).toBe('iui:art_a@r1');
    expect(registered.instance).toEqual({
      schemaVersion: 1,
      widgetId: 'wgt_0001',
      instanceKey: 'sess_1/msg_1',
      artifactId: 'art_a',
      revision: 1,
      sessionId: 'sess_1',
      runId: 'run_1',
      turnId: 'turn_1',
      messageId: 'msg_1',
      toolCallId: 'call_1',
      placement: 'inline',
      displayMode: 'inline',
      instanceRole: 'primary',
      createdAt: 1,
    });

    const mounted = fence(engine, 'iui:art_a@r1', { fenceIndex: 2 });
    expect(mounted).toMatchObject({
      kind: 'mount',
      widgetId: 'wgt_0001',
      mount: {
        widgetId: 'wgt_0001',
        kind: 'fence',
        placement: 'inline',
        messageId: 'msg_1',
        turnId: 'turn_1',
        fenceIndex: 2,
      },
    });
    expect(engine.getMount('wgt_0001')).toEqual(mounted.kind === 'mount' ? mounted.mount : null);

    // Duplicate token in the same message points at the first mount, never a new instance.
    const duplicate = fence(engine, '  iui:art_a@r1  ', { fenceIndex: 3 });
    expect(duplicate).toMatchObject({
      kind: 'pointer',
      widgetId: 'wgt_0001',
      reason: 'duplicate-token',
      mount: { fenceIndex: 2, kind: 'fence' },
    });
    // Short form resolves the primary revision and also points to the existing mount.
    expect(fence(engine, 'iui:art_a')).toMatchObject({
      kind: 'pointer', widgetId: 'wgt_0001', reason: 'duplicate-token',
    });
    // turnTail reuses the persisted fence mount.
    const tail = engine.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_1' });
    expect(tail.entries).toHaveLength(1);
    expect(tail.entries[0]).toMatchObject({
      kind: 'already-mounted', widgetId: 'wgt_0001', mount: { kind: 'fence', fenceIndex: 2 },
    });
    expect(engine.listInstances()).toHaveLength(1);
  });

  it.each(['tail', 'document'] as const)(
    'treats a %s body token as a hint and mounts via turnTail with the same widgetId',
    placement => {
      const engine = new RenderBindingEngine();
      const { instance } = register(engine, { placement, toolCallId: `call_${placement}` });
      const hinted = fence(engine, 'iui:art_a@r1');
      expect(hinted).toMatchObject({
        kind: 'hint', widgetId: instance.widgetId, placement,
      });
      expect(engine.getMount(instance.widgetId)).toBeUndefined();
      expect(fence(engine, 'iui:art_a', { fenceIndex: 1 })).toMatchObject({ kind: 'hint' });
      expect(engine.hintCount(instance.widgetId)).toBe(2);

      const tail = engine.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_1' });
      expect(tail.entries).toEqual([{
        kind: 'mount',
        widgetId: instance.widgetId,
        instance,
        mount: {
          widgetId: instance.widgetId,
          kind: 'turnTail',
          placement,
          messageId: 'msg_1',
          turnId: 'turn_1',
        },
      }]);
      expect(engine.getInstance(instance.widgetId)!.placement).toBe(placement);
      expect(engine.getInstance(instance.widgetId)!.instanceRole).toBe('primary');
      // Body token later still only hints; the primary mount is unchanged.
      expect(fence(engine, 'iui:art_a@r1')).toMatchObject({ kind: 'hint' });
      expect(engine.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_1' }).entries[0])
        .toMatchObject({ kind: 'already-mounted', mount: { kind: 'turnTail' } });
      expect(engine.listInstances()).toHaveLength(1);
    },
  );
});

describe('RenderBindingEngine turnTail fallback', () => {
  it('falls back to turnTail with the same widgetId when the inline token is missing', () => {
    const engine = new RenderBindingEngine();
    const { instance } = register(engine, { toolCallId: 'call_missing' });
    const tail = engine.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_1' });
    expect(tail.entries).toEqual([{
      kind: 'fallback',
      widgetId: instance.widgetId,
      instance,
      mount: {
        widgetId: instance.widgetId,
        kind: 'turnTail',
        placement: 'inline',
        messageId: 'msg_1',
        turnId: 'turn_1',
      },
      reason: 'missing-token',
    }]);
    // No new instance/state is created by the fallback.
    expect(engine.listInstances()).toHaveLength(1);
    expect(engine.getInstance(instance.widgetId)!.createdAt).toBe(instance.createdAt);
    // Remount/replay reuses the persisted mount.
    const again = engine.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_1' });
    expect(again.entries[0]).toMatchObject({
      kind: 'already-mounted', widgetId: instance.widgetId, mount: { kind: 'turnTail' },
    });
    // A late valid fence points to the turnTail mount instead of remounting.
    expect(fence(engine, 'iui:art_a@r1')).toMatchObject({
      kind: 'pointer', widgetId: instance.widgetId, reason: 'already-mounted', mount: { kind: 'turnTail' },
    });
  });

  it('scopes turnTail entries to the requested session and turn', () => {
    const engine = new RenderBindingEngine();
    register(engine, { toolCallId: 'call_t1' });
    register(engine, {
      sessionId: 'sess_2', runId: 'run_2', turnId: 'turn_1', messageId: 'msg_1',
      artifactId: 'art_b', toolCallId: 'call_t2',
    });
    expect(engine.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_9' }).entries).toEqual([]);
    expect(engine.handleTurnTail({ sessionId: 'sess_9', turnId: 'turn_1' }).entries).toEqual([]);
    expect(engine.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_1' }).entries)
      .toHaveLength(1);
    expect(engine.handleTurnTail({ sessionId: 'sess_2', turnId: 'turn_1' }).entries)
      .toHaveLength(1);
  });
});

describe('RenderBindingEngine invalid inline tokens', () => {
  const CASES: ReadonlyArray<{
    readonly name: string;
    readonly raw: string;
    readonly reason: 'malformed-token' | 'missing-instance-key' | 'no-matching-instance';
    readonly ctx: Partial<{ sessionId: string; turnId: string; messageId: string | null; instanceKey: string }>;
    readonly fallbackReason?: 'invalid-token' | 'missing-token';
  }> = [
    { name: 'malformed token', raw: 'not a token', reason: 'malformed-token', ctx: {} },
    { name: 'empty fence', raw: '', reason: 'malformed-token', ctx: {} },
    {
      name: 'missing instance key (no messageId, no key)',
      raw: 'iui:art_a@r1',
      reason: 'missing-instance-key',
      ctx: { messageId: null },
    },
    { name: 'wrong artifact', raw: 'iui:art_other@r1', reason: 'no-matching-instance', ctx: {} },
    { name: 'wrong revision', raw: 'iui:art_a@r2', reason: 'no-matching-instance', ctx: {} },
    {
      name: 'wrong session (token belongs to another session)',
      raw: 'iui:art_a@r1',
      reason: 'no-matching-instance',
      ctx: { sessionId: 'sess_other' },
      fallbackReason: 'missing-token',
    },
    {
      name: 'wrong message (token belongs to another message)',
      raw: 'iui:art_a@r1',
      reason: 'no-matching-instance',
      ctx: { messageId: 'msg_other' },
      fallbackReason: 'missing-token',
    },
    {
      name: 'wrong instanceKey',
      raw: 'iui:art_a@r1',
      reason: 'no-matching-instance',
      ctx: { messageId: null, instanceKey: 'inst_wrong' },
    },
  ];

  it.each(CASES)('records $name and falls back to turnTail', ({ raw, reason, ctx, fallbackReason }) => {
    const engine = new RenderBindingEngine();
    const { instance } = register(engine, {
      toolCallId: 'call_1',
      ...(ctx.messageId === null ? { messageId: null } : {}),
    });
    const result = fence(engine, raw, ctx);
    expect(result).toMatchObject({ kind: 'invalid-token', reason, raw: raw.trim() });
    expect(engine.getMount(instance.widgetId)).toBeUndefined();
    expect(engine.listInstances()).toHaveLength(1);
    expect(engine.invalidFenceAttempts()).toEqual([expect.objectContaining({
      sessionId: ctx.sessionId ?? IDENTITY.sessionId,
      turnId: IDENTITY.turnId,
      messageId: ctx.messageId === null ? null : (ctx.messageId ?? IDENTITY.messageId),
      raw: raw.trim(),
      reason,
    })]);

    const tail = engine.handleTurnTail({ sessionId: IDENTITY.sessionId, turnId: IDENTITY.turnId });
    expect(tail.entries).toEqual([expect.objectContaining({
      kind: 'fallback',
      widgetId: instance.widgetId,
      reason: fallbackReason ?? 'invalid-token',
      mount: expect.objectContaining({ kind: 'turnTail', widgetId: instance.widgetId }),
    })]);
    expect(engine.listInstances()).toHaveLength(1);
  });

  it('mounts normally when a valid fence arrives after an invalid one', () => {
    const engine = new RenderBindingEngine();
    const { instance } = register(engine);
    expect(fence(engine, 'iui:art_a@r2')).toMatchObject({
      kind: 'invalid-token', reason: 'no-matching-instance',
    });
    expect(fence(engine, 'iui:art_a@r1', { fenceIndex: 1 })).toMatchObject({
      kind: 'mount', widgetId: instance.widgetId, mount: { kind: 'fence', fenceIndex: 1 },
    });
    expect(engine.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_1' }).entries[0])
      .toMatchObject({ kind: 'already-mounted', mount: { kind: 'fence' } });
  });

  it('matches only the primary instance with the exact pinned revision', () => {
    const engine = new RenderBindingEngine();
    const rev2 = register(engine, { artifactId: 'art_rev', revision: 2, toolCallId: 'c_rev2' });
    expect(fence(engine, 'iui:art_rev@r1')).toMatchObject({
      kind: 'invalid-token', reason: 'no-matching-instance',
    });
    expect(fence(engine, 'iui:art_rev@r2')).toMatchObject({
      kind: 'mount', widgetId: rev2.instance.widgetId,
    });
  });

  it('isolates sessions even with the same messageId, artifactId and toolCallId', () => {
    const engine = new RenderBindingEngine();
    const a = register(engine, { sessionId: 'sess_a', runId: 'run_a' });
    expect(fence(engine, 'iui:art_a@r1', { sessionId: 'sess_b' })).toMatchObject({
      kind: 'invalid-token', reason: 'no-matching-instance',
    });
    expect(engine.handleTurnTail({ sessionId: 'sess_b', turnId: 'turn_1' }).entries).toEqual([]);
    const b = register(engine, {
      sessionId: 'sess_b', runId: 'run_b', artifactId: 'art_a', toolCallId: 'call_1',
    });
    expect(b.created).toBe(true);
    expect(b.instance.widgetId).not.toBe(a.instance.widgetId);
    expect(b.instance.instanceKey).toBe('sess_b/msg_1');
    expect(fence(engine, 'iui:art_a@r1', { sessionId: 'sess_b' })).toMatchObject({
      kind: 'mount', widgetId: b.instance.widgetId,
    });
    expect(fence(engine, 'iui:art_a@r1', { sessionId: 'sess_a' })).toMatchObject({
      kind: 'mount', widgetId: a.instance.widgetId,
    });
  });
});

describe('RenderBindingEngine remount and recovery', () => {
  it('restores persisted widgetIds and mounts from a snapshot without new instances', () => {
    const engine = new RenderBindingEngine();
    const first = register(engine);
    fence(engine, 'iui:art_a@r1', { fenceIndex: 1 });
    const snapshot = engine.snapshot();
    expect(snapshot.version).toBe(1);
    expect(snapshot.instances).toHaveLength(1);

    const restored = RenderBindingEngine.restore(JSON.parse(JSON.stringify(snapshot)) as BindingSnapshot);
    expect(restored.snapshot()).toEqual(snapshot);
    expect(restored.listInstances()).toEqual([first.instance]);
    expect(fence(restored, 'iui:art_a@r1', { fenceIndex: 9 })).toMatchObject({
      kind: 'pointer', widgetId: 'wgt_0001', reason: 'duplicate-token',
      mount: { kind: 'fence', fenceIndex: 1 },
    });
    expect(restored.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_1' }).entries[0])
      .toMatchObject({ kind: 'already-mounted', widgetId: 'wgt_0001' });
    expect(restored.listInstances()).toHaveLength(1);

    // New renders after recovery never reuse a persisted widgetId.
    const second = register(restored, {
      turnId: 'turn_2', messageId: 'msg_2', artifactId: 'art_b', toolCallId: 'call_2',
    });
    expect(second.created).toBe(true);
    expect(second.instance.widgetId).toBe('wgt_0002');
  });

  it('reuses a turnTail fallback mount after restore', () => {
    const engine = new RenderBindingEngine();
    const { instance } = register(engine);
    engine.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_1' });
    const restored = RenderBindingEngine.restore(engine.snapshot());
    expect(fence(restored, 'iui:art_a@r1')).toMatchObject({
      kind: 'pointer', widgetId: instance.widgetId, reason: 'already-mounted',
      mount: { kind: 'turnTail' },
    });
    expect(restored.handleTurnTail({ sessionId: 'sess_1', turnId: 'turn_1' }).entries[0])
      .toMatchObject({ kind: 'already-mounted', mount: { kind: 'turnTail' } });
  });

  it('rejects unsupported snapshot versions', () => {
    const snapshot = new RenderBindingEngine().snapshot();
    expect(() => RenderBindingEngine.restore({ ...snapshot, version: 2 as never })).toThrow(/unsupported binding snapshot/);
  });
});

describe('RenderBindingEngine idempotency and instance keys', () => {
  it('returns the same RenderInstance for a toolCallId retry', () => {
    const engine = new RenderBindingEngine();
    const first = register(engine, { toolCallId: 'call_retry' });
    const before = engine.snapshot();
    const retry = register(engine, { toolCallId: 'call_retry' });
    expect(retry).toEqual({ instance: first.instance, created: false, ref: 'iui:art_a@r1' });
    expect(engine.snapshot()).toEqual(before);
    expect(engine.listInstances()).toHaveLength(1);

    // Retry survives a restart/reload through the snapshot.
    const restored = RenderBindingEngine.restore(JSON.parse(JSON.stringify(before)) as BindingSnapshot);
    expect(register(restored, { toolCallId: 'call_retry' }).created).toBe(false);
    expect(restored.listInstances()).toHaveLength(1);
  });

  it('dedupes requestId retries and scopes retry keys by session', () => {
    const engine = new RenderBindingEngine();
    const first = register(engine, { toolCallId: 'call_1', requestId: 'req_1' });
    const byRequest = register(engine, { toolCallId: 'call_2', requestId: 'req_1' });
    expect(byRequest.created).toBe(false);
    expect(byRequest.instance.widgetId).toBe(first.instance.widgetId);
    const otherSession = register(engine, {
      sessionId: 'sess_2', runId: 'run_2', toolCallId: 'call_1', requestId: 'req_1',
    });
    expect(otherSession.created).toBe(true);
    expect(otherSession.instance.widgetId).not.toBe(first.instance.widgetId);
    expect(engine.listInstances()).toHaveLength(2);
  });

  it('uses messageId as the instanceKey when available (precedence over ordinal)', () => {
    const engine = new RenderBindingEngine();
    const a = register(engine, { artifactId: 'art_a', toolCallId: 'c1', localInstanceOrdinal: 5 });
    const b = register(engine, { artifactId: 'art_b', toolCallId: 'c2', localInstanceOrdinal: 6 });
    expect(a.instance.instanceKey).toBe('sess_1/msg_1');
    expect(b.instance.instanceKey).toBe('sess_1/msg_1');
    expect(fence(engine, 'iui:art_b@r1')).toMatchObject({
      kind: 'mount', widgetId: b.instance.widgetId,
    });
    expect(engine.hintCount(a.instance.widgetId)).toBe(0);
  });

  it('hashes (sessionId, turnId, toolCallId, ordinal) when messageId is unavailable', () => {
    const engine = new RenderBindingEngine();
    const a = register(engine, { messageId: null, toolCallId: 'call_1', artifactId: 'art_a' });
    const expectedA = fallbackInstanceKey({
      sessionId: 'sess_1', turnId: 'turn_1', toolCallId: 'call_1', localInstanceOrdinal: 0,
    });
    expect(a.instance.messageId).toBeNull();
    expect(a.instance.instanceKey).toBe(expectedA);
    expect(a.instance.instanceKey).toMatch(/^inst_[0-9a-f]{32}$/);
    expect(a.instance.instanceKey).not.toBe(messageInstanceKey('sess_1', 'msg_1'));

    // Fence resolution uses the persisted instanceKey when messageId is absent.
    expect(fence(engine, 'iui:art_a@r1', { messageId: null, instanceKey: expectedA })).toMatchObject({
      kind: 'mount', widgetId: a.instance.widgetId,
    });
    expect(fence(engine, 'iui:art_a@r1', { messageId: null, instanceKey: 'inst_other' })).toMatchObject({
      kind: 'invalid-token', reason: 'no-matching-instance',
    });

    // A second render in the same turn without messageId increments the auto ordinal.
    const b = register(engine, { messageId: null, toolCallId: 'call_2', artifactId: 'art_b' });
    expect(b.instance.instanceKey).toBe(fallbackInstanceKey({
      sessionId: 'sess_1', turnId: 'turn_1', toolCallId: 'call_2', localInstanceOrdinal: 1,
    }));
    expect(b.instance.instanceKey).not.toBe(a.instance.instanceKey);
    expect(fence(engine, 'iui:art_b@r1', { messageId: null, instanceKey: b.instance.instanceKey })).toMatchObject({
      kind: 'mount', widgetId: b.instance.widgetId,
    });
    expect(engine.listInstances()).toHaveLength(2);
  });

  it('honours an explicit localInstanceOrdinal without consuming the auto ordinal', () => {
    const engine = new RenderBindingEngine();
    const explicit = register(engine, {
      messageId: null, toolCallId: 'call_x', localInstanceOrdinal: 4,
    });
    expect(explicit.instance.instanceKey).toBe(fallbackInstanceKey({
      sessionId: 'sess_1', turnId: 'turn_1', toolCallId: 'call_x', localInstanceOrdinal: 4,
    }));
    const auto = register(engine, { messageId: null, toolCallId: 'call_y', artifactId: 'art_y' });
    expect(auto.instance.instanceKey).toBe(fallbackInstanceKey({
      sessionId: 'sess_1', turnId: 'turn_1', toolCallId: 'call_y', localInstanceOrdinal: 0,
    }));
  });

  it('computes stable instance keys with messageId precedence and sensitive fallback inputs', () => {
    expect(instanceKeyFor({ ...IDENTITY })).toBe('sess_1/msg_1');
    const base = { sessionId: 'sess_1', runId: 'run_1', turnId: 'turn_1', messageId: null, toolCallId: 'call_1' };
    const key = instanceKeyFor(base);
    expect(instanceKeyFor({ ...base })).toBe(key);
    expect(instanceKeyFor({ ...base, sessionId: 'sess_2' })).not.toBe(key);
    expect(instanceKeyFor({ ...base, turnId: 'turn_2' })).not.toBe(key);
    expect(instanceKeyFor({ ...base, toolCallId: 'call_2' })).not.toBe(key);
    expect(instanceKeyFor({ ...base, toolCallId: null })).not.toBe(key);
    expect(instanceKeyFor({ ...base, localInstanceOrdinal: 1 })).not.toBe(key);
    expect(fallbackInstanceKey({ sessionId: 'sess_1', turnId: 'turn_1', toolCallId: null, localInstanceOrdinal: 0 }))
      .toMatch(/^inst_[0-9a-f]{32}$/);
  });

  it('validates render inputs before mutating state', () => {
    const engine = new RenderBindingEngine();
    expect(() => register(engine, { placement: 'bad' as Placement })).toThrow(/invalid placement/);
    expect(() => register(engine, { revision: 0 })).toThrow(/invalid revision/);
    expect(() => register(engine, { revision: 1.5 })).toThrow(/invalid revision/);
    expect(() => register(engine, { artifactId: 'bad-id' })).toThrow(/invalid artifactId/);
    expect(() => register(engine, { sessionId: '' })).toThrow(/invalid sessionId/);
    expect(() => register(engine, { runId: '' })).toThrow(/invalid runId/);
    expect(() => register(engine, { turnId: '' })).toThrow(/invalid turnId/);
    expect(() => register(engine, { localInstanceOrdinal: -1 })).toThrow(/invalid localInstanceOrdinal/);
    expect(() => register(engine, { localInstanceOrdinal: 1.5 })).toThrow(/invalid localInstanceOrdinal/);
    expect(() => register(engine, { messageId: 5 as unknown as string })).toThrow(/invalid messageId/);
    expect(engine.listInstances()).toHaveLength(0);
    expect(engine.snapshot().nextWidget).toBe(1);
    expect(register(engine).instance.widgetId).toBe('wgt_0001');
  });
});

describe('fake model SSE fixtures -> binding matrix', () => {
  function replay(name: string) {
    const decoded = decodeFakeModelSse(fixture(name));
    expect(decoded.turns.length).toBeGreaterThan(0);
    const engine = new RenderBindingEngine();
    const results = [];
    for (const turn of decoded.turns) {
      const toolResults = new Map(turn.toolResults.map(result => [result.toolCallId, result]));
      const registrations: RegisterRenderResult[] = [];
      for (const call of turn.toolCalls) {
        if (call.name !== 'ui_render') continue;
        const compiled = compileProgram(call.args.program);
        expect(compiled.ok, JSON.stringify(compiled.errors)).toBe(true);
        const result = toolResults.get(call.toolCallId);
        expect(result?.ok).toBe(true);
        const payload = result?.result as { artifactId: string; revision: number };
        registrations.push(engine.registerRender({
          sessionId: turn.sessionId,
          runId: `run_${turn.turnId}`,
          turnId: turn.turnId,
          messageId: turn.messageId,
          toolCallId: call.toolCallId,
          artifactId: payload.artifactId,
          revision: payload.revision,
          placement: call.args.placement as Placement,
        }));
      }
      const fences = extractIuiFences(turn.assistantText).map((item, index) =>
        engine.handleFence({
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          messageId: turn.messageId,
          fenceIndex: index,
        }, item.content));
      const tail = engine.handleTurnTail({ sessionId: turn.sessionId, turnId: turn.turnId });
      results.push({ turn, registrations, fences, tail });
    }
    return { engine, results };
  }

  it('inline fixture: primary instance mounts once via fence', () => {
    const { engine, results } = replay('fake-model-inline.sse');
    const { registrations, fences, tail } = results[0]!;
    expect(registrations).toHaveLength(1);
    expect(registrations[0]!.ref).toBe('iui:art_inline1@r1');
    expect(fences).toHaveLength(1);
    expect(fences[0]).toMatchObject({
      kind: 'mount',
      widgetId: registrations[0]!.instance.widgetId,
      mount: { kind: 'fence', placement: 'inline', messageId: 'msg_1', turnId: 'turn_1' },
    });
    expect(tail!.entries[0]).toMatchObject({ kind: 'already-mounted', mount: { kind: 'fence' } });
    expect(engine.listInstances()).toHaveLength(1);
  });

  it('duplicate fixture: second token points to the first mount', () => {
    const { engine, results } = replay('fake-model-duplicate.sse');
    const { registrations, fences, tail } = results[0]!;
    const widgetId = registrations[0]!.instance.widgetId;
    expect(fences.map(item => item.kind)).toEqual(['mount', 'pointer']);
    expect(fences[1]).toMatchObject({ kind: 'pointer', widgetId, reason: 'duplicate-token' });
    expect(tail!.entries).toEqual([expect.objectContaining({
      kind: 'already-mounted', widgetId, mount: expect.objectContaining({ kind: 'fence', fenceIndex: 0 }),
    })]);
    expect(engine.listInstances()).toHaveLength(1);
  });

  it('missing-token fixture: turnTail fallback reuses the same widgetId', () => {
    const { engine, results } = replay('fake-model-missing-token.sse');
    const { registrations, fences, tail } = results[0]!;
    const widgetId = registrations[0]!.instance.widgetId;
    expect(fences).toEqual([]);
    expect(tail!.entries).toEqual([expect.objectContaining({
      kind: 'fallback', widgetId, reason: 'missing-token',
      mount: expect.objectContaining({ kind: 'turnTail', widgetId }),
    })]);
    expect(engine.listInstances()).toHaveLength(1);
  });

  it('stale-token fixture: pinned revision mismatch falls back with invalid-token', () => {
    const { engine, results } = replay('fake-model-stale-token.sse');
    const { registrations, fences, tail } = results[0]!;
    const widgetId = registrations[0]!.instance.widgetId;
    expect(fences[0]).toMatchObject({ kind: 'invalid-token', reason: 'no-matching-instance' });
    expect(tail!.entries).toEqual([expect.objectContaining({
      kind: 'fallback', widgetId, reason: 'invalid-token',
      mount: expect.objectContaining({ kind: 'turnTail', widgetId, placement: 'inline' }),
    })]);
    expect(engine.invalidFenceAttempts()).toHaveLength(1);
    expect(engine.listInstances()).toHaveLength(1);
  });

  it('tail fixture: body token is a hint, turnTail mounts the primary', () => {
    const { engine, results } = replay('fake-model-tail.sse');
    const { registrations, fences, tail } = results[0]!;
    const widgetId = registrations[0]!.instance.widgetId;
    expect(registrations[0]!.instance.placement).toBe('tail');
    expect(fences[0]).toMatchObject({ kind: 'hint', widgetId, placement: 'tail' });
    expect(tail!.entries).toEqual([expect.objectContaining({
      kind: 'mount', widgetId,
      mount: expect.objectContaining({ kind: 'turnTail', placement: 'tail', widgetId }),
    })]);
    expect(engine.hintCount(widgetId)).toBe(1);
    expect(engine.listInstances()).toHaveLength(1);
  });
});
