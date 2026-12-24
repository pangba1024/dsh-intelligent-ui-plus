/**
 * StateBucket service: three state classes with distinct lifetimes.
 *
 * - `business`: durable Host state (Artifact StateBucket), persisted through
 *   `ArtifactStore` with optimistic concurrency; survives widget dispose/restart.
 * - `view`: RenderInstance-local state; in-memory only, keyed by widgetId,
 *   cleared when the widget instance is disposed; never written to SQLite.
 * - `transient`: client memory only; in-memory, cleared on demand; never persisted.
 *
 * The service owns persistence only; merge/patch rules live in `core/state.ts`.
 */
import type { Artifact, StateBucket } from '../shared/types';
import {
  createStateBucket, normalizeDefaults, patchStateBucket, syncStateBucket,
  type StateClass, type StateResult,
} from '../core/state';
import { ArtifactStore, StoreError } from './store';

export interface EnsureBucketInput {
  readonly stateClass: StateClass;
  readonly artifactId: string;
  readonly scope?: StateBucket['scope'];
  readonly scopeId?: string;
  readonly revisionBase: number;
  readonly stateSchemaVersion?: number;
  readonly defaults?: Readonly<Record<string, unknown>>;
  readonly now?: number;
}

export interface PatchBucketInput {
  readonly stateClass: StateClass;
  readonly artifactId: string;
  readonly scope?: StateBucket['scope'];
  readonly scopeId?: string;
  readonly patch: Readonly<Record<string, unknown>>;
  readonly stateVersion: number;
  readonly revisionBase: number;
  readonly now?: number;
  /** Defaults used only if the bucket does not exist yet (business/view/transient). */
  readonly defaults?: Readonly<Record<string, unknown>>;
}

function bucketKey(artifactId: string, scope: StateBucket['scope'], scopeId: string): string {
  return `${artifactId}|${scope}|${scopeId}`;
}

function scopeOf(input: { scope?: StateBucket['scope']; artifactId: string; scopeId?: string }): { scope: StateBucket['scope']; scopeId: string } {
  const scope = input.scope ?? 'artifact';
  const scopeId = input.scopeId ?? (scope === 'artifact' ? input.artifactId : '');
  return { scope, scopeId };
}

export class StateBucketStore {
  private readonly store: ArtifactStore;
  private readonly now: () => number;
  private readonly view = new Map<string, StateBucket>();
  private readonly transient = new Map<string, StateBucket>();

  constructor(store: ArtifactStore, options: { readonly now?: () => number } = {}) {
    this.store = store;
    this.now = options.now ?? Date.now;
  }

  /** Load (or create and persist) the business bucket for an artifact revision. */
  ensureBusinessBucket(artifact: Pick<Artifact, 'id' | 'headRevision'>, input: {
    readonly revision?: number;
    readonly stateSchemaVersion?: number;
    readonly defaults?: Readonly<Record<string, unknown>>;
    readonly scope?: StateBucket['scope'];
    readonly scopeId?: string;
    readonly now?: number;
  } = {}): StateResult<StateBucket> {
    const scope = input.scope ?? 'artifact';
    const scopeId = input.scopeId ?? artifact.id;
    const revision = input.revision ?? artifact.headRevision;
    const now = input.now ?? this.now();
    const schemaVersion = input.stateSchemaVersion ?? 1;
    const existing = this.store.getStateBucket(artifact.id, scope, scopeId);
    if (!existing) {
      const bucket = createStateBucket({
        artifactId: artifact.id, scope, scopeId, stateSchemaVersion: schemaVersion,
        revisionBase: revision, defaults: input.defaults, now,
      });
      try {
        this.store.saveStateBucket(bucket, null);
      } catch (error) {
        if (error instanceof StoreError && error.code === 'STATE_CONFLICT') {
          const raced = this.store.getStateBucket(artifact.id, scope, scopeId);
          if (raced) return { ok: true, bucket: raced };
        }
        throw error;
      }
      return { ok: true, bucket };
    }
    const synced = syncStateBucket(existing, {
      revision,
      stateSchemaVersion: schemaVersion,
      defaults: input.defaults,
      now,
    });
    if (!synced.ok) return synced;
    if (synced.bucket !== existing) {
      try {
        this.store.saveStateBucket(synced.bucket, existing.stateVersion);
      } catch (error) {
        if (error instanceof StoreError && error.code === 'STATE_CONFLICT') {
          const current = this.store.getStateBucket(artifact.id, scope, scopeId) ?? existing;
          return {
            ok: false,
            error: {
              code: 'STATE_CONFLICT',
              message: 'state changed while synchronizing with the new revision',
              currentStateVersion: current.stateVersion,
              currentRevisionBase: current.revisionBase,
            },
          };
        }
        throw error;
      }
    }
    return synced;
  }

  /** Read one bucket without creating it. */
  getBucket(stateClass: StateClass, artifactId: string, scope: StateBucket['scope'] = 'artifact', scopeId?: string): StateBucket | undefined {
    const resolved = scopeOf({ scope, artifactId, scopeId });
    if (stateClass === 'business') return this.store.getStateBucket(artifactId, resolved.scope, resolved.scopeId);
    const map = stateClass === 'view' ? this.view : this.transient;
    const key = bucketKey(artifactId, resolved.scope, resolved.scopeId);
    const bucket = map.get(key);
    return bucket ? cloneBucket(bucket) : undefined;
  }

  /** Create (or return the existing) in-memory bucket for view/transient state. */
  ensureMemoryBucket(input: EnsureBucketInput): StateResult<StateBucket> {
    if (input.stateClass === 'business') {
      throw new Error('ensureMemoryBucket only handles view/transient state');
    }
    const resolved = scopeOf(input);
    if (resolved.scope === 'instance' && resolved.scopeId.length === 0) {
      return { ok: false, error: { code: 'INVALID_INPUT', path: 'scopeId', message: 'instance state requires a widgetId scopeId' } };
    }
    const map = input.stateClass === 'view' ? this.view : this.transient;
    const key = bucketKey(input.artifactId, resolved.scope, resolved.scopeId);
    const existing = map.get(key);
    if (existing) return { ok: true, bucket: cloneBucket(existing) };
    const bucket = createStateBucket({
      artifactId: input.artifactId,
      scope: resolved.scope,
      scopeId: resolved.scopeId,
      stateSchemaVersion: input.stateSchemaVersion ?? 1,
      revisionBase: input.revisionBase,
      defaults: input.defaults,
      now: input.now ?? this.now(),
    });
    map.set(key, bucket);
    return { ok: true, bucket: cloneBucket(bucket) };
  }

  /** Patch any bucket class with optimistic concurrency; no last-write-wins. */
  patchBucket(input: PatchBucketInput): StateResult<StateBucket> {
    const resolved = scopeOf(input);
    if (input.stateClass === 'business') {
      const existing = this.store.getStateBucket(input.artifactId, resolved.scope, resolved.scopeId);
      let bucket = existing;
      if (!bucket) {
        if (!this.store.getArtifact(input.artifactId)) {
          return { ok: false, error: { code: 'ARTIFACT_NOT_FOUND', message: `artifact ${input.artifactId} not found` } };
        }
        const defaults = normalizeDefaults(input.defaults);
        bucket = createStateBucket({
          artifactId: input.artifactId,
          scope: resolved.scope,
          scopeId: resolved.scopeId,
          revisionBase: input.revisionBase,
          defaults,
          now: input.now ?? this.now(),
        });
      }
      const patched = patchStateBucket(bucket, input.patch, {
        stateVersion: input.stateVersion,
        revisionBase: input.revisionBase,
        now: input.now ?? this.now(),
      });
      if (!patched.ok) return patched;
      try {
        this.store.saveStateBucket(patched.bucket, existing ? existing.stateVersion : null);
      } catch (error) {
        if (error instanceof StoreError && error.code === 'STATE_CONFLICT') {
          const current = this.store.getStateBucket(input.artifactId, resolved.scope, resolved.scopeId);
          return {
            ok: false,
            error: {
              code: 'STATE_CONFLICT',
              message: 'stateVersion changed concurrently',
              ...(current ? { currentStateVersion: current.stateVersion, currentRevisionBase: current.revisionBase } : {}),
            },
          };
        }
        throw error;
      }
      return patched;
    }

    const map = input.stateClass === 'view' ? this.view : this.transient;
    const key = bucketKey(input.artifactId, resolved.scope, resolved.scopeId);
    let bucket = map.get(key);
    if (!bucket) {
      bucket = createStateBucket({
        artifactId: input.artifactId,
        scope: resolved.scope,
        scopeId: resolved.scopeId,
        revisionBase: input.revisionBase,
        defaults: input.defaults,
        now: input.now ?? this.now(),
      });
    }
    const patched = patchStateBucket(bucket, input.patch, {
      stateVersion: input.stateVersion,
      revisionBase: input.revisionBase,
      now: input.now ?? this.now(),
    });
    if (!patched.ok) return patched;
    map.set(key, patched.bucket);
    return { ok: true, bucket: cloneBucket(patched.bucket) };
  }

  /**
   * Synchronize existing business buckets for an artifact to a new revision
   * (only fills missing defaults; user values are preserved). Used when a new
   * revision is committed or on render refresh.
   */
  syncArtifactBuckets(artifact: Pick<Artifact, 'id' | 'headRevision'>, input: {
    readonly defaults?: Readonly<Record<string, unknown>>;
    readonly stateSchemaVersion?: number;
    readonly scopeId?: string;
    readonly now?: number;
  } = {}): StateResult<StateBucket> {
    return this.ensureBusinessBucket(artifact, {
      ...input,
      scope: 'artifact',
      scopeId: input.scopeId ?? artifact.id,
    });
  }

  /** Dispose a RenderInstance: clears its view and transient buckets; business state survives. */
  disposeInstance(widgetId: string): number {
    if (widgetId.length === 0) return 0;
    let removed = 0;
    for (const map of [this.view, this.transient]) {
      for (const [key, bucket] of map) {
        if (bucket.scope === 'instance' && bucket.scopeId === widgetId) {
          map.delete(key);
          removed++;
        }
      }
    }
    return removed;
  }

  /** Clear all transient buckets (client memory only, e.g. on session close). */
  clearTransient(): void {
    this.transient.clear();
  }

  /** Diagnostics: counts by class. */
  counts(): { business: number; view: number; transient: number } {
    // Business count comes from SQLite; callers rarely need it, so this helper
    // reports in-memory view/transient plus a cheap artifact-revision count for
    // tests that check no view/transient state leaked into SQLite.
    return {
      business: this.store.stateBucketCount(),
      view: this.view.size,
      transient: this.transient.size,
    };
  }
}

function cloneBucket(bucket: StateBucket): StateBucket {
  return { ...bucket, value: JSON.parse(JSON.stringify(bucket.value)) as Record<string, unknown> };
}
