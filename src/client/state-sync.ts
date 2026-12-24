/**
 * Client-side optimistic state synchronization for business StateBuckets.
 *
 * - Local edits apply immediately and are never overwritten by an in-flight
 *   response for a field the user touched again.
 * - Patches are serialized (one request in flight) and carry `stateVersion`
 *   and `revisionBase`; the client never does last-write-wins.
 * - `STATE_CONFLICT` / `REVISION_CONFLICT` stop automatic retries and surface
 *   an explicit user choice (`retry` or `discard`).
 * - View and transient buckets stay in component/client memory and never pass
 *   through this transport.
 */
import type { StateBucket } from '../shared/types';
import type { StatePatchRequest, StateResponse } from '../shared/wire';

export type StateSyncStatus = 'idle' | 'syncing' | 'conflict' | 'error';

export interface StateSyncTransport {
  patch(request: StatePatchRequest): Promise<StateResponse>;
}

export interface StateSyncOptions {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly widgetId: string;
  /** Defaults merged with the persisted business bucket. */
  readonly initialState?: Readonly<Record<string, unknown>>;
  readonly initialBusiness?: StateBucket | null;
  readonly transport?: StateSyncTransport;
  readonly now?: () => number;
  readonly onStatusChange?: (status: StateSyncStatus) => void;
}

export interface StateSyncSnapshot {
  readonly values: Readonly<Record<string, unknown>>;
  readonly stateVersion: number;
  readonly revisionBase: number;
  readonly status: StateSyncStatus;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly pendingKeys: readonly string[];
}

export function normalizeStateKey(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) return '$';
  return trimmed.startsWith('$') ? trimmed : `$${trimmed}`;
}

function normalizeRecord(input: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!input) return out;
  for (const [key, value] of Object.entries(input)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
    out[normalizeStateKey(key)] = value;
  }
  return out;
}

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

export class StateSync {
  private values: Record<string, unknown>;
  private server: Record<string, unknown>;
  private dirty = new Map<string, unknown>();
  private inFlight: { keys: Set<string>; values: Record<string, unknown> } | null = null;
  private conflictPatch: Record<string, unknown> | null = null;
  private stateVersion: number;
  private revisionBase: number;
  private status: StateSyncStatus = 'idle';
  private lastError: { code: string; message: string } | null = null;
  private listeners = new Set<() => void>();
  private disposed = false;

  constructor(private readonly options: StateSyncOptions) {
    const defaults = normalizeRecord(options.initialState);
    const bucket = options.initialBusiness;
    this.server = bucket ? { ...defaults, ...normalizeRecord(bucket.value) } : defaults;
    this.values = cloneValue(this.server);
    this.stateVersion = bucket?.stateVersion ?? 0;
    this.revisionBase = bucket?.revisionBase ?? 0;
  }

  get snapshot(): StateSyncSnapshot {
    return {
      values: this.values,
      stateVersion: this.stateVersion,
      revisionBase: this.revisionBase,
      status: this.status,
      error: this.lastError,
      pendingKeys: [...new Set([...this.dirty.keys(), ...(this.conflictPatch ? Object.keys(this.conflictPatch) : []), ...(this.inFlight ? [...this.inFlight.keys] : [])])],
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Read the current effective value of a state variable. */
  get(name: string): unknown {
    return this.values[normalizeStateKey(name)];
  }

  /** Apply a local edit and schedule a serialized business-state patch. */
  set(name: string, value: unknown): void {
    if (this.disposed) return;
    const key = normalizeStateKey(name);
    const next = cloneValue(value);
    this.values = { ...this.values, [key]: next };
    if (this.conflictPatch) {
      // A conflicting patch is still pending user resolution; fold new edits
      // into it so nothing is lost.
      this.conflictPatch[key] = next;
    } else {
      this.dirty.set(key, next);
    }
    this.emit();
    if (this.status !== 'conflict') void this.flush();
  }

  /** Merge a newer server bucket without overwriting locally pending edits. */
  applyServerBucket(bucket: StateBucket): void {
    this.stateVersion = Math.max(this.stateVersion, bucket.stateVersion);
    this.revisionBase = bucket.revisionBase;
    const incoming = normalizeRecord(bucket.value);
    this.server = { ...this.server, ...incoming };
    const protectedKeys = new Set<string>([
      ...this.dirty.keys(),
      ...(this.inFlight ? this.inFlight.keys : []),
      ...(this.conflictPatch ? Object.keys(this.conflictPatch) : []),
    ]);
    const next = { ...this.server };
    for (const key of protectedKeys) next[key] = this.values[key];
    this.values = next;
    this.emit();
  }

  /** Resolve a `STATE_CONFLICT` / `REVISION_CONFLICT` explicitly. */
  resolveConflict(choice: 'retry' | 'discard'): void {
    if (!this.conflictPatch) return;
    if (choice === 'retry') {
      for (const [key, value] of Object.entries(this.conflictPatch)) {
        if (!this.dirty.has(key)) this.dirty.set(key, value);
      }
      this.conflictPatch = null;
      this.status = 'idle';
      this.lastError = null;
      this.emit();
      void this.flush();
      return;
    }
    // Discard pending edits from the conflict and adopt confirmed server values
    // for fields with no newer local edits.
    const newerDirty = new Map(this.dirty);
    this.dirty.clear();
    const next = { ...this.server };
    for (const [key, value] of newerDirty) {
      next[key] = value;
      this.dirty.set(key, value);
    }
    this.values = next;
    this.conflictPatch = null;
    this.status = 'idle';
    this.lastError = null;
    this.emit();
    void this.flush();
  }

  /** Retry after a non-conflict failure (network/stale target). */
  retry(): void {
    if (this.status === 'conflict') {
      this.resolveConflict('retry');
      return;
    }
    if (this.status === 'error') {
      this.status = 'idle';
      this.lastError = null;
      this.emit();
      void this.flush();
    }
  }

  /** Flush pending edits now (tests and page hide). Resolves when idle. */
  async flush(): Promise<void> {
    if (this.disposed || this.status === 'conflict' || this.status === 'error' || this.inFlight) return;
    if (this.dirty.size === 0) return;
    if (!this.options.transport) {
      // Local-only mode: edits are already applied.
      for (const [key, value] of this.dirty) this.server[key] = value;
      this.dirty.clear();
      this.emit();
      return;
    }
    const patch: Record<string, unknown> = {};
    for (const [key, value] of this.dirty) patch[key] = cloneValue(value);
    const keys = new Set(Object.keys(patch));
    this.dirty.clear();
    this.inFlight = { keys, values: patch };
    this.status = 'syncing';
    this.lastError = null;
    this.emit();
    let response: StateResponse;
    try {
      response = await this.options.transport.patch({
        sessionId: this.options.sessionId,
        artifactId: this.options.artifactId,
        widgetId: this.options.widgetId,
        stateClass: 'business',
        patch,
        stateVersion: this.stateVersion,
        revisionBase: this.revisionBase,
      });
    } catch (error) {
      this.inFlight = null;
      this.restoreDirty(patch);
      this.status = 'error';
      this.lastError = { code: 'STORAGE_ERROR', message: error instanceof Error ? error.message : String(error) };
      this.emit();
      return;
    }
    const sent = this.inFlight;
    this.inFlight = null;
    if (response.ok) {
      const bucket = response.bucket;
      this.stateVersion = Math.max(this.stateVersion, bucket.stateVersion);
      this.revisionBase = bucket.revisionBase;
      const confirmed = normalizeRecord(bucket.value);
      this.server = { ...this.server, ...confirmed };
      // Only adopt confirmed values for keys the user has not edited again.
      const next = { ...this.values };
      for (const [key, value] of Object.entries(confirmed)) {
        if (this.dirty.has(key)) continue;
        if (sent && sent.keys.has(key) && this.values[key] !== sent.values[key]) continue;
        next[key] = value;
      }
      this.values = next;
      this.status = 'idle';
      this.lastError = null;
      this.emit();
      if (this.dirty.size > 0) await this.flush();
      return;
    }
    const error = response.error;
    if (error.currentStateVersion !== undefined) this.stateVersion = Math.max(this.stateVersion, error.currentStateVersion);
    if (error.currentRevisionBase !== undefined) this.revisionBase = error.currentRevisionBase;
    if (error.code === 'STATE_CONFLICT' || error.code === 'REVISION_CONFLICT') {
      const merged: Record<string, unknown> = { ...(this.conflictPatch ?? {}) };
      for (const [key, value] of Object.entries(patch)) {
        // Keep the newest local value if the user edited while in flight.
        merged[key] = this.dirty.has(key) ? this.dirty.get(key) : value;
      }
      for (const key of this.dirty.keys()) merged[key] = this.dirty.get(key);
      this.dirty.clear();
      this.conflictPatch = merged;
      this.status = 'conflict';
      this.lastError = { code: error.code, message: error.message };
      this.emit();
      return;
    }
    this.restoreDirty(patch);
    this.status = 'error';
    this.lastError = { code: error.code, message: error.message };
    this.emit();
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private restoreDirty(patch: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(patch)) {
      if (!this.dirty.has(key)) this.dirty.set(key, value);
    }
  }

  private emit(): void {
    this.options.onStatusChange?.(this.status);
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Listener failures must not break state synchronization.
      }
    }
  }
}
