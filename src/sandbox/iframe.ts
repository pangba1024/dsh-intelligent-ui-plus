/**
 * DOM adapter for the opt-in Widget channel: creates the sandboxed iframe,
 * performs the opaque-origin + per-document token handshake, transfers one
 * MessageChannel port, and routes validated requests through host callbacks.
 *
 * Outbound prompts and actions are never auto-forwarded: the caller must pass
 * `confirmIntent` (native confirmation outside the iframe) and a confirmed
 * dispatcher. Without them intents are refused.
 *
 * v0.1 keeps the Widget channel off by default; nothing in the default Host
 * or client bundle calls this module.
 */
import type { WidgetProgram } from '../shared/types';
import { WIDGET_SANDBOX } from './csp';
import type { WidgetCspOptions } from './csp';
import {
  WIDGET_PROTOCOL_VERSION,
  WidgetChannel,
  createWidgetToken,
  type HostWidgetAction,
  type WidgetErrorShape,
} from './protocol';
import {
  buildWidgetSrcdoc,
  isValidWidgetToken,
  type WidgetIframeAttributes,
} from './srcdoc';

export interface WidgetPortLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close?(): void;
}

export interface WidgetMessagingLike {
  createChannel(): { port1: WidgetPortLike; port2: WidgetPortLike };
}

export interface WidgetIframeLike {
  contentWindow: {
    postMessage(message: unknown, targetOrigin: string, transfer?: unknown[]): void;
  } | null;
  setAttribute(name: string, value: string): void;
  remove?(): void;
  style?: Record<string, string>;
}

export interface WidgetDocumentLike {
  createElement(tagName: 'iframe'): WidgetIframeLike;
}

export interface WidgetWindowLike {
  addEventListener(type: 'message', listener: (event: { origin?: string; source?: unknown; data?: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { origin?: string; source?: unknown; data?: unknown }) => void): void;
}

export interface WidgetContainerLike {
  appendChild(node: WidgetIframeLike): void;
  removeChild?(node: WidgetIframeLike): void;
}

export type Awaitable<T> = T | Promise<T>;

export interface IntentConfirmationRequest {
  readonly widgetId: string;
  readonly sessionId: string;
  readonly artifactId: string;
  readonly revision: number;
  readonly intent:
    | { readonly kind: 'prompt.send'; readonly text: string }
    | { readonly kind: 'action.invoke'; readonly actionId: string; readonly args: Record<string, unknown> };
}

export interface MountSandboxedWidgetOptions {
  readonly document: WidgetDocumentLike;
  readonly window: WidgetWindowLike;
  readonly container: WidgetContainerLike;
  readonly program: WidgetProgram;
  readonly widgetId: string;
  readonly sessionId: string;
  readonly artifactId: string;
  readonly revision: number;
  readonly token?: string;
  readonly csp?: WidgetCspOptions;
  readonly title?: string;
  readonly placement?: string;
  readonly messaging?: WidgetMessagingLike;
  readonly now?: () => number;
  readonly maxMessages?: number;
  readonly windowMs?: number;
  readonly maxPromptChars?: number;
  /** Native confirmation outside the iframe; omitted means intents are refused. */
  readonly confirmIntent?: (request: IntentConfirmationRequest) => Awaitable<boolean>;
  /** Called only after confirmation succeeded (never for cancelled/refused intents). */
  readonly onConfirmedIntent?: (request: IntentConfirmationRequest) => Awaitable<unknown>;
  /** Handles non-intent actions (state.get/patch, openLink, display, copy, context, height). */
  readonly onAction?: (action: Exclude<HostWidgetAction, { kind: 'intent' }>) => Awaitable<unknown>;
  readonly onError?: (error: WidgetErrorShape) => void;
}

export interface MountedSandboxedWidget {
  readonly iframe: WidgetIframeLike;
  readonly channel: WidgetChannel;
  readonly attributes: WidgetIframeAttributes;
  readonly token: string;
  dispose(): void;
}

function defaultMessaging(): WidgetMessagingLike {
  if (typeof MessageChannel === 'undefined') {
    throw new Error('MessageChannel is unavailable in this environment');
  }
  return {
    createChannel: () => {
      const channel = new MessageChannel();
      return {
        port1: channel.port1 as unknown as WidgetPortLike,
        port2: channel.port2 as unknown as WidgetPortLike,
      };
    },
  };
}

export function mountSandboxedWidget(options: MountSandboxedWidgetOptions): MountedSandboxedWidget {
  if (!options.program || options.program.kind !== 'widget') {
    throw new Error('only validated widget programs can be mounted in the sandbox');
  }
  const token = options.token ?? createWidgetToken();
  if (!isValidWidgetToken(token)) throw new Error('invalid widget token');
  const channel = new WidgetChannel({
    widgetId: options.widgetId,
    sessionId: options.sessionId,
    artifactId: options.artifactId,
    revision: options.revision,
    token,
    now: options.now,
    maxMessages: options.maxMessages,
    windowMs: options.windowMs,
    maxPromptChars: options.maxPromptChars,
  });

  const attributes: WidgetIframeAttributes = {
    sandbox: WIDGET_SANDBOX,
    srcDoc: buildWidgetSrcdoc(options.program, {
      token,
      widgetId: options.widgetId,
      sessionId: options.sessionId,
      artifactId: options.artifactId,
      revision: options.revision,
      title: options.title,
      placement: options.placement,
      csp: options.csp,
    }),
    title: options.title ?? options.program.fields.title,
    referrerPolicy: 'no-referrer',
    allow: '',
  };

  const iframe = options.document.createElement('iframe');
  // Security invariant: set sandbox before attaching the document; never allow
  // same-origin, forms, popups, top navigation or downloads.
  iframe.setAttribute('sandbox', attributes.sandbox);
  iframe.setAttribute('referrerpolicy', attributes.referrerPolicy);
  iframe.setAttribute('allow', attributes.allow);
  iframe.setAttribute('title', attributes.title);
  iframe.setAttribute('srcdoc', attributes.srcDoc);

  let disposed = false;
  let port1: WidgetPortLike | null = null;
  let port2: WidgetPortLike | null = null;

  const replyError = (id: unknown, error: WidgetErrorShape): void => {
    if (!port1 || typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(id)) return;
    try {
      port1.postMessage(channel.responseError(id, error));
    } catch {
      // Port closed or environment torn down; dropping is safe.
    }
  };

  const handleRequest = async (raw: unknown): Promise<void> => {
    const result = channel.acceptWidgetMessage(raw);
    if (!result.ok) {
      options.onError?.(result.error);
      const id = raw && typeof raw === 'object' ? (raw as { id?: unknown }).id : undefined;
      replyError(id, result.error);
      return;
    }
    const { id, action } = result.value;
    try {
      if (action.kind === 'intent') {
        const request: IntentConfirmationRequest = {
          widgetId: options.widgetId,
          sessionId: options.sessionId,
          artifactId: options.artifactId,
          revision: options.revision,
          intent: action.intent,
        };
        if (!options.confirmIntent || !options.onConfirmedIntent) {
          const error = { code: 'CONFIRMATION_UNAVAILABLE', message: 'outbound actions require native confirmation' };
          options.onError?.(error);
          replyError(id, error);
          return;
        }
        const confirmed = await options.confirmIntent(request);
        if (!confirmed) {
          const error = { code: 'USER_CANCELLED', message: 'the user cancelled the request' };
          options.onError?.(error);
          replyError(id, error);
          return;
        }
        const value = await options.onConfirmedIntent(request);
        if (!disposed && port1) port1.postMessage(channel.responseOk(id, value));
        return;
      }
      const value = options.onAction ? await options.onAction(action) : null;
      if (!disposed && port1) port1.postMessage(channel.responseOk(id, value));
    } catch (err) {
      const error = { code: 'HOST_ERROR', message: err instanceof Error ? err.message : 'host action failed' };
      options.onError?.(error);
      replyError(id, error);
    }
  };

  const onWindowMessage = (event: { origin?: string; source?: unknown; data?: unknown }): void => {
    if (disposed) return;
    if (!event || event.source !== iframe.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || (data as { type?: unknown }).type !== 'iui:ready') return;
    const ready = channel.acceptParentReady({
      origin: event.origin,
      sourceMatches: event.source === iframe.contentWindow,
      data,
    });
    if (!ready.ok) {
      options.onError?.(ready.error);
      return;
    }
    const messaging = options.messaging ?? defaultMessaging();
    const created = messaging.createChannel();
    port1 = created.port1;
    port2 = created.port2;
    port1.onmessage = event2 => {
      void handleRequest(event2?.data);
    };
    if (!iframe.contentWindow) return;
    // Target origin is * because the sandboxed document has an opaque origin;
    // the token is verified by the iframe before it accepts the port.
    iframe.contentWindow.postMessage(
      { ...ready.value, port: port2 },
      '*',
      [port2],
    );
  };

  options.window.addEventListener('message', onWindowMessage);
  options.container.appendChild(iframe);

  return {
    iframe,
    channel,
    attributes,
    token,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      options.window.removeEventListener('message', onWindowMessage);
      channel.dispose();
      try {
        port1?.close?.();
        port2?.close?.();
      } catch {
        // ignore teardown errors
      }
      port1 = null;
      port2 = null;
      try {
        iframe.remove?.();
        if (!iframe.remove) options.container.removeChild?.(iframe);
      } catch {
        // ignore teardown errors
      }
    },
  };
}

export { WIDGET_PROTOCOL_VERSION };
