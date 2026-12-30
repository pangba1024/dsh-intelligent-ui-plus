/**
 * Host-side `token -> RenderInstance` binding engine (design §5.9).
 *
 * Owns the identity rules that must survive streaming, remounts and retries:
 * - every successful render persists one primary RenderInstance and widgetId;
 * - a fence token resolves by `(sessionId, instanceKey, artifactId, revision)`
 *   and only mounts the primary instance when its placement is `inline`;
 * - duplicate tokens / remounts return a short pointer to the first mount;
 * - `tail` / `document` tokens are recorded as hints only; `turnTail` mounts
 *   the primary instance;
 * - missing / invalid inline tokens fall back to `turnTail` with the SAME
 *   widgetId (never a second instance);
 * - the same toolCallId retry is idempotent;
 * - without a stable `messageId`, the persisted `instanceKey` is the key.
 *
 * Pure in-memory state with a JSON snapshot/restore hook so turn collapse,
 * remount and interruption recovery can be tested without a live Host.
 */
import { digestOf } from '../core/canonical';
import { SCHEMA_VERSION, type DisplayMode, type Placement, type RenderInstance } from '../shared/types';
import { parseIuiToken, formatPinnedRef, type ParsedArtifactToken } from '../shared/token';

export interface RenderIdentityInput {
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId: string;
  /** Stable DSH message id when available. */
  readonly messageId?: string | null;
  readonly toolCallId?: string | null;
  /** Optional stable ordinal when one turn/message has several primary instances. */
  readonly localInstanceOrdinal?: number;
}

export interface RegisterRenderInput extends RenderIdentityInput {
  readonly artifactId: string;
  readonly revision?: number;
  readonly placement: Placement;
  readonly displayMode?: DisplayMode;
  /** Optional idempotency key at the Host request layer. */
  readonly requestId?: string;
}

export interface RegisterRenderResult {
  readonly instance: RenderInstance;
  /** False when an existing RenderInstance was returned (toolCall/request retry). */
  readonly created: boolean;
  /** Canonical pinned reference the model may write into a fence (`iui:art_x@rN`). */
  readonly ref: string;
}

export interface FenceContext {
  readonly sessionId: string;
  readonly turnId: string;
  readonly messageId?: string | null;
  /** Required when `messageId` is unavailable: the primary instance's persisted instanceKey. */
  readonly instanceKey?: string;
  /** 0-based order of the fence within the message (diagnostics only). */
  readonly fenceIndex?: number;
  /**
   * DSH's `iui` fence slot receives the session id but no messageId/toolCallId.
   * When true and no messageId/instanceKey is available, resolve the token
   * against primary instances of the same session (newest match wins). The
   * default (`false`) keeps the M0 `missing-instance-key` fail-closed rule.
   */
  readonly sessionWide?: boolean;
}

export interface RenderMount {
  readonly widgetId: string;
  /** Where the instance is actually mounted (first mount wins). */
  readonly kind: 'fence' | 'turnTail';
  /** The instance's placement is never mutated by fallback mounting. */
  readonly placement: Placement;
  readonly messageId: string | null;
  readonly turnId: string;
  readonly fenceIndex?: number;
  /**
   * Revision the instance rendered when a fence mounted it. A later edit or
   * restore repoints the instance to a newer revision while the original
   * message's pinned token stays at the old revision; comparing the two tells
   * turnTail that the body token is stale and must fall back.
   */
  readonly mountedRevision?: number;
}

export type FenceBinding =
  | {
    readonly kind: 'mount';
    readonly widgetId: string;
    readonly instance: RenderInstance;
    readonly token: ParsedArtifactToken;
    readonly mount: RenderMount;
  }
  | {
    readonly kind: 'pointer';
    readonly widgetId: string;
    readonly instance: RenderInstance;
    readonly token: ParsedArtifactToken;
    readonly mount: RenderMount;
    readonly reason: 'duplicate-token' | 'already-mounted';
  }
  | {
    readonly kind: 'hint';
    readonly widgetId: string;
    readonly instance: RenderInstance;
    readonly token: ParsedArtifactToken;
    readonly placement: Placement;
  }
  | {
    readonly kind: 'invalid-token';
    readonly token: ParsedArtifactToken | null;
    readonly raw: string;
    readonly reason: 'malformed-token' | 'missing-instance-key' | 'no-matching-instance';
  };

export type TurnTailEntry =
  | {
    readonly kind: 'mount';
    readonly widgetId: string;
    readonly instance: RenderInstance;
    readonly mount: RenderMount;
  }
  | {
    readonly kind: 'fallback';
    readonly widgetId: string;
    readonly instance: RenderInstance;
    readonly mount: RenderMount;
    readonly reason: 'missing-token' | 'invalid-token';
  }
  | {
    readonly kind: 'already-mounted';
    readonly widgetId: string;
    readonly instance: RenderInstance;
    readonly mount: RenderMount;
  };

export interface TurnTailResult {
  readonly entries: readonly TurnTailEntry[];
}

export interface InvalidFenceAttempt {
  readonly sessionId: string;
  readonly turnId: string;
  readonly messageId: string | null;
  readonly instanceKey: string | null;
  readonly raw: string;
  readonly reason: 'malformed-token' | 'missing-instance-key' | 'no-matching-instance';
}

export interface BindingSnapshot {
  readonly version: 1;
  readonly nextWidget: number;
  readonly nextTime: number;
  readonly nextOrdinal: Record<string, number>;
  readonly instances: readonly RenderInstance[];
  readonly toolCalls: Readonly<Record<string, string>>;
  readonly requests: Readonly<Record<string, string>>;
  readonly mounts: Readonly<Record<string, RenderMount>>;
  readonly hints: Readonly<Record<string, number>>;
  readonly invalidFences: readonly InvalidFenceAttempt[];
}

interface MutableState {
  nextWidget: number;
  nextTime: number;
  nextOrdinal: Record<string, number>;
  instances: RenderInstance[];
  toolCalls: Record<string, string>;
  requests: Record<string, string>;
  mounts: Record<string, RenderMount>;
  hints: Record<string, number>;
  invalidFences: InvalidFenceAttempt[];
}

/** Message identity: `session/messageId` when a stable messageId is known. */
export function messageInstanceKey(sessionId: string, messageId: string): string {
  return `${sessionId}/${messageId}`;
}

/** Stable fallback key: hash(sessionId, turnId, toolCallId, localInstanceOrdinal). */
export function fallbackInstanceKey(input: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolCallId: string | null;
  readonly localInstanceOrdinal: number;
}): string {
  const hash = digestOf([
    input.sessionId,
    input.turnId,
    input.toolCallId ?? '',
    input.localInstanceOrdinal,
  ]).slice('sha256:'.length, 'sha256:'.length + 32);
  return `inst_${hash}`;
}

/** Compute the instanceKey for a render identity. */
export function instanceKeyFor(
  input: Omit<RenderIdentityInput, 'localInstanceOrdinal'> & { readonly localInstanceOrdinal?: number },
): string {
  if (input.messageId) return messageInstanceKey(input.sessionId, input.messageId);
  return fallbackInstanceKey({
    sessionId: input.sessionId,
    turnId: input.turnId,
    toolCallId: input.toolCallId ?? null,
    localInstanceOrdinal: input.localInstanceOrdinal ?? 0,
  });
}

function requireNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`invalid ${field}: expected non-empty string`);
  }
}

function normalizeOptionalId(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new Error(`invalid ${field}: expected string`);
  return value;
}

function cloneState(state: MutableState): MutableState {
  return JSON.parse(JSON.stringify(state)) as MutableState;
}

function emptyState(): MutableState {
  return {
    nextWidget: 1,
    nextTime: 1,
    nextOrdinal: {},
    instances: [],
    toolCalls: {},
    requests: {},
    mounts: {},
    hints: {},
    invalidFences: [],
  };
}

function stateFromSnapshot(snapshot: BindingSnapshot): MutableState {
  if (!snapshot || snapshot.version !== 1) throw new Error('unsupported binding snapshot');
  return cloneState({
    nextWidget: snapshot.nextWidget,
    nextTime: snapshot.nextTime,
    nextOrdinal: { ...snapshot.nextOrdinal },
    instances: [...snapshot.instances],
    toolCalls: { ...snapshot.toolCalls },
    requests: { ...snapshot.requests },
    mounts: { ...snapshot.mounts },
    hints: { ...snapshot.hints },
    invalidFences: [...snapshot.invalidFences],
  });
}

function assertPlacement(placement: unknown): asserts placement is Placement {
  if (placement !== 'inline' && placement !== 'tail' && placement !== 'document') {
    throw new Error(`invalid placement: ${String(placement)}`);
  }
}

export class RenderBindingEngine {
  private state: MutableState;

  constructor(initial?: BindingSnapshot) {
    this.state = initial ? stateFromSnapshot(initial) : emptyState();
  }

  /** Restore persisted state (interruption recovery, remount after reload). */
  static restore(snapshot: BindingSnapshot): RenderBindingEngine {
    return new RenderBindingEngine(snapshot);
  }

  /** Serializable state for persistence. */
  snapshot(): BindingSnapshot {
    return {
      version: 1,
      nextWidget: this.state.nextWidget,
      nextTime: this.state.nextTime,
      nextOrdinal: { ...this.state.nextOrdinal },
      instances: this.state.instances.map(instance => ({ ...instance })),
      toolCalls: { ...this.state.toolCalls },
      requests: { ...this.state.requests },
      mounts: { ...this.state.mounts },
      hints: { ...this.state.hints },
      invalidFences: [...this.state.invalidFences],
    };
  }

  /** Persist one successful render as the primary RenderInstance (idempotent on retry). */
  registerRender(input: RegisterRenderInput): RegisterRenderResult {
    assertPlacement(input.placement);
    const revision = input.revision ?? 1;
    if (!Number.isInteger(revision) || revision < 1) throw new Error(`invalid revision: ${revision}`);
    const ref = formatPinnedRef(input.artifactId, revision); // validates artifactId before any mutation
    requireNonEmpty(input.sessionId, 'sessionId');
    requireNonEmpty(input.runId, 'runId');
    requireNonEmpty(input.turnId, 'turnId');
    const messageId = normalizeOptionalId(input.messageId, 'messageId');
    const toolCallId = normalizeOptionalId(input.toolCallId, 'toolCallId');
    const requestId = normalizeOptionalId(input.requestId, 'requestId');
    if (input.localInstanceOrdinal !== undefined
      && (!Number.isInteger(input.localInstanceOrdinal) || input.localInstanceOrdinal < 0)) {
      throw new Error(`invalid localInstanceOrdinal: ${input.localInstanceOrdinal}`);
    }
    const toolKey = toolCallId ? `${input.sessionId}|${toolCallId}` : null;
    const requestKey = requestId ? `${input.sessionId}|${requestId}` : null;
    const existingId = (toolKey ? this.state.toolCalls[toolKey] : undefined)
      ?? (requestKey ? this.state.requests[requestKey] : undefined);
    if (existingId) {
      const instance = this.requireInstance(existingId);
      return {
        instance,
        created: false,
        ref: formatPinnedRef(instance.artifactId, instance.revision),
      };
    }

    let ordinal = input.localInstanceOrdinal;
    if (messageId === null && ordinal === undefined) {
      const ordinalKey = `${input.sessionId}|${input.turnId}`;
      ordinal = this.state.nextOrdinal[ordinalKey] ?? 0;
      this.state.nextOrdinal[ordinalKey] = ordinal + 1;
    }
    const instanceKey = messageId !== null
      ? messageInstanceKey(input.sessionId, messageId)
      : fallbackInstanceKey({
        sessionId: input.sessionId,
        turnId: input.turnId,
        toolCallId,
        localInstanceOrdinal: ordinal ?? 0,
      });
    const widgetId = this.allocateWidgetId();
    const instance: RenderInstance = {
      schemaVersion: SCHEMA_VERSION,
      widgetId,
      instanceKey,
      artifactId: input.artifactId,
      revision,
      sessionId: input.sessionId,
      runId: input.runId,
      turnId: input.turnId,
      messageId,
      toolCallId,
      placement: input.placement,
      displayMode: input.displayMode ?? 'inline',
      instanceRole: 'primary',
      createdAt: this.state.nextTime++,
    };
    this.state.instances.push(instance);
    if (toolKey) this.state.toolCalls[toolKey] = widgetId;
    if (requestKey) this.state.requests[requestKey] = widgetId;
    return { instance, created: true, ref };
  }

  /** Resolve one body fence token to the primary RenderInstance and bind/mount it. */
  handleFence(ctx: FenceContext, rawContent: string): FenceBinding {
    const raw = rawContent.trim();
    const token = parseIuiToken(raw);
    if (!token) {
      this.recordInvalid(ctx, raw, 'malformed-token');
      return { kind: 'invalid-token', token: null, raw, reason: 'malformed-token' };
    }
    const key = ctx.messageId ? messageInstanceKey(ctx.sessionId, ctx.messageId) : ctx.instanceKey;
    if (!key && !ctx.sessionWide) {
      this.recordInvalid(ctx, raw, 'missing-instance-key');
      return { kind: 'invalid-token', token, raw, reason: 'missing-instance-key' };
    }
    const matches = this.state.instances.filter(instance =>
      instance.instanceRole === 'primary'
      && instance.sessionId === ctx.sessionId
      && (key ? instance.instanceKey === key : true)
      && instance.artifactId === token.artifactId
      && (token.revision === null || instance.revision === token.revision),
    );
    // Session-wide fence resolution (real DSH slot has no message identity):
    // prefer the newest matching primary instance in this session.
    const instance = key ? matches[0] : [...matches].sort((a, b) => b.createdAt - a.createdAt)[0];
    if (!instance) {
      this.recordInvalid(ctx, raw, 'no-matching-instance');
      return { kind: 'invalid-token', token, raw, reason: 'no-matching-instance' };
    }
    if (instance.placement !== 'inline') {
      // tail/document: body token is a hint only; turnTail owns the mount.
      this.state.hints[instance.widgetId] = (this.state.hints[instance.widgetId] ?? 0) + 1;
      return { kind: 'hint', widgetId: instance.widgetId, instance, token, placement: instance.placement };
    }
    const existing = this.state.mounts[instance.widgetId];
    if (existing) {
      return {
        kind: 'pointer',
        widgetId: instance.widgetId,
        instance,
        token,
        mount: existing,
        reason: existing.kind === 'fence' ? 'duplicate-token' : 'already-mounted',
      };
    }
    const mount: RenderMount = {
      widgetId: instance.widgetId,
      kind: 'fence',
      placement: instance.placement,
      messageId: ctx.messageId ?? instance.messageId,
      turnId: ctx.turnId,
      fenceIndex: ctx.fenceIndex ?? 0,
      mountedRevision: instance.revision,
    };
    this.state.mounts[instance.widgetId] = mount;
    return { kind: 'mount', widgetId: instance.widgetId, instance, token, mount };
  }

  /**
   * Render the turn-tail list for a finished turn. Tail/document instances are
   * mounted here; inline instances without a valid fence mount fall back here
   * with the same widgetId. Repeated calls reuse the persisted mount.
   */
  handleTurnTail(ctx: { readonly sessionId: string; readonly turnId: string }): TurnTailResult {
    const entries: TurnTailEntry[] = [];
    for (const instance of this.state.instances) {
      if (instance.instanceRole !== 'primary') continue;
      if (instance.sessionId !== ctx.sessionId || instance.turnId !== ctx.turnId) continue;
      const existing = this.state.mounts[instance.widgetId];
      if (existing) {
        // An inline instance was mounted by its original pinned fence token and later repointed
        // to a newer revision (edit/restore). The old body token no longer matches the instance,
        // so after a reload the fence cannot mount it; present it through the turn-tail fallback
        // (same widgetId) instead of filtering it out as already-mounted.
        if (existing.kind === 'fence' && existing.mountedRevision !== undefined && existing.mountedRevision !== instance.revision
          && instance.placement === 'inline') {
          const mount: RenderMount = {
            widgetId: instance.widgetId,
            kind: 'turnTail',
            placement: instance.placement,
            messageId: instance.messageId,
            turnId: instance.turnId,
          };
          this.state.mounts[instance.widgetId] = mount;
          entries.push({
            kind: 'fallback',
            widgetId: instance.widgetId,
            instance,
            mount,
            reason: 'invalid-token',
          });
          continue;
        }
        entries.push({ kind: 'already-mounted', widgetId: instance.widgetId, instance, mount: existing });
        continue;
      }
      const invalid = this.state.invalidFences.some(attempt =>
        attempt.sessionId === ctx.sessionId
        && attempt.turnId === ctx.turnId
        && (instance.messageId !== null
          ? attempt.messageId === instance.messageId
          : attempt.messageId === null),
      );
      const mount: RenderMount = {
        widgetId: instance.widgetId,
        kind: 'turnTail',
        placement: instance.placement,
        messageId: instance.messageId,
        turnId: instance.turnId,
      };
      this.state.mounts[instance.widgetId] = mount;
      if (instance.placement === 'inline') {
        entries.push({
          kind: 'fallback',
          widgetId: instance.widgetId,
          instance,
          mount,
          reason: invalid ? 'invalid-token' : 'missing-token',
        });
      } else {
        entries.push({ kind: 'mount', widgetId: instance.widgetId, instance, mount });
      }
    }
    return { entries };
  }

  getInstance(widgetId: string): RenderInstance | undefined {
    return this.state.instances.find(instance => instance.widgetId === widgetId);
  }

  /**
   * Point live RenderInstances of an artifact at the newest revision (after a
   * committed edit/restore). Widget ids, placements, mounts and instance keys
   * never change — only the pinned revision the instance renders. With a
   * `sessionId`, only that session's instances are updated.
   */
  repointInstances(artifactId: string, revision: number, options: { readonly sessionId?: string; readonly onlyRevision?: number } = {}): number {
    let changed = 0;
    for (const instance of this.state.instances) {
      if (instance.artifactId !== artifactId) continue;
      if (options.sessionId !== undefined && instance.sessionId !== options.sessionId) continue;
      if (options.onlyRevision !== undefined && instance.revision !== options.onlyRevision) continue;
      if (instance.revision === revision) continue;
      (instance as { revision: number }).revision = revision;
      changed++;
    }
    return changed;
  }

  getMount(widgetId: string): RenderMount | undefined {
    return this.state.mounts[widgetId];
  }

  /** Instances in creation order, optionally filtered. */
  listInstances(filter: { readonly sessionId?: string; readonly turnId?: string } = {}): readonly RenderInstance[] {
    return this.state.instances.filter(instance =>
      (filter.sessionId === undefined || instance.sessionId === filter.sessionId)
      && (filter.turnId === undefined || instance.turnId === filter.turnId),
    );
  }

  /** Number of times a tail/document body token was seen as a hint. */
  hintCount(widgetId: string): number {
    return this.state.hints[widgetId] ?? 0;
  }

  invalidFenceAttempts(): readonly InvalidFenceAttempt[] {
    return [...this.state.invalidFences];
  }

  private allocateWidgetId(): string {
    const used = new Set(this.state.instances.map(instance => instance.widgetId));
    let id: string;
    do {
      id = `wgt_${this.state.nextWidget.toString(36).padStart(4, '0')}`;
      this.state.nextWidget++;
    } while (used.has(id));
    return id;
  }

  private requireInstance(widgetId: string): RenderInstance {
    const instance = this.getInstance(widgetId);
    if (!instance) throw new Error(`missing RenderInstance ${widgetId}`);
    return instance;
  }

  private recordInvalid(ctx: FenceContext, raw: string, reason: InvalidFenceAttempt['reason']): void {
    this.state.invalidFences.push({
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      messageId: ctx.messageId ?? null,
      instanceKey: ctx.instanceKey ?? null,
      raw,
      reason,
    });
  }
}
