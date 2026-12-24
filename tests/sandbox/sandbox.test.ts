import { describe, it, expect, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import {
  buildWidgetCsp,
  isAllowedSandbox,
  normalizeAssetOrigin,
  WIDGET_SANDBOX,
  FORBIDDEN_SANDBOX_TOKENS,
} from '../../src/sandbox/csp';
import {
  buildWidgetBootstrapScript,
  buildWidgetSrcdoc,
  escapeHtml,
  escapeInlineScript,
  isValidWidgetToken,
  widgetIframeAttributes,
} from '../../src/sandbox/srcdoc';
import {
  DEFAULT_RATE_LIMIT,
  MAX_WIDGET_MESSAGE_BYTES,
  WIDGET_METHODS,
  WIDGET_PROTOCOL_VERSION,
  WidgetChannel,
  createWidgetToken,
  parseWidgetMessage,
} from '../../src/sandbox/protocol';
import {
  mountSandboxedWidget,
  type MountSandboxedWidgetOptions,
  type WidgetIframeLike,
  type WidgetPortLike,
} from '../../src/sandbox/iframe';
import type { WidgetProgram } from '../../src/shared/types';

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

function widgetProgram(overrides: Partial<WidgetProgram['fields']> = {}): WidgetProgram {
  return {
    kind: 'widget',
    fields: {
      title: 'Widget <demo>',
      css: 'body{color:red}',
      html: '<p>Hello</p>',
      ...overrides,
    },
  };
}

function channel(overrides: Partial<ConstructorParameters<typeof WidgetChannel>[0]> = {}): WidgetChannel {
  return new WidgetChannel({
    widgetId: 'w1',
    sessionId: 's1',
    artifactId: 'a1',
    revision: 3,
    token: TOKEN,
    ...overrides,
  });
}

function handshake(c: WidgetChannel): void {
  const ready = c.acceptParentReady({
    origin: 'null',
    sourceMatches: true,
    data: { type: 'iui:ready', token: TOKEN, protocol: WIDGET_PROTOCOL_VERSION },
  });
  expect(ready.ok).toBe(true);
}

const flush = () => new Promise<void>(resolve => { setTimeout(resolve, 0); });

describe('sandbox CSP and attributes', () => {
  it('defaults to no network and no asset origins', () => {
    const csp = buildWidgetCsp();
    expect(csp).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
  });

  it('allows only normalized https asset/connect origins from config', () => {
    expect(normalizeAssetOrigin('https://cdn.example.com/')).toBe('https://cdn.example.com');
    expect(normalizeAssetOrigin('https://cdn.example.com:8443')).toBe('https://cdn.example.com:8443');
    expect(normalizeAssetOrigin('http://cdn.example.com')).toBeNull();
    expect(normalizeAssetOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeAssetOrigin('data:text/html,x')).toBeNull();
    expect(normalizeAssetOrigin('https://user:pass@cdn.example.com')).toBeNull();
    expect(normalizeAssetOrigin('https://cdn.example.com/path')).toBeNull();
    expect(normalizeAssetOrigin('https://cdn.example.com?a=1')).toBeNull();
    expect(normalizeAssetOrigin('https://cdn.example.com#x')).toBeNull();
    expect(normalizeAssetOrigin('*')).toBeNull();
    expect(normalizeAssetOrigin('https://cdn.exa\nmple.com')).toBeNull();
    const csp = buildWidgetCsp({
      assetOrigins: ['https://cdn.example.com/', 'http://bad.example.com', 'https://cdn.example.com/'],
      connectOrigins: ['https://api.example.com'],
    });
    expect(csp).toContain("script-src 'unsafe-inline' https://cdn.example.com");
    expect(csp).toContain("style-src 'unsafe-inline' https://cdn.example.com");
    expect(csp).toContain('img-src data: blob: https://cdn.example.com');
    expect(csp).toContain('font-src https://cdn.example.com');
    expect(csp).toContain('connect-src https://api.example.com');
    expect(csp).not.toContain('bad.example.com');
    expect(csp).not.toContain('http://');
  });

  it('keeps asset origins out of connect-src and supports disabling inline code', () => {
    const csp = buildWidgetCsp({ assetOrigins: ['https://cdn.example.com'], allowInlineScript: false, allowInlineStyle: false });
    expect(csp).toContain("script-src 'none' https://cdn.example.com");
    expect(csp).toContain("style-src 'none' https://cdn.example.com");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('uses allow-scripts only and rejects combined sandbox tokens', () => {
    expect(WIDGET_SANDBOX).toBe('allow-scripts');
    expect(isAllowedSandbox('allow-scripts')).toBe(true);
    for (const token of FORBIDDEN_SANDBOX_TOKENS) {
      expect(isAllowedSandbox(`allow-scripts ${token}`)).toBe(false);
    }
    expect(isAllowedSandbox('allow-scripts allow-same-origin')).toBe(false);
    expect(isAllowedSandbox('')).toBe(false);
  });
});

describe('widget srcdoc builder', () => {
  it('embeds CSP, escaped title, model content, token bootstrap and script escaping', () => {
    const program = widgetProgram({
      title: '</script><script>alert(1)</script>',
      jsFunctions: 'console.log("</script><b>x</b>")',
      jsExpressions: ['1+1'],
    });
    const html = buildWidgetSrcdoc(program, {
      token: TOKEN, widgetId: 'w1', sessionId: 's1', artifactId: 'art_1', revision: 4,
      csp: { assetOrigins: ['https://cdn.example.com'] },
    });
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain('default-src &#39;none&#39;');
    expect(html).toContain('https://cdn.example.com');
    expect(html).toContain('<title>&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>');
    expect(html).toContain('<div id="iui-root"><p>Hello</p></div>');
    expect(html).toContain(TOKEN);
    expect(html).toContain("defineProperty(window,'iuiPlus'");
    expect(html).toContain("defineProperty(window,'openai'");
    expect(html).toContain('"art_1"');
    expect(html).toContain('"revision":4');
    expect(html).toContain('console.log("<\\/script><b>x</b>")');
    // No raw closing script sequence from model code.
    expect(html).not.toContain('console.log("</script>');
    expect(html).toContain('<script>1+1</script>');
  });

  it('escapes script-breaking context and validates token/program', () => {
    expect(escapeHtml(`a&<>"'`)).toBe('a&amp;&lt;&gt;&quot;&#39;');
    expect(escapeInlineScript('a</script >b</SCRIPT>c')).toBe('a<\\/script >b<\\/SCRIPT>c');
    expect(isValidWidgetToken(TOKEN)).toBe(true);
    expect(isValidWidgetToken('short')).toBe(false);
    expect(isValidWidgetToken('a'.repeat(129))).toBe(false);
    expect(isValidWidgetToken('a b c d e f g h i j')).toBe(false);
    expect(() => buildWidgetSrcdoc(widgetProgram(), {
      token: 'bad', widgetId: 'w', sessionId: 's', artifactId: 'a', revision: 1,
    })).toThrow(/token/);
    expect(() => buildWidgetSrcdoc({ kind: 'catalog' } as unknown as WidgetProgram, {
      token: TOKEN, widgetId: 'w', sessionId: 's', artifactId: 'a', revision: 1,
    })).toThrow(/widget program/);
  });

  it('produces iframe attributes pinned to allow-scripts and no-referrer', () => {
    const attrs = widgetIframeAttributes(widgetProgram(), {
      token: TOKEN, widgetId: 'w', sessionId: 's', artifactId: 'a', revision: 1,
    });
    expect(attrs.sandbox).toBe('allow-scripts');
    expect(attrs.referrerPolicy).toBe('no-referrer');
    expect(attrs.allow).toBe('');
    expect(attrs.title).toBe('Widget <demo>');
    expect(attrs.srcDoc).toContain("defineProperty(window,'iuiPlus'");
  });

  it('bootstrap enforces parent source + token before accepting the MessageChannel port', async () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const parentPost = vi.fn();
    const win: Record<string, unknown> = {
      addEventListener(type: string, fn: (event: unknown) => void) { listeners.set(type, fn); },
      removeEventListener(type: string) { listeners.delete(type); },
      parent: { postMessage: parentPost },
    };
    const context = {
      artifact: { id: 'art_1', revision: 2, title: 'T', placement: 'inline' },
      host: { theme: 'auto', locale: 'en', displayMode: 'inline', platform: 'web' },
    };
    runInNewContext(buildWidgetBootstrapScript(TOKEN, context), { window: win });
    const api = win.iuiPlus as any;
    expect(api.version).toBe('1.0');
    expect(api.artifact).toMatchObject({ id: 'art_1', revision: 2 });
    expect((win.openai as any).toolInput).toBeNull();
    await expect(api.state.get()).rejects.toThrow(/bridge not ready/);

    const posted: unknown[] = [];
    const fakePort = {
      postMessage(message: unknown) { posted.push(message); },
      onmessage: null as ((event: { data: unknown }) => void) | null,
    };
    const onMessage = listeners.get('message')!;
    // Wrong source rejected.
    onMessage({ source: {}, data: { type: 'iui:init', token: TOKEN, port: fakePort } });
    expect(fakePort.onmessage).toBeNull();
    // Wrong token rejected.
    onMessage({ source: win.parent, data: { type: 'iui:init', token: 'wrong-token-1234567890', port: fakePort } });
    expect(fakePort.onmessage).toBeNull();
    // Valid init accepted.
    onMessage({ source: win.parent, data: { type: 'iui:init', token: TOKEN, port: fakePort } });
    expect(typeof fakePort.onmessage).toBe('function');
    expect(parentPost).toHaveBeenCalledWith({ type: 'iui:ready', token: TOKEN, protocol: 1 }, '*');

    const pending = api.sendPrompt('Delete all rows', {});
    expect(posted[0]).toMatchObject({ type: 'iui:request', method: 'sendPrompt', params: { text: 'Delete all rows' } });
    const id = (posted[0] as { id: string }).id;
    fakePort.onmessage!({ data: { type: 'iui:response', id, ok: true, result: { confirmed: true } } });
    await expect(pending).resolves.toEqual({ confirmed: true });

    const seen: unknown[] = [];
    api.state.subscribe((value: unknown) => seen.push(value));
    fakePort.onmessage!({ data: { type: 'iui:event', event: 'state', value: { count: 2 } } });
    expect(seen).toEqual([{ count: 2 }]);

    // openai alias maps to the same bridge methods.
    const aliasPending = (win.openai as any).sendFollowUpMessage({ prompt: 'Next' });
    const aliasRequest = posted[1] as { id: string; method: string; params: { text: string } };
    expect(aliasRequest).toMatchObject({ method: 'sendPrompt', params: { text: 'Next' } });
    fakePort.onmessage!({ data: { type: 'iui:response', id: aliasRequest.id, ok: true, result: null } });
    await expect(aliasPending).resolves.toBeNull();
  });
});

describe('widget protocol validation', () => {
  it('accepts every allowed method with a valid payload', () => {
    expect(WIDGET_METHODS).toHaveLength(9);
    const valid: Record<string, Record<string, unknown>> = {
      'state.get': {},
      'state.patch': { partial: { count: 2 } },
      sendPrompt: { text: 'Do something' },
      invokeAction: { actionId: 'refresh', args: { id: 1 } },
      openLink: { url: 'https://example.com/a' },
      requestDisplayMode: { mode: 'fullscreen' },
      copyText: { text: 'hello' },
      updateContext: { summary: 'User is viewing a table' },
      notifyHeight: { px: 420 },
    };
    for (const method of WIDGET_METHODS) {
      const parsed = parseWidgetMessage({ type: 'iui:request', id: 'r1', method, params: valid[method] });
      expect(parsed.ok, method).toBe(true);
    }
    const ready = parseWidgetMessage({ type: 'iui:ready', token: TOKEN, protocol: 1 });
    expect(ready).toMatchObject({ ok: true, value: { type: 'iui:ready' } });
  });

  it('rejects malformed, oversized, deep and unsafe messages', () => {
    const bad: unknown[] = [
      null,
      'hello',
      [],
      { type: 'other' },
      { type: 'iui:request', id: 'r1', method: 'eval', params: {} },
      { type: 'iui:request', id: 'bad id', method: 'state.get', params: {} },
      { type: 'iui:request', id: 'r1', method: 'state.get', params: {} , extra: 1 },
      { type: 'iui:request', id: 'r1', method: 'state.get', params: { a: 1 } },
      { type: 'iui:request', id: 'r1', method: 'sendPrompt', params: { text: '   ' } },
      { type: 'iui:request', id: 'r1', method: 'sendPrompt', params: { text: 'x'.repeat(5000) } },
      { type: 'iui:request', id: 'r1', method: 'sendPrompt', params: { text: 'hi', sessionId: 'other' } },
      { type: 'iui:request', id: 'r1', method: 'invokeAction', params: { actionId: 'bad id!' } },
      { type: 'iui:request', id: 'r1', method: 'invokeAction', params: { actionId: 'ok', args: [] } },
      { type: 'iui:request', id: 'r1', method: 'invokeAction', params: { actionId: 'a'.repeat(81) } },
      { type: 'iui:request', id: 'r1', method: 'openLink', params: { url: 'javascript:alert(1)' } },
      { type: 'iui:request', id: 'r1', method: 'openLink', params: { url: 'http://example.com' } },
      { type: 'iui:request', id: 'r1', method: 'openLink', params: { url: 'https://user:pass@example.com' } },
      { type: 'iui:request', id: 'r1', method: 'requestDisplayMode', params: { mode: 'pip' } },
      { type: 'iui:request', id: 'r1', method: 'copyText', params: { text: 'x'.repeat(10_001) } },
      { type: 'iui:request', id: 'r1', method: 'updateContext', params: { summary: '' } },
      { type: 'iui:request', id: 'r1', method: 'notifyHeight', params: { px: -1 } },
      { type: 'iui:request', id: 'r1', method: 'notifyHeight', params: { px: Number.NaN } },
      { type: 'iui:request', id: 'r1', method: 'notifyHeight', params: { px: 10_001 } },
      { type: 'iui:request', id: 'r1', method: 'state.patch', params: { partial: JSON.parse('{"__proto__":{"admin":true}}') } },
      { type: 'iui:ready', token: TOKEN, protocol: 2 },
      { type: 'iui:ready', token: TOKEN, protocol: 1, extra: true },
      { type: 'iui:request', id: 'r1', method: 'sendPrompt', params: { text: 'x'.repeat(MAX_WIDGET_MESSAGE_BYTES) } },
    ];
    for (const raw of bad) {
      expect(parseWidgetMessage(raw).ok, JSON.stringify(raw).slice(0, 80)).toBe(false);
    }
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 12; i++) deep = { nested: deep };
    expect(parseWidgetMessage({ type: 'iui:request', id: 'r1', method: 'state.patch', params: { partial: deep } }).ok).toBe(false);
  });

  it('rejects messages over 64 KiB before parsing', () => {
    const payload = { type: 'iui:request', id: 'r1', method: 'copyText', params: { text: 'x'.repeat(70_000) } };
    const result = parseWidgetMessage(payload);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('LIMIT_EXCEEDED');
  });
});

describe('WidgetChannel handshake and rate limiting', () => {
  it('requires opaque origin, exact source and token before handshake', () => {
    const c = channel();
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r1', method: 'state.get', params: {} })).toMatchObject({
      ok: false, error: { code: 'DENIED' }, drop: true,
    });
    expect(c.acceptParentReady({ origin: 'https://evil.example', sourceMatches: true, data: { type: 'iui:ready', token: TOKEN, protocol: 1 } }).ok).toBe(false);
    expect(c.acceptParentReady({ origin: 'null', sourceMatches: false, data: { type: 'iui:ready', token: TOKEN, protocol: 1 } }).ok).toBe(false);
    expect(c.acceptParentReady({ origin: 'null', sourceMatches: true, data: { type: 'iui:ready', token: 'b'.repeat(32), protocol: 1 } }).ok).toBe(false);
    expect(c.acceptParentReady({ origin: 'null', sourceMatches: true, data: { type: 'iui:request', id: 'r1', method: 'state.get' } }).ok).toBe(false);
    expect(c.isHandshaken).toBe(false);
    const ok = c.acceptParentReady({ origin: 'null', sourceMatches: true, data: { type: 'iui:ready', token: TOKEN, protocol: 1 } });
    expect(ok).toMatchObject({ ok: true, value: { type: 'iui:init', token: TOKEN, protocol: 1 } });
    expect(c.isHandshaken).toBe(true);
    // Token replay / repeated ready is denied.
    const replay = c.acceptParentReady({ origin: 'null', sourceMatches: true, data: { type: 'iui:ready', token: TOKEN, protocol: 1 } });
    expect(replay).toMatchObject({ ok: false, error: { code: 'DENIED' } });
  });

  it('maps validated messages to host actions; intents require confirmation', () => {
    const c = channel();
    handshake(c);
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r1', method: 'state.get' })).toMatchObject({
      ok: true, value: { id: 'r1', action: { kind: 'state.get' } },
    });
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r2', method: 'state.patch', params: { partial: { a: 1 } } })).toMatchObject({
      ok: true, value: { action: { kind: 'state.patch', partial: { a: 1 } } },
    });
    const prompt = c.acceptWidgetMessage({ type: 'iui:request', id: 'r3', method: 'sendPrompt', params: { text: '  hi  ' } });
    expect(prompt).toMatchObject({
      ok: true,
      value: { action: { kind: 'intent', requiresConfirmation: true, intent: { kind: 'prompt.send', text: 'hi' } } },
    });
    const action = c.acceptWidgetMessage({ type: 'iui:request', id: 'r4', method: 'invokeAction', params: { actionId: 'go', args: { x: 1 } } });
    expect(action).toMatchObject({
      ok: true,
      value: { action: { kind: 'intent', requiresConfirmation: true, intent: { kind: 'action.invoke', actionId: 'go', args: { x: 1 } } } },
    });
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r5', method: 'openLink', params: { url: 'https://example.com/x' } })).toMatchObject({
      ok: true, value: { action: { kind: 'openLink', url: 'https://example.com/x' } },
    });
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r6', method: 'requestDisplayMode', params: { mode: 'inline' } })).toMatchObject({
      ok: true, value: { action: { kind: 'display', mode: 'inline' } },
    });
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r7', method: 'copyText', params: { text: 'x' } })).toMatchObject({
      ok: true, value: { action: { kind: 'copy', text: 'x' } },
    });
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r8', method: 'updateContext', params: { summary: 's' } })).toMatchObject({
      ok: true, value: { action: { kind: 'context', summary: 's' } },
    });
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r9', method: 'notifyHeight', params: { px: 100.6 } })).toMatchObject({
      ok: true, value: { action: { kind: 'height', px: 101 } },
    });
  });

  it('rejects cross-session fields, forged requests and enforces a sliding rate limit', () => {
    let now = 1_000;
    const c = channel({ now: () => now, maxMessages: 3, windowMs: 1_000 });
    handshake(c);
    const crossed = c.acceptWidgetMessage({
      type: 'iui:request', id: 'r1', method: 'state.patch', params: { partial: {}, sessionId: 'other' },
    });
    expect(crossed).toMatchObject({ ok: false, error: { code: 'UNKNOWN_PROP' }, drop: true });
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r2', method: 'state.get' }).ok).toBe(true);
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r3', method: 'state.get' }).ok).toBe(true);
    // 4th message within window (including the rejected one) is rate limited.
    const limited = c.acceptWidgetMessage({ type: 'iui:request', id: 'r4', method: 'state.get' });
    expect(limited).toMatchObject({ ok: false, error: { code: 'LIMIT_EXCEEDED' }, drop: true });
    now += 1_000;
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r5', method: 'state.get' }).ok).toBe(true);
  });

  it('builds responses and disposes cleanly', () => {
    const c = channel();
    handshake(c);
    expect(c.responseOk('r1', { a: 1 })).toEqual({ type: 'iui:response', id: 'r1', ok: true, result: { a: 1 } });
    expect(c.responseError('r1', { code: 'E', message: 'm' })).toEqual({ type: 'iui:response', id: 'r1', ok: false, error: { code: 'E', message: 'm' } });
    expect(c.stateEvent({ v: 2 })).toEqual({ type: 'iui:event', event: 'state', value: { v: 2 } });
    c.dispose();
    expect(c.isDisposed).toBe(true);
    expect(c.acceptWidgetMessage({ type: 'iui:request', id: 'r2', method: 'state.get' })).toMatchObject({ ok: false, error: { code: 'DENIED' } });
    expect(c.acceptParentReady({ origin: 'null', sourceMatches: true, data: { type: 'iui:ready', token: TOKEN, protocol: 1 } })).toMatchObject({ ok: false, error: { code: 'DENIED' } });
    expect(() => channel({ token: 'bad' })).toThrow(/token/);
  });

  it('generates strong random tokens', () => {
    const a = createWidgetToken();
    const b = createWidgetToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(DEFAULT_RATE_LIMIT.maxMessages).toBeGreaterThan(0);
  });
});

describe('sandboxed widget mount handshake', () => {
  interface FakeHarness {
    mount: ReturnType<typeof mountSandboxedWidget>;
    iframe: WidgetIframeLike & { attrs: Map<string, string>; remove: ReturnType<typeof vi.fn> };
    windowListeners: Set<(event: { origin?: string; source?: unknown; data?: unknown }) => void>;
    dispatch: (event: { origin?: string; source?: unknown; data?: unknown }) => void;
    ports: { port1: WidgetPortLike & { postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }; port2: WidgetPortLike & { postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } };
    createChannel: ReturnType<typeof vi.fn>;
    iframeWindow: { postMessage: ReturnType<typeof vi.fn> };
    options: Partial<MountSandboxedWidgetOptions>;
  }

  function harness(options: Partial<MountSandboxedWidgetOptions> = {}): FakeHarness {
    const windowListeners = new Set<(event: { origin?: string; source?: unknown; data?: unknown }) => void>();
    const attrs = new Map<string, string>();
    const iframeWindow = { postMessage: vi.fn() };
    const iframe = {
      contentWindow: iframeWindow,
      attrs,
      setAttribute(name: string, value: string) { attrs.set(name, value); },
      remove: vi.fn(),
    };
    const port1 = { postMessage: vi.fn(), onmessage: null as WidgetPortLike['onmessage'], close: vi.fn() };
    const port2 = { postMessage: vi.fn(), onmessage: null as WidgetPortLike['onmessage'], close: vi.fn() };
    const createChannel = vi.fn(() => ({ port1, port2 }));
    const windowLike = {
      addEventListener(_type: 'message', fn: (event: { origin?: string; source?: unknown; data?: unknown }) => void) { windowListeners.add(fn); },
      removeEventListener(_type: 'message', fn: (event: { origin?: string; source?: unknown; data?: unknown }) => void) { windowListeners.delete(fn); },
    };
    const documentLike = { createElement: vi.fn(() => iframe) };
    const container = { appendChild: vi.fn(), removeChild: vi.fn() };
    const mount = mountSandboxedWidget({
      document: documentLike,
      window: windowLike,
      container,
      program: widgetProgram(),
      widgetId: 'w1',
      sessionId: 's1',
      artifactId: 'a1',
      revision: 2,
      token: TOKEN,
      messaging: { createChannel },
      ...options,
    });
    return {
      mount,
      iframe: iframe as unknown as FakeHarness['iframe'],
      windowListeners,
      dispatch(event) { for (const fn of [...windowListeners]) fn(event); },
      ports: { port1: port1 as FakeHarness['ports']['port1'], port2: port2 as FakeHarness['ports']['port2'] },
      createChannel,
      iframeWindow,
      options,
    };
  }

  function readyEvent(h: FakeHarness, extra: Partial<{ origin: string; source: unknown; data: unknown }> = {}) {
    return {
      origin: 'null',
      source: h.iframe.contentWindow,
      data: { type: 'iui:ready', token: TOKEN, protocol: 1 },
      ...extra,
    };
  }

  it('creates a sandboxed iframe, verifies the ready event and transfers one port', () => {
    const h = harness();
    expect(h.iframe.attrs.get('sandbox')).toBe('allow-scripts');
    expect(h.iframe.attrs.get('sandbox')).not.toMatch(/allow-same-origin|allow-forms|allow-popups|allow-top-navigation|allow-downloads/);
    expect(h.iframe.attrs.get('referrerpolicy')).toBe('no-referrer');
    expect(h.iframe.attrs.get('allow')).toBe('');
    expect(h.iframe.attrs.get('title')).toBe('Widget <demo>');
    expect(h.iframe.attrs.get('srcdoc')).toContain(TOKEN);
    expect(h.windowListeners.size).toBe(1);

    // Wrong origin/source/token never yield a MessageChannel port.
    const onError = vi.fn();
    const h2 = harness({ onError });
    h2.dispatch(readyEvent(h2, { origin: 'https://evil.example' }));
    h2.dispatch(readyEvent(h2, { source: {} }));
    h2.dispatch(readyEvent(h2, { data: { type: 'iui:ready', token: 'b'.repeat(32), protocol: 1 } }));
    expect(h2.createChannel).not.toHaveBeenCalled();
    expect(h2.iframeWindow.postMessage).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'DENIED' }));

    h.dispatch(readyEvent(h));
    expect(h.createChannel).toHaveBeenCalledTimes(1);
    expect(h.iframeWindow.postMessage).toHaveBeenCalledWith(
      { type: 'iui:init', token: TOKEN, protocol: 1, port: h.ports.port2 },
      '*',
      [h.ports.port2],
    );
    // Replayed ready after handshake is refused.
    h.dispatch(readyEvent(h));
    expect(h.createChannel).toHaveBeenCalledTimes(1);
  });

  it('routes validated port requests to onAction and replies via the port', async () => {
    const onAction = vi.fn((action: { kind: string }) => ({ handled: action.kind }));
    const h = harness({ onAction });
    h.dispatch(readyEvent(h));
    h.ports.port1.onmessage!({ data: { type: 'iui:request', id: 'r1', method: 'state.patch', params: { partial: { count: 1 } } } });
    await flush();
    expect(onAction).toHaveBeenCalledWith({ kind: 'state.patch', partial: { count: 1 } });
    expect(h.ports.port1.postMessage).toHaveBeenCalledWith({ type: 'iui:response', id: 'r1', ok: true, result: { handled: 'state.patch' } });

    // Invalid URL gets an error response and never reaches onAction.
    onAction.mockClear();
    h.ports.port1.postMessage.mockClear();
    h.ports.port1.onmessage!({ data: { type: 'iui:request', id: 'r2', method: 'openLink', params: { url: 'javascript:alert(1)' } } });
    await flush();
    expect(onAction).not.toHaveBeenCalled();
    expect(h.ports.port1.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'iui:response', id: 'r2', ok: false, error: expect.objectContaining({ code: 'URL_NOT_ALLOWED' }),
    }));

    // Cross-session field rejected.
    h.ports.port1.onmessage!({ data: { type: 'iui:request', id: 'r3', method: 'state.patch', params: { partial: {}, sessionId: 'other' } } });
    await flush();
    expect(onAction).not.toHaveBeenCalled();
    expect(h.ports.port1.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      id: 'r3', ok: false, error: expect.objectContaining({ code: 'UNKNOWN_PROP' }),
    }));

    // Host action failure becomes HOST_ERROR.
    onAction.mockRejectedValueOnce(new Error('boom'));
    h.ports.port1.postMessage.mockClear();
    h.ports.port1.onmessage!({ data: { type: 'iui:request', id: 'r4', method: 'state.get', params: {} } });
    await flush();
    expect(h.ports.port1.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      id: 'r4', ok: false, error: { code: 'HOST_ERROR', message: 'boom' },
    }));
  });

  it('refuses intents without confirmation and only dispatches after confirmation', async () => {
    const onConfirmedIntent = vi.fn();
    const onError = vi.fn();
    const h = harness({ onConfirmedIntent, onError });
    h.dispatch(readyEvent(h));
    h.ports.port1.onmessage!({ data: { type: 'iui:request', id: 'r1', method: 'sendPrompt', params: { text: 'wipe' } } });
    await flush();
    expect(onConfirmedIntent).not.toHaveBeenCalled();
    expect(h.ports.port1.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      id: 'r1', ok: false, error: { code: 'CONFIRMATION_UNAVAILABLE', message: expect.any(String) },
    }));
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'CONFIRMATION_UNAVAILABLE' }));

    // Cancelled confirmation never dispatches.
    const confirmCancel = harness({ confirmIntent: () => false, onConfirmedIntent });
    confirmCancel.dispatch(readyEvent(confirmCancel));
    confirmCancel.ports.port1.onmessage!({ data: { type: 'iui:request', id: 'r2', method: 'invokeAction', params: { actionId: 'go' } } });
    await flush();
    expect(onConfirmedIntent).not.toHaveBeenCalled();
    expect(confirmCancel.ports.port1.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      id: 'r2', ok: false, error: expect.objectContaining({ code: 'USER_CANCELLED' }),
    }));

    // Confirm-then-dispatch ordering.
    const order: string[] = [];
    let resolveConfirm!: (value: boolean) => void;
    const h3 = harness({
      confirmIntent: (request) => {
        order.push(`confirm:${request.intent.kind}:${request.sessionId}`);
        return new Promise<boolean>(resolve => { resolveConfirm = resolve; });
      },
      onConfirmedIntent: () => { order.push('dispatch'); return { sent: true }; },
    });
    h3.dispatch(readyEvent(h3));
    h3.ports.port1.onmessage!({ data: { type: 'iui:request', id: 'r3', method: 'sendPrompt', params: { text: 'hello' } } });
    await flush();
    expect(order).toEqual(['confirm:prompt.send:s1']);
    expect(h3.ports.port1.postMessage).not.toHaveBeenCalled();
    resolveConfirm(true);
    await flush();
    expect(order).toEqual(['confirm:prompt.send:s1', 'dispatch']);
    expect(h3.ports.port1.postMessage).toHaveBeenCalledWith({
      type: 'iui:response', id: 'r3', ok: true, result: { sent: true },
    });
  });

  it('disposes listeners, ports and iframe', () => {
    const h = harness({ onAction: vi.fn() });
    h.dispatch(readyEvent(h));
    h.mount.dispose();
    expect(h.windowListeners.size).toBe(0);
    expect(h.mount.channel.isDisposed).toBe(true);
    expect(h.ports.port1.close).toHaveBeenCalled();
    expect(h.ports.port2.close).toHaveBeenCalled();
    expect(h.iframe.remove).toHaveBeenCalled();
    // Further port messages are dropped.
    h.ports.port1.postMessage.mockClear();
    h.ports.port1.onmessage!({ data: { type: 'iui:request', id: 'r1', method: 'state.get' } });
    expect(h.options.onAction).not.toHaveBeenCalled();
    expect(h.ports.port1.postMessage).not.toHaveBeenCalled();
  });

  it('rejects non-widget programs at mount', () => {
    expect(() => mountSandboxedWidget({
      document: { createElement: vi.fn() },
      window: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
      container: { appendChild: vi.fn() },
      program: { kind: 'catalog', root: 'r', nodes: [] } as unknown as WidgetProgram,
      widgetId: 'w', sessionId: 's', artifactId: 'a', revision: 1,
    })).toThrow(/widget programs/);
  });
});
