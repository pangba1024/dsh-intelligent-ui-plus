/**
 * Host HTTP routes for IUI+ (`/api/iui-plus/*`), registered with
 * `ctx.webServer.register({ kind: 'prefix', path: '/api/iui-plus', auth: 'required', handler })`.
 *
 * Security: owner-only (peer.principal.kind === 'owner'), bounded JSON bodies
 * (64 KiB), `cache-control: no-store`, no CORS headers, method + shape checks.
 * The pure `handleRoute` function is transport-free so it can be unit tested.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  EDIT_ROUTES, MAX_ROUTE_BODY_BYTES, ROUTE_PREFIX, ROUTES, type FenceRequest, type FenceResponse,
  type IntentRequest, type IntentResponse, type StateGetRequest, type StatePatchRequest,
  type StateResponse, type TurnTailRequest, type TurnTailResponse, type WidgetResponse,
  type WireError, type ExportResponse, type RevisionMutationResult,
} from '../shared/wire';
import type { IuiService } from './service';
import { StoreError } from './store';

export interface RouteRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
  readonly peerOwner: boolean;
}

export interface RouteResponse {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

const JSON_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
});

function errorResponse(status: number, error: WireError): RouteResponse {
  return { status, body: { ok: false, error }, headers: JSON_HEADERS };
}

function statusForError(code: WireError['code']): number {
  switch (code) {
    case 'DENIED': return 403;
    case 'ARTIFACT_NOT_FOUND': return 404;
    case 'STATE_CONFLICT':
    case 'REVISION_CONFLICT':
    case 'TARGET_STALE':
    case 'TARGET_MISMATCH':
    case 'REQUEST_CONFLICT':
    case 'STATE_MIGRATION_INVALID':
    case 'BASE_STALE':
      return 409;
    case 'LIMIT_EXCEEDED': return 413;
    case 'METHOD_NOT_ALLOWED': return 405;
    case 'STORAGE_ERROR': return 500;
    case 'PROGRAM_INVALID':
      return 422;
    default: return 400;
  }
}

function fromStateError(error: WireError): RouteResponse {
  return errorResponse(statusForError(error.code), error);
}

function mutationError(result: RevisionMutationResult): RouteResponse {
  if (result.ok) return { status: 200, body: result, headers: JSON_HEADERS };
  const error = result.error;
  return {
    status: statusForError(error.code),
    body: {
      ok: false,
      error: { ...error, ...(result.currentHead !== undefined && error.currentHead === undefined ? { currentHead: result.currentHead } : {}) },
      ...(result.errors !== undefined ? { errors: result.errors } : {}),
      ...(result.available !== undefined ? { available: result.available } : {}),
      ...(result.warnings !== undefined && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    },
    headers: JSON_HEADERS,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function requireString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Transport-free route dispatch. Returns JSON-ready bodies for tests and the
 * Node adapter alike.
 */
export async function handleRoute(service: IuiService, request: RouteRequest): Promise<RouteResponse> {
  if (!request.peerOwner) {
    return errorResponse(403, { code: 'DENIED', message: 'owner access required' });
  }
  const path = request.path;
  const method = request.method.toUpperCase();

  if (path === ROUTES.status) {
    if (method !== 'GET') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use GET' });
    const sessionId = request.query.sessionId;
    return {
      status: 200,
      body: { ok: true, ...service.clientUiConfig(sessionId), tool: 'ui_render', editTool: 'ui_edit', widgetToolRegistered: false },
      headers: JSON_HEADERS,
    };
  }

  try {
    if (path === ROUTES.fence) {
      if (method !== 'POST') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST' });
      const body = asRecord(request.body);
      if (!body) return errorResponse(400, { code: 'INVALID_INPUT', message: 'body must be an object' });
      const sessionId = requireString(body, 'sessionId');
      if (!sessionId) return errorResponse(400, { code: 'INVALID_INPUT', message: 'sessionId is required', path: 'sessionId' });
      const content = typeof body.content === 'string' ? body.content : '';
      const input: FenceRequest = {
        sessionId,
        content,
        ...(typeof body.turnId === 'string' ? { turnId: body.turnId } : {}),
        ...(typeof body.messageId === 'string' || body.messageId === null ? { messageId: body.messageId as string | null } : {}),
        ...(typeof body.instanceKey === 'string' ? { instanceKey: body.instanceKey } : {}),
        ...(typeof body.fenceIndex === 'number' && Number.isInteger(body.fenceIndex) ? { fenceIndex: body.fenceIndex } : {}),
      };
      const response: FenceResponse = service.resolveFence(input);
      return { status: 200, body: response, headers: JSON_HEADERS };
    }

    if (path === ROUTES.turnTail) {
      if (method !== 'POST') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST' });
      const body = asRecord(request.body);
      if (!body) return errorResponse(400, { code: 'INVALID_INPUT', message: 'body must be an object' });
      const sessionId = requireString(body, 'sessionId');
      if (!sessionId) return errorResponse(400, { code: 'INVALID_INPUT', message: 'sessionId is required', path: 'sessionId' });
      const turnId = typeof body.turnId === 'string' ? body.turnId : typeof body.turnId === 'number' ? String(body.turnId) : '';
      const input: TurnTailRequest = { sessionId, turnId };
      const response: TurnTailResponse = service.resolveTurnTail(input);
      return { status: 200, body: response, headers: JSON_HEADERS };
    }

    if (path === ROUTES.widget) {
      if (method !== 'GET') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use GET' });
      const sessionId = request.query.sessionId ?? '';
      const widgetId = request.query.widgetId ?? '';
      const result = service.getWidget(widgetId, sessionId);
      if (result.ok) {
        const response: WidgetResponse = { ok: true, widget: result.widget };
        return { status: 200, body: response, headers: JSON_HEADERS };
      }
      return fromStateError(result.error);
    }

    if (path === ROUTES.stateGet) {
      if (method !== 'POST') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST' });
      const body = asRecord(request.body);
      if (!body) return errorResponse(400, { code: 'INVALID_INPUT', message: 'body must be an object' });
      const sessionId = requireString(body, 'sessionId');
      const artifactId = requireString(body, 'artifactId');
      if (!sessionId || !artifactId) {
        return errorResponse(400, { code: 'INVALID_INPUT', message: 'sessionId and artifactId are required' });
      }
      const input: StateGetRequest = {
        sessionId, artifactId,
        ...(typeof body.widgetId === 'string' ? { widgetId: body.widgetId } : {}),
        ...(typeof body.stateClass === 'string' ? { stateClass: body.stateClass as StateGetRequest['stateClass'] } : {}),
      };
      const response: StateResponse = service.getState(input);
      if (response.ok) return { status: 200, body: response, headers: JSON_HEADERS };
      return fromStateError(response.error);
    }

    if (path === ROUTES.statePatch) {
      if (method !== 'POST') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST' });
      const body = asRecord(request.body);
      if (!body) return errorResponse(400, { code: 'INVALID_INPUT', message: 'body must be an object' });
      const sessionId = requireString(body, 'sessionId');
      const artifactId = requireString(body, 'artifactId');
      if (!sessionId || !artifactId) {
        return errorResponse(400, { code: 'INVALID_INPUT', message: 'sessionId and artifactId are required' });
      }
      if (typeof body.stateVersion !== 'number' || typeof body.revisionBase !== 'number') {
        return errorResponse(400, { code: 'INVALID_INPUT', message: 'stateVersion and revisionBase are required numbers' });
      }
      const input: StatePatchRequest = {
        sessionId, artifactId,
        patch: (asRecord(body.patch) ?? {}) as Record<string, unknown>,
        stateVersion: body.stateVersion,
        revisionBase: body.revisionBase,
        ...(typeof body.widgetId === 'string' ? { widgetId: body.widgetId } : {}),
        ...(typeof body.stateClass === 'string' ? { stateClass: body.stateClass as StatePatchRequest['stateClass'] } : {}),
      };
      if (!asRecord(body.patch)) {
        return errorResponse(400, { code: 'INVALID_INPUT', message: 'patch must be an object', path: 'patch' });
      }
      const response: StateResponse = service.patchState(input);
      if (response.ok) return { status: 200, body: response, headers: JSON_HEADERS };
      return fromStateError(response.error);
    }

    // ------------------------------------------------------------ M2 routes
    if (path === EDIT_ROUTES.structure) {
      if (method !== 'POST') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST' });
      const body = asRecord(request.body);
      if (!body) return errorResponse(400, { code: 'INVALID_INPUT', message: 'body must be an object' });
      const result: RevisionMutationResult = service.structureArtifact(body);
      if (result.ok) return { status: 201, body: result, headers: JSON_HEADERS };
      return mutationError(result);
    }

    if (path === EDIT_ROUTES.edit) {
      if (method !== 'POST') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST' });
      const body = asRecord(request.body);
      if (!body) return errorResponse(400, { code: 'INVALID_INPUT', message: 'body must be an object' });
      const result: RevisionMutationResult = service.editArtifact(body);
      if (result.ok) return { status: 201, body: result, headers: JSON_HEADERS };
      return mutationError(result);
    }

    if (path === EDIT_ROUTES.restore) {
      if (method !== 'POST') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST' });
      const body = asRecord(request.body);
      if (!body) return errorResponse(400, { code: 'INVALID_INPUT', message: 'body must be an object' });
      const result: RevisionMutationResult = service.restoreArtifact(body);
      if (result.ok) return { status: 201, body: result, headers: JSON_HEADERS };
      return mutationError(result);
    }

    if (path === EDIT_ROUTES.fork) {
      if (method !== 'POST') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST' });
      const body = asRecord(request.body);
      if (!body) return errorResponse(400, { code: 'INVALID_INPUT', message: 'body must be an object' });
      const result: RevisionMutationResult = service.forkArtifact(body);
      if (result.ok) return { status: 201, body: result, headers: JSON_HEADERS };
      return mutationError(result);
    }

    if (path === EDIT_ROUTES.revisions) {
      if (method !== 'GET') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use GET' });
      const sessionId = request.query.sessionId ?? '';
      const artifactId = request.query.artifactId ?? '';
      const result = service.listArtifactRevisions(sessionId, artifactId);
      if ('ok' in result && result.ok) return { status: 200, body: result, headers: JSON_HEADERS };
      return mutationError(result as RevisionMutationResult);
    }

    if (path === EDIT_ROUTES.diff) {
      if (method !== 'GET') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use GET' });
      const sessionId = request.query.sessionId ?? '';
      const artifactId = request.query.artifactId ?? '';
      const from = Number(request.query.from);
      const to = Number(request.query.to);
      const result = service.diffArtifact({ sessionId, artifactId, from, to });
      if ('ok' in result && result.ok) return { status: 200, body: result, headers: JSON_HEADERS };
      return mutationError(result as RevisionMutationResult);
    }

    if (path === EDIT_ROUTES.export) {
      if (method !== 'POST') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST' });
      const body = asRecord(request.body);
      if (!body) return errorResponse(400, { code: 'INVALID_INPUT', message: 'body must be an object' });
      const result = service.exportArtifact(body);
      if (result.ok) return { status: 200, body: result, headers: JSON_HEADERS };
      return fromStateError(result.error);
    }

    if (path === ROUTES.intent) {
      if (method !== 'POST') return errorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST' });
      const body = asRecord(request.body);
      if (!body) return errorResponse(400, { code: 'INVALID_INPUT', message: 'body must be an object' });
      const input = body as unknown as IntentRequest;
      const response: IntentResponse = await service.submitIntent(input);
      if (response.ok) return { status: 200, body: response, headers: JSON_HEADERS };
      const error = response.error ?? { code: 'INVALID_INPUT' as const, message: 'intent rejected' };
      return fromStateError(error);
    }
  } catch (error) {
    const code = error instanceof StoreError ? error.code : 'STORAGE_ERROR';
    return errorResponse(500, { code, message: error instanceof Error ? error.message : String(error) });
  }

  return errorResponse(404, { code: 'INVALID_INPUT', message: 'route not found' });
}

interface MinimalResponse {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
}

interface PeerLike {
  readonly principal?: { readonly kind?: string };
}

/**
 * Node adapter for `ctx.webServer.register`. Enforces the owner principal,
 * bounds request bodies to 64 KiB and always responds with JSON + no-store.
 */
export function createWebHandler(service: IuiService): (req: IncomingMessage, res: ServerResponse, peer?: PeerLike) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse, peer?: PeerLike): Promise<void> => {
    const out = res as unknown as MinimalResponse;
    const send = (response: RouteResponse): void => {
      out.statusCode = response.status;
      for (const [name, value] of Object.entries(response.headers ?? JSON_HEADERS)) out.setHeader(name, value);
      out.end(JSON.stringify(response.body));
    };
    const peerOwner = peer?.principal?.kind === 'owner';
    if (!peerOwner) {
      send(errorResponse(403, { code: 'DENIED', message: 'owner access required' }));
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      send(errorResponse(400, { code: 'INVALID_INPUT', message: 'invalid request URL' }));
      return;
    }
    const query: Record<string, string | undefined> = {};
    for (const [key, value] of url.searchParams) query[key] = value;
    const method = (req.method ?? 'GET').toUpperCase();
    let body: unknown = undefined;
    if (method !== 'GET' && method !== 'HEAD') {
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const chunk of req) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string | Uint8Array);
          total += buffer.length;
          if (total > MAX_ROUTE_BODY_BYTES) {
            send(errorResponse(413, { code: 'LIMIT_EXCEEDED', message: `request body exceeds ${MAX_ROUTE_BODY_BYTES} bytes` }));
            return;
          }
          chunks.push(buffer);
        }
      } catch (error) {
        send(errorResponse(400, { code: 'INVALID_INPUT', message: error instanceof Error ? error.message : 'could not read request body' }));
        return;
      }
      if (total > 0) {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          body = JSON.parse(text);
        } catch {
          send(errorResponse(400, { code: 'INVALID_INPUT', message: 'request body must be valid JSON' }));
          return;
        }
      }
    }
    const response = await handleRoute(service, {
      method,
      path: url.pathname,
      query,
      body,
      peerOwner: true,
    });
    send(response);
  };
}

export { ROUTE_PREFIX };
