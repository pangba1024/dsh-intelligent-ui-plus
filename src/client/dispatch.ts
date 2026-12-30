/**
 * Client dispatch helper for editor-generated user messages: routes the
 * already-confirmed message through the Host's `prompt.send` intent path
 * (which owns `sessionController.prompt` dispatch), so the client never talks
 * to the model/session directly.
 */
import type { IntentResponse, WireError } from '../shared/wire';
import type { IuiApi } from './api';

export interface DispatchDeps {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly widgetId: string;
}

/** Send a user-authored message (e.g. an `<iui-edit>` envelope request) via the Host intent route. */
export function dispatchPromptMessage(
  api: Pick<IuiApi, 'intent'>,
  sessionId: string,
  widgetId: string,
  artifactId: string,
  text: string,
): Promise<{ readonly ok: boolean; readonly error?: WireError }> {
  return api.intent({
    sessionId,
    artifactId,
    widgetId,
    kind: 'prompt.send',
    text,
    confirmed: true,
  }).then((response: IntentResponse) => (response.ok ? { ok: true } : { ok: false, error: response.error }))
    .catch((error: unknown) => ({
      ok: false,
      error: { code: 'STORAGE_ERROR' as const, message: error instanceof Error ? error.message : 'Could not reach the Host' },
    }));
}
