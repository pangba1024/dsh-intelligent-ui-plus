/**
 * Host <-> Client wire contract for dsh-intelligent-ui-plus (M1).
 *
 * Pure types/constants only: no Node, DOM, storage or slot imports. The client
 * bundle and the Host routes share these shapes so neither side invents its
 * own protocol.
 */
import type { Diagnostic, ErrorCode } from './errors';
import type { ClientUiConfig } from './config';
import type {
  Artifact, CatalogProgram, DisplayMode, Placement, RenderInstance, Revision, StateBucket,
} from './types';

export const ROUTES = Object.freeze({
  status: '/api/iui-plus/status',
  fence: '/api/iui-plus/fence',
  turnTail: '/api/iui-plus/turn-tail',
  widget: '/api/iui-plus/widget',
  stateGet: '/api/iui-plus/state/get',
  statePatch: '/api/iui-plus/state/patch',
  intent: '/api/iui-plus/intent',
} as const);

export const ROUTE_PREFIX = '/api/iui-plus/';
export const MAX_ROUTE_BODY_BYTES = 64 * 1024;

export type StateClassWire = 'business' | 'view' | 'transient';

export interface WireDataRef {
  readonly id: string;
  readonly columns: readonly string[];
  readonly rows: readonly Record<string, unknown>[];
  readonly readOnly: true;
}

/** Revision metadata without the duplicated program payload. */
export type WireRevision = Omit<Revision, 'program'>;

/** Everything the browser needs to render one mounted RenderInstance. */
export interface WidgetPayload {
  readonly widgetId: string;
  readonly ref: string;
  readonly instance: RenderInstance;
  readonly artifact: Artifact;
  readonly revision: WireRevision;
  readonly program: CatalogProgram;
  /** Business state bucket (defaults filled); view/transient state stays client-local. */
  readonly state: StateBucket | null;
  readonly dataRefs: Readonly<Record<string, WireDataRef>>;
  readonly ui: ClientUiConfig;
}

export type FenceKind = 'mount' | 'pointer' | 'hint' | 'invalid-token' | 'disabled' | 'unavailable';

export interface FenceRequest {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly messageId?: string | null;
  readonly instanceKey?: string;
  readonly fenceIndex?: number;
  readonly content: string;
}

export interface FenceResponse {
  readonly kind: FenceKind;
  readonly widgetId?: string;
  readonly widget?: WidgetPayload | null;
  readonly placement?: Placement;
  readonly mount?: 'fence' | 'turnTail';
  readonly reason?: string;
  readonly ui: ClientUiConfig;
}

export interface TurnTailRequest {
  readonly sessionId: string;
  readonly turnId: string;
}

export interface TurnTailEntryWire {
  readonly kind: 'mount' | 'fallback' | 'already-mounted';
  readonly widgetId: string;
  readonly widget?: WidgetPayload | null;
  readonly mount?: 'fence' | 'turnTail';
  readonly reason?: string;
}

export interface TurnTailResponse {
  readonly entries: readonly TurnTailEntryWire[];
  readonly ui: ClientUiConfig;
}

export interface WidgetResponse {
  readonly ok: boolean;
  readonly widget?: WidgetPayload;
  readonly error?: WireError;
}

export interface WireError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly path?: string;
  readonly currentStateVersion?: number;
  readonly currentRevisionBase?: number;
  readonly currentHead?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface StateGetRequest {
  readonly sessionId: string;
  readonly artifactId: string;
  /** Required for view/transient (instance-scoped) state. */
  readonly widgetId?: string;
  readonly stateClass?: StateClassWire;
  readonly scope?: StateBucket['scope'];
}

export interface StatePatchRequest {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly widgetId?: string;
  readonly stateClass?: StateClassWire;
  readonly patch: Readonly<Record<string, unknown>>;
  readonly stateVersion: number;
  readonly revisionBase: number;
}

export type StateResponse =
  | { readonly ok: true; readonly bucket: StateBucket }
  | { readonly ok: false; readonly error: WireError };

export type IntentKind = 'prompt.send' | 'action.invoke' | 'display.request' | 'link.open';

export interface IntentRequest {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly widgetId: string;
  readonly kind: IntentKind;
  /** User-facing text for `prompt.send` / `action.invoke` (≤ maxPromptChars). */
  readonly text?: string;
  /** Declared action id for `action.invoke`. */
  readonly actionId?: string;
  /** Local-only intents (`display.request`, `link.open`) carry their payload here. */
  readonly displayMode?: DisplayMode;
  readonly url?: string;
  /** Native confirmation acknowledgement (required for outbound intents). */
  readonly confirmed?: boolean;
}

export interface IntentResponse {
  readonly ok: boolean;
  readonly status?: 'dispatched' | 'queued';
  readonly error?: WireError;
}

export interface UiRenderSuccess {
  readonly ok: true;
  readonly artifactId: string;
  readonly revision: number;
  readonly widgetId: string;
  readonly placement: Placement;
  readonly displayMode: DisplayMode;
  readonly ref: string;
  readonly title: string;
  readonly profile: string;
  readonly summary: string;
  readonly digest: string;
  readonly warnings: readonly Diagnostic[];
  readonly repaired?: boolean;
  readonly attempts?: number;
}

export interface UiRenderFailure {
  readonly ok: false;
  readonly error: WireError;
  readonly errors: readonly Diagnostic[];
  readonly warnings: readonly Diagnostic[];
  readonly fixes: readonly string[];
  readonly repairHint?: string;
  readonly attempts?: number;
  readonly fallback?: { readonly kind: 'code-block' | 'json'; readonly source: string } | null;
  readonly outsideProfile?: readonly string[];
  readonly suggestedProfile?: string;
}

export type UiRenderResult = UiRenderSuccess | UiRenderFailure;

export function wireSuccessSummary(ref: string, placement: Placement): string {
  if (placement === 'inline') {
    return `Rendered ${ref}. In your next paragraph include a fenced iui block containing exactly "${ref}" so the UI mounts inline; otherwise it falls back to the turn tail.`;
  }
  return `Rendered ${ref}. The UI appears automatically at the end of this turn (placement: ${placement}); do not write an inline token.`;
}
