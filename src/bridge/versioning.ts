/**
 * Host-side revision-producing operations (M2): deterministic structure edits,
 * model edits (`ui_edit`), restore, fork, revision listing and structural diff.
 *
 * Every operation:
 * - is owner-scoped (`sessionId` must own the artifact);
 * - requires `baseRevision` and rejects stale bases with REVISION_CONFLICT
 *   plus the current head (never last-write-wins);
 * - is idempotent on its `requestId`/`operationId` (same key + same body
 *   returns the cached result; same key + different body → REQUEST_CONFLICT);
 * - commits atomically: validation/commit failure writes nothing (no partial
 *   revision) and leaves the head unchanged.
 *
 * This module owns orchestration only; pure edit rules live in `src/core/edit*`.
 * Callers pass a small `IuiHost` facade implemented by `IuiService`.
 */
import { randomBytes } from 'node:crypto';
import {
  applyBlocksEdit, applyPatchEdit, applyProgramEdit, compileCatalogProgram, diffCatalogPrograms,
  describeProgramDiff, editApplyDeps, migrateBusinessState, programDigest, validateEditRequestShape,
  validateStateMigration,
} from '../core/index';
import { applyStructureOperations, normalizeStructureOps, type StructureError, type StructureOp } from '../core/edit';
import type { EditApplyDeps } from '../core/edit-ops';
import { digestOf } from '../core/canonical';
import type { Diagnostic } from '../shared/errors';
import { formatPinnedRef } from '../shared/token';
import type { Artifact, CatalogProgram, Revision, StateBucket, StateMigration } from '../shared/types';
import type {
  DiffResponse, EditRequestBody, ExportRequestBody, ExportResponse, ForkRequestBody, NodeDiffWire,
  RevisionsResponse, RevisionListItem, RevisionMutationFailure, RevisionMutationResult, RevisionRequestBase,
  RestoreRequestBody, StructureRequestBody, UiEditResult, WireError, WireRevision,
} from '../shared/wire';
import type { RenderBindingEngine } from './binding';
import type { ArtifactStore, CrashInjector } from './store';
import type { StateBucketStore } from './state-store';

/** Narrow facade the versioning operations need from `IuiService`. */
export interface IuiHost {
  readonly store: ArtifactStore;
  readonly stateStore: StateBucketStore;
  readonly bindingEngine: RenderBindingEngine;
  readonly now: () => number;
  readonly crash?: CrashInjector;
  isEnabledForSession(sessionId: string): boolean;
  clientUiConfig(sessionId?: string): unknown;
  requireOwnedArtifact(sessionId: string, artifactId: string): { ok: true; artifact: Artifact } | { ok: false; error: WireError };
  buildWidgetPayload(widgetId: string, sessionId: string): import('../shared/wire').WidgetPayload | null;
  persistBinding(): void;
  dataRefIdsForSession(sessionId: string): ReadonlySet<string>;
  /** Resolve a read-only DataRef for static export rendering (same session/artifact scoping as widgets). */
  resolveDataRefForExport(id: string, sessionId: string, artifactId: string): import('../shared/wire').WireDataRef | null;
}

const MAX_TITLE_CHARS = 120;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,80}$/;

function newNodeIdGenerator(): () => string {
  return () => `n_${randomBytes(5).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 7)}`;
}

function failure(code: WireError['code'], message: string, extra: Partial<RevisionMutationFailure> & { path?: string; details?: Record<string, unknown> } = {}): RevisionMutationFailure {
  const { path, details, ...rest } = extra;
  return {
    ok: false,
    error: { code, message, ...(path ? { path } : {}), ...(details ? { details } : {}) },
    ...rest,
  };
}

function diagnosticsOf(error: { code: Diagnostic['code']; message: string; path?: string; details?: Readonly<Record<string, unknown>> }): { errors: Diagnostic[]; fixes: string[] } {
  const embedded = error.details && Array.isArray(error.details.errors) ? error.details.errors as Diagnostic[] : null;
  if (embedded && embedded.length > 0) {
    const fixes = embedded.map(item => item.fix).filter((fix): fix is string => typeof fix === 'string' && fix.length > 0);
    return { errors: embedded, fixes: [...new Set(fixes)] };
  }
  const fix = error.details && typeof error.details.fix === 'string' ? [error.details.fix as string] : [];
  return { errors: [{ code: error.code, ...(error.path ? { path: error.path } : {}), message: error.message }], fixes: fix };
}

function truncateTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_TITLE_CHARS) : null;
}

/** Default `stateSchemaVersion` from the program's `$var` declarations (schema v1 unless bumped). */
export function stateSchemaVersionOf(program: CatalogProgram, explicit?: number): number {
  if (explicit !== undefined && Number.isInteger(explicit) && explicit >= 1) return explicit;
  const declared = (program as CatalogProgram & { stateSchemaVersion?: unknown }).stateSchemaVersion;
  return typeof declared === 'number' && Number.isInteger(declared) && declared >= 1 ? declared : 1;
}

/** Validate a `stateSchemaVersion` bump: it may stay or increase by exactly one per revision. */
export function checkStateSchemaVersion(previous: number, next: number | undefined): { ok: true; version: number } | { ok: false; error: WireError } {
  if (next === undefined) return { ok: true, version: previous };
  if (!Number.isInteger(next) || next < 1) return { ok: false, error: { code: 'INVALID_INPUT', message: 'stateSchemaVersion must be a positive integer', path: 'stateSchemaVersion' } };
  if (next < previous) return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: `stateSchemaVersion cannot decrease (${previous} -> ${next})`, path: 'stateSchemaVersion' } };
  if (next > previous + 1) return { ok: false, error: { code: 'STATE_MIGRATION_INVALID', message: `stateSchemaVersion can increase by at most 1 per revision (${previous} -> ${next})`, path: 'stateSchemaVersion' } };
  return { ok: true, version: next };
}

interface BaseCheck { readonly ok: true; readonly artifact: Artifact; readonly revision: Revision; readonly program: CatalogProgram; readonly baseRevision: number }
type BaseResult = BaseCheck | { readonly ok: false; readonly failure: RevisionMutationFailure };

/** Resolve an owned artifact at `baseRevision` (must be the current head). */
function resolveBase(host: IuiHost, request: { sessionId: string; artifactId: string; baseRevision: number }): BaseResult {
  if (!request.sessionId || typeof request.sessionId !== 'string') {
    return { ok: false, failure: failure('INVALID_INPUT', 'sessionId is required', { path: 'sessionId' }) };
  }
  if (!host.isEnabledForSession(request.sessionId)) {
    return { ok: false, failure: failure('DENIED', 'Intelligent UI+ is turned off for this session') };
  }
  const owned = host.requireOwnedArtifact(request.sessionId, request.artifactId);
  if (!owned.ok) return { ok: false, failure: failure(owned.error.code, owned.error.message, { ...(owned.error.path ? { path: owned.error.path } : {}) }) };
  const artifact = owned.artifact;
  if (artifact.status !== 'ready') {
    return { ok: false, failure: failure('TARGET_STALE', `artifact ${artifact.id} is ${artifact.status}`) };
  }
  if (!Number.isInteger(request.baseRevision) || request.baseRevision < 1) {
    return { ok: false, failure: failure('INVALID_INPUT', 'baseRevision must be a positive integer', { path: 'baseRevision' }) };
  }
  if (request.baseRevision !== artifact.headRevision) {
    return {
      ok: false,
      failure: failure('REVISION_CONFLICT', `artifact ${artifact.id} is at revision ${artifact.headRevision}, not baseRevision ${request.baseRevision}`, {
        path: 'baseRevision', currentHead: artifact.headRevision,
      }),
    };
  }
  const revision = host.store.getRevision(artifact.id, request.baseRevision);
  if (!revision || revision.program.kind !== 'catalog') {
    return { ok: false, failure: failure('ARTIFACT_NOT_FOUND', `revision ${request.baseRevision} of ${artifact.id} is unavailable`) };
  }
  return { ok: true, artifact, revision, program: revision.program, baseRevision: request.baseRevision };
}

/** Idempotency key check: same key + same body returns the cached result; different body conflicts. */
function receiptLookup(
  host: IuiHost,
  sessionId: string,
  key: string | null,
  bodyFingerprint: string,
): { readonly kind: 'none' } | { readonly kind: 'hit'; readonly result: RevisionMutationResult } | { readonly kind: 'conflict'; readonly failure: RevisionMutationFailure } {
  if (!key) return { kind: 'none' };
  const stored = host.store.getRevisionReceipt(sessionId, key);
  if (stored === undefined) return { kind: 'none' };
  const record = stored as { fingerprint?: string; result?: RevisionMutationResult } | null;
  if (record && typeof record === 'object' && typeof record.fingerprint === 'string' && record.result) {
    if (record.fingerprint === bodyFingerprint) {
      const cached = record.result;
      if (cached.ok) {
        // Receipts never persist a widget snapshot; attach the live payload so
        // an idempotent replay matches what the first response returned.
        const widget = cached.widget ?? widgetAfterMutation(host, sessionId, cached.artifactId);
        return { kind: 'hit', result: widget ? { ...cached, widget } : cached };
      }
      return { kind: 'hit', result: cached };
    }
    return {
      kind: 'conflict',
      failure: failure('REQUEST_CONFLICT', `requestId "${key.replace(/^[a-z-]+:/, '')}" was already used with a different request body`, { path: 'requestId' }),
    };
  }
  return { kind: 'conflict', failure: failure('REQUEST_CONFLICT', 'requestId was already used by a different operation', { path: 'requestId' }) };
}

function bodyFingerprint(kind: string, body: Record<string, unknown>): string {
  const stable = { ...body };
  delete stable.sessionId;
  delete stable.requestId;
  delete stable.operationId;
  return digestOf({ kind, body: stable });
}

function successResult(input: {
  readonly artifactId: string;
  readonly revision: number;
  readonly baseRevision: number | null;
  readonly digest: string;
  readonly origin: Revision['origin'];
  readonly editedNodeIds: readonly string[];
  readonly title: string;
  readonly stateSchemaVersion: number;
  readonly warnings?: readonly Diagnostic[];
  readonly requestId?: string;
  readonly widget?: import('../shared/wire').WidgetPayload | null;
  readonly forkedFrom?: { readonly artifactId: string; readonly revision: number };
  readonly nodeIdsReset?: boolean;
  readonly restoredFrom?: number;
  readonly stateMigrated?: boolean;
  readonly stateWarnings?: readonly string[];
}): RevisionMutationResult {
  return {
    ok: true,
    artifactId: input.artifactId,
    revision: input.revision,
    baseRevision: input.baseRevision,
    digest: input.digest,
    origin: input.origin,
    editedNodeIds: input.editedNodeIds,
    title: input.title,
    ref: formatPinnedRef(input.artifactId, input.revision),
    stateSchemaVersion: input.stateSchemaVersion,
    warnings: input.warnings ?? [],
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.widget ? { widget: input.widget } : { widget: null }),
    ...(input.forkedFrom ? { forkedFrom: input.forkedFrom } : {}),
    ...(input.nodeIdsReset ? { nodeIdsReset: true } : {}),
    ...(input.restoredFrom !== undefined ? { restoredFrom: input.restoredFrom } : {}),
    ...(input.stateMigrated ? { stateMigrated: true } : {}),
    ...(input.stateWarnings && input.stateWarnings.length > 0 ? { stateWarnings: input.stateWarnings } : {}),
  };
}

interface PrepareMigrationResult {
  readonly ok: true;
  readonly nextSchemaVersion: number;
  readonly migration: StateMigration | null;
  readonly migratedValue: Record<string, unknown> | null;
  readonly warnings: readonly string[];
}
/** Validate a requested state schema bump/migration against the current revision and bucket. */
function prepareMigration(
  host: IuiHost,
  artifact: Artifact,
  base: Revision,
  request: { stateSchemaVersion?: number; stateMigration?: unknown },
  nextDefaults: Readonly<Record<string, unknown>> | undefined,
): PrepareMigrationResult | { readonly ok: false; readonly failure: RevisionMutationFailure } {
  const versionCheck = checkStateSchemaVersion(base.stateSchemaVersion, request.stateSchemaVersion);
  if (!versionCheck.ok) {
    return { ok: false, failure: failure(versionCheck.error.code, versionCheck.error.message, { path: versionCheck.error.path }) };
  }
  const nextVersion = versionCheck.version;
  const bucket = host.store.getStateBucket(artifact.id, 'artifact', artifact.id) ?? null;
  if (request.stateMigration !== undefined && request.stateMigration !== null) {
    if (nextVersion === base.stateSchemaVersion) {
      return {
        ok: false,
        failure: failure('STATE_MIGRATION_INVALID', 'stateMigration requires stateSchemaVersion to increase by 1', { path: 'stateMigration' }),
      };
    }
    const validated = validateStateMigration(request.stateMigration, { fromSchema: base.stateSchemaVersion, toSchema: nextVersion });
    if (!validated.ok) {
      return { ok: false, failure: failure('STATE_MIGRATION_INVALID', validated.error.message, { path: validated.error.path ?? 'stateMigration' }) };
    }
    const migration: StateMigration = {
      from: base.stateSchemaVersion,
      to: nextVersion,
      inherit: (request.stateMigration as { inherit: boolean }).inherit,
      ...((request.stateMigration as StateMigration).rename ? { rename: (request.stateMigration as StateMigration).rename } : {}),
      ...((request.stateMigration as StateMigration).defaults ? { defaults: (request.stateMigration as StateMigration).defaults } : {}),
      ...((request.stateMigration as StateMigration).drop ? { drop: (request.stateMigration as StateMigration).drop } : {}),
    };
    const migrated = migrateBusinessState(bucket?.value ?? {}, nextDefaults, migration);
    if (!migrated.ok) {
      return { ok: false, failure: failure('STATE_MIGRATION_INVALID', migrated.error.message, { path: migrated.error.path ?? 'stateMigration' }) };
    }
    return { ok: true, nextSchemaVersion: nextVersion, migration, migratedValue: migrated.value, warnings: migrated.warnings };
  }
  if (nextVersion !== base.stateSchemaVersion) {
    // Schema bump without an explicit declaration: default deterministic strategy.
    const migrated = migrateBusinessState(bucket?.value ?? {}, nextDefaults, null);
    if (!migrated.ok) {
      return { ok: false, failure: failure('STATE_MIGRATION_INVALID', migrated.error.message, { path: 'stateSchemaVersion' }) };
    }
    return { ok: true, nextSchemaVersion: nextVersion, migration: null, migratedValue: migrated.value, warnings: migrated.warnings };
  }
  return { ok: true, nextSchemaVersion: nextVersion, migration: null, migratedValue: null, warnings: [] };
}

function migrateBucketInStore(host: IuiHost, artifact: Artifact, nextRevision: number, nextVersion: number, value: Record<string, unknown>): { ok: true } | { ok: false; failure: RevisionMutationFailure } {
  const existing = host.store.getStateBucket(artifact.id, 'artifact', artifact.id);
  if (!existing) {
    const bucket: StateBucket = {
      schemaVersion: 1, artifactId: artifact.id, scope: 'artifact', scopeId: artifact.id,
      stateSchemaVersion: nextVersion, revisionBase: nextRevision, stateVersion: 1,
      updatedAt: host.now(), value,
    };
    try {
      host.store.saveStateBucket(bucket, null);
      return { ok: true };
    } catch (error) {
      return { ok: false, failure: failure('STATE_CONFLICT', error instanceof Error ? error.message : 'state bucket creation conflict') };
    }
  }
  const bucket: StateBucket = {
    ...existing,
    stateSchemaVersion: nextVersion,
    revisionBase: nextRevision,
    stateVersion: existing.stateVersion + 1,
    updatedAt: host.now(),
    value,
  };
  try {
    host.store.saveStateBucket(bucket, existing.stateVersion);
    return { ok: true };
  } catch (error) {
    return { ok: false, failure: failure('STATE_CONFLICT', error instanceof Error ? error.message : 'state bucket update conflict') };
  }
}

function recenterStateForNextRevision(host: IuiHost, artifact: Artifact, nextRevision: number): void {
  const existing = host.store.getStateBucket(artifact.id, 'artifact', artifact.id);
  if (!existing) return;
  // Same stateSchemaVersion: keep value + stateSchemaVersion, move revisionBase to the new head.
  try {
    host.store.saveStateBucket({ ...existing, revisionBase: nextRevision, updatedAt: host.now() }, existing.stateVersion);
  } catch {
    // best effort; the next GET retries synchronization
  }
}

function widgetAfterMutation(host: IuiHost, sessionId: string, artifactId: string): import('../shared/wire').WidgetPayload | null {
  const instances = host.bindingEngine.listInstances({ sessionId }).filter(instance => instance.artifactId === artifactId);
  if (instances.length === 0) return null;
  return host.buildWidgetPayload(instances[0]!.widgetId, sessionId);
}

/* ------------------------------------------------------------- structure */

export function structureArtifact(host: IuiHost, raw: unknown): RevisionMutationResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return failure('INVALID_INPUT', 'request body must be an object');
  }
  const body = raw as Partial<StructureRequestBody> & Record<string, unknown>;
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  const artifactId = typeof body.artifactId === 'string' ? body.artifactId : '';
  const baseRevision = typeof body.baseRevision === 'number' ? body.baseRevision : NaN;
  const operationId = typeof body.operationId === 'string' ? body.operationId : (typeof body.requestId === 'string' ? body.requestId : null);
  if (operationId !== null && !ID_PATTERN.test(operationId)) {
    return failure('INVALID_INPUT', 'operationId must be 1-80 characters of [A-Za-z0-9_.:-]', { path: 'operationId' });
  }
  const bodyRecord = body as Record<string, unknown>;
  const fingerprint = bodyFingerprint('structure', bodyRecord);
  const receiptKey = typeof body.requestId === 'string' && body.requestId.length > 0
    ? `request:${body.requestId}`
    : operationId ? `op:${operationId}` : null;
  const receipt = receiptLookup(host, sessionId, receiptKey, fingerprint);
  if (receipt.kind === 'hit') return receipt.result;
  if (receipt.kind === 'conflict') return receipt.failure;

  const base = resolveBase(host, { sessionId, artifactId, baseRevision });
  if (!base.ok) return base.failure;

  const deps = editApplyDeps({ newNodeId: newNodeIdGenerator(), dataRefs: host.dataRefIdsForSession(sessionId) });
  const normalized = normalizeStructureOps(body.operations);
  if (!normalized.ok) return failure(normalized.error.code, normalized.error.message, { path: normalized.error.path ?? 'operations' });
  if (normalized.operations.length === 0) {
    return failure('INVALID_INPUT', 'operations must not be empty', { path: 'operations' });
  }
  const applied = applyStructureOperations(base.program, normalized.operations, deps as EditApplyDeps);
  if (!applied.ok) {
    const { errors, fixes } = diagnosticsOf(applied.error);
    return failure(applied.error.code, applied.error.message, {
      ...(applied.error.path ? { path: applied.error.path } : {}),
      ...(applied.error.code === 'TARGET_STALE' ? { available: base.program.nodes.map(node => node.id) } : {}),
      errors, fixes,
      ...(applied.error.details ? { details: applied.error.details } : {}),
    });
  }
  const checked = compileCatalogProgram(applied.program, {
    profile: 'full', enableWidget: false, dataRefs: host.dataRefIdsForSession(sessionId),
  });
  if (!checked.ok || !checked.program) {
    const errors = checked.errors;
    return failure(errors[0]?.code ?? 'PROGRAM_INVALID', `edited program failed validation: ${errors[0]?.message ?? 'invalid program'}`, {
      errors, fixes: checked.fixes,
    });
  }
  const titleOverride = truncateTitle(body.title);
  return commitRevision(host, {
    sessionId, artifact: base.artifact, baseRevision: base.baseRevision, program: checked.program,
    origin: 'user-structure', requestId: typeof body.requestId === 'string' ? body.requestId : operationId ?? undefined,
    editedNodeIds: applied.editedNodeIds, title: titleOverride ?? base.artifact.title,
    warnings: checked.warnings, receiptKey, fingerprint,
    crash: host.crash, stateSchemaVersion: body.stateSchemaVersion, stateMigration: body.stateMigration,
  });
}


/* ------------------------------------------------------------ ui_edit */

export function editArtifact(host: IuiHost, raw: unknown): RevisionMutationResult {
  const shaped = validateEditRequestShape(raw);
  if (!shaped.ok) {
    return failure(shaped.error.code, shaped.error.message, { ...(shaped.error.path ? { path: shaped.error.path } : {}) });
  }
  const request = shaped.request as EditRequestBody & Record<string, unknown>;
  const sessionId = typeof (raw as { sessionId?: unknown }).sessionId === 'string' ? (raw as { sessionId: string }).sessionId : '';
  const fingerprint = bodyFingerprint('edit', { ...(request as Record<string, unknown>), sessionId });
  const receipt = receiptLookup(host, sessionId, request.requestId ? `request:${request.requestId}` : null, fingerprint);
  if (receipt.kind === 'hit') return receipt.result;
  if (receipt.kind === 'conflict') return receipt.failure;

  const base = resolveBase(host, { sessionId, artifactId: request.artifactId, baseRevision: request.baseRevision });
  if (!base.ok) return base.failure;

  const deps = editApplyDeps({ newNodeId: newNodeIdGenerator(), dataRefs: host.dataRefIdsForSession(sessionId) });
  let outcome: ReturnType<typeof applyBlocksEdit>;
  if (request.mode === 'blocks') {
    const targetIds = Array.isArray(request.targets) ? request.targets.map(item => (typeof item === 'string' ? item : (item && typeof item === 'object' && typeof (item as { nodeId?: unknown }).nodeId === 'string' ? (item as { nodeId: string }).nodeId : ''))) : [];
    outcome = applyBlocksEdit(base.program, { targets: targetIds, blocks: request.blocks }, deps);
  } else if (request.mode === 'patch') {
    const targetIds = Array.isArray(request.targets) ? request.targets.map(item => (typeof item === 'string' ? item : '')) : undefined;
    outcome = applyPatchEdit(base.program, request.patch, targetIds, deps);
  } else {
    outcome = applyProgramEdit(request.program, deps);
  }
  if (!outcome.ok) {
    const { errors, fixes } = diagnosticsOf(outcome.error);
    return failure(outcome.error.code, outcome.error.message, {
      ...(outcome.error.path ? { path: outcome.error.path } : {}),
      ...(outcome.error.code === 'TARGET_STALE' ? { available: base.program.nodes.map(node => node.id) } : {}),
      errors, fixes,
    });
  }
  const titleOverride = truncateTitle(request.title);
  const committed = commitRevision(host, {
    sessionId, artifact: base.artifact, baseRevision: base.baseRevision, program: outcome.program,
    origin: 'model-edit', requestId: request.requestId, editedNodeIds: outcome.editedNodeIds,
    title: titleOverride ?? base.artifact.title, warnings: [...outcome.warnings],
    receiptKey: request.requestId ? `request:${request.requestId}` : null, fingerprint,
    crash: host.crash, stateSchemaVersion: request.stateSchemaVersion, stateMigration: request.stateMigration,
    nodeIdsReset: request.mode === 'program',
  });
  return committed;
}

/* ------------------------------------------------------------- restore */

export function restoreArtifact(host: IuiHost, raw: unknown): RevisionMutationResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return failure('INVALID_INPUT', 'request body must be an object');
  const body = raw as Partial<RestoreRequestBody> & Record<string, unknown>;
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  const requestId = typeof body.requestId === 'string' ? body.requestId : undefined;
  const fingerprint = bodyFingerprint('restore', body as Record<string, unknown>);
  const receipt = receiptLookup(host, sessionId, requestId ? `request:${requestId}` : null, fingerprint);
  if (receipt.kind === 'hit') return receipt.result;
  if (receipt.kind === 'conflict') return receipt.failure;

  const base = resolveBase(host, {
    sessionId, artifactId: typeof body.artifactId === 'string' ? body.artifactId : '',
    baseRevision: typeof body.baseRevision === 'number' ? body.baseRevision : NaN,
  });
  if (!base.ok) return base.failure;
  const source = typeof body.restoreFrom === 'number' && Number.isInteger(body.restoreFrom) ? body.restoreFrom : NaN;
  if (!Number.isInteger(source) || source < 1 || source > base.baseRevision) {
    return failure('INVALID_INPUT', `restoreFrom must be an existing revision between 1 and ${base.baseRevision}`, { path: 'restoreFrom', available: base.artifact.headRevision ? host.store.listRevisionMeta(base.artifact.id).map(r => String(r.revision)) : [] });
  }
  const sourceRevision = host.store.getRevision(base.artifact.id, source);
  if (!sourceRevision || sourceRevision.program.kind !== 'catalog') {
    return failure('ARTIFACT_NOT_FOUND', `revision ${source} of ${base.artifact.id} not found`);
  }
  const checked = compileCatalogProgram(sourceRevision.program, {
    profile: 'full', enableWidget: false, dataRefs: host.dataRefIdsForSession(sessionId),
  });
  if (!checked.ok || !checked.program) {
    return failure('PROGRAM_INVALID', `revision ${source} is not a valid program`, { errors: checked.errors, fixes: checked.fixes });
  }
  return commitRevision(host, {
    sessionId, artifact: base.artifact, baseRevision: base.baseRevision, program: checked.program,
    origin: 'restore', requestId, editedNodeIds: [], title: sourceRevision.title ?? base.artifact.title,
    warnings: checked.warnings, receiptKey: requestId ? `request:${requestId}` : null, fingerprint,
    crash: host.crash, stateSchemaVersion: body.stateSchemaVersion, stateMigration: body.stateMigration,
    restoredFrom: source, styleRef: sourceRevision.styleRef,
  });
}

/* ---------------------------------------------------------------- fork */

export function forkArtifact(host: IuiHost, raw: unknown): RevisionMutationResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return failure('INVALID_INPUT', 'request body must be an object');
  const body = raw as Partial<ForkRequestBody> & Record<string, unknown>;
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  const requestId = typeof body.requestId === 'string' ? body.requestId : undefined;
  if (requestId !== undefined && !ID_PATTERN.test(requestId)) {
    return failure('INVALID_INPUT', 'requestId must be 1-80 characters of [A-Za-z0-9_.:-]', { path: 'requestId' });
  }
  const fingerprint = bodyFingerprint('fork', body as Record<string, unknown>);
  const receipt = receiptLookup(host, sessionId, requestId ? `request:${requestId}` : null, fingerprint);
  if (receipt.kind === 'hit') return receipt.result;
  if (receipt.kind === 'conflict') return receipt.failure;

  if (!sessionId || !host.isEnabledForSession(sessionId)) {
    return failure(!sessionId ? 'INVALID_INPUT' : 'DENIED', !sessionId ? 'sessionId is required' : 'Intelligent UI+ is turned off for this session');
  }
  const owned = host.requireOwnedArtifact(sessionId, typeof body.artifactId === 'string' ? body.artifactId : '');
  if (!owned.ok) return failure(owned.error.code, owned.error.message);
  const sourceRevisionNumber = typeof body.sourceRevision === 'number' && Number.isInteger(body.sourceRevision) ? body.sourceRevision : NaN;
  if (!Number.isInteger(sourceRevisionNumber) || sourceRevisionNumber < 1) {
    return failure('INVALID_INPUT', 'sourceRevision must be a positive integer', { path: 'sourceRevision' });
  }
  if (!host.store.getRevision(owned.artifact.id, sourceRevisionNumber)) {
    return failure('ARTIFACT_NOT_FOUND', `revision ${sourceRevisionNumber} of ${owned.artifact.id} not found`);
  }
  const newArtifactId = host.store.newArtifactId();
  const titleOverride = truncateTitle(body.title);
  try {
    const committed = host.store.forkArtifact({
      sourceArtifactId: owned.artifact.id,
      sourceRevision: sourceRevisionNumber,
      ownerSessionId: sessionId,
      artifactId: newArtifactId,
      ...(requestId ? { requestId } : {}),
      crash: host.crash,
    });
    if (titleOverride) host.store.setArtifactTitle(newArtifactId, titleOverride);
    const program = committed.revision.program as CatalogProgram;
    const result = successResult({
      artifactId: newArtifactId, revision: 1, baseRevision: null, digest: committed.revision.digest, origin: 'fork',
      editedNodeIds: [], title: titleOverride ?? committed.artifact.title,
      stateSchemaVersion: committed.revision.stateSchemaVersion,
      ...(requestId ? { requestId } : {}),
      forkedFrom: { artifactId: owned.artifact.id, revision: sourceRevisionNumber },
    });
    // The fork's business state starts from the new revision's declared defaults (old user state is NOT copied).
    try {
      host.stateStore.ensureBusinessBucket(committed.artifact, {
        revision: 1, defaults: program.state, now: host.now(),
      });
    } catch { /* bucket is created lazily on GET */ }
    if (requestId) {
      host.store.saveRevisionReceipt(sessionId, `request:${requestId}`, { fingerprint, result });
    }
    return result;
  } catch (error) {
    const code = (error as { code?: WireError['code'] }).code ?? 'STORAGE_ERROR';
    return failure(code, error instanceof Error ? error.message : String(error));
  }
}

/* ---------------------------------------------------- revision listing/diff */

export function listArtifactRevisions(host: IuiHost, sessionId: string, artifactId: string): RevisionsResponse | RevisionMutationFailure {
  const owned = host.requireOwnedArtifact(sessionId, artifactId);
  if (!owned.ok) return failure(owned.error.code, owned.error.message);
  const rows = host.store.listRevisionMeta(artifactId, { descending: true });
  const revisions: RevisionListItem[] = rows.map(row => ({
    revision: row.revision,
    baseRevision: row.baseRevision,
    digest: row.digest,
    origin: row.origin,
    ...(row.requestId ? { requestId: row.requestId } : {}),
    ...(row.editedNodeIds && row.editedNodeIds.length > 0 ? { editedNodeIds: row.editedNodeIds } : {}),
    ...(row.title ? { title: row.title } : {}),
    stateSchemaVersion: row.stateSchemaVersion,
    hasStateMigration: row.hasStateMigration,
    createdAt: row.createdAt,
    isHead: row.revision === owned.artifact.headRevision,
  }));
  return { ok: true, artifactId, headRevision: owned.artifact.headRevision, revisions };
}

export function diffArtifact(host: IuiHost, query: { sessionId: string; artifactId: string; from: number; to: number }): DiffResponse | RevisionMutationFailure {
  const owned = host.requireOwnedArtifact(query.sessionId, query.artifactId);
  if (!owned.ok) return failure(owned.error.code, owned.error.message);
  const from = Number(query.from);
  const to = Number(query.to);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < 1) {
    return failure('INVALID_INPUT', 'from and to must be positive revision numbers');
  }
  const before = host.store.getRevision(owned.artifact.id, from);
  const after = host.store.getRevision(owned.artifact.id, to);
  if (!before || !after || before.program.kind !== 'catalog' || after.program.kind !== 'catalog') {
    return failure('ARTIFACT_NOT_FOUND', `revision ${!before ? from : to} not found`);
  }
  const diff = diffCatalogPrograms(before.program, after.program);
  const wireEntries = (entries: readonly { nodeId: string; type: string; change: 'added' | 'removed' | 'changed'; fields: readonly string[] }[]): NodeDiffWire[] =>
    entries.map(entry => ({ nodeId: entry.nodeId, type: entry.type, change: entry.change, fields: entry.fields }));
  return {
    ok: true, artifactId: owned.artifact.id, from, to,
    added: wireEntries(diff.added), removed: wireEntries(diff.removed), changed: wireEntries(diff.changed),
    orderChanged: diff.orderChanged.map(item => ({ parentId: item.parentId, before: item.before, after: item.after })),
    summary: diff.summary,
    description: describeProgramDiff(diff),
  };
}

/* ----------------------------------------------------------- commit core */

interface CommitInput {
  readonly sessionId: string;
  readonly artifact: Artifact;
  readonly baseRevision: number;
  readonly program: CatalogProgram;
  readonly origin: Revision['origin'];
  readonly requestId?: string;
  readonly editedNodeIds: readonly string[];
  readonly title: string;
  readonly warnings: readonly Diagnostic[];
  readonly receiptKey: string | null;
  readonly fingerprint: string;
  readonly crash?: CrashInjector;
  readonly stateSchemaVersion?: number;
  readonly stateMigration?: unknown;
  readonly nodeIdsReset?: boolean;
  readonly restoredFrom?: number;
  readonly styleRef?: Revision['styleRef'];
}

function commitReceipt(
  input: CommitInput,
  migration: PrepareMigrationResult,
  digest: string,
): { readonly fingerprint: string; readonly result: RevisionMutationResult } {
  const requestId = input.requestId;
  const base = successResult({
    artifactId: input.artifact.id, revision: input.baseRevision + 1, baseRevision: input.baseRevision, digest,
    origin: input.origin, editedNodeIds: input.editedNodeIds, title: input.title,
    stateSchemaVersion: migration.nextSchemaVersion, warnings: input.warnings,
    ...(requestId ? { requestId } : {}),
    ...(input.nodeIdsReset ? { nodeIdsReset: true } : {}),
    ...(input.restoredFrom !== undefined ? { restoredFrom: input.restoredFrom } : {}),
  });
  // Persisted receipts never carry a widget snapshot (clients re-fetch on replay).
  const result = base.ok ? { ...base, widget: null } as RevisionMutationResult : base;
  return { fingerprint: input.fingerprint, result };
}

function commitRevision(host: IuiHost, input: CommitInput): RevisionMutationResult {
  const migration = prepareMigration(host, input.artifact, host.store.getRevision(input.artifact.id, input.baseRevision)!,
    { ...(input.stateSchemaVersion !== undefined ? { stateSchemaVersion: input.stateSchemaVersion } : {}), ...(input.stateMigration !== undefined ? { stateMigration: input.stateMigration } : {}) },
    input.program.state);
  if (!migration.ok) return migration.failure;
  const digest = programDigest(input.program);
  const requestId = input.requestId;
  let committed: { artifact: Artifact; revision: Revision };
  try {
    committed = host.store.appendRevision({
      artifactId: input.artifact.id,
      baseRevision: input.baseRevision,
      program: input.program,
      digest,
      origin: input.origin,
      title: input.title,
      ...(requestId && input.receiptKey ? { requestId } : {}),
      editedNodeIds: input.editedNodeIds,
      ...(input.styleRef ? { styleRef: input.styleRef } : {}),
      stateSchemaVersion: migration.nextSchemaVersion,
      stateMigration: migration.migration,
      ...(input.receiptKey ? {
        revisionReceipt: {
          sessionId: input.sessionId, key: input.receiptKey,
          result: commitReceipt(input, migration, digest),
        },
      } : {}),
      ...(input.crash ? { crash: input.crash } : {}),
    });
  } catch (error) {
    const code = (error as { code?: WireError['code'] }).code ?? 'STORAGE_ERROR';
    const details = (error as { details?: Record<string, unknown> }).details;
    return failure(code, error instanceof Error ? error.message : String(error), {
      ...(typeof details?.currentHead === 'number' ? { currentHead: details.currentHead as number } : {}),
    });
  }
  // Business state migration/revision-base update inside the same logical operation.
  let stateMigrated = false;
  let stateWarnings: readonly string[] = [];
  if (migration.migratedValue !== null) {
    const applied = migrateBucketInStore(host, committed.artifact, committed.revision.revision, migration.nextSchemaVersion, migration.migratedValue);
    if (!applied.ok) return applied.failure;
    stateMigrated = true;
    stateWarnings = migration.warnings;
  } else {
    recenterStateForNextRevision(host, committed.artifact, committed.revision.revision);
  }
  // Existing widget instances now render the new head; widgetId stays unchanged.
  host.bindingEngine.repointInstances(input.artifact.id, committed.revision.revision, { sessionId: input.sessionId });
  host.persistBinding();
  const widget = widgetAfterMutation(host, input.sessionId, input.artifact.id);
  const result = successResult({
    artifactId: committed.artifact.id, revision: committed.revision.revision, baseRevision: input.baseRevision,
    digest: committed.revision.digest, origin: input.origin, editedNodeIds: input.editedNodeIds,
    title: committed.artifact.title, stateSchemaVersion: committed.revision.stateSchemaVersion,
    warnings: input.warnings, ...(requestId ? { requestId } : {}), widget,
    ...(input.nodeIdsReset ? { nodeIdsReset: true } : {}),
    ...(input.restoredFrom !== undefined ? { restoredFrom: input.restoredFrom } : {}),
    ...(stateMigrated ? { stateMigrated: true } : {}),
    ...(stateWarnings.length > 0 ? { stateWarnings } : {}),
  });
  return result;
}

/** Convert a host edit result into the `ui_edit` tool result shape. */
export function toUiEditResult(result: RevisionMutationResult, mode: 'program' | 'patch' | 'blocks', requestId?: string): UiEditResult {
  if (result.ok) {
    return {
      ok: true, artifactId: result.artifactId, revision: result.revision, baseRevision: result.baseRevision ?? 0, mode,
      digest: result.digest, editedNodeIds: result.editedNodeIds, ref: result.ref, title: result.title,
      warnings: result.warnings, ...(result.requestId ? { requestId: result.requestId } : {}),
      summary: result.nodeIdsReset
        ? `Replaced the whole program (revision ${result.revision}). All previous nodeIds are invalid; do not reference old nodeIds. Reference: ${result.ref}`
        : `Applied ${mode} edit (revision ${result.revision}); changed nodes: ${result.editedNodeIds.slice(0, 12).join(', ') || 'none'}. Reference: ${result.ref}`,
    };
  }
  return {
    ok: false,
    error: result.error,
    errors: result.errors ?? [{ code: result.error.code, ...(result.error.path ? { path: result.error.path } : {}), message: result.error.message }],
    warnings: result.warnings ?? [],
    fixes: result.fixes ?? [],
    ...(result.repairHint ? { repairHint: result.repairHint } : {}),
    ...(result.currentHead !== undefined ? { currentHead: result.currentHead } : {}),
    ...(result.available ? { available: result.available } : {}),
  };
}

export type { ExportRequestBody, ExportResponse };
