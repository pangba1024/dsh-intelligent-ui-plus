/**
 * StateBucket rules shared by Host storage and the client: three state classes
 * (business / view / transient), defaults from `$var` declarations, patch
 * validation and optimistic concurrency (`stateVersion` + `revisionBase`).
 *
 * Pure: no React, DOM, storage or singletons. Writes never use
 * last-write-wins: a stale `stateVersion` or `revisionBase` returns
 * `STATE_CONFLICT` and leaves the bucket unchanged.
 */
import { LIMITS } from './limits';
import type { StateBucket } from '../shared/types';
import type { ErrorCode } from '../shared/errors';

export type StateClass = 'business' | 'view' | 'transient';
export const STATE_CLASSES: readonly StateClass[] = Object.freeze(['business', 'view', 'transient']);

export type StateScope = StateBucket['scope'];

export interface StateError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly path?: string;
  readonly currentStateVersion?: number;
  readonly currentRevisionBase?: number;
}

export type StateResult<T> =
  | { readonly ok: true; readonly bucket: T }
  | { readonly ok: false; readonly error: StateError };

export interface StatePatchOptions {
  /** Client's observed bucket version; a mismatch returns STATE_CONFLICT. */
  readonly stateVersion: number;
  /** Artifact revision the client's bucket was based on; a mismatch returns STATE_CONFLICT. */
  readonly revisionBase: number;
  readonly now?: number;
}

const STATE_KEY_PATTERN = /^\$?[A-Za-z_][A-Za-z0-9_]*$/;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/** Canonical state variable name: `$name`. */
export function normalizeStateKey(key: string): string | null {
  if (typeof key !== 'string' || key.length === 0 || key.length > 64) return null;
  if (!STATE_KEY_PATTERN.test(key)) return null;
  const bare = key.startsWith('$') ? key.slice(1) : key;
  if (UNSAFE_KEYS.has(bare) || bare === '__proto__' || bare === 'prototype' || bare === 'constructor') return null;
  return `$${bare}`;
}

/** Canonical artifact-scope bucket id (one business bucket per Artifact). */
export function artifactScopeId(artifactId: string): string {
  return artifactId;
}

/** Canonical instance-scope bucket id (view state keyed by widgetId). */
export function instanceScopeId(scopeId: string): string {
  return scopeId;
}

export interface ValidateStateOptions {
  readonly maxBytes?: number;
  readonly maxDepth?: number;
  readonly maxArray?: number;
}

/** Check a JSON state bag against state limits; returns canonical clone or error. */
export function validateStateValue(
  value: unknown,
  options: ValidateStateOptions = {},
): { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly error: StateError } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: { code: 'INVALID_INPUT', path: 'state', message: 'state value must be an object' } };
  }
  const maxBytes = options.maxBytes ?? LIMITS.maxStateBytes;
  const maxDepth = options.maxDepth ?? LIMITS.maxStateDepth;
  const maxArray = options.maxArray ?? LIMITS.maxStateArray;
  let problem: StateError | null = null;
  const check = (input: unknown, depth: number, path: string): unknown => {
    if (problem) return null;
    if (depth > maxDepth) {
      problem = { code: 'LIMIT_EXCEEDED', path, message: `state nesting exceeds ${maxDepth} levels` };
      return null;
    }
    if (input === null || typeof input === 'string' || typeof input === 'boolean') return input;
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) {
        problem = { code: 'INVALID_INPUT', path, message: 'state numbers must be finite' };
        return null;
      }
      return input;
    }
    if (Array.isArray(input)) {
      if (input.length > maxArray) {
        problem = { code: 'LIMIT_EXCEEDED', path, message: `state array exceeds ${maxArray} items` };
        return null;
      }
      return input.map((item, index) => check(item, depth + 1, `${path}[${index}]`));
    }
    if (typeof input === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(input as Record<string, unknown>)) {
        if (UNSAFE_KEYS.has(key)) {
          problem = { code: 'INVALID_INPUT', path: `${path}.${key}`, message: `state key "${key}" is not allowed` };
          return null;
        }
        if (item === undefined) continue;
        if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint') {
          problem = { code: 'INVALID_INPUT', path: `${path}.${key}`, message: 'state values must be JSON data' };
          return null;
        }
        Object.defineProperty(out, key, {
          value: check(item, depth + 1, `${path}.${key}`), enumerable: true, configurable: true, writable: true,
        });
      }
      return out;
    }
    problem = { code: 'INVALID_INPUT', path, message: 'state values must be JSON data' };
    return null;
  };
  const canonical = check(value, 0, 'state') as Record<string, unknown>;
  if (problem) return { ok: false, error: problem };
  const bytes = new TextEncoder().encode(JSON.stringify(canonical)).length;
  if (bytes > maxBytes) {
    return { ok: false, error: { code: 'LIMIT_EXCEEDED', path: 'state', message: `state is ${bytes} bytes (max ${maxBytes})` } };
  }
  return { ok: true, value: canonical };
}

/** Canonicalize a program's declared `$var` defaults (fill missing `$` prefix, validate literal values). */
export function normalizeDefaults(defaults: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!defaults) return out;
  for (const [rawKey, value] of Object.entries(defaults)) {
    const key = normalizeStateKey(rawKey);
    if (!key) continue;
    const checked = validateStateValue({ [key]: value });
    if (!checked.ok) continue;
    Object.defineProperty(out, key, {
      value: checked.value[key], enumerable: true, configurable: true, writable: true,
    });
  }
  return out;
}

export interface CreateStateBucketInput {
  readonly artifactId: string;
  readonly scope: StateScope;
  readonly scopeId: string;
  readonly stateSchemaVersion?: number;
  readonly revisionBase: number;
  readonly defaults?: Readonly<Record<string, unknown>>;
  readonly now?: number;
  readonly initial?: Readonly<Record<string, unknown>>;
}

export function createStateBucket(input: CreateStateBucketInput): StateBucket {
  const defaults = normalizeDefaults(input.defaults);
  const initial = input.initial ? normalizeDefaults(input.initial) : {};
  return {
    schemaVersion: 1,
    artifactId: input.artifactId,
    scope: input.scope,
    scopeId: input.scopeId,
    stateSchemaVersion: input.stateSchemaVersion ?? 1,
    revisionBase: Math.max(1, Math.trunc(input.revisionBase)),
    stateVersion: 1,
    updatedAt: input.now ?? Date.now(),
    value: { ...defaults, ...initial },
  };
}

/**
 * Synchronize a bucket with a new artifact revision. State schema must match;
 * defaults only fill keys missing from the existing value so a streaming or
 * new-revision refresh never overwrites user input.
 */
export function syncStateBucket(
  bucket: StateBucket,
  input: {
    readonly revision: number;
    readonly stateSchemaVersion?: number;
    readonly defaults?: Readonly<Record<string, unknown>>;
    readonly now?: number;
  },
): StateResult<StateBucket> {
  const schemaVersion = input.stateSchemaVersion ?? bucket.stateSchemaVersion;
  if (schemaVersion !== bucket.stateSchemaVersion) {
    return {
      ok: false,
      error: {
        code: 'STATE_MIGRATION_INVALID',
        message: `state schema version ${bucket.stateSchemaVersion} -> ${schemaVersion} requires an explicit migration`,
        currentStateVersion: bucket.stateVersion,
        currentRevisionBase: bucket.revisionBase,
      },
    };
  }
  const defaults = normalizeDefaults(input.defaults);
  const value: Record<string, unknown> = { ...bucket.value };
  let changed = false;
  for (const [key, fallback] of Object.entries(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      value[key] = fallback;
      changed = true;
    }
  }
  const revision = Math.max(1, Math.trunc(input.revision));
  if (!changed && bucket.revisionBase === revision) return { ok: true, bucket };
  const checked = validateStateValue(value);
  if (!checked.ok) return checked;
  return {
    ok: true,
    bucket: {
      ...bucket,
      value: checked.value,
      revisionBase: revision,
      updatedAt: input.now ?? Date.now(),
    },
  };
}

/** Merge a partial patch without overwriting unrelated keys. */
export function patchStateBucket(
  bucket: StateBucket,
  patch: Readonly<Record<string, unknown>>,
  options: StatePatchOptions,
): StateResult<StateBucket> {
  if (!Number.isInteger(options.stateVersion) || options.stateVersion !== bucket.stateVersion) {
    return {
      ok: false,
      error: {
        code: 'STATE_CONFLICT',
        message: `stateVersion mismatch: expected ${bucket.stateVersion}, got ${String(options.stateVersion)}`,
        currentStateVersion: bucket.stateVersion,
        currentRevisionBase: bucket.revisionBase,
      },
    };
  }
  if (!Number.isInteger(options.revisionBase) || options.revisionBase !== bucket.revisionBase) {
    return {
      ok: false,
      error: {
        code: 'STATE_CONFLICT',
        message: `revisionBase mismatch: bucket is at revision ${bucket.revisionBase}, got ${String(options.revisionBase)}`,
        currentStateVersion: bucket.stateVersion,
        currentRevisionBase: bucket.revisionBase,
      },
    };
  }
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: { code: 'INVALID_INPUT', path: 'state', message: 'state patch must be an object' } };
  }
  const normalizedPatch: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(patch)) {
    const key = normalizeStateKey(rawKey);
    if (!key) {
      return { ok: false, error: { code: 'INVALID_INPUT', path: `state.${rawKey}`, message: `invalid state key "${rawKey}"` } };
    }
    if (value !== undefined) normalizedPatch[key] = value;
  }
  const merged: Record<string, unknown> = { ...bucket.value };
  for (const [key, value] of Object.entries(normalizedPatch)) merged[key] = value;
  const checked = validateStateValue(merged);
  if (!checked.ok) return checked;
  return {
    ok: true,
    bucket: {
      ...bucket,
      value: checked.value,
      stateVersion: bucket.stateVersion + 1,
      updatedAt: options.now ?? Date.now(),
    },
  };
}

/** Fill only missing keys from defaults (never overwrites existing input). */
export function mergeMissingDefaults(
  value: Readonly<Record<string, unknown>>,
  defaults: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...value };
  const normalized = normalizeDefaults(defaults);
  for (const [key, fallback] of Object.entries(normalized)) {
    if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = fallback;
  }
  return out;
}

/** Validate an optional state class query value. */
export function isStateClass(value: unknown): value is StateClass {
  return value === 'business' || value === 'view' || value === 'transient';
}
