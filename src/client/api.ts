/**
 * Browser HTTP client for the Host routes under `/api/iui-plus/*`.
 * Same-origin only, JSON only, no credentials custom headers. Errors carry the
 * Host error code so callers can degrade to plain code fences.
 */
import type {
  FenceResponse, IntentRequest, IntentResponse, StatePatchRequest, StateResponse,
  TurnTailResponse, WidgetPayload, WidgetResponse, WireError,
} from '../shared/wire';
import { ROUTES } from '../shared/wire';

export class IuiApiError extends Error {
  constructor(readonly status: number, readonly code: WireError['code'], message: string) {
    super(message);
    this.name = 'IuiApiError';
  }
}

export interface IuiApiOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export class IuiApi {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: IuiApiOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  }

  async status(sessionId: string): Promise<{ ok: boolean; enabled: boolean; inline: boolean; enableWidget: false }> {
    const url = `${this.baseUrl}${ROUTES.status}?sessionId=${encodeURIComponent(sessionId)}`;
    const body = await this.requestJson<{ ok: boolean; enabled: boolean; inline: boolean; enableWidget: false }>('GET', url);
    return body;
  }

  async fence(sessionId: string, content: string): Promise<FenceResponse> {
    return this.requestJson<FenceResponse>('POST', `${this.baseUrl}${ROUTES.fence}`, { sessionId, content });
  }

  async turnTail(sessionId: string, turnId: string): Promise<TurnTailResponse> {
    return this.requestJson<TurnTailResponse>('POST', `${this.baseUrl}${ROUTES.turnTail}`, { sessionId, turnId });
  }

  async widget(sessionId: string, widgetId: string): Promise<WidgetPayload> {
    const url = `${this.baseUrl}${ROUTES.widget}?sessionId=${encodeURIComponent(sessionId)}&widgetId=${encodeURIComponent(widgetId)}`;
    const body = await this.requestJson<WidgetResponse>('GET', url);
    if (!body.ok || !body.widget) {
      const error = body.error;
      throw new IuiApiError(404, error?.code ?? 'ARTIFACT_NOT_FOUND', error?.message ?? 'widget unavailable');
    }
    return body.widget;
  }

  async statePatch(request: StatePatchRequest): Promise<StateResponse> {
    const body = await this.requestJson<StateResponse>('POST', `${this.baseUrl}${ROUTES.statePatch}`, request, true);
    if (body && typeof body === 'object' && typeof (body as { ok?: unknown }).ok === 'boolean') return body;
    return { ok: false, error: { code: 'STORAGE_ERROR', message: 'unexpected state response' } };
  }

  async intent(request: IntentRequest): Promise<IntentResponse> {
    const body = await this.requestJson<IntentResponse>('POST', `${this.baseUrl}${ROUTES.intent}`, request, true);
    if (body && typeof body === 'object' && typeof (body as { ok?: unknown }).ok === 'boolean') return body;
    return { ok: false, error: { code: 'STORAGE_ERROR', message: 'unexpected intent response' } };
  }

  private async requestJson<T>(method: string, url: string, body?: unknown, allowErrorBody = false): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        credentials: 'same-origin',
        headers: body === undefined ? { accept: 'application/json' } : {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new IuiApiError(0, 'STORAGE_ERROR', error instanceof Error ? error.message : 'network error');
    }
    let parsed: unknown = null;
    const text = await response.text();
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new IuiApiError(response.status, 'STORAGE_ERROR', 'Host returned invalid JSON');
      }
    }
    if (!response.ok) {
      if (allowErrorBody && parsed && typeof parsed === 'object'
        && (parsed as { ok?: unknown }).ok === false
        && typeof (parsed as { error?: unknown }).error === 'object') {
        return parsed as T;
      }
      const error = parsed && typeof parsed === 'object'
        ? (parsed as { error?: WireError }).error
        : undefined;
      throw new IuiApiError(
        response.status,
        error?.code ?? 'STORAGE_ERROR',
        error?.message ?? `request failed with HTTP ${response.status}`,
      );
    }
    return parsed as T;
  }
}
