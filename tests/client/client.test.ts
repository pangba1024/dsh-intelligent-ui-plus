import { describe, expect, it, vi } from 'vitest';
import { IuiApi, IuiApiError } from '../../src/client/api';
import { MountRegistry, mountKey, newMountOwner } from '../../src/client/mount-registry';
import { turnIdOf } from '../../src/client/turn';
import { FENCE_LAYER_ID, registerClientSlots, TURN_TAIL_ID } from '../../src/client/register';
import type { StatePatchRequest } from '../../src/shared/wire';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('client IuiApi', () => {
  it('calls status/fence/turnTail/widget routes with same-origin JSON', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const api = new IuiApi({
      fetchImpl: (async (url: any, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url).includes('/status')) return jsonResponse({ ok: true, enabled: true, inline: true, enableWidget: false });
        if (String(url).includes('/fence')) return jsonResponse({ kind: 'disabled', ui: { plugin: 'intelligent-ui-plus', version: '0.1.0', enabled: false, inline: true, enableWidget: false } });
        if (String(url).includes('/turn-tail')) return jsonResponse({ entries: [], ui: { plugin: 'intelligent-ui-plus', version: '0.1.0', enabled: true, inline: true, enableWidget: false } });
        return jsonResponse({ ok: true, widget: { widgetId: 'w1' } });
      }) as typeof fetch,
    });
    await expect(api.status('s1')).resolves.toMatchObject({ enabled: true, enableWidget: false });
    expect(calls[0]!.url).toBe('/api/iui-plus/status?sessionId=s1');
    expect(calls[0]!.init?.credentials).toBe('same-origin');
    await api.fence('s1', 'iui:art_a@r1');
    expect(calls[1]!.url).toBe('/api/iui-plus/fence');
    expect(calls[1]!.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ sessionId: 's1', content: 'iui:art_a@r1' });
    expect(calls[1]!.init?.headers).toMatchObject({ 'content-type': 'application/json' });
    await api.turnTail('s1', '2');
    expect(JSON.parse(String(calls[2]!.init?.body))).toEqual({ sessionId: 's1', turnId: '2' });
    await expect(api.widget('s1', 'w1')).resolves.toMatchObject({ widgetId: 'w1' });
    expect(calls[3]!.url).toBe('/api/iui-plus/widget?sessionId=s1&widgetId=w1');
  });

  it('throws coded errors for failed fence/widget requests and invalid JSON', async () => {
    const api = new IuiApi({
      fetchImpl: (async (url: any) => {
        if (String(url).includes('/widget')) return jsonResponse({ ok: false, error: { code: 'DENIED', message: 'no' } }, 403);
        if (String(url).includes('/fence')) return new Response('not json', { status: 500 });
        throw new Error('offline');
      }) as typeof fetch,
    });
    await expect(api.widget('s1', 'w1')).rejects.toMatchObject({ code: 'DENIED', status: 403 } satisfies Partial<IuiApiError>);
    await expect(api.fence('s1', 'x')).rejects.toMatchObject({ code: 'STORAGE_ERROR', status: 500 });
    await expect(api.turnTail('s1', '1')).rejects.toMatchObject({ code: 'STORAGE_ERROR', status: 0 });
  });

  it('returns conflict bodies for statePatch instead of throwing', async () => {
    const api = new IuiApi({
      fetchImpl: (async () => jsonResponse({
        ok: false,
        error: { code: 'STATE_CONFLICT', message: 'stale', currentStateVersion: 4, currentRevisionBase: 1 },
      }, 409)) as typeof fetch,
    });
    const request: StatePatchRequest = {
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1', patch: { $a: 1 }, stateVersion: 1, revisionBase: 1,
    };
    await expect(api.statePatch(request)).resolves.toMatchObject({
      ok: false, error: { code: 'STATE_CONFLICT', currentStateVersion: 4 },
    });
  });

  it('returns error bodies for rejected intents', async () => {
    const api = new IuiApi({
      fetchImpl: (async () => jsonResponse({ ok: false, error: { code: 'DENIED', message: 'confirm first' } }, 403)) as typeof fetch,
    });
    await expect(api.intent({
      sessionId: 's1', artifactId: 'art_1', widgetId: 'w1', kind: 'prompt.send', text: 'hi',
    })).resolves.toMatchObject({ ok: false, error: { code: 'DENIED' } });
  });
});

describe('mount registry', () => {
  it('lets one owner claim a widget and notifies waiters on release', () => {
    const registry = new MountRegistry();
    const key = mountKey('s1', 'w1');
    const a = newMountOwner();
    const b = newMountOwner();
    const events: string[] = [];
    const unsubscribe = registry.subscribe(() => events.push('changed'));
    expect(registry.isMounted(key)).toBe(false);
    expect(registry.tryClaim(key, a)).toBe(true);
    expect(registry.tryClaim(key, a)).toBe(true);
    expect(registry.tryClaim(key, b)).toBe(false);
    expect(registry.isMounted(key)).toBe(true);
    expect(registry.ownersOf(key)).toEqual([a]);
    registry.release(key, b);
    expect(registry.ownersOf(key)).toEqual([a]);
    registry.release(key, a);
    expect(registry.isMounted(key)).toBe(false);
    expect(registry.tryClaim(key, b)).toBe(true);
    expect(events.length).toBeGreaterThanOrEqual(3);
    registry.clear();
    expect(registry.isMounted(key)).toBe(false);
    unsubscribe();
  });

  it('keys mounts by session and widget', () => {
    expect(mountKey('s1', 'w1')).not.toBe(mountKey('s2', 'w1'));
    expect(newMountOwner()).not.toBe(newMountOwner());
  });
});

describe('turnIdOf', () => {
  it('extracts turn ids from DSH TurnLocation shapes', () => {
    expect(turnIdOf({ turn: 3 })).toBe('3');
    expect(turnIdOf({ turn: { turn: 5, status: 'closed' } })).toBe('5');
    expect(turnIdOf(7)).toBe('7');
    expect(turnIdOf('9')).toBe('9');
    expect(turnIdOf(null)).toBeNull();
    expect(turnIdOf({ turn: {} })).toBeNull();
  });
});

describe('client slot registration', () => {
  it('registers only the iui fence layer and turn-tail entry', () => {
    const registrations: { name: string; callback: () => unknown }[] = [];
    const registered: { options: Record<string, unknown>; component: unknown }[] = [];
    const effects: unknown[] = [];
    const ctx = {
      slots: {
        inject: (name: string, callback: () => unknown) => { registrations.push({ name, callback }); return callback(); },
        register: (options: Record<string, unknown>, component: unknown) => {
          registered.push({ options, component });
          return () => {};
        },
      },
      effect: (callback: () => unknown) => { effects.push(callback()); return () => {}; },
    };
    registerClientSlots(ctx, {
      fence: () => null,
      turnTail: () => null,
      injectStyles: () => () => {},
    });
    expect(registrations.map(r => r.name)).toEqual([
      'conversation.chat.markdown.fence',
      'conversation.chat.turnTail',
    ]);
    expect(registered[0]!.options).toMatchObject({
      name: 'conversation.chat.markdown.fence', key: 'iui', id: FENCE_LAYER_ID,
    });
    expect(registered[1]!.options).toMatchObject({
      name: 'conversation.chat.turnTail', id: TURN_TAIL_ID,
    });
    expect(registered.every(r => typeof r.component === 'function')).toBe(true);
    expect(effects).toHaveLength(1);
  });
});

describe('client source security baseline', () => {
  it('never creates a widget iframe or uses unsafe HTML', async () => {
    const { readFileSync, readdirSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.ts')) files.push(full);
      }
    };
    walk('src/client');
    walk('src/components');
    const source = files.map(file => readFileSync(file, 'utf8')).join('\n')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(source).not.toMatch(/dangerouslySetInnerHTML/);
    expect(source).not.toMatch(/new Function\b/);
    expect(source).not.toMatch(/\beval\s*\(/);
    expect(source).not.toMatch(/createElement\(['"]iframe/);
    expect(source).not.toMatch(/ui_widget/);
  });
});
