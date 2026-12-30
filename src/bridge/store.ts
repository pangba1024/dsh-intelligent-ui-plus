/**
 * Durable Artifact/Revision storage (design §12.2, D26).
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) so M1 gets one database
 * transaction for "revision program + revision metadata + artifact head update"
 * (plus the binding snapshot and idempotency receipt of a render) without a new
 * dependency. Revisions are append-only: all writes are INSERTs and the schema
 * installs triggers that abort UPDATE/DELETE on the revision tables.
 *
 * Crash injection: `commitNewArtifact`/`appendRevision` accept a `crash` hook
 * invoked after each write phase. It runs inside the transaction, so a real
 * crash (or a thrown error) rolls the whole commit back; reopening the database
 * sees the previous head and no partial revision.
 *
 * Layer: bridge (storage glue). No parsing/validation here; callers pass an
 * already validated `CatalogProgram` and digest.
 */
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ErrorCode } from '../shared/errors';
import {
  PROGRAM_SCHEMA_VERSION, SCHEMA_VERSION,
  type Artifact, type ArtifactKind, type ArtifactStatus, type CatalogProgram, type Revision,
  type RevisionOrigin, type StateBucket, type StateMigration, type StyleRef,
} from '../shared/types';
import type { BindingSnapshot } from './binding';

export const STORE_LIMITS = Object.freeze({
  maxArtifacts: 1000,
  maxRevisionsPerArtifact: 100,
  maxTotalBytes: 200 * 1024 * 1024,
} as const);

export type CrashPhase = 'write-program' | 'write-meta' | 'update-head';

export interface CrashInjector {
  /** Called inside the open transaction after a phase has written; throw to simulate a crash. */
  (phase: CrashPhase, info: { readonly artifactId: string; readonly revision: number }): void;
}

export class StoreError extends Error {
  readonly code: ErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.details = details;
  }
}

export interface ArtifactStoreOptions {
  /** Filesystem path to the SQLite database, or `:memory:` for tests. */
  readonly path: string;
  readonly now?: () => number;
  readonly generateArtifactId?: () => string;
  readonly crash?: CrashInjector;
}

export interface NewArtifactRevisionInput {
  /** Optional pre-generated id (service registers the render before committing). */
  readonly artifactId?: string;
  readonly ownerSessionId: string;
  readonly kind?: ArtifactKind;
  readonly title?: string;
  readonly program: CatalogProgram;
  readonly digest: string;
  readonly origin?: RevisionOrigin;
  readonly requestId?: string;
  readonly editedNodeIds?: readonly string[];
  readonly styleRef?: StyleRef;
  readonly stateSchemaVersion?: number;
  readonly stateMigration?: StateMigration | null;
  readonly baseRevision?: number | null;
  /** Set only for Fork-created artifacts (design 04 §5.2). */
  readonly forkedFrom?: { readonly artifactId: string; readonly revision: number };
  /** Binding snapshot to persist atomically with the artifact (first render). */
  readonly bindingSnapshot?: BindingSnapshot;
  /** Receipt persisted atomically (idempotent render retry). */
  readonly receipt?: { readonly sessionId: string; readonly key: string; readonly result: unknown };
  /** Test hook: override crash phases for this commit. */
  readonly crash?: CrashInjector;
}

export interface AppendRevisionInput {
  readonly artifactId: string;
  readonly baseRevision: number;
  readonly program: CatalogProgram;
  readonly digest: string;
  readonly origin: RevisionOrigin;
  readonly title?: string;
  readonly requestId?: string;
  readonly editedNodeIds?: readonly string[];
  readonly styleRef?: StyleRef;
  readonly stateSchemaVersion?: number;
  readonly stateMigration?: StateMigration | null;
  readonly receipt?: { readonly sessionId: string; readonly key: string; readonly result: unknown };
  /** Revision-level idempotency receipt (edit/restore), written in the same transaction. */
  readonly revisionReceipt?: { readonly sessionId: string; readonly key: string; readonly result: unknown };
  readonly crash?: CrashInjector;
}

export interface CommitResult {
  readonly artifact: Artifact;
  readonly revision: Revision;
}

export interface StoredRevisionRow {
  readonly artifactId: string;
  readonly revision: number;
  readonly programJson: string;
  readonly digest: string;
  readonly origin: RevisionOrigin;
  readonly requestId?: string;
  readonly stateSchemaVersion: number;
  readonly createdAt: number;
  readonly title?: string;
}

export interface RevisionMetaRow {
  readonly artifactId: string;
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
}

const DEFAULT_TITLE = 'Untitled artifact';
const DEFAULT_STYLE: StyleRef = { kind: 'builtin', layout: 'card' };

function defaultArtifactId(): string {
  return `art_${randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'x'}`;
}

function rowToArtifact(row: Record<string, unknown>): Artifact {
  const forked = typeof row.forked_from_json === 'string' ? JSON.parse(row.forked_from_json) as { artifactId: string; revision: number } : undefined;
  return {
    schemaVersion: SCHEMA_VERSION,
    id: String(row.id),
    ownerSessionId: String(row.owner_session_id),
    kind: row.kind as ArtifactKind,
    title: String(row.title),
    headRevision: Number(row.head_revision),
    ...(forked ? { forkedFrom: forked } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    status: row.status as ArtifactStatus,
  };
}

function rowToRevision(row: Record<string, unknown>, programJson: string): Revision {
  const base = row.base_revision === null || row.base_revision === undefined ? null : Number(row.base_revision);
  const edited = typeof row.edited_node_ids_json === 'string' ? JSON.parse(row.edited_node_ids_json) as string[] : undefined;
  const migration = typeof row.state_migration_json === 'string' ? JSON.parse(row.state_migration_json) as StateMigration : undefined;
  return {
    schemaVersion: SCHEMA_VERSION,
    artifactId: String(row.artifact_id),
    revision: Number(row.revision),
    baseRevision: base,
    programSchemaVersion: PROGRAM_SCHEMA_VERSION,
    program: JSON.parse(programJson) as CatalogProgram,
    digest: String(row.digest),
    origin: row.origin as RevisionOrigin,
    ...(typeof row.request_id === 'string' ? { requestId: row.request_id } : {}),
    ...(edited ? { editedNodeIds: edited } : {}),
    ...(typeof row.title === 'string' ? { title: row.title } : {}),
    styleRef: typeof row.style_ref_json === 'string' ? JSON.parse(row.style_ref_json) as StyleRef : DEFAULT_STYLE,
    stateSchemaVersion: Number(row.state_schema_version),
    ...(migration ? { stateMigration: migration } : {}),
    createdAt: Number(row.created_at),
  };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  owner_session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  head_revision INTEGER NOT NULL,
  status TEXT NOT NULL,
  forked_from_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS revision_programs (
  artifact_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  program_json TEXT NOT NULL,
  program_bytes INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, revision)
);
CREATE TABLE IF NOT EXISTS revisions (
  artifact_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  base_revision INTEGER,
  program_schema_version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  origin TEXT NOT NULL,
  request_id TEXT,
  edited_node_ids_json TEXT,
  title TEXT,
  style_ref_json TEXT NOT NULL,
  state_schema_version INTEGER NOT NULL,
  state_migration_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, revision)
);
CREATE TRIGGER IF NOT EXISTS revisions_append_only_update
BEFORE UPDATE ON revisions
BEGIN
  SELECT RAISE(ABORT, 'revisions are append-only');
END;
CREATE TRIGGER IF NOT EXISTS revisions_append_only_delete
BEFORE DELETE ON revisions
BEGIN
  SELECT RAISE(ABORT, 'revisions are append-only');
END;
CREATE TRIGGER IF NOT EXISTS revision_programs_append_only_update
BEFORE UPDATE ON revision_programs
BEGIN
  SELECT RAISE(ABORT, 'revisions are append-only');
END;
CREATE TRIGGER IF NOT EXISTS revision_programs_append_only_delete
BEFORE DELETE ON revision_programs
BEGIN
  SELECT RAISE(ABORT, 'revisions are append-only');
END;
CREATE TABLE IF NOT EXISTS receipts (
  session_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, request_key)
);
CREATE TABLE IF NOT EXISTS revision_receipts (
  session_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, request_key)
);
CREATE TABLE IF NOT EXISTS render_bindings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  snapshot_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS state_buckets (
  artifact_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  state_schema_version INTEGER NOT NULL,
  revision_base INTEGER NOT NULL,
  state_version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (artifact_id, scope, scope_id)
);
`;

export class ArtifactStore {
  readonly path: string;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly generateId: () => string;
  private readonly crash?: CrashInjector;
  private closed = false;

  constructor(options: ArtifactStoreOptions) {
    this.path = options.path;
    this.now = options.now ?? Date.now;
    this.generateId = options.generateArtifactId ?? defaultArtifactId;
    this.crash = options.crash;
    if (options.path !== ':memory:') {
      mkdirSync(dirname(options.path), { recursive: true });
    }
    this.db = new DatabaseSync(options.path);
    try {
      this.db.exec('PRAGMA foreign_keys = ON');
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = FULL');
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.db.exec(SCHEMA_SQL);
      this.ensureMeta();
    } catch (error) {
      this.db.close();
      throw new StoreError('STORAGE_ERROR', `cannot initialize artifact store: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private ensureMeta(): void {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value?: string } | undefined;
    if (!row) {
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
      return;
    }
    if (Number(row.value) > SCHEMA_VERSION) {
      throw new StoreError('STORAGE_ERROR', `artifact store schema ${row.value} is newer than supported ${SCHEMA_VERSION}`);
    }
    const check = this.db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    const verdict = check?.quick_check;
    if (verdict && verdict !== 'ok') {
      throw new StoreError('STORAGE_ERROR', `artifact store integrity check failed: ${verdict}`);
    }
  }

  /** Close the database handle. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* already closed */ }
  }

  /** Generate a new Host artifact id before registering a render instance. */
  newArtifactId(): string {
    for (let attempt = 0; attempt < 8; attempt++) {
      const id = this.generateId();
      if (/^art_[A-Za-z0-9]{1,64}$/.test(id) && !this.getArtifact(id)) return id;
    }
    throw new StoreError('STORAGE_ERROR', 'could not generate a unique artifact id');
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* rollback best effort */ }
      throw error;
    }
  }

  private inject(crash: CrashInjector | undefined, phase: CrashPhase, artifactId: string, revision: number): void {
    const hook = crash ?? this.crash;
    if (hook) hook(phase, { artifactId, revision });
  }

  private checkLimits(artifactId: string, isNew: boolean): void {
    if (isNew) {
      const row = this.db.prepare('SELECT COUNT(*) AS n FROM artifacts').get() as { n: number };
      if (Number(row.n) >= STORE_LIMITS.maxArtifacts) {
        throw new StoreError('LIMIT_EXCEEDED', `artifact limit reached (${STORE_LIMITS.maxArtifacts})`);
      }
    }
    const revisions = this.db.prepare('SELECT COUNT(*) AS n FROM revisions WHERE artifact_id = ?').get(artifactId) as { n: number };
    if (Number(revisions.n) >= STORE_LIMITS.maxRevisionsPerArtifact) {
      throw new StoreError('LIMIT_EXCEEDED', `revision limit reached for ${artifactId} (${STORE_LIMITS.maxRevisionsPerArtifact})`);
    }
    const bytes = this.db.prepare('SELECT COALESCE(SUM(program_bytes), 0) AS bytes FROM revision_programs').get() as { bytes: number };
    if (Number(bytes.bytes) > STORE_LIMITS.maxTotalBytes) {
      throw new StoreError('LIMIT_EXCEEDED', `artifact storage limit reached (${STORE_LIMITS.maxTotalBytes} bytes)`);
    }
  }

  private writePhases(input: {
    readonly artifactId: string;
    readonly revision: number;
    readonly program: CatalogProgram;
    readonly digest: string;
    readonly origin: RevisionOrigin;
    readonly requestId?: string;
    readonly editedNodeIds?: readonly string[];
    readonly title?: string;
    readonly styleRef?: StyleRef;
    readonly stateSchemaVersion: number;
    readonly stateMigration?: StateMigration | null;
    readonly baseRevision?: number | null;
    readonly now: number;
    readonly crash?: CrashInjector;
    readonly isNew: boolean;
  }): void {
    const programJson = JSON.stringify(input.program);
    const programBytes = Buffer.byteLength(programJson, 'utf8');
    // Phase 1: write program payload.
    this.db.prepare(
      'INSERT INTO revision_programs (artifact_id, revision, program_json, program_bytes) VALUES (?, ?, ?, ?)',
    ).run(input.artifactId, input.revision, programJson, programBytes);
    this.inject(input.crash, 'write-program', input.artifactId, input.revision);

    // Phase 2: write revision metadata (append-only).
    this.db.prepare(
      `INSERT INTO revisions (
        artifact_id, revision, schema_version, base_revision, program_schema_version,
        digest, origin, request_id, edited_node_ids_json, title, style_ref_json,
        state_schema_version, state_migration_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.artifactId,
      input.revision,
      SCHEMA_VERSION,
      input.revision === 1 ? null : input.baseRevision ?? (input.revision - 1),
      PROGRAM_SCHEMA_VERSION,
      input.digest,
      input.origin,
      input.requestId ?? null,
      input.editedNodeIds ? JSON.stringify(input.editedNodeIds) : null,
      input.title ?? null,
      JSON.stringify(input.styleRef ?? DEFAULT_STYLE),
      input.stateSchemaVersion,
      input.stateMigration ? JSON.stringify(input.stateMigration) : null,
      input.now,
    );
    this.inject(input.crash, 'write-meta', input.artifactId, input.revision);

    // Phase 3: update the artifact head to the new revision.
    if (input.isNew) {
      this.db.prepare(
        'UPDATE artifacts SET head_revision = ?, updated_at = ? WHERE id = ?',
      ).run(input.revision, input.now, input.artifactId);
    } else {
      const expectedHead = input.baseRevision ?? (input.revision - 1);
      const res = this.db.prepare(
        'UPDATE artifacts SET head_revision = ?, updated_at = ? WHERE id = ? AND head_revision = ?',
      ).run(input.revision, input.now, input.artifactId, expectedHead);
      if (Number(res.changes) !== 1) {
        throw new StoreError('REVISION_CONFLICT', `artifact ${input.artifactId} head changed during commit`);
      }
    }
    this.inject(input.crash, 'update-head', input.artifactId, input.revision);
  }

  /** Create a new artifact with revision 1 in one transaction. */
  commitNewArtifact(input: NewArtifactRevisionInput): CommitResult {
    const artifactId = input.artifactId ?? this.newArtifactId();
    if (!/^art_[A-Za-z0-9]{1,64}$/.test(artifactId) || this.getArtifact(artifactId)) {
      throw new StoreError('REQUEST_CONFLICT', `artifact id ${artifactId} is invalid or already exists`);
    }
    const now = this.now();
    const stateSchemaVersion = input.stateSchemaVersion ?? 1;
    if (input.digest.length === 0) {
      throw new StoreError('INVALID_INPUT', 'revision digest is required');
    }
    return this.transaction(() => {
      this.checkLimits(artifactId, true);
      this.db.prepare(
        `INSERT INTO artifacts (
          id, schema_version, owner_session_id, kind, title, head_revision, status, forked_from_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, 'ready', ?, ?, ?)`,
      ).run(
        artifactId, SCHEMA_VERSION, input.ownerSessionId, input.kind ?? 'catalog',
        input.title ?? DEFAULT_TITLE, input.forkedFrom ? JSON.stringify(input.forkedFrom) : null, now, now,
      );
      this.writePhases({
        artifactId,
        revision: 1,
        program: input.program,
        digest: input.digest,
        origin: input.origin ?? 'generate',
        requestId: input.requestId,
        editedNodeIds: input.editedNodeIds,
        title: input.title,
        styleRef: input.styleRef,
        stateSchemaVersion,
        stateMigration: input.stateMigration ?? null,
        now,
        crash: input.crash,
        isNew: true,
      });
      if (input.bindingSnapshot) {
        this.db.prepare(
          `INSERT INTO render_bindings (id, snapshot_json, updated_at) VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at`,
        ).run(JSON.stringify(input.bindingSnapshot), now);
      }
      if (input.receipt) {
        this.db.prepare(
          'INSERT INTO receipts (session_id, request_key, result_json, created_at) VALUES (?, ?, ?, ?)',
        ).run(input.receipt.sessionId, input.receipt.key, JSON.stringify(input.receipt.result), now);
      }
      const artifact = this.requireArtifact(artifactId);
      const revision = this.requireRevision(artifactId, 1);
      return { artifact, revision };
    });
  }

  /** Append a new revision to an existing artifact (head moves atomically; stale base returns REVISION_CONFLICT). */
  appendRevision(input: AppendRevisionInput): CommitResult {
    const now = this.now();
    return this.transaction(() => {
      const current = this.requireArtifact(input.artifactId);
      if (current.headRevision !== input.baseRevision) {
        throw new StoreError('REVISION_CONFLICT', `artifact ${input.artifactId} is at revision ${current.headRevision}, expected base ${input.baseRevision}`, {
          currentHead: current.headRevision,
        });
      }
      if (current.status !== 'ready') {
        throw new StoreError('TARGET_MISMATCH', `artifact ${input.artifactId} is ${current.status}`);
      }
      const revision = input.baseRevision + 1;
      this.checkLimits(input.artifactId, false);
      const stateSchemaVersion = input.stateSchemaVersion ?? 1;
      this.writePhases({
        artifactId: input.artifactId,
        revision,
        program: input.program,
        digest: input.digest,
        origin: input.origin,
        requestId: input.requestId,
        editedNodeIds: input.editedNodeIds,
        title: input.title ?? current.title,
        styleRef: input.styleRef,
        stateSchemaVersion,
        stateMigration: input.stateMigration ?? null,
        now,
        crash: input.crash,
        isNew: false,
      });
      if (input.receipt) {
        this.db.prepare(
          'INSERT INTO receipts (session_id, request_key, result_json, created_at) VALUES (?, ?, ?, ?)',
        ).run(input.receipt.sessionId, input.receipt.key, JSON.stringify(input.receipt.result), now);
      }
      if (input.revisionReceipt) {
        this.db.prepare(
          'INSERT INTO revision_receipts (session_id, request_key, result_json, created_at) VALUES (?, ?, ?, ?)',
        ).run(input.revisionReceipt.sessionId, input.revisionReceipt.key, JSON.stringify(input.revisionReceipt.result), now);
      }
      const artifact = this.requireArtifact(input.artifactId);
      const stored = this.requireRevision(input.artifactId, revision);
      return { artifact, revision: stored };
    });
  }

  /**
   * Fork an artifact from a specific source revision: creates a NEW artifact
   * whose revision 1 copies the source revision's program/styleRef/digest
   * (`origin: 'fork'`, `forkedFrom: { artifactId, revision }`). The source
   * artifact, its head and every revision stay untouched. Business/view state,
   * drafts and RenderInstances are NOT copied.
   */
  forkArtifact(input: {
    readonly sourceArtifactId: string;
    readonly sourceRevision: number;
    readonly ownerSessionId: string;
    readonly artifactId: string;
    readonly requestId?: string;
    readonly receipt?: { readonly sessionId: string; readonly key: string; readonly result: unknown };
    readonly crash?: CrashInjector;
  }): CommitResult {
    const now = this.now();
    return this.transaction(() => {
      const source = this.getArtifact(input.sourceArtifactId);
      if (!source) throw new StoreError('ARTIFACT_NOT_FOUND', `artifact ${input.sourceArtifactId} not found`);
      if (source.ownerSessionId !== input.ownerSessionId) {
        throw new StoreError('DENIED', 'cannot fork an artifact from another session');
      }
      const sourceRevision = this.getRevision(input.sourceArtifactId, input.sourceRevision);
      if (!sourceRevision) {
        throw new StoreError('ARTIFACT_NOT_FOUND', `revision ${input.sourceRevision} of ${input.sourceArtifactId} not found`);
      }
      if (sourceRevision.program.kind !== 'catalog') {
        throw new StoreError('PROGRAM_INVALID', 'only native catalog artifacts can be forked');
      }
      if (!/^art_[A-Za-z0-9]{1,64}$/.test(input.artifactId) || this.getArtifact(input.artifactId)) {
        throw new StoreError('REQUEST_CONFLICT', `artifact id ${input.artifactId} is invalid or already exists`);
      }
      this.checkLimits(input.artifactId, true);
      this.db.prepare(
        `INSERT INTO artifacts (
          id, schema_version, owner_session_id, kind, title, head_revision, status, forked_from_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, 'ready', ?, ?, ?)`,
      ).run(
        input.artifactId, SCHEMA_VERSION, input.ownerSessionId, source.kind,
        sourceRevision.title ?? source.title,
        JSON.stringify({ artifactId: input.sourceArtifactId, revision: input.sourceRevision }), now, now,
      );
      this.writePhases({
        artifactId: input.artifactId,
        revision: 1,
        program: sourceRevision.program,
        digest: sourceRevision.digest,
        origin: 'fork',
        requestId: input.requestId,
        editedNodeIds: [],
        title: sourceRevision.title ?? source.title,
        styleRef: sourceRevision.styleRef,
        stateSchemaVersion: sourceRevision.stateSchemaVersion,
        stateMigration: null,
        now,
        crash: input.crash,
        isNew: true,
      });
      if (input.receipt) {
        this.db.prepare(
          'INSERT INTO revision_receipts (session_id, request_key, result_json, created_at) VALUES (?, ?, ?, ?)',
        ).run(input.receipt.sessionId, input.receipt.key, JSON.stringify(input.receipt.result), now);
      }
      return { artifact: this.requireArtifact(input.artifactId), revision: this.requireRevision(input.artifactId, 1) };
    });
  }

  getRevisionReceipt(sessionId: string, key: string): unknown | undefined {
    const row = this.db.prepare('SELECT result_json FROM revision_receipts WHERE session_id = ? AND request_key = ?').get(sessionId, key) as { result_json?: string } | undefined;
    if (!row?.result_json) return undefined;
    try { return JSON.parse(row.result_json); } catch { return undefined; }
  }

  getArtifact(artifactId: string): Artifact | undefined {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(artifactId) as Record<string, unknown> | undefined;
    return row ? rowToArtifact(row) : undefined;
  }

  private requireArtifact(artifactId: string): Artifact {
    const artifact = this.getArtifact(artifactId);
    if (!artifact) throw new StoreError('ARTIFACT_NOT_FOUND', `artifact ${artifactId} not found`);
    return artifact;
  }

  getRevision(artifactId: string, revision?: number): Revision | undefined {
    const artifact = this.getArtifact(artifactId);
    if (!artifact) return undefined;
    const target = revision ?? artifact.headRevision;
    const meta = this.db.prepare('SELECT * FROM revisions WHERE artifact_id = ? AND revision = ?').get(artifactId, target) as Record<string, unknown> | undefined;
    if (!meta) return undefined;
    const program = this.db.prepare('SELECT program_json FROM revision_programs WHERE artifact_id = ? AND revision = ?').get(artifactId, target) as { program_json?: string } | undefined;
    if (!program?.program_json) return undefined;
    return rowToRevision(meta, program.program_json);
  }

  private requireRevision(artifactId: string, revision: number): Revision {
    const found = this.getRevision(artifactId, revision);
    if (!found) throw new StoreError('STORAGE_ERROR', `revision ${revision} of artifact ${artifactId} is missing`);
    return found;
  }

  listRevisions(artifactId: string): readonly Revision[] {
    const rows = this.db.prepare('SELECT * FROM revisions WHERE artifact_id = ? ORDER BY revision ASC').all(artifactId) as Record<string, unknown>[];
    return rows.flatMap((row) => {
      const program = this.db.prepare('SELECT program_json FROM revision_programs WHERE artifact_id = ? AND revision = ?')
        .get(artifactId, Number(row.revision)) as { program_json?: string } | undefined;
      return program?.program_json ? [rowToRevision(row, program.program_json)] : [];
    });
  }

  /** Revision metadata without program payloads (history list), newest first when `descending`. */
  listRevisionMeta(artifactId: string, options: { readonly descending?: boolean } = {}): readonly RevisionMetaRow[] {
    const order = options.descending ? 'DESC' : 'ASC';
    const rows = this.db.prepare(`SELECT artifact_id, revision, base_revision, digest, origin, request_id, edited_node_ids_json, title, state_schema_version, state_migration_json, created_at FROM revisions WHERE artifact_id = ? ORDER BY revision ${order}`).all(artifactId) as Record<string, unknown>[];
    return rows.map((row) => {
      const edited = typeof row.edited_node_ids_json === 'string' ? JSON.parse(row.edited_node_ids_json) as string[] : undefined;
      return {
        artifactId: String(row.artifact_id),
        revision: Number(row.revision),
        baseRevision: row.base_revision === null || row.base_revision === undefined ? null : Number(row.base_revision),
        digest: String(row.digest),
        origin: row.origin as RevisionOrigin,
        ...(typeof row.request_id === 'string' ? { requestId: row.request_id } : {}),
        ...(edited ? { editedNodeIds: edited } : {}),
        ...(typeof row.title === 'string' ? { title: row.title } : {}),
        stateSchemaVersion: Number(row.state_schema_version),
        hasStateMigration: typeof row.state_migration_json === 'string',
        createdAt: Number(row.created_at),
      };
    });
  }

  /** Record a revision-level idempotency receipt (edit/restore/fork) atomically with its commit. */
  saveRevisionReceipt(sessionId: string, key: string, result: unknown): void {
    const now = this.now();
    this.transaction(() => {
      this.db.prepare(
        'INSERT OR IGNORE INTO revision_receipts (session_id, request_key, result_json, created_at) VALUES (?, ?, ?, ?)',
      ).run(sessionId, key, JSON.stringify(result), now);
    });
  }

  /** Update an artifact's title without creating a revision (Fork keeps source title; edits may rename). */
  setArtifactTitle(artifactId: string, title: string): void {
    const now = this.now();
    this.transaction(() => {
      const res = this.db.prepare('UPDATE artifacts SET title = ?, updated_at = ? WHERE id = ?').run(title, now, artifactId);
      if (Number(res.changes) !== 1) throw new StoreError('ARTIFACT_NOT_FOUND', `artifact ${artifactId} not found`);
    });
  }

  listArtifacts(ownerSessionId?: string): readonly Artifact[] {
    const rows = (ownerSessionId
      ? this.db.prepare('SELECT * FROM artifacts WHERE owner_session_id = ? ORDER BY created_at ASC').all(ownerSessionId)
      : this.db.prepare('SELECT * FROM artifacts ORDER BY created_at ASC').all()) as Record<string, unknown>[];
    return rows.map(rowToArtifact);
  }

  /** Fingerprint facts for diagnostics/tests (never the program bytes). */
  stats(): { artifacts: number; revisions: number; bytes: number } {
    const artifacts = this.db.prepare('SELECT COUNT(*) AS n FROM artifacts').get() as { n: number };
    const revisions = this.db.prepare('SELECT COUNT(*) AS n FROM revisions').get() as { n: number };
    const bytes = this.db.prepare('SELECT COALESCE(SUM(program_bytes), 0) AS n FROM revision_programs').get() as { n: number };
    return { artifacts: Number(artifacts.n), revisions: Number(revisions.n), bytes: Number(bytes.n) };
  }

  /** Number of persisted state buckets (diagnostics). */
  stateBucketCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM state_buckets').get() as { n: number };
    return Number(row.n);
  }

  /** List persisted state buckets for one artifact (diagnostics/tests). */
  listStateBuckets(artifactId: string): readonly StateBucket[] {
    const rows = this.db.prepare('SELECT * FROM state_buckets WHERE artifact_id = ?').all(artifactId) as Record<string, unknown>[];
    return rows.map(row => ({
      schemaVersion: SCHEMA_VERSION,
      artifactId: String(row.artifact_id),
      scope: row.scope as StateBucket['scope'],
      scopeId: String(row.scope_id),
      stateSchemaVersion: Number(row.state_schema_version),
      revisionBase: Number(row.revision_base),
      stateVersion: Number(row.state_version),
      updatedAt: Number(row.updated_at),
      value: JSON.parse(String(row.value_json)) as Record<string, unknown>,
    }));
  }

  getReceipt(sessionId: string, key: string): unknown | undefined {
    const row = this.db.prepare('SELECT result_json FROM receipts WHERE session_id = ? AND request_key = ?').get(sessionId, key) as { result_json?: string } | undefined;
    if (!row?.result_json) return undefined;
    try { return JSON.parse(row.result_json); } catch { return undefined; }
  }

  loadBindingSnapshot(): BindingSnapshot | undefined {
    const row = this.db.prepare('SELECT snapshot_json FROM render_bindings WHERE id = 1').get() as { snapshot_json?: string } | undefined;
    if (!row?.snapshot_json) return undefined;
    try { return JSON.parse(row.snapshot_json) as BindingSnapshot; } catch { return undefined; }
  }

  saveBindingSnapshot(snapshot: BindingSnapshot): void {
    const now = this.now();
    this.transaction(() => {
      this.db.prepare(
        `INSERT INTO render_bindings (id, snapshot_json, updated_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at`,
      ).run(JSON.stringify(snapshot), now);
    });
  }

  // -------------------------------------------------------------------------
  // State buckets (business state is durable; view/transient never reach here)
  // -------------------------------------------------------------------------

  getStateBucket(artifactId: string, scope: StateBucket['scope'], scopeId: string): StateBucket | undefined {
    const row = this.db.prepare(
      'SELECT * FROM state_buckets WHERE artifact_id = ? AND scope = ? AND scope_id = ?',
    ).get(artifactId, scope, scopeId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      schemaVersion: SCHEMA_VERSION,
      artifactId: String(row.artifact_id),
      scope: row.scope as StateBucket['scope'],
      scopeId: String(row.scope_id),
      stateSchemaVersion: Number(row.state_schema_version),
      revisionBase: Number(row.revision_base),
      stateVersion: Number(row.state_version),
      updatedAt: Number(row.updated_at),
      value: JSON.parse(String(row.value_json)) as Record<string, unknown>,
    };
  }

  /**
   * Persist a state bucket with optimistic concurrency.
   * `previousStateVersion` is `null` when creating a new bucket; otherwise the
   * UPDATE is conditional on the stored version matching it.
   */
  saveStateBucket(bucket: StateBucket, previousStateVersion: number | null): void {
    this.transaction(() => {
      if (previousStateVersion === null) {
        const existing = this.getStateBucket(bucket.artifactId, bucket.scope, bucket.scopeId);
        if (existing) {
          throw new StoreError('STATE_CONFLICT', 'state bucket already exists', {
            currentStateVersion: existing.stateVersion,
            currentRevisionBase: existing.revisionBase,
          });
        }
        this.db.prepare(
          `INSERT INTO state_buckets (
            artifact_id, scope, scope_id, schema_version, state_schema_version,
            revision_base, state_version, updated_at, value_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          bucket.artifactId, bucket.scope, bucket.scopeId, SCHEMA_VERSION, bucket.stateSchemaVersion,
          bucket.revisionBase, bucket.stateVersion, bucket.updatedAt, JSON.stringify(bucket.value),
        );
        return;
      }
      const res = this.db.prepare(
        `UPDATE state_buckets
         SET state_schema_version = ?, revision_base = ?, state_version = ?, updated_at = ?, value_json = ?
         WHERE artifact_id = ? AND scope = ? AND scope_id = ? AND state_version = ?`,
      ).run(
        bucket.stateSchemaVersion, bucket.revisionBase, bucket.stateVersion, bucket.updatedAt, JSON.stringify(bucket.value),
        bucket.artifactId, bucket.scope, bucket.scopeId, previousStateVersion,
      );
      if (Number(res.changes) !== 1) {
        const existing = this.getStateBucket(bucket.artifactId, bucket.scope, bucket.scopeId);
        throw new StoreError('STATE_CONFLICT', 'stateVersion mismatch during save', {
          currentStateVersion: existing?.stateVersion,
          currentRevisionBase: existing?.revisionBase,
        });
      }
    });
  }
}
