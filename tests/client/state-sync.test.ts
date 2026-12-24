import { describe, expect, it, vi } from 'vitest';
import { StateSync, normalizeStateKey } from '../../src/client/state-sync';
import { NativeBridge, type ConfirmationRequest } from '../../src/client/bridge';
import type { StateBucket } from '../../src/shared/types';
import type { StatePatchRequest, StateResponse, IntentRequest, IntentResponse } from '../../src/shared/wire';

function bucket(value: Record<string, unknown>, stateVersion: number, revisionBase = 1): StateBucket {
  return {
    schemaVersion: 1, artifactId: 'art_1', scope: 'artifact', scopeId: 'art_1',
    stateSchemaVersion: 1, revisionBase, stateVersion, updatedAt: 1, value,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('client StateSync optimistic queue', () => {
  it('normalizes keys and resolves locally without a transport', async () => {
    expect(normalizeStateKey('name')).toBe('$name');
    expect(normalizeStateKey('$name')).toBe('$name');
    const sync = new StateSync({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1',
      initialState: { name: '', count: 0 },
    });
    sync.set('name', 'Ada');
    await sync.flush();
    expect(sync.get('$name')).toBe('Ada');
    expect(sync.get('name')).toBe('Ada');
    expect(sync.snapshot.status).toBe('idle');
  });

  it('serializes patches and carries stateVersion/revisionBase across requests', async () => {
    const requests: StatePatchRequest[] = [];
    const first = deferred<StateResponse>();
    const second = deferred<StateResponse>();
    let call = 0;
    const sync = new StateSync({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1',
      initialBusiness: bucket({ $a: 1, $b: 2 }, 3, 7),
      transport: {
        patch: async (req) => {
          requests.push(req);
          call += 1;
          return call === 1 ? first.promise : second.promise;
        },
      },
    });
    sync.set('a', 10);
    expect(sync.snapshot.status).toBe('syncing');
    // Edit while the first request is in flight.
    sync.set('b', 20);
    sync.set('b', 21);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ patch: { $a: 10 }, stateVersion: 3, revisionBase: 7, stateClass: 'business' });
    first.resolve({ ok: true, bucket: bucket({ $a: 10, $b: 2 }, 4, 7) });
    await new Promise(r => setTimeout(r, 0));
    expect(requests).toHaveLength(2);
    // Newest local edit is sent; server's older $b did not overwrite the pending value.
    expect(requests[1]).toMatchObject({ patch: { $b: 21 }, stateVersion: 4, revisionBase: 7 });
    expect(sync.get('$b')).toBe(21);
    second.resolve({ ok: true, bucket: bucket({ $a: 10, $b: 21 }, 5, 7) });
    await new Promise(r => setTimeout(r, 0));
    expect(sync.get('$a')).toBe(10);
    expect(sync.get('$b')).toBe(21);
    expect(sync.snapshot).toMatchObject({ stateVersion: 5, revisionBase: 7, status: 'idle', pendingKeys: [] });
  });

  it('preserves an edit the user made while the same field was in flight', async () => {
    const requests: StatePatchRequest[] = [];
    const first = deferred<StateResponse>();
    const sync = new StateSync({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1',
      transport: {
        patch: async (req) => {
          requests.push(req);
          if (requests.length === 1) return first.promise;
          return { ok: true, bucket: bucket({ ...req.patch }, 2) };
        },
      },
    });
    sync.set('name', 'first');
    sync.set('name', 'second');
    first.resolve({ ok: true, bucket: bucket({ $name: 'first' }, 1) });
    await new Promise(r => setTimeout(r, 0));
    expect(sync.get('$name')).toBe('second');
    // The newer edit is flushed in a follow-up request rather than being lost.
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ patch: { $name: 'second' }, stateVersion: 1 });
    expect(sync.snapshot.status).toBe('idle');
  });

  it('stops on STATE_CONFLICT and only retries on explicit resolution', async () => {
    const requests: StatePatchRequest[] = [];
    let respond: 'conflict' | 'ok' = 'conflict';
    const sync = new StateSync({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1',
      initialBusiness: bucket({ $name: 'a' }, 2, 1),
      transport: {
        patch: async (req) => {
          requests.push(req);
          if (respond === 'conflict') {
            return { ok: false, error: { code: 'STATE_CONFLICT', message: 'stale', currentStateVersion: 5, currentRevisionBase: 1 } };
          }
          return { ok: true, bucket: bucket({ ...req.patch }, 6, 1) };
        },
      },
    });
    sync.set('name', 'local');
    await new Promise(r => setTimeout(r, 0));
    expect(sync.snapshot.status).toBe('conflict');
    expect(requests).toHaveLength(1);
    expect(sync.get('$name')).toBe('local');
    // New edits while conflicted do not trigger automatic overwrite.
    sync.set('other', 'x');
    await new Promise(r => setTimeout(r, 0));
    expect(requests).toHaveLength(1);
    expect([...sync.snapshot.pendingKeys].sort()).toEqual(['$name', '$other']);
    respond = 'ok';
    sync.resolveConflict('retry');
    await new Promise(r => setTimeout(r, 0));
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ stateVersion: 5, patch: { $name: 'local', $other: 'x' } });
    expect(sync.snapshot.status).toBe('idle');
  });

  it('discard restores server values but keeps newer local edits', async () => {
    const pending = deferred<StateResponse>();
    const sync = new StateSync({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1',
      initialBusiness: bucket({ $name: 'server' }, 1, 1),
      transport: { patch: () => pending.promise },
    });
    sync.set('name', 'local');
    pending.resolve({ ok: false, error: { code: 'REVISION_CONFLICT', message: 'stale', currentStateVersion: 4, currentRevisionBase: 2 } });
    await new Promise(r => setTimeout(r, 0));
    expect(sync.snapshot.status).toBe('conflict');
    sync.resolveConflict('discard');
    expect(sync.get('$name')).toBe('server');
    expect(sync.snapshot).toMatchObject({ status: 'idle', stateVersion: 4, revisionBase: 2 });
  });

  it('keeps local edits on transport errors and can retry', async () => {
    let fail = true;
    const sync = new StateSync({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1',
      transport: {
        patch: async (req) => {
          if (fail) throw new Error('network down');
          return { ok: true, bucket: bucket({ ...req.patch }, 1) };
        },
      },
    });
    sync.set('name', 'kept');
    await new Promise(r => setTimeout(r, 0));
    expect(sync.snapshot).toMatchObject({ status: 'error' });
    expect(sync.get('$name')).toBe('kept');
    fail = false;
    sync.retry();
    await new Promise(r => setTimeout(r, 0));
    expect(sync.snapshot.status).toBe('idle');
    expect(sync.get('$name')).toBe('kept');
  });

  it('merges a newer server bucket without clobbering pending keys', () => {
    const sync = new StateSync({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1',
      transport: { patch: () => new Promise<StateResponse>(() => {}) },
    });
    sync.applyServerBucket(bucket({ $a: 1 }, 1));
    sync.set('a', 99);
    sync.applyServerBucket(bucket({ $a: 2, $b: 3 }, 2));
    expect(sync.get('$a')).toBe(99);
    expect(sync.get('$b')).toBe(3);
  });
});

describe('NativeBridge confirmation and links', () => {
  function makeBridge(overrides: Partial<ConstructorParameters<typeof NativeBridge>[0]> = {}) {
    const sent: IntentRequest[] = [];
    const confirmations: ConfirmationRequest[] = [];
    const opened: string[] = [];
    const bridge = new NativeBridge({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1',
      sendIntent: vi.fn(async (req: IntentRequest): Promise<IntentResponse> => { sent.push(req); return { ok: true, status: 'dispatched' }; }),
      confirm: vi.fn(async (req: ConfirmationRequest) => { confirmations.push(req); return true; }),
      openLink: (url) => opened.push(url),
      ...overrides,
    });
    return { bridge, sent, confirmations, opened };
  }

  it('requires confirmation before dispatching prompt.send', async () => {
    const { bridge, sent, confirmations } = makeBridge();
    const result = await bridge.promptSend('Submit my form');
    expect(result).toEqual({ ok: true, status: 'dispatched' });
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]).toMatchObject({ kind: 'prompt.send', detail: 'Submit my form' });
    expect(sent[0]).toMatchObject({ kind: 'prompt.send', text: 'Submit my form', confirmed: true });
  });

  it('does not dispatch when the user cancels confirmation', async () => {
    const { bridge, sent } = makeBridge({ confirm: async () => false });
    expect(await bridge.promptSend('nope')).toEqual({ ok: true, status: 'cancelled' });
    expect(sent).toHaveLength(0);
  });

  it('validates action ids, text length and empty prompts', async () => {
    const { bridge, sent } = makeBridge();
    expect(await bridge.promptSend('   ')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await bridge.actionInvoke('bad id!')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await bridge.promptSend('x'.repeat(4001))).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(sent).toHaveLength(0);
    const action = await bridge.actionInvoke('refresh_data');
    expect(action).toEqual({ ok: true, status: 'dispatched' });
    expect(sent[0]).toMatchObject({ kind: 'action.invoke', actionId: 'refresh_data', text: 'Run action "refresh_data"', confirmed: true });
  });

  it('opens only validated https links', async () => {
    const { bridge, opened } = makeBridge();
    expect(await bridge.openLink('https://example.com/docs')).toEqual({ ok: true, status: 'opened' });
    expect(opened).toEqual(['https://example.com/docs']);
    expect(await bridge.openLink('javascript:alert(1)')).toMatchObject({ ok: false, error: { code: 'URL_NOT_ALLOWED' } });
    expect(await bridge.openLink('https://user:pass@example.com')).toMatchObject({ ok: false, error: { code: 'URL_NOT_ALLOWED' } });
    expect(opened).toHaveLength(1);
  });

  it('handles local display requests and rejects pip', () => {
    const modes: string[] = [];
    const { bridge } = makeBridge({ onDisplayMode: (m) => modes.push(m) });
    expect(bridge.requestDisplay('fullscreen')).toEqual({ ok: true, status: 'local' });
    expect(modes).toEqual(['fullscreen']);
    expect(bridge.requestDisplay('pip')).toMatchObject({ ok: false, error: { code: 'METHOD_NOT_ALLOWED' } });
  });

  it('maps transport failures and rejected intents to errors', async () => {
    const rejecting = makeBridge({
      sendIntent: async () => ({ ok: false, error: { code: 'DENIED', message: 'no' } }),
    });
    expect(await rejecting.bridge.promptSend('hi')).toMatchObject({ ok: false, error: { code: 'DENIED' } });
    const throwing = makeBridge({ sendIntent: async () => { throw new Error('offline'); } });
    expect(await throwing.bridge.promptSend('hi')).toMatchObject({ ok: false, error: { code: 'STORAGE_ERROR' } });
  });
});
