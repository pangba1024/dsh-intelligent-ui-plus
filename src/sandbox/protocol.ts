/**
 * Widget channel message protocol, token handshake and rate limiting.
 *
 * Pure and transport-free: the DOM iframe adapter (or tests) feeds events in
 * and sends the returned init/response objects through the MessageChannel.
 * The channel never executes intents itself; outbound prompts/actions become
 * host requests that must pass native confirmation.
 */
import { parseAllowedHttpsUrl } from '../shared/url';
import { isValidWidgetToken } from './srcdoc';

export const WIDGET_PROTOCOL_VERSION = 1;
export const MAX_WIDGET_MESSAGE_BYTES = 64 * 1024;
export const DEFAULT_RATE_LIMIT = { maxMessages: 60, windowMs: 10_000 } as const;
const MAX_JSON_DEPTH = 8;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export type WidgetMethod =
  | 'state.get'
  | 'state.patch'
  | 'sendPrompt'
  | 'invokeAction'
  | 'openLink'
  | 'requestDisplayMode'
  | 'copyText'
  | 'updateContext'
  | 'notifyHeight';

export const WIDGET_METHODS: readonly WidgetMethod[] = Object.freeze([
  'state.get', 'state.patch', 'sendPrompt', 'invokeAction', 'openLink',
  'requestDisplayMode', 'copyText', 'updateContext', 'notifyHeight',
]);

export interface WidgetErrorShape {
  readonly code: string;
  readonly message: string;
}

export type ParsedWidgetMessage =
  | { readonly type: 'iui:request'; readonly id: string; readonly method: WidgetMethod; readonly params: Record<string, unknown> }
  | { readonly type: 'iui:ready'; readonly token: string; readonly protocol: number };

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: WidgetErrorShape };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function checkDepth(value: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) return false;
  if (Array.isArray(value)) return value.every(item => checkDepth(item, depth + 1));
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) return false;
      if (!checkDepth(item, depth + 1)) return false;
    }
  }
  return true;
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every(key => allowed.includes(key));
}

function validateParams(method: WidgetMethod, params: Record<string, unknown>, maxPromptChars: number): WidgetErrorShape | null {
  switch (method) {
    case 'state.get':
      return hasOnlyKeys(params, []) ? null : { code: 'INVALID_INPUT', message: 'state.get takes no params' };
    case 'state.patch':
      if (!isPlainObject(params.partial)) return { code: 'INVALID_INPUT', message: 'state.patch needs a partial object' };
      if (!hasOnlyKeys(params, ['partial'])) return { code: 'UNKNOWN_PROP', message: 'unexpected state.patch params' };
      return checkDepth(params.partial) ? null : { code: 'INVALID_INPUT', message: 'state.patch payload is too deep or unsafe' };
    case 'sendPrompt': {
      if (!hasOnlyKeys(params, ['text', 'opts'])) return { code: 'UNKNOWN_PROP', message: 'unexpected sendPrompt params' };
      if (typeof params.text !== 'string' || params.text.trim().length === 0) return { code: 'INVALID_INPUT', message: 'prompt text is required' };
      if (params.text.length > maxPromptChars) return { code: 'LIMIT_EXCEEDED', message: 'prompt text is too long' };
      if (!checkDepth(params)) return { code: 'INVALID_INPUT', message: 'unsafe params' };
      return null;
    }
    case 'invokeAction': {
      if (!hasOnlyKeys(params, ['actionId', 'args', 'opts'])) return { code: 'UNKNOWN_PROP', message: 'unexpected invokeAction params' };
      if (typeof params.actionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(params.actionId)) {
        return { code: 'INVALID_INPUT', message: 'invalid actionId' };
      }
      if (params.args !== undefined && (!isPlainObject(params.args) || !checkDepth(params.args))) {
        return { code: 'INVALID_INPUT', message: 'action args must be a small JSON object' };
      }
      return null;
    }
    case 'openLink': {
      if (!hasOnlyKeys(params, ['url'])) return { code: 'UNKNOWN_PROP', message: 'unexpected openLink params' };
      if (!parseAllowedHttpsUrl(params.url)) return { code: 'URL_NOT_ALLOWED', message: 'only https:// links without credentials are allowed' };
      return null;
    }
    case 'requestDisplayMode': {
      if (!hasOnlyKeys(params, ['mode'])) return { code: 'UNKNOWN_PROP', message: 'unexpected requestDisplayMode params' };
      if (params.mode === 'inline' || params.mode === 'fullscreen') return null;
      return { code: 'METHOD_NOT_ALLOWED', message: 'only inline or fullscreen display modes are available' };
    }
    case 'copyText': {
      if (!hasOnlyKeys(params, ['text'])) return { code: 'UNKNOWN_PROP', message: 'unexpected copyText params' };
      if (typeof params.text !== 'string' || params.text.length > 10_000) return { code: 'INVALID_INPUT', message: 'text must be a string up to 10000 characters' };
      return null;
    }
    case 'updateContext': {
      if (!hasOnlyKeys(params, ['summary'])) return { code: 'UNKNOWN_PROP', message: 'unexpected updateContext params' };
      if (typeof params.summary !== 'string' || params.summary.length === 0 || params.summary.length > 2000) {
        return { code: 'INVALID_INPUT', message: 'summary must be 1..2000 characters' };
      }
      return null;
    }
    case 'notifyHeight': {
      if (!hasOnlyKeys(params, ['px'])) return { code: 'UNKNOWN_PROP', message: 'unexpected notifyHeight params' };
      if (typeof params.px !== 'number' || !Number.isFinite(params.px) || params.px < 0 || params.px > 10_000) {
        return { code: 'INVALID_INPUT', message: 'height must be 0..10000' };
      }
      return null;
    }
    default:
      return { code: 'METHOD_NOT_ALLOWED', message: 'unknown method' };
  }
}

/** Parse and validate a raw port message (already JSON-decoded). */
export function parseWidgetMessage(
  raw: unknown,
  options: { readonly maxPromptChars?: number } = {},
): ValidationResult<ParsedWidgetMessage> {
  if (!isPlainObject(raw)) return { ok: false, error: { code: 'INVALID_INPUT', message: 'message must be an object' } };
  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'message is not JSON-serializable' } };
  }
  if (byteLength(serialized) > MAX_WIDGET_MESSAGE_BYTES) {
    return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: 'message exceeds 64 KiB' } };
  }
  if (!checkDepth(raw)) return { ok: false, error: { code: 'INVALID_INPUT', message: 'message is too deep or contains unsafe keys' } };
  if (raw.type === 'iui:ready') {
    if (!hasOnlyKeys(raw, ['type', 'token', 'protocol'])) {
      return { ok: false, error: { code: 'UNKNOWN_PROP', message: 'unknown ready message fields' } };
    }
    if (typeof raw.token !== 'string' || raw.protocol !== WIDGET_PROTOCOL_VERSION) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'invalid ready message' } };
    }
    return { ok: true, value: { type: 'iui:ready', token: raw.token, protocol: WIDGET_PROTOCOL_VERSION } };
  }
  if (raw.type !== 'iui:request') return { ok: false, error: { code: 'INVALID_INPUT', message: 'unknown message type' } };
  if (typeof raw.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(raw.id)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'invalid request id' } };
  }
  if (typeof raw.method !== 'string' || !(WIDGET_METHODS as readonly string[]).includes(raw.method)) {
    return { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'method is not allowed' } };
  }
  const method = raw.method as WidgetMethod;
  if (raw.params !== undefined && !isPlainObject(raw.params)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'params must be an object' } };
  }
  const params = isPlainObject(raw.params) ? raw.params : {};
  if (!hasOnlyKeys(raw, ['type', 'id', 'method', 'params'])) {
    return { ok: false, error: { code: 'UNKNOWN_PROP', message: 'unknown message fields' } };
  }
  const error = validateParams(method, params, options.maxPromptChars ?? 4000);
  if (error) return { ok: false, error };
  return { ok: true, value: { type: 'iui:request', id: raw.id, method, params } };
}

/** Host-side action produced from a validated widget message. */
export type HostWidgetAction =
  | { readonly kind: 'state.get' }
  | { readonly kind: 'state.patch'; readonly partial: Record<string, unknown> }
  | { readonly kind: 'intent'; readonly requiresConfirmation: true; readonly intent: { readonly kind: 'prompt.send'; readonly text: string } | { readonly kind: 'action.invoke'; readonly actionId: string; readonly args: Record<string, unknown> } }
  | { readonly kind: 'openLink'; readonly url: string }
  | { readonly kind: 'display'; readonly mode: 'inline' | 'fullscreen' }
  | { readonly kind: 'copy'; readonly text: string }
  | { readonly kind: 'context'; readonly summary: string }
  | { readonly kind: 'height'; readonly px: number };

export interface WidgetChannelOptions {
  readonly widgetId: string;
  readonly sessionId: string;
  readonly artifactId: string;
  readonly revision: number;
  readonly token: string;
  readonly now?: () => number;
  readonly maxMessages?: number;
  readonly windowMs?: number;
  readonly maxPromptChars?: number;
}

export interface ParentReadyEvent {
  readonly origin?: string;
  readonly sourceMatches: boolean;
  readonly data: unknown;
}

export interface WidgetInitMessage {
  readonly type: 'iui:init';
  readonly token: string;
  readonly protocol: number;
  readonly port: unknown;
}

export type ChannelResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: WidgetErrorShape; readonly drop: true };

export class WidgetChannel {
  readonly token: string;
  readonly widgetId: string;
  readonly sessionId: string;
  readonly artifactId: string;
  readonly revision: number;
  private readonly now: () => number;
  private readonly maxMessages: number;
  private readonly windowMs: number;
  private readonly maxPromptChars: number;
  private readonly timestamps: number[] = [];
  private handshaken = false;
  private disposed = false;

  constructor(options: WidgetChannelOptions) {
    if (!isValidWidgetToken(options.token)) throw new Error('invalid widget token');
    this.token = options.token;
    this.widgetId = options.widgetId;
    this.sessionId = options.sessionId;
    this.artifactId = options.artifactId;
    this.revision = options.revision;
    this.now = options.now ?? (() => Date.now());
    this.maxMessages = options.maxMessages ?? DEFAULT_RATE_LIMIT.maxMessages;
    this.windowMs = options.windowMs ?? DEFAULT_RATE_LIMIT.windowMs;
    this.maxPromptChars = options.maxPromptChars ?? 4000;
  }

  get isHandshaken(): boolean {
    return this.handshaken;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Parent side of the document handshake: verify origin is opaque (`null`),
   * source is the exact iframe window, token matches and protocol is 1.
   * Returns the init payload the parent posts with the transferred port.
   */
  acceptParentReady(event: ParentReadyEvent): ChannelResult<WidgetInitMessage> {
    if (this.disposed) return this.fail('DENIED', 'channel disposed');
    if (this.handshaken) return this.fail('DENIED', 'handshake already completed');
    if (event.origin !== 'null' || event.sourceMatches !== true) {
      return this.fail('DENIED', 'message is not from the sandboxed iframe');
    }
    const parsed = parseWidgetMessage(event.data, { maxPromptChars: this.maxPromptChars });
    if (!parsed.ok) return { ok: false, error: parsed.error, drop: true };
    if (parsed.value.type !== 'iui:ready') return this.fail('INVALID_INPUT', 'expected ready message');
    if (parsed.value.token !== this.token) return this.fail('DENIED', 'token mismatch');
    this.handshaken = true;
    return {
      ok: true,
      value: { type: 'iui:init', token: this.token, protocol: WIDGET_PROTOCOL_VERSION, port: null },
    };
  }

  /** Validate one widget request after handshake, enforcing size + rate limit. */
  acceptWidgetMessage(raw: unknown): ChannelResult<{ readonly id: string; readonly action: HostWidgetAction }> {
    if (this.disposed) return this.fail('DENIED', 'channel disposed');
    if (!this.handshaken) return this.fail('DENIED', 'handshake not completed');
    const timestamp = this.now();
    this.timestamps.push(timestamp);
    while (this.timestamps.length > 0 && timestamp - this.timestamps[0]! >= this.windowMs) this.timestamps.shift();
    if (this.timestamps.length > this.maxMessages) {
      return this.fail('LIMIT_EXCEEDED', 'widget message rate limit exceeded');
    }
    const parsed = parseWidgetMessage(raw, { maxPromptChars: this.maxPromptChars });
    if (!parsed.ok) return { ok: false, error: parsed.error, drop: true };
    if (parsed.value.type !== 'iui:request') return this.fail('INVALID_INPUT', 'expected request message');
    const action = this.actionFor(parsed.value.method, parsed.value.params);
    if (!action.ok) return { ok: false, error: action.error, drop: true };
    return { ok: true, value: { id: parsed.value.id, action: action.value } };
  }

  /** Build response messages for the widget port. */
  responseOk(id: string, result?: unknown): { readonly type: 'iui:response'; readonly id: string; readonly ok: true; readonly result: unknown } {
    return { type: 'iui:response', id, ok: true, result: result ?? null };
  }

  responseError(id: string, error: WidgetErrorShape): { readonly type: 'iui:response'; readonly id: string; readonly ok: false; readonly error: WidgetErrorShape } {
    return { type: 'iui:response', id, ok: false, error };
  }

  stateEvent(value: unknown): { readonly type: 'iui:event'; readonly event: 'state'; readonly value: unknown } {
    return { type: 'iui:event', event: 'state', value };
  }

  dispose(): void {
    this.disposed = true;
    this.handshaken = false;
    this.timestamps.length = 0;
  }

  private actionFor(method: WidgetMethod, params: Record<string, unknown>): { ok: true; value: HostWidgetAction } | { ok: false; error: WidgetErrorShape } {
    switch (method) {
      case 'state.get':
        return { ok: true, value: { kind: 'state.get' } };
      case 'state.patch':
        return { ok: true, value: { kind: 'state.patch', partial: params.partial as Record<string, unknown> } };
      case 'sendPrompt':
        return {
          ok: true,
          value: {
            kind: 'intent', requiresConfirmation: true,
            intent: { kind: 'prompt.send', text: (params.text as string).trim() },
          },
        };
      case 'invokeAction':
        return {
          ok: true,
          value: {
            kind: 'intent', requiresConfirmation: true,
            intent: {
              kind: 'action.invoke', actionId: params.actionId as string,
              args: (params.args as Record<string, unknown> | undefined) ?? {},
            },
          },
        };
      case 'openLink': {
        const parsed = parseAllowedHttpsUrl(params.url);
        if (!parsed) return { ok: false, error: { code: 'URL_NOT_ALLOWED', message: 'only https:// links are allowed' } };
        return { ok: true, value: { kind: 'openLink', url: parsed.href } };
      }
      case 'requestDisplayMode':
        return { ok: true, value: { kind: 'display', mode: params.mode as 'inline' | 'fullscreen' } };
      case 'copyText':
        return { ok: true, value: { kind: 'copy', text: params.text as string } };
      case 'updateContext':
        return { ok: true, value: { kind: 'context', summary: params.summary as string } };
      case 'notifyHeight':
        return { ok: true, value: { kind: 'height', px: Math.round(Math.min(10_000, Math.max(0, params.px as number))) } };
      default:
        return { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'method is not allowed' } };
    }
  }

  private fail(code: string, message: string): { ok: false; error: WidgetErrorShape; drop: true } {
    return { ok: false, error: { code, message }, drop: true };
  }
}

/** Generate a cryptographically random per-document token (32 bytes hex). */
export function createWidgetToken(): string {
  const cryptoObj = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto;
  if (!cryptoObj?.getRandomValues) throw new Error('secure random source unavailable');
  const bytes = new Uint8Array(32);
  cryptoObj.getRandomValues(bytes);
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
