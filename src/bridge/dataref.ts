/**
 * Minimal read-only DataRef registry (design §5.8 / §7.5, D28).
 *
 * A DataRef exposes a Host-selected tool result to `@Data("tool:<callId>")`
 * without copying rows into the DSL. Security rules:
 * - only results of Host-allowlisted tools may be registered;
 * - each ref is bound to the owning session at registration;
 * - the first artifact that resolves the ref binds it to that artifact;
 *   any other session/artifact is denied;
 * - `_meta` keys and credential-like fields are stripped recursively;
 * - row/column/byte limits apply; expired refs are refused with TARGET_STALE;
 * - values are read-only (frozen clones); callers never mutate the registry.
 *
 * Layer: bridge. No parsing/validation; in-memory for M1 (the minimal subset).
 */
import { canonicalJson, digestOf } from '../core/canonical';
import { LIMITS } from '../core/limits';
import type { ErrorCode } from '../shared/errors';

export const DATAREF_ID_PATTERN = /^tool:[A-Za-z0-9_.:-]{1,120}$/;
export const DEFAULT_DATAREF_TTL_MS = 30 * 60 * 1000;
export const MAX_DATAREF_COLUMNS = LIMITS.maxColumns;

const CREDENTIAL_KEY = /^(?:authorization|cookie|set-cookie|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|private[_-]?key|client[_-]?secret|credentials?|session[_-]?id|_.*meta.*)$/i;

export interface DataRefError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly path?: string;
}

export interface DataRefRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly sourceToolCallId: string;
  readonly sourceToolName: string;
  /** Bound on first reference; null until an artifact resolves it. */
  artifactId: string | null;
  readonly columns: readonly string[];
  readonly rows: readonly Record<string, unknown>[];
  readonly schema: { readonly columns: readonly string[]; readonly rowCount: number };
  readonly access: 'read-only';
  readonly bytes: number;
  readonly maxBytes: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly digest: string;
  readonly strippedKeys: readonly string[];
}

export interface RegisterDataRefInput {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly output: unknown;
  readonly now?: number;
}

export interface ResolveDataRefInput {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly now?: number;
}

export type DataRefResult<T> =
  | { readonly ok: true; readonly ref: T }
  | { readonly ok: false; readonly error: DataRefError };

export interface DataRefRegistryOptions {
  /** Host allowlist of tool names whose outputs may become DataRefs. Empty = deny all. */
  readonly allowedTools?: readonly string[];
  readonly ttlMs?: number;
  readonly maxRows?: number;
  readonly maxBytes?: number;
  readonly maxColumns?: number;
  readonly now?: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Recursively strip `_meta` and credential-like keys; records what was removed (keys only). */
function sanitize(value: unknown, stripped: Set<string>): unknown {
  if (Array.isArray(value)) return value.map(item => sanitize(item, stripped));
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') {
      stripped.add(key);
      continue;
    }
    if (key === '_meta' || CREDENTIAL_KEY.test(key)) {
      stripped.add(key);
      continue;
    }
    const clean = sanitize(item, stripped);
    if (clean === undefined) continue;
    Object.defineProperty(out, key, { value: clean, enumerable: true, configurable: true, writable: true });
  }
  return out;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
  }
  return value;
}

function extractTable(output: unknown): { rows: unknown[]; columns?: string[] } | DataRefError {
  if (Array.isArray(output)) return { rows: output };
  if (isPlainRecord(output)) {
    if (Array.isArray(output.rows)) {
      const columns = Array.isArray(output.columns) ? output.columns.filter((c): c is string => typeof c === 'string') : undefined;
      return { rows: output.rows, columns };
    }
    // A single JSON object becomes a one-row table.
    return { rows: [output] };
  }
  return { code: 'INVALID_INPUT', message: 'tool output must be an array or object to become a DataRef' };
}

function isDataRefError(value: unknown): value is DataRefError {
  return isPlainRecord(value) && typeof value.code === 'string' && typeof value.message === 'string';
}

function cloneRows(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map(row => ({ ...row }));
}

export class DataRefRegistry {
  private readonly refs = new Map<string, DataRefRecord>();
  private readonly allowed: ReadonlySet<string>;
  private readonly ttlMs: number;
  private readonly maxRows: number;
  private readonly maxBytes: number;
  private readonly maxColumns: number;
  private readonly now: () => number;

  constructor(options: DataRefRegistryOptions = {}) {
    this.allowed = new Set(options.allowedTools ?? []);
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_DATAREF_TTL_MS);
    this.maxRows = options.maxRows ?? LIMITS.maxDataRefRows;
    this.maxBytes = options.maxBytes ?? LIMITS.maxDataRefBytes;
    this.maxColumns = Math.min(options.maxColumns ?? MAX_DATAREF_COLUMNS, MAX_DATAREF_COLUMNS);
    this.now = options.now ?? Date.now;
  }

  /** Register one tool result as a read-only DataRef (`tool:<toolCallId>`). */
  register(input: RegisterDataRefInput): DataRefResult<DataRefRecord> {
    if (typeof input.toolName !== 'string' || !this.allowed.has(input.toolName)) {
      return { ok: false, error: { code: 'DENIED', message: `tool "${String(input.toolName)}" is not allowed to register DataRefs` } };
    }
    if (typeof input.sessionId !== 'string' || input.sessionId.length === 0) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'sessionId is required' } };
    }
    if (typeof input.toolCallId !== 'string' || input.toolCallId.length === 0) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'toolCallId is required' } };
    }
    const id = `tool:${input.toolCallId}`;
    if (!DATAREF_ID_PATTERN.test(id)) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: `invalid DataRef id "${id}"` } };
    }
    const extracted = extractTable(input.output);
    if (isDataRefError(extracted)) return { ok: false, error: extracted };
    if (extracted.rows.length > this.maxRows) {
      return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: `DataRef has ${extracted.rows.length} rows (max ${this.maxRows})` } };
    }
    const stripped = new Set<string>();
    const cleanRows: Record<string, unknown>[] = [];
    for (let index = 0; index < extracted.rows.length; index++) {
      const item = sanitize(extracted.rows[index], stripped);
      if (!isPlainRecord(item)) {
        // Primitive rows are wrapped so Table/Chart always receive objects.
        cleanRows.push({ value: item as never });
      } else {
        cleanRows.push(item);
      }
    }
    const columnSet: string[] = [];
    const seen = new Set<string>();
    for (const column of extracted.columns ?? []) {
      if (seen.has(column) || CREDENTIAL_KEY.test(column)) continue;
      seen.add(column);
      columnSet.push(column);
    }
    for (const row of cleanRows) {
      for (const key of Object.keys(row)) {
        if (seen.has(key)) continue;
        seen.add(key);
        columnSet.push(key);
      }
    }
    if (columnSet.length === 0 && cleanRows.length > 0) columnSet.push(...Object.keys(cleanRows[0]!));
    if (columnSet.length > this.maxColumns) {
      return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: `DataRef has ${columnSet.length} columns (max ${this.maxColumns})` } };
    }
    // Project rows to sanitized columns only (drops stripped keys entirely).
    const projected = cleanRows.map((row) => {
      const out: Record<string, unknown> = {};
      for (const column of columnSet) {
        if (Object.prototype.hasOwnProperty.call(row, column)) out[column] = row[column];
      }
      return out;
    });
    const bytes = Buffer.byteLength(JSON.stringify(projected), 'utf8');
    if (bytes > this.maxBytes) {
      return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: `DataRef is ${bytes} bytes (max ${this.maxBytes})` } };
    }
    const digest = digestOf({
      columns: [...columnSet],
      rows: projected,
    });
    const existing = this.refs.get(id);
    if (existing) {
      if (existing.sessionId !== input.sessionId) {
        return { ok: false, error: { code: 'DENIED', message: 'DataRef id belongs to another session' } };
      }
      if (existing.digest === digest && existing.sourceToolName === input.toolName) {
        return { ok: true, ref: existing };
      }
      return { ok: false, error: { code: 'REQUEST_CONFLICT', message: `DataRef ${id} was already registered with different data` } };
    }
    const now = input.now ?? this.now();
    const frozenColumns = Object.freeze([...columnSet]);
    const frozenRows = Object.freeze(projected.map(row => deepFreeze(row))) as unknown as readonly Record<string, unknown>[];
    const record: DataRefRecord = deepFreeze({
      id,
      sessionId: input.sessionId,
      sourceToolCallId: input.toolCallId,
      sourceToolName: input.toolName,
      artifactId: null,
      columns: frozenColumns,
      rows: frozenRows,
      schema: { columns: frozenColumns, rowCount: frozenRows.length },
      access: 'read-only' as const,
      bytes,
      maxBytes: this.maxBytes,
      createdAt: now,
      expiresAt: now + this.ttlMs,
      digest,
      strippedKeys: Object.freeze([...stripped].sort()),
    });
    // Binding fields are updated through replacement records, so freeze only data views here.
    const mutable: DataRefRecord = { ...record };
    this.refs.set(id, mutable);
    return { ok: true, ref: mutable };
  }

  /** Resolve one DataRef for an artifact; binds it on first reference. */
  resolve(id: string, input: ResolveDataRefInput): DataRefResult<DataRefRecord> {
    if (typeof id !== 'string' || !DATAREF_ID_PATTERN.test(id)) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'invalid DataRef id' } };
    }
    if (typeof input.sessionId !== 'string' || input.sessionId.length === 0) {
      return { ok: false, error: { code: 'DENIED', message: 'sessionId is required to resolve a DataRef' } };
    }
    const record = this.refs.get(id);
    if (!record) {
      return { ok: false, error: { code: 'DENIED', message: `DataRef ${id} is not registered` } };
    }
    if (record.sessionId !== input.sessionId) {
      return { ok: false, error: { code: 'DENIED', message: `DataRef ${id} belongs to another session` } };
    }
    const now = input.now ?? this.now();
    if (now >= record.expiresAt) {
      this.refs.delete(id);
      return { ok: false, error: { code: 'TARGET_STALE', message: `DataRef ${id} has expired` } };
    }
    if (typeof input.artifactId !== 'string' || input.artifactId.length === 0) {
      return { ok: false, error: { code: 'DENIED', message: 'artifactId is required to resolve a DataRef' } };
    }
    if (record.artifactId === null) {
      record.artifactId = input.artifactId;
    } else if (record.artifactId !== input.artifactId) {
      return { ok: false, error: { code: 'DENIED', message: `DataRef ${id} is bound to another artifact` } };
    }
    return { ok: true, ref: record };
  }

  /** Ids that may be referenced by programs in this session (unexpired, session-owned). */
  idsForSession(sessionId: string, now = this.now()): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const record of this.refs.values()) {
      if (record.sessionId === sessionId && now < record.expiresAt) ids.add(record.id);
    }
    return ids;
  }

  /** Metadata snapshot for a session (never exposes rows across sessions). */
  list(sessionId: string, now = this.now()): readonly Omit<DataRefRecord, 'rows'>[] {
    return [...this.refs.values()]
      .filter(record => record.sessionId === sessionId && now < record.expiresAt)
      .map(({ rows: _rows, ...meta }) => meta);
  }

  /** Client-facing resolved data (fresh clone so UI state cannot mutate the registry). */
  dataFor(input: { readonly id: string; readonly sessionId: string; readonly artifactId: string; readonly now?: number }):
  DataRefResult<{ readonly id: string; readonly columns: readonly string[]; readonly rows: readonly Record<string, unknown>[]; readonly expiresAt: number }> {
    const resolved = this.resolve(input.id, input);
    if (!resolved.ok) return resolved;
    return {
      ok: true,
      ref: {
        id: resolved.ref.id,
        columns: [...resolved.ref.columns],
        rows: cloneRows(resolved.ref.rows),
        expiresAt: resolved.ref.expiresAt,
      },
    };
  }

  /** Remove all refs owned by a session (session close / logout). */
  disposeSession(sessionId: string): number {
    let removed = 0;
    for (const [id, record] of this.refs) {
      if (record.sessionId === sessionId) {
        this.refs.delete(id);
        removed++;
      }
    }
    return removed;
  }

  /** Remove expired refs (lazy cleanup helper). */
  pruneExpired(now = this.now()): number {
    let removed = 0;
    for (const [id, record] of this.refs) {
      if (now >= record.expiresAt) {
        this.refs.delete(id);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.refs.clear();
  }

  size(): number {
    return this.refs.size;
  }

  /** Diagnostic fingerprint of registered rows without exposing values. */
  fingerprint(id: string): string | undefined {
    const record = this.refs.get(id);
    return record ? digestOf(canonicalJson({ columns: record.columns, rows: record.rows })) : undefined;
  }
}
