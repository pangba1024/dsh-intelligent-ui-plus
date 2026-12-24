/**
 * Client-side Native Bridge for outbound intents.
 *
 * Every outbound action (`prompt.send`, `action.invoke`) goes through a native
 * confirmation dialog rendered by the Host UI outside any iframe; the request is
 * only sent after the user explicitly confirms. `link.open` is validated as an
 * absolute https URL (no credentials) and opens with `noopener,noreferrer`.
 * `display.request` only changes local presentation and never calls the Host.
 */
import type { DisplayMode } from '../shared/types';
import { parseAllowedHttpsUrl } from '../shared/url';
import type { IntentRequest, IntentResponse, WireError } from '../shared/wire';

export interface ConfirmationRequest {
  readonly kind: 'prompt.send' | 'action.invoke';
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
}

export interface NativeBridgeDeps {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly widgetId: string;
  /** Send an already-confirmed outbound intent to the Host. */
  readonly sendIntent: (request: IntentRequest) => Promise<IntentResponse>;
  /** Native confirmation UI; resolves true only on explicit user confirmation. */
  readonly confirm: (request: ConfirmationRequest) => Promise<boolean>;
  /** Open an already-validated https URL; defaults to `window.open(..., 'noopener,noreferrer')`. */
  readonly openLink?: (url: string) => void;
  /** Local display-mode change (inline <-> fullscreen). */
  readonly onDisplayMode?: (mode: DisplayMode) => void;
  readonly maxPromptChars?: number;
}

export type BridgeResult =
  | { readonly ok: true; readonly status: 'dispatched' | 'queued' | 'cancelled' | 'local' | 'opened' }
  | { readonly ok: false; readonly error: WireError };

export const DEFAULT_MAX_PROMPT_CHARS = 4000;

export function defaultOpenLink(url: string): void {
  const safe = parseAllowedHttpsUrl(url);
  if (!safe) return;
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(safe.href, '_blank', 'noopener,noreferrer');
  }
}

export class NativeBridge {
  private readonly maxPromptChars: number;

  constructor(private readonly deps: NativeBridgeDeps) {
    this.maxPromptChars = deps.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS;
  }

  /** Ask for native confirmation, then dispatch a prompt to the model. */
  async promptSend(text: string, label = 'Send prompt'): Promise<BridgeResult> {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (trimmed.length === 0) return this.invalid('Prompt is empty');
    if (trimmed.length > this.maxPromptChars) return this.invalid(`Prompt is longer than ${this.maxPromptChars} characters`);
    const confirmed = await this.deps.confirm({
      kind: 'prompt.send',
      title: 'Send prompt to the model?',
      message: 'This will send the following text as a new user message.',
      detail: trimmed,
      confirmLabel: label,
      cancelLabel: 'Cancel',
    });
    if (!confirmed) return { ok: true, status: 'cancelled' };
    return this.dispatch({ kind: 'prompt.send', text: trimmed });
  }

  /** Ask for native confirmation, then invoke a declared action. */
  async actionInvoke(actionId: string, text?: string): Promise<BridgeResult> {
    const id = typeof actionId === 'string' ? actionId.trim() : '';
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(id)) return this.invalid('Invalid action id');
    const message = typeof text === 'string' && text.trim().length > 0
      ? text.trim()
      : `Run action "${id}"`;
    if (message.length > this.maxPromptChars) return this.invalid(`Prompt is longer than ${this.maxPromptChars} characters`);
    const confirmed = await this.deps.confirm({
      kind: 'action.invoke',
      title: 'Run action?',
      message: 'This will ask the model to run the selected action.',
      detail: message,
      confirmLabel: 'Run action',
      cancelLabel: 'Cancel',
    });
    if (!confirmed) return { ok: true, status: 'cancelled' };
    return this.dispatch({ kind: 'action.invoke', actionId: id, text: message });
  }

  /** Open an https link after validation; never navigates the Host frame. */
  async openLink(url: string): Promise<BridgeResult> {
    const parsed = parseAllowedHttpsUrl(url);
    if (!parsed) {
      return {
        ok: false,
        error: { code: 'URL_NOT_ALLOWED', message: 'Only https:// links without credentials can be opened' },
      };
    }
    const opener = this.deps.openLink ?? defaultOpenLink;
    try {
      opener(parsed.href);
    } catch (error) {
      return {
        ok: false,
        error: { code: 'DENIED', message: error instanceof Error ? error.message : 'Could not open link' },
      };
    }
    return { ok: true, status: 'opened' };
  }

  /** Change presentation locally (inline/fullscreen only in v0.1). */
  requestDisplay(mode: DisplayMode): BridgeResult {
    if (mode === 'pip') {
      return { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Picture-in-picture is not available in v0.1' } };
    }
    this.deps.onDisplayMode?.(mode);
    return { ok: true, status: 'local' };
  }

  private async dispatch(payload: { kind: 'prompt.send' | 'action.invoke'; text: string; actionId?: string }): Promise<BridgeResult> {
    const request: IntentRequest = {
      sessionId: this.deps.sessionId,
      artifactId: this.deps.artifactId,
      widgetId: this.deps.widgetId,
      kind: payload.kind,
      text: payload.text,
      ...(payload.actionId ? { actionId: payload.actionId } : {}),
      confirmed: true,
    };
    try {
      const response = await this.deps.sendIntent(request);
      if (response.ok) {
        return { ok: true, status: response.status ?? 'dispatched' };
      }
      return {
        ok: false,
        error: response.error ?? { code: 'INVALID_INPUT', message: 'Intent was rejected' },
      };
    } catch (error) {
      return {
        ok: false,
        error: { code: 'STORAGE_ERROR', message: error instanceof Error ? error.message : 'Could not reach the Host' },
      };
    }
  }

  private invalid(message: string): BridgeResult {
    return { ok: false, error: { code: 'INVALID_INPUT', message } };
  }
}
