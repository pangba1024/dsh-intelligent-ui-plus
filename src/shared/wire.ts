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
  Artifact, CatalogProgram, DisplayMode, Placement, RenderInstance, Revision, RevisionOrigin, StateBucket,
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

/* ----------------------------------------------------------------- M2 wire */

export const EDIT_ROUTES = Object.freeze({
  structure: '/api/iui-plus/artifact/structure',
  edit: '/api/iui-plus/artifact/edit',
  restore: '/api/iui-plus/artifact/restore',
  fork: '/api/iui-plus/artifact/fork',
  diff: '/api/iui-plus/artifact/diff',
  revisions: '/api/iui-plus/artifact/revisions',
  export: '/api/iui-plus/export',
} as const);

/** Shared shape of every revision-producing call (structure / edit / restore / fork). */
export interface RevisionMutationSuccess {
  readonly ok: true;
  readonly artifactId: string;
  readonly revision: number;
  readonly baseRevision: number | null;
  readonly digest: string;
  readonly origin: RevisionOrigin;
  readonly editedNodeIds: readonly string[];
  readonly title: string;
  readonly ref: string;
  readonly stateSchemaVersion: number;
  readonly warnings: readonly Diagnostic[];
  readonly requestId?: string;
  /** Fork only. */
  readonly forkedFrom?: { readonly artifactId: string; readonly revision: number };
  /** Program replacement only: old node ids are invalid. */
  readonly nodeIdsReset?: boolean;
  /** Restore: the revision whose content was restored. */
  readonly restoredFrom?: number;
  /** Migration diagnostics when business state was migrated. */
  readonly stateMigrated?: boolean;
  readonly stateWarnings?: readonly string[];
  /** Optional widget payload refreshed so the client can swap the rendered revision. */
  readonly widget?: WidgetPayload | null;
}

export interface RevisionMutationFailure {
  readonly ok: false;
  readonly error: WireError;
  readonly errors?: readonly Diagnostic[];
  readonly warnings?: readonly Diagnostic[];
  readonly fixes?: readonly string[];
  readonly repairHint?: string;
  readonly currentHead?: number;
  /** TARGET_STALE: ids that no longer exist. */
  readonly available?: readonly string[];
}

export type RevisionMutationResult = RevisionMutationSuccess | RevisionMutationFailure;

export interface RevisionRequestBase {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly baseRevision: number;
  readonly requestId?: string;
  /** Optional next state schema version for the new revision (default: unchanged). */
  readonly stateSchemaVersion?: number;
  /** Optional deterministic business state migration declaration. */
  readonly stateMigration?: unknown;
}

export interface StructureRequestBody extends RevisionRequestBase {
  /** Idempotency key (design appendix G.1); falls back to requestId. */
  readonly operationId?: string;
  readonly operations: unknown;
  readonly title?: string;
}

export interface EditRequestBody extends RevisionRequestBase {
  readonly mode: 'program' | 'patch' | 'blocks';
  readonly title?: string;
  readonly program?: unknown;
  readonly patch?: unknown;
  readonly blocks?: unknown;
  readonly targets?: unknown;
}

export interface RestoreRequestBody extends RevisionRequestBase {
  readonly restoreFrom: number;
}

export interface ForkRequestBody {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly sourceRevision: number;
  readonly requestId?: string;
  readonly title?: string;
}

export interface DiffQuery {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly from: number;
  readonly to: number;
}

export interface RevisionListItem {
  readonly revision: number;
  readonly baseRevision: number | null;
  readonly digest: string;
  readonly origin: RevisionOrigin;
  readonly requestId?: string;
  readonly editedNodeIds?: readonly string[];
  readonly title?: string;
  readonly stateSchemaVersion: number;
  readonly hasStateMigration: boolean;
  readonly createdAt: number;
  readonly isHead: boolean;
}

export interface RevisionsResponse {
  readonly ok: true;
  readonly artifactId: string;
  readonly headRevision: number;
  readonly revisions: readonly RevisionListItem[];
}

export interface NodeDiffWire {
  readonly nodeId: string;
  readonly type: string;
  readonly change: 'added' | 'removed' | 'changed';
  readonly fields: readonly string[];
}

export interface DiffResponse {
  readonly ok: true;
  readonly artifactId: string;
  readonly from: number;
  readonly to: number;
  readonly added: readonly NodeDiffWire[];
  readonly removed: readonly NodeDiffWire[];
  readonly changed: readonly NodeDiffWire[];
  readonly orderChanged: readonly { readonly parentId: string; readonly before: readonly string[]; readonly after: readonly string[] }[];
  readonly summary: { readonly added: number; readonly removed: number; readonly changed: number; readonly reordered: number; readonly totalBlocks: number };
  readonly description: string;
}

export interface ExportRequestBody {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly revision?: number;
  readonly format?: 'html' | 'json' | 'markdown';
  readonly includeState?: boolean;
}

export interface ExportResponseItem {
  readonly format: 'html' | 'json' | 'markdown';
  readonly filename: string;
  readonly mimeType: string;
  readonly content: string;
  readonly bytes: number;
  readonly includesState: boolean;
  readonly warnings: readonly string[];
}

export interface ExportResponse {
  readonly ok: true;
  readonly artifactId: string;
  readonly revision: number;
  readonly title: string;
  readonly exports: readonly ExportResponseItem[];
}

/** `ui_edit` model tool result (design §7.3). */
export type UiEditResult =
  | {
    readonly ok: true;
    readonly artifactId: string;
    readonly revision: number;
    readonly baseRevision: number;
    readonly mode: 'program' | 'patch' | 'blocks';
    readonly digest: string;
    readonly editedNodeIds: readonly string[];
    readonly ref: string;
    readonly title: string;
    readonly warnings: readonly Diagnostic[];
    readonly requestId?: string;
    readonly summary: string;
  }
  | {
    readonly ok: false;
    readonly error: WireError;
    readonly errors: readonly Diagnostic[];
    readonly warnings: readonly Diagnostic[];
    readonly fixes: readonly string[];
    readonly repairHint?: string;
    readonly currentHead?: number;
    readonly available?: readonly string[];
  };
